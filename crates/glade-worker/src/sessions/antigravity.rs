use super::{
    jsonl::{IncrementalJsonlStore, IncrementalParser, IndexedTurn, JsonlCursor, JsonlDelta, read_byte_range},
    paths::{
        file_uri_to_path, is_inside_root, path_basename, resolve_projects_for_workspace_paths,
        workspace_paths_equal,
    },
    scrub::{scrub_and_truncate_with_ellipsis, scrub_text},
    sqlite_watermark::{
        SqliteScanDelta, SqliteWatermark, is_sqlite_locked_error, open_readonly, probe_db_files,
        query_data_version,
    },
    types::{
        ChecklistStep, ChecklistStepStatus, DEFAULT_LIST_LIMIT, DEFAULT_MAX_AGE_MS, DiagnosticCode,
        EndingSource, ListSessionsOptions, LocalSessionMetadata, LocalSessionSummary,
        LocalTranscriptPage, PendingPromptProjection, PromptKind, ProviderDiagnostic,
        QuestionBlockMeta, QuestionPromptItem, ReadTranscriptOptions, SessionActivity,
        SessionCapabilities, SessionEndingProjection, TranscriptResult, TranscriptTurn,
        TranscriptTurnRole, TurnOutcome, TurnStatus, UserQuoteSegment, WorkBlockMeta, WorkStepKind,
        WorkStepSummary, epoch_ms_to_iso, is_safe_id, normalize_whitespace, now_ms,
        parse_iso_to_ms, parse_sqlite_iso, truncate_chars,
    },
};
use crate::service::user_home_dir;
use rusqlite::params;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    env, fs,
    path::{Path, PathBuf},
};

pub fn parse_antigravity_workspace_uris(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let Ok(Value::Array(entries)) = serde_json::from_str::<Value>(trimmed) else {
        return Vec::new();
    };
    let mut paths: Vec<String> = Vec::new();
    for item in entries {
        let Some(s) = item.as_str() else {
            continue;
        };
        let Some(path_str) = file_uri_to_path(s) else {
            continue;
        };
        if !paths
            .iter()
            .any(|existing| workspace_paths_equal(existing, &path_str))
        {
            paths.push(path_str);
        }
    }
    paths
}

fn derive_workspace_label(paths: &[String]) -> String {
    let Some(first) = paths.first() else {
        return "Antigravity".to_string();
    };
    let parts: Vec<&str> = first
        .split(['/', '\\'])
        .filter(|p| !p.is_empty())
        .collect();
    let leaf = parts
        .last()
        .copied()
        .map(str::to_string)
        .unwrap_or_else(|| path_basename(first));
    let parent = if parts.len() >= 2 {
        Some(parts[parts.len() - 2])
    } else {
        None
    };
    if let Some(p) = parent
        && let Some(stripped) = p.strip_suffix(".worktrees")
    {
        return stripped.to_string();
    }
    if paths.len() > 1
        && let Some(p) = parent
    {
        let slash_mid = format!("/{p}/");
        let slash_end = format!("/{p}");
        if paths
            .iter()
            .all(|item| item.contains(&slash_mid) || item.ends_with(&slash_end))
        {
            return p.to_string();
        }
    }
    if leaf.is_empty() {
        "Antigravity".to_string()
    } else {
        leaf
    }
}

fn find_tag_range_ci_from(
    lower: &str,
    from: usize,
    open_lower: &str,
    close_lower: &str,
) -> Option<(usize, usize, usize, usize)> {
    let rel_start = lower[from..].find(open_lower)?;
    let start = from + rel_start;
    let content_start = start + open_lower.len();
    let rel_end = lower[content_start..].find(close_lower)?;
    let content_end = content_start + rel_end;
    let end = content_end + close_lower.len();
    Some((start, content_start, content_end, end))
}

fn find_tag_range_ci(haystack: &str, open_tag: &str, close_tag: &str) -> Option<(usize, usize, usize, usize)> {
    let lower = haystack.to_ascii_lowercase();
    let open_lower = open_tag.to_ascii_lowercase();
    let close_lower = close_tag.to_ascii_lowercase();
    find_tag_range_ci_from(&lower, 0, &open_lower, &close_lower)
}

fn strip_tag_blocks_ci(input: &str, open_tag: &str, close_tag: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let open_lower = open_tag.to_ascii_lowercase();
    let close_lower = close_tag.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    while let Some((start, _, _, end)) =
        find_tag_range_ci_from(&lower, cursor, &open_lower, &close_lower)
    {
        out.push_str(&input[cursor..start]);
        cursor = end;
    }
    if cursor == 0 {
        return input.to_string();
    }
    out.push_str(&input[cursor..]);
    out
}

fn extract_uploaded_image_count(raw: &str) -> Option<String> {
    let lower = raw.to_ascii_lowercase();
    let needle = "the user has uploaded ";
    let idx = lower.find(needle)?;
    let after = &raw[idx + needle.len()..];
    let digits: String = after.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return None;
    }
    let after_digits = after[digits.len()..].to_ascii_lowercase();
    if after_digits.starts_with(" image(s)") {
        Some(digits)
    } else {
        None
    }
}

pub fn parse_antigravity_user_input(raw: &str) -> (String, Option<Vec<UserQuoteSegment>>) {
    let mut body = match find_tag_range_ci(raw, "<USER_REQUEST>", "</USER_REQUEST>") {
        Some((_, cs, ce, _)) => raw[cs..ce].trim().to_string(),
        None => raw.trim().to_string(),
    };

    if body.is_empty()
        && let Some(count) = extract_uploaded_image_count(raw)
    {
        let plural = if count == "1" { "" } else { "s" };
        return (format!("*[Uploaded {count} image{plural}]*"), None);
    }

    body = strip_tag_blocks_ci(&body, "<ADDITIONAL_METADATA>", "</ADDITIONAL_METADATA>")
        .trim()
        .to_string();
    body = strip_tag_blocks_ci(&body, "<USER_SETTINGS_CHANGE>", "</USER_SETTINGS_CHANGE>")
        .trim()
        .to_string();

    if !body.contains("@[Quote]") {
        return (body, None);
    }

    let mut quotes: Vec<String> = Vec::new();
    let lower_raw = raw.to_ascii_lowercase();
    if let Some(meta_open) = lower_raw.find("<additional_metadata>") {
        let meta_start = meta_open + "<additional_metadata>".len();
        let meta_end = lower_raw[meta_start..]
            .find("</additional_metadata>")
            .map(|rel| meta_start + rel)
            .unwrap_or(raw.len());
        let meta_slice = &raw[meta_start..meta_end];
        let marker = "@[Quote] is a [Text Block]:";
        let mut search_pos = 0usize;
        while let Some(rel) = meta_slice[search_pos..].find(marker) {
            let after_marker = search_pos + rel + marker.len();
            let rest = &meta_slice[after_marker..];
            let Some(nl_rel) = rest.find('\n') else {
                break;
            };
            let snippet_start = after_marker + nl_rel + 1;
            let snippet_end = meta_slice[snippet_start..]
                .find("@[")
                .map(|r| snippet_start + r)
                .unwrap_or(meta_slice.len());
            quotes.push(meta_slice[snippet_start..snippet_end].trim().to_string());
            search_pos = snippet_end;
        }
    }

    let parts: Vec<&str> = body.split("@[Quote]").collect();
    let mut segments: Vec<UserQuoteSegment> = Vec::new();
    if let Some(first) = parts.first() {
        let leading = first.trim();
        if !leading.is_empty() {
            segments.push(UserQuoteSegment {
                quote: None,
                text: leading.to_string(),
            });
        }
    }
    for (i, part) in parts.iter().enumerate().skip(1) {
        let reply = part.trim();
        let quote = quotes.get(i - 1).filter(|q| !q.is_empty()).cloned();
        if quote.is_some() || !reply.is_empty() {
            segments.push(UserQuoteSegment {
                quote,
                text: reply.to_string(),
            });
        }
    }

    let clean_text = segments
        .iter()
        .map(|s| match &s.quote {
            Some(q) => format!("> {}\n\n{}", q.replace('\n', "\n> "), s.text),
            None => s.text.clone(),
        })
        .collect::<Vec<_>>()
        .join("\n\n")
        .trim()
        .to_string();

    let final_text = if clean_text.is_empty() {
        body.replace("@[Quote]", "").trim().to_string()
    } else {
        clean_text
    };
    let out_segments = if segments.is_empty() {
        None
    } else {
        Some(segments)
    };
    (final_text, out_segments)
}

fn unwrap_transcript_arg(val: Option<&Value>) -> String {
    let Some(raw) = val.and_then(Value::as_str) else {
        return String::new();
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2 {
        if let Ok(Value::String(parsed)) = serde_json::from_str::<Value>(trimmed) {
            return parsed.trim().to_string();
        }
        return trimmed[1..trimmed.len() - 1]
            .replace("\\\"", "\"")
            .replace("\\n", " ")
            .trim()
            .to_string();
    }
    trimmed
        .strip_prefix('"')
        .unwrap_or(trimmed)
        .replace("\\\"", "\"")
        .replace("\\n", " ")
        .trim()
        .to_string()
}

fn parse_checklist_steps(val: Option<&Value>) -> Option<Vec<ChecklistStep>> {
    let raw = val.and_then(Value::as_str)?.trim();
    if raw.is_empty() {
        return None;
    }
    let Value::Array(items) = serde_json::from_str::<Value>(raw).ok()? else {
        return None;
    };
    let mut steps = Vec::new();
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let title = obj
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if title.is_empty() {
            continue;
        }
        let status = match obj.get("status").and_then(Value::as_str) {
            Some("in_progress") => ChecklistStepStatus::InProgress,
            Some("done") => ChecklistStepStatus::Done,
            Some("skipped") => ChecklistStepStatus::Skipped,
            Some("failed") => ChecklistStepStatus::Failed,
            _ => ChecklistStepStatus::Pending,
        };
        steps.push(ChecklistStep {
            title: title.to_string(),
            status,
        });
    }
    if steps.is_empty() {
        None
    } else {
        Some(steps)
    }
}

fn summarize_antigravity_tool_call(
    tc: &serde_json::Map<String, Value>,
    step_id: &str,
    idx: usize,
    at: &str,
) -> (Option<WorkStepSummary>, Option<String>, Option<Vec<ChecklistStep>>) {
    let name = tc.get("name").and_then(Value::as_str).unwrap_or("");
    let args = tc.get("args").and_then(Value::as_object);
    let id = format!("{step_id}-{idx}");

    match name {
        "update_focus" => {
            let focus = unwrap_transcript_arg(args.and_then(|a| a.get("focus")));
            if focus.is_empty() {
                return (None, None, None);
            }
            (
                Some(WorkStepSummary {
                    id,
                    kind: WorkStepKind::Focus,
                    label: focus.clone(),
                    detail: None,
                    at: at.to_string(),
                }),
                Some(focus),
                None,
            )
        }
        "update_steps" => {
            let checklist = parse_checklist_steps(args.and_then(|a| a.get("steps")));
            (None, None, checklist)
        }
        "edit_file" | "write_file" => {
            let path_str = unwrap_transcript_arg(args.and_then(|a| a.get("Path")));
            let short = if path_str.is_empty() {
                "file".to_string()
            } else {
                path_basename(&path_str)
            };
            let verb = if name == "write_file" {
                "Wrote"
            } else {
                "Edited"
            };
            (
                Some(WorkStepSummary {
                    id,
                    kind: WorkStepKind::Edit,
                    label: format!("{verb} {short}"),
                    detail: (!path_str.is_empty()).then_some(path_str),
                    at: at.to_string(),
                }),
                None,
                None,
            )
        }
        "read_file" => {
            let path_str = unwrap_transcript_arg(args.and_then(|a| a.get("Path")));
            let short = if path_str.is_empty() {
                "file".to_string()
            } else {
                path_basename(&path_str)
            };
            (
                Some(WorkStepSummary {
                    id,
                    kind: WorkStepKind::Read,
                    label: format!("Read {short}"),
                    detail: (!path_str.is_empty()).then_some(path_str),
                    at: at.to_string(),
                }),
                None,
                None,
            )
        }
        "run_command" => {
            let summary = unwrap_transcript_arg(args.and_then(|a| a.get("toolSummary")));
            let cmd = unwrap_transcript_arg(args.and_then(|a| a.get("CommandLine")));
            let scrubbed_cmd = scrub_text(&cmd);
            let label = if !summary.is_empty() {
                scrub_text(&summary)
            } else if !scrubbed_cmd.is_empty() {
                let clipped = truncate_chars(&scrubbed_cmd, 72);
                if scrubbed_cmd.chars().count() > 72 {
                    format!("$ {clipped}…")
                } else {
                    format!("$ {clipped}")
                }
            } else {
                "Ran command".to_string()
            };
            let detail = (!scrubbed_cmd.is_empty()).then(|| truncate_chars(&scrubbed_cmd, 140));
            (
                Some(WorkStepSummary {
                    id,
                    kind: WorkStepKind::Command,
                    label,
                    detail,
                    at: at.to_string(),
                }),
                None,
                None,
            )
        }
        "invoke_subagent" => {
            let role = {
                let r = unwrap_transcript_arg(args.and_then(|a| a.get("Role")));
                if !r.is_empty() {
                    r
                } else {
                    let t = unwrap_transcript_arg(args.and_then(|a| a.get("TypeName")));
                    if !t.is_empty() {
                        t
                    } else {
                        "subagent".to_string()
                    }
                }
            };
            (
                Some(WorkStepSummary {
                    id,
                    kind: WorkStepKind::Subagent,
                    label: format!("Delegated to {role}"),
                    detail: None,
                    at: at.to_string(),
                }),
                None,
                None,
            )
        }
        "" => (None, None, None),
        other => (
            Some(WorkStepSummary {
                id,
                kind: WorkStepKind::Tool,
                label: other.strip_prefix("mcp_").unwrap_or(other).replace('_', " "),
                detail: None,
                at: at.to_string(),
            }),
            None,
            None,
        ),
    }
}

fn build_work_headline(focus: Option<&str>, steps: &[WorkStepSummary]) -> String {
    if let Some(f) = focus {
        return f.to_string();
    }
    let mut edits = 0usize;
    let mut reads = 0usize;
    let mut cmds = 0usize;
    let mut subagents = 0usize;
    for s in steps {
        match s.kind {
            WorkStepKind::Edit => edits += 1,
            WorkStepKind::Read => reads += 1,
            WorkStepKind::Command => cmds += 1,
            WorkStepKind::Subagent => subagents += 1,
            _ => {}
        }
    }
    let mut parts = Vec::new();
    if edits > 0 {
        parts.push(format!("edited {edits} file{}", if edits == 1 { "" } else { "s" }));
    }
    if cmds > 0 {
        parts.push(format!("ran {cmds} command{}", if cmds == 1 { "" } else { "s" }));
    }
    if reads > 0 && parts.len() < 2 {
        parts.push(format!("read {reads} file{}", if reads == 1 { "" } else { "s" }));
    }
    if subagents > 0 && parts.len() < 2 {
        parts.push(format!(
            "launched {subagents} subagent{}",
            if subagents == 1 { "" } else { "s" }
        ));
    }
    if !parts.is_empty() {
        let joined = parts.join(", ");
        let mut chars = joined.chars();
        if let Some(first) = chars.next() {
            return format!("{}{}", first.to_uppercase(), chars.as_str());
        }
    }
    steps
        .last()
        .map(|s| s.label.clone())
        .unwrap_or_else(|| "Working".to_string())
}

fn parse_ask_question_items(val: Option<&Value>) -> Option<Vec<QuestionPromptItem>> {
    let decoded;
    let parsed = match val? {
        Value::String(raw) => {
            decoded = serde_json::from_str::<Value>(raw).ok()?;
            decoded.as_array()?
        }
        value => value.as_array()?,
    };
    let mut items = Vec::new();
    for item in parsed {
        let Some(rec) = item.as_object() else {
            continue;
        };
        let question = rec
            .get("question")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if question.is_empty() {
            continue;
        }
        let options = rec
            .get("options")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .filter(|o| !o.trim().is_empty())
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let multi_select = rec
            .get("is_multi_select")
            .and_then(Value::as_bool)
            .filter(|&b| b);
        items.push(QuestionPromptItem {
            question: question.to_string(),
            options,
            multi_select,
            answer: None,
        });
    }
    if items.is_empty() {
        None
    } else {
        Some(items)
    }
}

fn parse_ask_question_answers(content: &str) -> HashMap<usize, String> {
    let mut headers: Vec<(usize, usize, usize)> = Vec::new();
    let mut pos = 0usize;
    for raw_line in content.split('\n') {
        let line_len = raw_line.len();
        if let Some(after_a) = raw_line.strip_prefix('A') {
            let digits: String = after_a
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            if !digits.is_empty() {
                let after_digits = &after_a[digits.len()..];
                if let Some(after_colon) = after_digits.strip_prefix(':') {
                    let ws = after_colon.len() - after_colon.trim_start().len();
                    if let Ok(num) = digits.parse::<usize>() {
                        let val_start = pos + 1 + digits.len() + 1 + ws;
                        headers.push((num, pos, val_start));
                    }
                }
            }
        }
        pos += line_len + 1;
    }

    let mut map = HashMap::new();
    for i in 0..headers.len() {
        let (num, _, val_start) = headers[i];
        let val_end = if i + 1 < headers.len() {
            headers[i + 1].1
        } else {
            content.len()
        };
        if val_start <= val_end && val_end <= content.len() {
            let val = content[val_start..val_end].trim();
            if !val.is_empty() {
                map.insert(num, val.to_string());
            }
        }
    }
    map
}

fn antigravity_tail_event(transcript_path: &Path, running: bool) -> Option<Value> {
    let meta = fs::metadata(transcript_path).ok()?;
    if !meta.is_file() || meta.len() == 0 {
        return None;
    }
    let size = meta.len();
    let chunk_len = size.min(32_768);
    let buf = read_byte_range(transcript_path, size - chunk_len, chunk_len).ok()?;
    let text = String::from_utf8_lossy(&buf);
    let mut lines = text.split('\n');
    if size > chunk_len {
        let _ = lines.next();
    }
    for raw in lines.rev().filter(|line| !line.trim().is_empty()) {
        // Never look past a partially written latest record to an older turn's outcome.
        let entry: Value = serde_json::from_str(raw).ok()?;
        match entry.get("type")?.as_str()? {
            "CHECKPOINT" | "SYSTEM_MESSAGE" => continue,
            // While the DB reports a live run, look behind tool progress for ask_question.
            "GENERIC" if running && entry["status"] == "RUNNING" => continue,
            _ => return Some(entry),
        }
    }
    None
}

fn antigravity_ask(entry: &Value) -> Option<&Value> {
    if entry["type"] != "PLANNER_RESPONSE" {
        return None;
    }
    entry["tool_calls"]
        .as_array()?
        .iter()
        .find(|tc| tc["name"] == "ask_question")
}

fn antigravity_ending(
    run_status: &str,
    updated_at: &str,
    entry: &Value,
) -> SessionEndingProjection {
    let running = run_status == "CASCADE_RUN_STATUS_RUNNING";
    let at = entry["created_at"].as_str().unwrap_or(updated_at);
    let ty = entry["type"].as_str().unwrap_or_default();
    let status = entry["status"].as_str().unwrap_or_default();
    let pending = if running {
        antigravity_ask(entry)
    } else {
        None
    };
    // SQLite's running state wins over the previous turn's final event. DONE on a
    // tool or a planner response dispatching tools isn't a turn completion.
    let outcome = match run_status {
        "CASCADE_RUN_STATUS_RUNNING" => TurnOutcome::Unknown,
        "CASCADE_RUN_STATUS_FAILED" | "CASCADE_RUN_STATUS_ERROR" => TurnOutcome::Failed,
        "CASCADE_RUN_STATUS_CANCELED"
        | "CASCADE_RUN_STATUS_CANCELLED"
        | "CASCADE_RUN_STATUS_ABORTED" => TurnOutcome::Aborted,
        "CASCADE_RUN_STATUS_COMPLETED" => TurnOutcome::Completed,
        "CASCADE_RUN_STATUS_TIMED_OUT" => TurnOutcome::TimedOut,
        _ => match (ty, status) {
            ("ERROR_MESSAGE", _) | ("PLANNER_RESPONSE", "ERROR" | "FAILED") => TurnOutcome::Failed,
            ("PLANNER_RESPONSE" | "GENERIC", "CANCELED" | "CANCELLED" | "ABORTED") => {
                TurnOutcome::Aborted
            }
            ("PLANNER_RESPONSE", "TIMED_OUT") => TurnOutcome::TimedOut,
            ("PLANNER_RESPONSE", "DONE")
                if entry["tool_calls"].is_null()
                    || entry["tool_calls"].as_array().is_some_and(Vec::is_empty) =>
            {
                TurnOutcome::Completed
            }
            _ => TurnOutcome::Unknown,
        },
    };
    let activity = if running {
        SessionActivity::Running
    } else if outcome == TurnOutcome::Unknown {
        SessionActivity::Idle
    } else {
        SessionActivity::Ended
    };
    let recorded_at = if run_status == "CASCADE_RUN_STATUS_IDLE" || pending.is_some() {
        at
    } else {
        updated_at
    };
    let ending = SessionEndingProjection::new(
        EndingSource::AntigravityDb,
        recorded_at.to_string(),
        None,
        activity,
        outcome,
    );
    if let Some(call) = pending {
        let question = parse_ask_question_items(call["args"].get("questions"))
            .and_then(|items| items.into_iter().next());
        return ending.with_prompt(PendingPromptProjection {
            kind: PromptKind::AskUser,
            tool_call_id: call["id"].as_str().map(str::to_string),
            title: question
                .as_ref()
                .map(|q| q.question.clone())
                .unwrap_or_else(|| "Waiting for your answer".to_string()),
            multi_select: question.as_ref().and_then(|q| q.multi_select),
            options: question.map(|q| q.options),
            raised_at: at.to_string(),
        });
    }
    if outcome == TurnOutcome::Failed {
        let message = entry["error"]
            .as_str()
            .or_else(|| entry["content"].as_str().filter(|_| ty == "ERROR_MESSAGE"))
            .unwrap_or("Antigravity run failed");
        return ending.with_error(message);
    }
    ending
}

struct PendingAntigravityWork {
    byte_offset: u64,
    id: String,
    started_at: String,
    last_at: String,
    focus: Option<String>,
    checklist: Option<Vec<ChecklistStep>>,
    steps: Vec<WorkStepSummary>,
    has_running_tool: bool,
}

pub struct AntigravityParserState {
    turns: Vec<IndexedTurn>,
    pending: Option<PendingAntigravityWork>,
    open_question_idx: Option<usize>,
}

fn materialize_pending_work(
    pending: &PendingAntigravityWork,
    final_status: TurnStatus,
    ended_at: Option<&str>,
) -> IndexedTurn {
    let headline = pending
        .focus
        .clone()
        .or_else(|| {
            pending.checklist.as_ref().and_then(|list| {
                list.iter()
                    .find(|c| c.status == ChecklistStepStatus::InProgress)
                    .map(|c| c.title.clone())
            })
        })
        .unwrap_or_else(|| build_work_headline(None, &pending.steps));
    let step_count = pending.steps.len();
    let end = if final_status == TurnStatus::Running {
        None
    } else {
        Some(ended_at.unwrap_or(&pending.last_at).to_string())
    };
    let tail_steps = if pending.steps.len() > 24 {
        pending.steps[pending.steps.len() - 24..].to_vec()
    } else {
        pending.steps.clone()
    };

    IndexedTurn {
        byte_offset: pending.byte_offset,
        turn: TranscriptTurn {
            id: format!("work-{}", pending.id),
            role: TranscriptTurnRole::Work,
            author: "Antigravity".to_string(),
            at: pending.started_at.clone(),
            text: headline.clone(),
            status: Some(final_status),
            work: Some(WorkBlockMeta {
                headline,
                started_at: pending.started_at.clone(),
                ended_at: end,
                step_count,
                steps: tail_steps,
                checklist: pending.checklist.clone(),
            }),
            question: None,
            segments: None,
            meta: None,
        },
    }
}

fn flush_antigravity_work(
    state: &mut AntigravityParserState,
    final_status: TurnStatus,
    ended_at: Option<&str>,
) {
    if let Some(pending) = state.pending.take() {
        state
            .turns
            .push(materialize_pending_work(&pending, final_status, ended_at));
    }
}

fn close_open_question(state: &mut AntigravityParserState, answer_text: Option<&str>) {
    let Some(idx) = state.open_question_idx.take() else {
        return;
    };
    let Some(prev) = state.turns.get_mut(idx) else {
        return;
    };
    if prev.turn.role != TranscriptTurnRole::Question {
        return;
    }
    let Some(q) = prev.turn.question.as_mut() else {
        return;
    };
    let answers = answer_text
        .map(parse_ask_question_answers)
        .unwrap_or_default();
    for (i, item) in q.items.iter_mut().enumerate() {
        if let Some(ans) = answers.get(&(i + 1)) {
            item.answer = Some(ans.clone());
        }
    }
    q.pending = false;
    prev.turn.status = Some(TurnStatus::Completed);
}

pub struct AntigravityParser;

impl IncrementalParser for AntigravityParser {
    type State = AntigravityParserState;

    fn create_state(&self) -> Self::State {
        AntigravityParserState {
            turns: Vec::new(),
            pending: None,
            open_question_idx: None,
        }
    }

    fn feed_line(&self, state: &mut Self::State, line: &str, byte_offset: u64) {
        if !line.starts_with('{') {
            return;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            return;
        };
        let ty = entry.get("type").and_then(Value::as_str).unwrap_or("");
        let step_id = format!("b-{byte_offset}");
        let at = entry
            .get("created_at")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| epoch_ms_to_iso(0));
        let entry_status = entry.get("status").and_then(Value::as_str).unwrap_or("");

        match ty {
            "USER_INPUT" => {
                close_open_question(state, None);
                flush_antigravity_work(state, TurnStatus::Completed, Some(&at));
                let content = entry.get("content").and_then(Value::as_str).unwrap_or("");
                let (text, segments) = parse_antigravity_user_input(content);
                if text.is_empty() {
                    return;
                }
                state.turns.push(IndexedTurn {
                    byte_offset,
                    turn: TranscriptTurn {
                        id: step_id,
                        role: TranscriptTurnRole::User,
                        author: "You".to_string(),
                        at,
                        text,
                        status: None,
                        work: None,
                        question: None,
                        segments,
                        meta: None,
                    },
                });
            }
            "PLANNER_RESPONSE" => {
                close_open_question(state, None);
                let content = entry
                    .get("content")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                let tool_calls = entry
                    .get("tool_calls")
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);

                let mut ask_calls: Vec<QuestionPromptItem> = Vec::new();
                let mut other_calls: Vec<&serde_json::Map<String, Value>> = Vec::new();
                for tc in tool_calls {
                    let Some(rec) = tc.as_object() else {
                        continue;
                    };
                    if rec.get("name").and_then(Value::as_str) == Some("ask_question") {
                        let questions_val = rec
                            .get("args")
                            .and_then(Value::as_object)
                            .and_then(|a| a.get("questions"));
                        if let Some(items) = parse_ask_question_items(questions_val) {
                            ask_calls.extend(items);
                        }
                    } else {
                        other_calls.push(rec);
                    }
                }

                if !other_calls.is_empty() {
                    let pending = state.pending.get_or_insert_with(|| PendingAntigravityWork {
                        byte_offset,
                        id: step_id.clone(),
                        started_at: at.clone(),
                        last_at: at.clone(),
                        focus: None,
                        checklist: None,
                        steps: Vec::new(),
                        has_running_tool: false,
                    });
                    pending.last_at = at.clone();
                    for (j, rec) in other_calls.iter().enumerate() {
                        let (step, focus, checklist) =
                            summarize_antigravity_tool_call(rec, &step_id, j, &at);
                        if let Some(f) = focus {
                            pending.focus = Some(f);
                        }
                        if let Some(c) = checklist {
                            pending.checklist = Some(c);
                        }
                        if let Some(s) = step {
                            pending.steps.push(s);
                        }
                    }
                }

                if !content.is_empty() {
                    flush_antigravity_work(state, TurnStatus::Completed, Some(&at));
                    state.turns.push(IndexedTurn {
                        byte_offset,
                        turn: TranscriptTurn {
                            id: step_id.clone(),
                            role: TranscriptTurnRole::Assistant,
                            author: "Antigravity".to_string(),
                            at: at.clone(),
                            text: content.to_string(),
                            status: None,
                            work: None,
                            question: None,
                            segments: None,
                            meta: None,
                        },
                    });
                }

                if !ask_calls.is_empty() {
                    flush_antigravity_work(state, TurnStatus::Completed, Some(&at));
                    let summary_text = ask_calls
                        .iter()
                        .map(|q| q.question.as_str())
                        .collect::<Vec<_>>()
                        .join("\n\n");
                    state.open_question_idx = Some(state.turns.len());
                    state.turns.push(IndexedTurn {
                        byte_offset,
                        turn: TranscriptTurn {
                            id: format!("question-{step_id}"),
                            role: TranscriptTurnRole::Question,
                            author: "Antigravity".to_string(),
                            at,
                            text: summary_text,
                            status: Some(TurnStatus::Running),
                            work: None,
                            question: Some(QuestionBlockMeta {
                                pending: true,
                                items: ask_calls,
                            }),
                            segments: None,
                            meta: None,
                        },
                    });
                }
            }
            "GENERIC" => {
                let content = entry.get("content").and_then(Value::as_str).unwrap_or("");
                if state.open_question_idx.is_some() {
                    if entry_status == "DONE" || !parse_ask_question_answers(content).is_empty() {
                        close_open_question(state, Some(content));
                    }
                } else if let Some(pending) = state.pending.as_mut() {
                    pending.last_at = at;
                    if !entry_status.is_empty() && entry_status != "DONE" {
                        pending.has_running_tool = true;
                    }
                }
            }
            "ERROR_MESSAGE" => {
                let err = entry
                    .get("error")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        entry
                            .get("content")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    })
                    .unwrap_or("");
                if err.is_empty() {
                    return;
                }
                close_open_question(state, None);
                flush_antigravity_work(state, TurnStatus::Completed, Some(&at));
                state.turns.push(IndexedTurn {
                    byte_offset,
                    turn: TranscriptTurn {
                        id: step_id,
                        role: TranscriptTurnRole::System,
                        author: "Error".to_string(),
                        at,
                        text: err.to_string(),
                        status: Some(TurnStatus::Failed),
                        work: None,
                        question: None,
                        segments: None,
                        meta: None,
                    },
                });
            }
            _ => {}
        }
    }

    fn snapshot(&self, state: &Self::State, is_running: bool) -> Vec<IndexedTurn> {
        let mut out = state.turns.clone();

        if let Some(idx) = state.open_question_idx
            && !is_running
            && let Some(prev) = out.get_mut(idx)
            && prev.turn.role == TranscriptTurnRole::Question
            && let Some(q) = prev.turn.question.as_mut()
        {
            q.pending = false;
            prev.turn.status = Some(TurnStatus::Completed);
        }

        if let Some(pending) = &state.pending {
            let status = if is_running || pending.has_running_tool {
                TurnStatus::Running
            } else {
                TurnStatus::Completed
            };
            out.push(materialize_pending_work(pending, status, None));
        } else if is_running
            && state.open_question_idx.is_none()
            && out
                .last()
                .is_some_and(|item| item.turn.role == TranscriptTurnRole::User)
            && let Some(last_user) = out.last().cloned()
        {
            out.push(IndexedTurn {
                byte_offset: last_user.byte_offset + 1,
                turn: TranscriptTurn {
                    id: format!("work-thinking-{}", last_user.turn.id),
                    role: TranscriptTurnRole::Work,
                    author: "Antigravity".to_string(),
                    at: last_user.turn.at.clone(),
                    text: "Thinking…".to_string(),
                    status: Some(TurnStatus::Running),
                    work: Some(WorkBlockMeta {
                        headline: "Thinking…".to_string(),
                        started_at: last_user.turn.at,
                        ended_at: None,
                        step_count: 0,
                        steps: Vec::new(),
                        checklist: None,
                    }),
                    question: None,
                    segments: None,
                    meta: None,
                },
            });
        }

        out
    }
}

#[derive(Debug, Clone)]
struct CachedAntigravityRow {
    conversation_id: String,
    title: String,
    preview: String,
    status: String,
    workspace_uris: String,
    last_modified_time: String,
}

pub struct AntigravityProvider {
    pub db_path: PathBuf,
    pub brain_dir: PathBuf,
    store: IncrementalJsonlStore<AntigravityParser>,
    watermark: Option<SqliteWatermark>,
    row_cache: HashMap<String, CachedAntigravityRow>,
    archived_ids: HashSet<String>,
}

impl AntigravityProvider {
    pub fn new(db_path: Option<PathBuf>, brain_dir: Option<PathBuf>) -> Self {
        let app_data_dir = env::var("ANTIGRAVITY_APP_DATA_DIR")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| user_home_dir().join(".gemini").join("antigravity"));
        let resolved_db = db_path
            .or_else(|| {
                env::var("WORKBENCH_ANTIGRAVITY_DB")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .map(PathBuf::from)
            })
            .unwrap_or_else(|| app_data_dir.join("conversation_summaries.db"));
        let resolved_brain = brain_dir.unwrap_or_else(|| app_data_dir.join("brain"));
        Self {
            db_path: resolved_db,
            brain_dir: resolved_brain,
            store: IncrementalJsonlStore::new(AntigravityParser),
            watermark: None,
            row_cache: HashMap::new(),
            archived_ids: HashSet::new(),
        }
    }

    pub fn watermark(&self) -> Option<&SqliteWatermark> {
        self.watermark.as_ref()
    }

    pub fn restore_watermark(&mut self, wm: Option<SqliteWatermark>) {
        self.watermark = wm;
    }

    pub fn watch_paths(&self) -> Vec<PathBuf> {
        let mut paths = Vec::new();
        if let Some(parent) = self.db_path.parent()
            && parent.exists()
        {
            paths.push(parent.to_path_buf());
        }
        if self.brain_dir.exists() {
            paths.push(self.brain_dir.clone());
        }
        paths
    }

    fn is_readable(&self, native_id: &str) -> bool {
        if !is_safe_id(native_id, false) || self.archived_ids.contains(native_id) {
            return false;
        }
        if !self.db_path.is_file() {
            return false;
        }
        let Ok(conn) = open_readonly(&self.db_path) else {
            return false;
        };
        let is_archived = conn
            .query_row(
                "SELECT 1 FROM conversations_fts_content WHERE c0 = ?1 AND c1 = -1 AND c7 = 1 LIMIT 1",
                params![native_id],
                |row| row.get::<_, i64>(0),
            )
            .is_ok();
        if is_archived {
            return false;
        }
        conn.query_row(
            "SELECT 1 FROM conversation_summaries
             WHERE conversation_id = ?1
               AND parent_conversation_id = ''
               AND agent_name = ''
               AND nesting_depth = 0
               AND killed = 0
               AND source != 'CORTEX_TRAJECTORY_SOURCE_CLI'
             LIMIT 1",
            params![native_id],
            |row| row.get::<_, i64>(0),
        )
        .is_ok()
    }

    pub fn transcript_path(&self, native_id: &str) -> Option<PathBuf> {
        if !self.is_readable(native_id) {
            return None;
        }
        let candidate = self
            .brain_dir
            .join(native_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        let authorized = is_inside_root(&self.brain_dir, &candidate)?;
        authorized.is_file().then_some(authorized)
    }

    pub fn full_transcript_path(&self, native_id: &str) -> Option<PathBuf> {
        if !self.is_readable(native_id) {
            return None;
        }
        let candidate = self
            .brain_dir
            .join(native_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript_full.jsonl");
        let authorized = is_inside_root(&self.brain_dir, &candidate)?;
        authorized.is_file().then_some(authorized)
    }

    pub fn sidecar_dir(&self, native_id: &str) -> Option<(PathBuf, PathBuf)> {
        if !self.is_readable(native_id) {
            return None;
        }
        Some((self.brain_dir.clone(), self.brain_dir.join(native_id)))
    }

    pub fn resolve_readable_session(&self, native_id: &str) -> Option<(PathBuf, Option<String>)> {
        let authorized = self.transcript_path(native_id)?;
        let repo_root = self
            .row_cache
            .get(native_id)
            .and_then(|row| parse_antigravity_workspace_uris(&row.workspace_uris).into_iter().next())
            .or_else(|| {
                if !self.db_path.is_file() {
                    return None;
                }
                let conn = open_readonly(&self.db_path).ok()?;
                let raw: String = conn
                    .query_row(
                        "SELECT COALESCE(workspace_uris, '') FROM conversation_summaries WHERE conversation_id = ?1 LIMIT 1",
                        params![native_id],
                        |row| row.get(0),
                    )
                    .ok()?;
                parse_antigravity_workspace_uris(&raw).into_iter().next()
            });
        Some((authorized, repo_root))
    }

    fn lookup_running_state(&self, native_id: &str) -> bool {
        if let Some(row) = self.row_cache.get(native_id) {
            return row.status == "CASCADE_RUN_STATUS_RUNNING";
        }
        if !self.db_path.is_file() {
            return false;
        }
        let Ok(conn) = open_readonly(&self.db_path) else {
            return false;
        };
        conn.query_row(
            "SELECT status FROM conversation_summaries WHERE conversation_id = ?1 LIMIT 1",
            params![native_id],
            |row| row.get::<_, String>(0),
        )
        .map(|s| s == "CASCADE_RUN_STATUS_RUNNING")
        .unwrap_or(false)
    }

    fn refresh_sqlite_cache(&mut self) -> Result<(), ProviderDiagnostic> {
        let Some(probe) = probe_db_files(&self.db_path) else {
            self.row_cache.clear();
            self.archived_ids.clear();
            self.watermark = None;
            return Ok(());
        };

        if let Some(wm) = &self.watermark
            && wm.matches_probe(&probe)
            && !self.row_cache.is_empty()
        {
            return Ok(());
        }

        let conn = open_readonly(&self.db_path).map_err(|e| ProviderDiagnostic {
            source: "local:antigravity".to_string(),
            code: if is_sqlite_locked_error(&e) {
                DiagnosticCode::Locked
            } else {
                DiagnosticCode::Error
            },
            message: e.to_string(),
        })?;
        let data_version = query_data_version(&conn);

        // Load archived IDs (best-effort if FTS schema differs).
        let mut archived_ids = HashSet::new();
        if let Ok(mut stmt) =
            conn.prepare("SELECT c0 FROM conversations_fts_content WHERE c1 = -1 AND c7 = 1")
            && let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0))
        {
            for id in rows.flatten() {
                archived_ids.insert(id);
            }
        }
        self.archived_ids = archived_ids;

        let can_incremental = self
            .watermark
            .as_ref()
            .is_some_and(|wm| wm.same_db_file(&probe) && wm.max_updated_at.is_some())
            && !self.row_cache.is_empty();

        if can_incremental {
            let max_ts = self
                .watermark
                .as_ref()
                .and_then(|wm| wm.max_updated_at.clone())
                .unwrap_or_default();

            // Lightweight live ID set check to catch removals/kills accurately.
            let mut active_ids = HashSet::new();
            if let Ok(mut id_stmt) = conn.prepare(
                "SELECT conversation_id FROM conversation_summaries
                 WHERE parent_conversation_id = ''
                   AND agent_name = ''
                   AND nesting_depth = 0
                   AND killed = 0
                   AND source != 'CORTEX_TRAJECTORY_SOURCE_CLI'",
            ) && let Ok(id_rows) = id_stmt.query_map([], |row| row.get::<_, String>(0))
            {
                for id in id_rows.flatten() {
                    active_ids.insert(id);
                }
                self.row_cache.retain(|k, _| active_ids.contains(k));
            }

            let mut stmt = conn
                .prepare(
                    "SELECT conversation_id, title, preview, status, workspace_uris, last_modified_time
                     FROM conversation_summaries
                     WHERE parent_conversation_id = ''
                       AND agent_name = ''
                       AND nesting_depth = 0
                       AND killed = 0
                       AND source != 'CORTEX_TRAJECTORY_SOURCE_CLI'
                       AND last_modified_time >= ?1
                     ORDER BY last_modified_time DESC",
                )
                .map_err(|e| ProviderDiagnostic {
                    source: "local:antigravity".to_string(),
                    code: DiagnosticCode::Error,
                    message: e.to_string(),
                })?;

            let rows = stmt
                .query_map(params![max_ts], map_antigravity_row)
                .map_err(|e| ProviderDiagnostic {
                    source: "local:antigravity".to_string(),
                    code: DiagnosticCode::Error,
                    message: e.to_string(),
                })?;
            for row in rows.flatten() {
                self.row_cache.insert(row.conversation_id.clone(), row);
            }
        } else {
            self.row_cache.clear();
            let mut stmt = conn
                .prepare(
                    "SELECT conversation_id, title, preview, status, workspace_uris, last_modified_time
                     FROM conversation_summaries
                     WHERE parent_conversation_id = ''
                       AND agent_name = ''
                       AND nesting_depth = 0
                       AND killed = 0
                       AND source != 'CORTEX_TRAJECTORY_SOURCE_CLI'
                     ORDER BY last_modified_time DESC",
                )
                .map_err(|e| ProviderDiagnostic {
                    source: "local:antigravity".to_string(),
                    code: DiagnosticCode::Error,
                    message: e.to_string(),
                })?;
            let rows = stmt
                .query_map([], map_antigravity_row)
                .map_err(|e| ProviderDiagnostic {
                    source: "local:antigravity".to_string(),
                    code: DiagnosticCode::Error,
                    message: e.to_string(),
                })?;
            for row in rows.flatten() {
                self.row_cache.insert(row.conversation_id.clone(), row);
            }
        }

        let max_updated = self
            .row_cache
            .values()
            .map(|r| r.last_modified_time.clone())
            .max();
        self.watermark = Some(SqliteWatermark::from_probe(&probe, data_version, max_updated));
        Ok(())
    }

    pub fn list_sessions(
        &mut self,
        opts: &ListSessionsOptions,
    ) -> Result<Vec<LocalSessionSummary>, ProviderDiagnostic> {
        self.refresh_sqlite_cache()?;
        if self.row_cache.is_empty() {
            return Ok(Vec::new());
        }

        let now = opts.now_ms.unwrap_or_else(now_ms);
        let cutoff_ms = now - opts.max_age_ms.unwrap_or(DEFAULT_MAX_AGE_MS);
        let limit = opts.limit.unwrap_or(DEFAULT_LIST_LIMIT);

        let mut rows: Vec<&CachedAntigravityRow> = self.row_cache.values().collect();
        rows.sort_by(|a, b| b.last_modified_time.cmp(&a.last_modified_time));

        let mut out = Vec::new();
        for row in rows {
            if out.len() >= limit {
                break;
            }
            if let Some(summary) = self.build_summary(row, cutoff_ms) {
                out.push(summary);
            }
        }
        Ok(out)
    }

    fn build_summary(
        &self,
        row: &CachedAntigravityRow,
        cutoff_ms: i64,
    ) -> Option<LocalSessionSummary> {
        let native_id = row.conversation_id.trim();
        if native_id.is_empty()
            || !is_safe_id(native_id, false)
            || self.archived_ids.contains(native_id)
        {
            return None;
        }

        let updated_at = parse_sqlite_iso(&row.last_modified_time);
        let is_running = row.status == "CASCADE_RUN_STATUS_RUNNING";
        if !is_running && parse_iso_to_ms(&updated_at).unwrap_or(0) < cutoff_ms {
            return None;
        }

        let workspace_paths = parse_antigravity_workspace_uris(&row.workspace_uris);
        let cwd = workspace_paths.first().cloned();
        let (resolved_primary, projects) =
            resolve_projects_for_workspace_paths(None, &workspace_paths);
        let project = resolved_primary.unwrap_or_else(|| derive_workspace_label(&workspace_paths));

        let raw_title = if !row.title.trim().is_empty() {
            row.title.trim()
        } else if !row.preview.trim().is_empty() {
            row.preview.trim()
        } else {
            native_id
        };
        let title = scrub_and_truncate_with_ellipsis(&normalize_whitespace(raw_title), 82);

        let transcript_path = self
            .brain_dir
            .join(native_id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        let event = is_inside_root(&self.brain_dir, &transcript_path)
            .and_then(|path| antigravity_tail_event(&path, is_running));
        let ending = antigravity_ending(
            &row.status,
            &updated_at,
            event.as_ref().unwrap_or(&Value::Null),
        );

        Some(LocalSessionSummary {
            host: "antigravity".to_string(),
            native_id: native_id.to_string(),
            host_label: "Antigravity".to_string(),
            title,
            project: Some(project),
            projects,
            status: ending.status(),
            status_detail: ending.status_detail(),
            ending: Some(ending),
            updated_at,
            created_at: None,
            model: None,
            summary: None,
            capabilities: SessionCapabilities::READ_ONLY_LOCAL,
            origin_kind: Some(super::types::SessionOriginKind::Interactive),
            non_interactive: Some(false),
            lineage: None,
            last_turn_duration_ms: None,
            error_retry_count: None,
            local: Some(LocalSessionMetadata {
                cwd,
                workspace_paths: (!workspace_paths.is_empty()).then_some(workspace_paths),
                workspace_file: None,
                native_href: Some(format!("conversation://{native_id}")),
            }),
        })
    }

    pub(super) fn refresh_summary(&self, id: &str, cutoff: i64) -> Option<LocalSessionSummary> {
        if let Some(row) = self.row_cache.get(id) {
            return self.build_summary(row, cutoff);
        }
        if !self.is_readable(id) {
            return None;
        }
        let row = open_readonly(&self.db_path)
            .ok()?
            .query_row(
                "SELECT conversation_id, title, preview, status, workspace_uris, last_modified_time
             FROM conversation_summaries WHERE conversation_id = ?1",
                [id],
                map_antigravity_row,
            )
            .ok()?;
        self.build_summary(&row, cutoff)
    }

    pub fn scan_delta(
        &mut self,
        opts: &ListSessionsOptions,
        known_ids: &HashSet<String>,
    ) -> Result<SqliteScanDelta<LocalSessionSummary>, ProviderDiagnostic> {
        let Some(probe) = probe_db_files(&self.db_path) else {
            self.row_cache.clear();
            self.archived_ids.clear();
            self.watermark = None;
            return Ok(SqliteScanDelta::Full(Vec::new()));
        };

        if let Some(wm) = &self.watermark
            && wm.matches_probe(&probe)
        {
            return Ok(SqliteScanDelta::Unchanged);
        }

        let Some(prev_wm) = self.watermark.clone() else {
            return Ok(SqliteScanDelta::Full(self.list_sessions(opts)?));
        };
        if !prev_wm.same_db_file(&probe) {
            return Ok(SqliteScanDelta::Full(self.list_sessions(opts)?));
        }
        let Some(max_ts) = prev_wm.max_updated_at.clone() else {
            return Ok(SqliteScanDelta::Full(self.list_sessions(opts)?));
        };

        let conn = open_readonly(&self.db_path).map_err(|e| ProviderDiagnostic {
            source: "local:antigravity".to_string(),
            code: if is_sqlite_locked_error(&e) {
                DiagnosticCode::Locked
            } else {
                DiagnosticCode::Error
            },
            message: e.to_string(),
        })?;
        let data_version = query_data_version(&conn);

        // Reload archived IDs (best-effort).
        let mut archived_ids = HashSet::new();
        if let Ok(mut stmt) =
            conn.prepare("SELECT c0 FROM conversations_fts_content WHERE c1 = -1 AND c7 = 1")
            && let Ok(rows) = stmt.query_map([], |row| row.get::<_, String>(0))
        {
            for id in rows.flatten() {
                archived_ids.insert(id);
            }
        }
        self.archived_ids = archived_ids;

        // Detect removed/killed/archived IDs from known_ids.
        let mut active_ids = HashSet::new();
        if let Ok(mut id_stmt) = conn.prepare(
            "SELECT conversation_id FROM conversation_summaries
             WHERE parent_conversation_id = ''
               AND agent_name = ''
               AND nesting_depth = 0
               AND killed = 0
               AND source != 'CORTEX_TRAJECTORY_SOURCE_CLI'",
        ) && let Ok(id_rows) = id_stmt.query_map([], |row| row.get::<_, String>(0))
        {
            for id in id_rows.flatten() {
                if !self.archived_ids.contains(&id) {
                    active_ids.insert(id);
                }
            }
        }
        let removed_ids: Vec<String> = known_ids
            .iter()
            .filter(|id| !active_ids.contains(*id))
            .cloned()
            .collect();
        self.row_cache.retain(|k, _| active_ids.contains(k));

        // Fetch ONLY rows updated at/after watermark (plus any currently running rows).
        let mut stmt = conn
            .prepare(
                "SELECT conversation_id, title, preview, status, workspace_uris, last_modified_time
                 FROM conversation_summaries
                 WHERE parent_conversation_id = ''
                   AND agent_name = ''
                   AND nesting_depth = 0
                   AND killed = 0
                   AND source != 'CORTEX_TRAJECTORY_SOURCE_CLI'
                   AND (last_modified_time >= ?1 OR status = 'CASCADE_RUN_STATUS_RUNNING')
                 ORDER BY last_modified_time DESC",
            )
            .map_err(|e| ProviderDiagnostic {
                source: "local:antigravity".to_string(),
                code: DiagnosticCode::Error,
                message: e.to_string(),
            })?;
        let rows: Vec<CachedAntigravityRow> = stmt
            .query_map(params![&max_ts], map_antigravity_row)
            .map_err(|e| ProviderDiagnostic {
                source: "local:antigravity".to_string(),
                code: DiagnosticCode::Error,
                message: e.to_string(),
            })?
            .flatten()
            .collect();

        let rows_read = rows.len();
        let now = opts.now_ms.unwrap_or_else(now_ms);
        let cutoff_ms = now - opts.max_age_ms.unwrap_or(DEFAULT_MAX_AGE_MS);
        let mut new_max = max_ts;
        let mut upserted = Vec::new();
        for row in rows {
            if row.last_modified_time > new_max {
                new_max = row.last_modified_time.clone();
            }
            if let Some(summary) = self.build_summary(&row, cutoff_ms) {
                upserted.push(summary);
            }
            self.row_cache.insert(row.conversation_id.clone(), row);
        }

        self.watermark = Some(SqliteWatermark::from_probe(
            &probe,
            data_version,
            Some(new_max),
        ));
        Ok(SqliteScanDelta::Incremental {
            upserted,
            removed_ids,
            rows_read,
        })
    }

    pub fn read_transcript(
        &mut self,
        native_id: &str,
        opts: &ReadTranscriptOptions,
    ) -> TranscriptResult<LocalTranscriptPage> {
        let Some(authorized) = self.transcript_path(native_id) else {
            return TranscriptResult::NotFound;
        };
        let is_running = self.lookup_running_state(native_id);
        self.store
            .read_page(&authorized, "antigravity", native_id, is_running, opts)
    }

    pub fn read_transcript_delta(
        &self,
        native_id: &str,
        prev_cursor: Option<&JsonlCursor>,
    ) -> Option<JsonlDelta> {
        let authorized = self.transcript_path(native_id)?;
        let is_running = self.lookup_running_state(native_id);
        self.store
            .read_delta(&authorized, prev_cursor, is_running)
            .ok()
    }
}

fn map_antigravity_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<CachedAntigravityRow> {
    Ok(CachedAntigravityRow {
        conversation_id: row.get::<_, Option<String>>(0)?.unwrap_or_default(),
        title: row.get::<_, Option<String>>(1)?.unwrap_or_default(),
        preview: row.get::<_, Option<String>>(2)?.unwrap_or_default(),
        status: row.get::<_, Option<String>>(3)?.unwrap_or_default(),
        workspace_uris: row.get::<_, Option<String>>(4)?.unwrap_or_default(),
        last_modified_time: row.get::<_, Option<String>>(5)?.unwrap_or_default(),
    })
}

#[cfg(test)]
pub fn parse_antigravity_transcript_jsonl(text: &str, is_running: bool) -> Vec<TranscriptTurn> {
    let parser = AntigravityParser;
    let mut state = parser.create_state();
    let mut offset = 0u64;
    for raw_line in text.split('\n') {
        let trimmed = raw_line.trim();
        if !trimmed.is_empty() {
            parser.feed_line(&mut state, trimmed, offset);
        }
        offset += raw_line.len() as u64 + 1;
    }
    parser
        .snapshot(&state, is_running)
        .into_iter()
        .map(|i| i.turn)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::types::SessionStatus;
    use rusqlite::Connection;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn parses_work_blocks_quotes_images_errors_and_ask_question() {
        let sample = [
            json!({
                "type": "USER_INPUT",
                "created_at": "2026-12-16T20:00:00Z",
                "content": "<USER_REQUEST>\nFix the bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>"
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-16T20:00:05Z",
                "content": "",
                "tool_calls": [
                    { "name": "update_focus", "args": { "focus": "\"Fixing topbar collision\"" } },
                    { "name": "read_file", "args": { "Path": "\"/projects/example/foo.ts\"" } }
                ]
            }),
            json!({
                "type": "PLANNER_RESPONSE",
                "created_at": "2026-12-16T20:00:10Z",
                "content": "Fixed it in **foo.ts**."
            }),
            json!({
                "type": "ERROR_MESSAGE",
                "created_at": "2026-12-16T20:00:15Z",
                "error": "timeout awaiting response headers"
            }),
        ]
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n");

        let turns = parse_antigravity_transcript_jsonl(&sample, false);
        assert_eq!(turns.len(), 4);
        assert_eq!(turns[0].text, "Fix the bug");
        assert_eq!(turns[1].role, TranscriptTurnRole::Work);
        assert_eq!(
            turns[1].work.as_ref().unwrap().headline,
            "Fixing topbar collision"
        );
        assert_eq!(turns[1].work.as_ref().unwrap().steps.len(), 2);
        assert_eq!(turns[2].text, "Fixed it in **foo.ts**.");
        assert_eq!(turns[3].status, Some(TurnStatus::Failed));

        let (img_text, _) = parse_antigravity_user_input(
            "<USER_REQUEST></USER_REQUEST><ADDITIONAL_METADATA>The user has uploaded 2 image(s):</ADDITIONAL_METADATA>",
        );
        assert_eq!(img_text, "*[Uploaded 2 images]*");

        let (_, segments) = parse_antigravity_user_input(
            "<USER_REQUEST>\nyeah that's fine. @[Quote] Why is describe a function?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n@[Quote] is a [Text Block]:\ndescribe: () => string\n</ADDITIONAL_METADATA>",
        );
        let segs = segments.unwrap();
        assert_eq!(segs.len(), 2);
        assert_eq!(segs[0].text, "yeah that's fine.");
        assert_eq!(segs[1].quote.as_deref(), Some("describe: () => string"));
        assert_eq!(segs[1].text, "Why is describe a function?");
    }

    #[test]
    fn antigravity_endings_distinguish_turn_completion_from_tool_steps() {
        let at = "2026-12-16T20:00:00.000Z";
        let idle = |event: Value| antigravity_ending("CASCADE_RUN_STATUS_IDLE", at, &event);
        let completed = json!({"type":"PLANNER_RESPONSE", "status":"DONE", "content":"Retry?"});
        assert_eq!(
            idle(completed.clone()).last_turn_outcome,
            TurnOutcome::Completed
        );
        let running = antigravity_ending("CASCADE_RUN_STATUS_RUNNING", at, &completed);
        assert_eq!(running.status(), SessionStatus::Running);
        assert_eq!(running.last_turn_outcome, TurnOutcome::Unknown);
        for event in [
            Value::Null,
            json!({"type":"PLANNER_RESPONSE", "content":"Finished"}),
            json!({"type":"PLANNER_RESPONSE", "status":"DONE", "tool_calls":[{"name":"read_file"}]}),
            json!({"type":"GENERIC", "status":"DONE"}),
        ] {
            assert_eq!(idle(event).last_turn_outcome, TurnOutcome::Unknown);
        }
        let failed =
            idle(json!({"type":"ERROR_MESSAGE", "status":"DONE", "error":"Request failed"}));
        assert_eq!(failed.status(), SessionStatus::Failed);
        assert_eq!(failed.blocker.unwrap().summary, "Request failed");
        let aborted = idle(json!({"type":"PLANNER_RESPONSE", "status":"CANCELED"}));
        assert_eq!(aborted.last_turn_outcome, TurnOutcome::Aborted);
    }

    #[test]
    fn discovers_antigravity_sessions_with_sqlite_watermark_and_pending_question() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("conversation_summaries.db");
        let brain_dir = dir.path().join("brain");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT,
                preview TEXT,
                status TEXT,
                workspace_uris TEXT,
                last_modified_time TEXT,
                parent_conversation_id TEXT,
                agent_name TEXT,
                nesting_depth INTEGER,
                killed INTEGER,
                source TEXT
            );
            CREATE TABLE conversations_fts_content (c0 TEXT, c1 INTEGER, c7 INTEGER);",
        )
        .unwrap();
        let now_iso = epoch_ms_to_iso(now_ms());
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, ?2, '', 'CASCADE_RUN_STATUS_RUNNING', '[\"file:///tmp/demo-app\"]', ?3, '', '', 0, 0, 'IDE')",
            params!["conv-1", "Implement Rust engine", now_iso],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('conv-arch', 'Archived', '', 'CASCADE_RUN_STATUS_IDLE', '[]', ?1, '', '', 0, 0, 'IDE')",
            params![now_iso],
        )
        .unwrap();
        conn.execute("INSERT INTO conversations_fts_content VALUES ('conv-arch', -1, 1)", [])
            .unwrap();
        drop(conn);

        let logs_dir = brain_dir
            .join("conv-1")
            .join(".system_generated")
            .join("logs");
        fs::create_dir_all(&logs_dir).unwrap();
        fs::write(
            logs_dir.join("transcript.jsonl"),
            format!(
                "{}\n{}\n",
                json!({
                    "type": "USER_INPUT",
                    "created_at": now_iso,
                    "content": "<USER_REQUEST>Build sessions</USER_REQUEST>"
                }),
                json!({
                    "type": "PLANNER_RESPONSE",
                    "created_at": now_iso,
                    "content": "",
                    "tool_calls": [{
                        "name": "ask_question",
                        "args": { "questions": "[{\"question\":\"Ship?\",\"options\":[\"Yes\",\"No\"],\"is_multi_select\":true}]" }
                    }]
                })
            ),
        )
        .unwrap();

        let mut provider = AntigravityProvider::new(Some(db_path), Some(brain_dir));
        let listed = provider.list_sessions(&ListSessionsOptions::default()).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].native_id, "conv-1");
        assert_eq!(listed[0].status, SessionStatus::AwaitingInput);
        let ending = listed[0].ending.as_ref().unwrap();
        assert_eq!(ending.evidence.source, EndingSource::AntigravityDb);
        assert_eq!(ending.last_turn_outcome, TurnOutcome::Unknown);
        let prompt = ending.pending_prompt.as_ref().unwrap();
        assert_eq!(prompt.title, "Ship?");
        assert_eq!(prompt.options.as_ref().unwrap(), &["Yes", "No"]);
        assert_eq!(prompt.multi_select, Some(true));
        assert_eq!(prompt.raised_at, now_iso);
        assert!(provider.watermark().is_some());

        let page = provider.read_transcript("conv-1", &ReadTranscriptOptions::default());
        let TranscriptResult::Ok { page } = page else {
            panic!("expected ok");
        };
        assert_eq!(page.turns.len(), 2);
        assert_eq!(page.turns[1].role, TranscriptTurnRole::Question);
        assert!(page.turns[1].question.as_ref().unwrap().pending);

        let transcript = logs_dir.join("transcript.jsonl");
        let mut answered = fs::read_to_string(&transcript).unwrap();
        answered.push_str(r#"{"type":"GENERIC","status":"DONE"}"#);
        fs::write(&transcript, answered).unwrap();
        let listed = provider
            .list_sessions(&ListSessionsOptions::default())
            .unwrap();
        assert_eq!(listed[0].status, SessionStatus::Running);
        assert!(listed[0].ending.as_ref().unwrap().pending_prompt.is_none());

        // A10: archived conversations cannot be read even when transcript.jsonl exists
        let arch_logs = provider
            .brain_dir
            .join("conv-arch")
            .join(".system_generated")
            .join("logs");
        fs::create_dir_all(&arch_logs).unwrap();
        fs::write(
            arch_logs.join("transcript.jsonl"),
            json!({
                "type": "USER_INPUT",
                "created_at": now_iso,
                "content": "<USER_REQUEST>Secret archived chat</USER_REQUEST>"
            })
            .to_string()
                + "\n",
        )
        .unwrap();
        assert_eq!(
            provider.read_transcript("conv-arch", &ReadTranscriptOptions::default()),
            TranscriptResult::NotFound
        );
    }

    #[test]
    fn resolves_multi_root_projects_across_antigravity_workspace_uris() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("conversation_summaries.db");
        let brain_dir = dir.path().join("brain");
        fs::create_dir_all(&brain_dir).unwrap();

        let notes_dir = dir.path().join("notes");
        let repo_a = dir.path().join("alpha");
        let repo_b = dir.path().join("beta");
        fs::create_dir_all(&notes_dir).unwrap();
        fs::create_dir_all(repo_a.join(".git")).unwrap();
        fs::create_dir_all(repo_b.join(".git")).unwrap();
        fs::write(
            repo_a.join(".git").join("config"),
            "[remote \"origin\"]\n\turl = git@github.com:org/alpha.git\n",
        )
        .unwrap();
        fs::write(
            repo_b.join(".git").join("config"),
            "[remote \"origin\"]\n\turl = git@github.com:org/beta.git\n",
        )
        .unwrap();

        let uris_json = json!([
            url::Url::from_file_path(&notes_dir).unwrap().as_str(),
            url::Url::from_file_path(&repo_a).unwrap().as_str(),
            url::Url::from_file_path(&repo_b).unwrap().as_str(),
        ])
        .to_string();

        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT,
                preview TEXT,
                status TEXT,
                workspace_uris TEXT,
                last_modified_time TEXT,
                parent_conversation_id TEXT,
                agent_name TEXT,
                nesting_depth INTEGER,
                killed INTEGER,
                source TEXT
            );",
        )
        .unwrap();
        let now_iso = epoch_ms_to_iso(now_ms());
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('conv-multi', 'Multi-root AG', '', 'CASCADE_RUN_STATUS_COMPLETED', ?1, ?2, '', '', 0, 0, 'IDE')",
            params![uris_json, now_iso],
        )
        .unwrap();
        drop(conn);

        let mut provider = AntigravityProvider::new(Some(db_path), Some(brain_dir));
        let listed = provider.list_sessions(&ListSessionsOptions::default()).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].project.as_deref(), Some("org/alpha"));
        assert_eq!(
            listed[0].projects.as_deref(),
            Some(&["org/alpha".to_string(), "org/beta".to_string()][..])
        );
        assert_eq!(
            listed[0].local.as_ref().and_then(|l| l.workspace_file.as_deref()),
            None
        );
    }
}
