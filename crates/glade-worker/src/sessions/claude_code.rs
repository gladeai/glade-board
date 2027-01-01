use super::{
    jsonl::{
        IncrementalJsonlStore, IncrementalParser, IndexedTurn, JsonlCursor, JsonlDelta,
        file_identity, read_byte_range, top_level_json_string_field,
    },
    paths::{
        default_copilot_runs_dir, is_inside_root, is_noise_cwd,
        load_delegated_ids_from_manifests_and_tombstones, path_basename,
        resolve_projects_for_workspace_paths,
    },
    scrub::{scrub_and_truncate_chars, scrub_and_truncate_with_ellipsis, scrub_text},
    types::{
        DEFAULT_LIST_LIMIT, DEFAULT_MAX_AGE_MS, EndingSource, ListSessionsOptions,
        LocalSessionMetadata, LocalSessionSummary, LocalTranscriptPage, PendingPromptProjection,
        PromptKind, ProviderDiagnostic, QuestionBlockMeta, QuestionPromptItem,
        ReadTranscriptOptions, SessionActivity, SessionCapabilities, SessionEndingProjection,
        SessionStatus, TranscriptResult, TranscriptTurn, TranscriptTurnRole, TurnOutcome,
        TurnStatus, WorkBlockMeta, WorkStepKind, WorkStepSummary, epoch_ms_to_iso, is_safe_id,
        normalize_whitespace, now_ms, system_time_to_ms, truncate_chars,
    },
};
use crate::service::user_home_dir;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    env, fs,
    path::{Path, PathBuf},
};

const HEAD_WINDOW_BYTES: u64 = 131_072;
const TAIL_WINDOW_BYTES: u64 = 65_536;
const RUNNING_FRESHNESS_MS: i64 = 5 * 60_000;
const DELEGATED_RUNS_SCAN_TTL_MS: i64 = 60_000;
const COMPACTION_PREFIX: &str = "This session is being continued from a previous conversation";

fn might_be_relevant_claude_line(line: &str, include_last_prompt: bool) -> bool {
    might_be_relevant_claude_bytes(line.as_bytes(), include_last_prompt)
}

pub(crate) fn might_be_relevant_claude_bytes(raw: &[u8], include_last_prompt: bool) -> bool {
    let trimmed = raw.trim_ascii_start();
    if trimmed.first().copied() != Some(b'{') {
        return false;
    }
    match top_level_json_string_field(trimmed, b"type") {
        Some(b"user" | b"assistant" | b"system") => true,
        Some(b"last-prompt") => include_last_prompt,
        Some(_) => false,
        // If `"type"` isn't a plain unescaped top-level string, fall back to full parse.
        None => true,
    }
}

fn find_tag_ci_from(
    lower: &str,
    from: usize,
    open_lower: &str,
    close_lower: &str,
) -> Option<(usize, usize, usize, usize)> {
    let rel_start = lower[from..].find(open_lower)?;
    let start = from + rel_start;
    let c_start = start + open_lower.len();
    let rel_end = lower[c_start..].find(close_lower)?;
    let c_end = c_start + rel_end;
    let end = c_end + close_lower.len();
    Some((start, c_start, c_end, end))
}

fn strip_tag_ci(input: &str, open: &str, close: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let open_lower = open.to_ascii_lowercase();
    let close_lower = close.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    while let Some((start, _, _, end)) = find_tag_ci_from(&lower, cursor, &open_lower, &close_lower)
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

fn unwrap_tag_ci(input: &str, open: &str, close: &str, prefix: &str) -> String {
    let lower = input.to_ascii_lowercase();
    let open_lower = open.to_ascii_lowercase();
    let close_lower = close.to_ascii_lowercase();
    let mut out = String::with_capacity(input.len());
    let mut cursor = 0usize;
    while let Some((start, cs, ce, end)) =
        find_tag_ci_from(&lower, cursor, &open_lower, &close_lower)
    {
        let inner = input[cs..ce].trim();
        if inner.contains('<') {
            break;
        }
        out.push_str(&input[cursor..start]);
        if !prefix.is_empty() {
            out.push_str(prefix);
        }
        out.push_str(inner);
        cursor = end;
    }
    if cursor == 0 {
        return input.to_string();
    }
    out.push_str(&input[cursor..]);
    out
}

fn clean_claude_user_text(raw: &str) -> String {
    let mut text = strip_tag_ci(raw, "<system-reminder>", "</system-reminder>");
    text = strip_tag_ci(&text, "<local-command-caveat>", "</local-command-caveat>");
    text = strip_tag_ci(&text, "<local-command-stdout>", "</local-command-stdout>");
    text = unwrap_tag_ci(&text, "<command-name>", "</command-name>", "");
    text = strip_tag_ci(&text, "<command-message>", "</command-message>");
    text = unwrap_tag_ci(&text, "<command-args>", "</command-args>", " ");
    let trimmed = text.trim();
    if trimmed.starts_with(COMPACTION_PREFIX) {
        return String::new();
    }
    trimmed.to_string()
}

fn extract_user_text_from_message(message: &serde_json::Map<String, Value>) -> String {
    let Some(content) = message.get("content") else {
        return String::new();
    };
    if let Some(s) = content.as_str() {
        return clean_claude_user_text(s);
    }
    let Some(arr) = content.as_array() else {
        return String::new();
    };
    let mut parts = Vec::new();
    for item in arr {
        let Some(rec) = item.as_object() else {
            continue;
        };
        if rec.get("type").and_then(Value::as_str) == Some("text")
            && let Some(t) = rec.get("text").and_then(Value::as_str)
        {
            let cleaned = clean_claude_user_text(t);
            if !cleaned.is_empty() {
                parts.push(cleaned);
            }
        }
    }
    parts.join("\n\n").trim().to_string()
}

fn extract_tool_result_text(content: Option<&Value>) -> String {
    let Some(val) = content else {
        return String::new();
    };
    if let Some(s) = val.as_str() {
        return s.trim().to_string();
    }
    let Some(arr) = val.as_array() else {
        return String::new();
    };
    let mut parts = Vec::new();
    for item in arr {
        if item.get("type").and_then(Value::as_str) == Some("text")
            && let Some(t) = item.get("text").and_then(Value::as_str)
        {
            let trimmed = t.trim();
            if !trimmed.is_empty() {
                parts.push(trimmed);
            }
        }
    }
    parts.join("\n").trim().to_string()
}

fn parse_claude_ask_user_question_items(
    input: &serde_json::Map<String, Value>,
) -> Option<Vec<QuestionPromptItem>> {
    let raw_questions = input.get("questions")?.as_array()?;
    let mut items = Vec::new();
    for q in raw_questions {
        let Some(rec) = q.as_object() else {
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
        let mut options = Vec::new();
        if let Some(raw_opts) = rec.get("options").and_then(Value::as_array) {
            for opt in raw_opts {
                if let Some(s) = opt.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    options.push(s.to_string());
                } else if let Some(label) = opt
                    .get("label")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    options.push(label.to_string());
                }
            }
        }
        let multi_select = rec
            .get("multiSelect")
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

fn attach_claude_question_answers(
    items: &[QuestionPromptItem],
    answer_text: &str,
) -> Vec<QuestionPromptItem> {
    let trimmed = answer_text.trim();
    if trimmed.is_empty() {
        return items.to_vec();
    }

    if let Ok(Value::Object(rec)) = serde_json::from_str::<Value>(trimmed) {
        let map_obj = rec
            .get("answers")
            .and_then(Value::as_object)
            .unwrap_or(&rec);
        let mapped: Vec<QuestionPromptItem> = items
            .iter()
            .map(|item| {
                let ans = map_obj
                    .get(&item.question)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                let mut cloned = item.clone();
                if ans.is_some() {
                    cloned.answer = ans;
                }
                cloned
            })
            .collect();
        if mapped.iter().any(|m| m.answer.is_some()) {
            return mapped;
        }
    }

    // Parse `"<question>"="<answer>"` pairs.
    let mut by_question = HashMap::new();
    let bytes = trimmed.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            if let Some(q_end) = trimmed[i + 1..].find('"') {
                let q = &trimmed[i + 1..i + 1 + q_end];
                let after_q = &trimmed[i + 2 + q_end..];
                let after_ws = after_q.trim_start();
                if let Some(after_eq) = after_ws.strip_prefix('=') {
                    let after_eq_ws = after_eq.trim_start();
                    if let Some(after_open) = after_eq_ws.strip_prefix('"')
                        && let Some(a_end) = after_open.find('"')
                    {
                        let a = &after_open[..a_end];
                        if !q.is_empty() && !a.is_empty() {
                            by_question.insert(q.to_string(), a.to_string());
                        }
                        let consumed = (trimmed.len() - after_open.len()) + a_end + 1;
                        i = consumed;
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    if !by_question.is_empty() {
        return items
            .iter()
            .map(|item| {
                let mut cloned = item.clone();
                if let Some(ans) = by_question.get(&item.question) {
                    cloned.answer = Some(ans.clone());
                }
                cloned
            })
            .collect();
    }

    if items.len() == 1 {
        let mut single = items[0].clone();
        single.answer = Some(trimmed.to_string());
        return vec![single];
    }

    items.to_vec()
}

fn summarize_claude_tool_use(
    block: &serde_json::Map<String, Value>,
    byte_offset: u64,
    idx: usize,
    at: &str,
) -> WorkStepSummary {
    let name = block
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("tool");
    let input = block.get("input").and_then(Value::as_object);
    let id = block
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("cc-tool-{byte_offset}-{idx}"));

    match name {
        "Bash" => {
            let desc = input
                .and_then(|m| m.get("description"))
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let cmd = input
                .and_then(|m| m.get("command"))
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let scrubbed_cmd = scrub_text(cmd);
            let label = if !desc.is_empty() {
                scrub_text(desc)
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
            WorkStepSummary {
                id,
                kind: WorkStepKind::Command,
                label,
                detail: (!scrubbed_cmd.is_empty()).then(|| truncate_chars(&scrubbed_cmd, 140)),
                at: at.to_string(),
            }
        }
        "Edit" | "MultiEdit" | "Write" | "NotebookEdit" => {
            let path_str = input
                .and_then(|m| m.get("file_path").or_else(|| m.get("notebook_path")))
                .and_then(Value::as_str)
                .unwrap_or("");
            let verb = if name == "Write" { "Wrote" } else { "Edited" };
            let short = if path_str.is_empty() {
                "file".to_string()
            } else {
                path_basename(path_str)
            };
            WorkStepSummary {
                id,
                kind: WorkStepKind::Edit,
                label: format!("{verb} {short}"),
                detail: (!path_str.is_empty()).then(|| path_str.to_string()),
                at: at.to_string(),
            }
        }
        "Read" => {
            let path_str = input
                .and_then(|m| m.get("file_path"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let short = if path_str.is_empty() {
                "file".to_string()
            } else {
                path_basename(path_str)
            };
            WorkStepSummary {
                id,
                kind: WorkStepKind::Read,
                label: format!("Read {short}"),
                detail: (!path_str.is_empty()).then(|| path_str.to_string()),
                at: at.to_string(),
            }
        }
        "Grep" | "Glob" => {
            let pattern = input
                .and_then(|m| m.get("pattern"))
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let scrubbed_pattern = scrub_text(pattern);
            let label = if !scrubbed_pattern.is_empty() {
                let clipped = truncate_chars(&scrubbed_pattern, 64);
                if scrubbed_pattern.chars().count() > 64 {
                    format!("Searched {clipped}…")
                } else {
                    format!("Searched {clipped}")
                }
            } else {
                format!("Ran {name}")
            };
            WorkStepSummary {
                id,
                kind: WorkStepKind::Read,
                label,
                detail: (!scrubbed_pattern.is_empty())
                    .then(|| truncate_chars(&scrubbed_pattern, 140)),
                at: at.to_string(),
            }
        }
        "Agent" | "Task" => {
            let desc = input
                .and_then(|m| m.get("description").or_else(|| m.get("subagent_type")))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("subagent");
            WorkStepSummary {
                id,
                kind: WorkStepKind::Subagent,
                label: format!("Delegated to {desc}"),
                detail: None,
                at: at.to_string(),
            }
        }
        other => {
            let clean_name = other
                .strip_prefix("mcp__")
                .unwrap_or(other)
                .replace("__", ": ");
            WorkStepSummary {
                id,
                kind: WorkStepKind::Tool,
                label: format!("Called {clean_name}"),
                detail: None,
                at: at.to_string(),
            }
        }
    }
}

struct PendingClaudeWork {
    byte_offset: u64,
    id: String,
    started_at: String,
    last_at: String,
    steps: Vec<WorkStepSummary>,
    active_tool_ids: HashSet<String>,
}

pub struct ClaudeParserState {
    turns: Vec<IndexedTurn>,
    pending: Option<PendingClaudeWork>,
    open_questions: HashMap<String, usize>,
}

fn build_claude_work_headline(steps: &[WorkStepSummary]) -> String {
    let mut edits = 0usize;
    let mut cmds = 0usize;
    let mut reads = 0usize;
    let mut subagents = 0usize;
    for s in steps {
        match s.kind {
            WorkStepKind::Edit => edits += 1,
            WorkStepKind::Command => cmds += 1,
            WorkStepKind::Read => reads += 1,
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
        parts.push(format!("read {reads} item{}", if reads == 1 { "" } else { "s" }));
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
    let n = steps.len();
    format!("Ran {n} tool step{}", if n == 1 { "" } else { "s" })
}

fn materialize_claude_work(
    pending: &PendingClaudeWork,
    final_status: TurnStatus,
    ended_at: Option<&str>,
) -> IndexedTurn {
    let n = pending.steps.len();
    let headline = build_claude_work_headline(&pending.steps);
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
            author: "Claude Code".to_string(),
            at: pending.started_at.clone(),
            text: headline.clone(),
            status: Some(final_status),
            work: Some(WorkBlockMeta {
                headline,
                started_at: pending.started_at.clone(),
                ended_at: end,
                step_count: n,
                steps: tail_steps,
                checklist: None,
            }),
            question: None,
            segments: None,
            meta: None,
        },
    }
}

fn flush_claude_work(
    state: &mut ClaudeParserState,
    final_status: TurnStatus,
    ended_at: Option<&str>,
) {
    if let Some(pending) = state.pending.take()
        && !pending.steps.is_empty()
    {
        state
            .turns
            .push(materialize_claude_work(&pending, final_status, ended_at));
    }
}

fn resolve_open_question(
    state: &mut ClaudeParserState,
    tool_use_id: &str,
    answer_text: Option<&str>,
) {
    let Some(idx) = state.open_questions.remove(tool_use_id) else {
        return;
    };
    let Some(prev) = state.turns.get_mut(idx) else {
        return;
    };
    let Some(q) = prev.turn.question.as_mut() else {
        return;
    };
    if let Some(ans) = answer_text {
        q.items = attach_claude_question_answers(&q.items, ans);
    }
    q.pending = false;
    prev.turn.status = Some(TurnStatus::Completed);
}

fn close_all_open_questions(state: &mut ClaudeParserState) {
    let ids: Vec<String> = state.open_questions.keys().cloned().collect();
    for id in ids {
        resolve_open_question(state, &id, None);
    }
}

pub struct ClaudeCodeParser;

impl IncrementalParser for ClaudeCodeParser {
    type State = ClaudeParserState;

    fn create_state(&self) -> Self::State {
        ClaudeParserState {
            turns: Vec::new(),
            pending: None,
            open_questions: HashMap::new(),
        }
    }

    fn should_parse_line(&self, raw: &[u8]) -> bool {
        might_be_relevant_claude_bytes(raw, false)
    }

    fn feed_line(&self, state: &mut Self::State, line: &str, byte_offset: u64) {
        if !might_be_relevant_claude_line(line, false) {
            return;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            return;
        };
        if entry.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            return;
        }

        let ty = entry.get("type").and_then(Value::as_str).unwrap_or("");
        let at = entry
            .get("timestamp")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| epoch_ms_to_iso(0));
        let entry_id = entry
            .get("uuid")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("cc-b-{byte_offset}"));

        match ty {
            "user" => {
                if entry.get("isMeta").and_then(Value::as_bool) == Some(true) {
                    return;
                }
                let Some(message) = entry.get("message").and_then(Value::as_object) else {
                    return;
                };

                if let Some(arr) = message.get("content").and_then(Value::as_array) {
                    for item in arr {
                        let Some(rec) = item.as_object() else {
                            continue;
                        };
                        if rec.get("type").and_then(Value::as_str) != Some("tool_result") {
                            continue;
                        }
                        if let Some(tool_use_id) = rec.get("tool_use_id").and_then(Value::as_str)
                            && !tool_use_id.is_empty()
                        {
                            if state.open_questions.contains_key(tool_use_id) {
                                let ans = extract_tool_result_text(rec.get("content"));
                                resolve_open_question(state, tool_use_id, Some(&ans));
                            }
                            if let Some(pending) = state.pending.as_mut() {
                                pending.active_tool_ids.remove(tool_use_id);
                                pending.last_at = at.clone();
                            }
                        }
                    }
                }

                let text = extract_user_text_from_message(message);
                if text.is_empty() {
                    return;
                }
                close_all_open_questions(state);
                flush_claude_work(state, TurnStatus::Completed, Some(&at));
                state.turns.push(IndexedTurn {
                    byte_offset,
                    turn: TranscriptTurn {
                        id: entry_id,
                        role: TranscriptTurnRole::User,
                        author: "You".to_string(),
                        at,
                        text,
                        status: None,
                        work: None,
                        question: None,
                        segments: None,
                        meta: None,
                    },
                });
            }
            "assistant" => {
                let Some(message) = entry.get("message").and_then(Value::as_object) else {
                    return;
                };
                let mut text_chunks: Vec<String> = Vec::new();
                let mut tool_blocks: Vec<&serde_json::Map<String, Value>> = Vec::new();
                let mut ask_blocks: Vec<(String, Vec<QuestionPromptItem>)> = Vec::new();

                if let Some(raw_content) = message.get("content") {
                    if let Some(s) = raw_content.as_str() {
                        let trimmed = s.trim();
                        if !trimmed.is_empty() {
                            text_chunks.push(trimmed.to_string());
                        }
                    } else if let Some(arr) = raw_content.as_array() {
                        for item in arr {
                            let Some(rec) = item.as_object() else {
                                continue;
                            };
                            match rec.get("type").and_then(Value::as_str) {
                                Some("text") => {
                                    if let Some(t) = rec.get("text").and_then(Value::as_str) {
                                        let trimmed = t.trim();
                                        if !trimmed.is_empty() {
                                            text_chunks.push(trimmed.to_string());
                                        }
                                    }
                                }
                                Some("tool_use") => {
                                    if rec.get("name").and_then(Value::as_str)
                                        == Some("AskUserQuestion")
                                    {
                                        if let Some(input) =
                                            rec.get("input").and_then(Value::as_object)
                                            && let Some(items) =
                                                parse_claude_ask_user_question_items(input)
                                        {
                                            let tool_id = rec
                                                .get("id")
                                                .and_then(Value::as_str)
                                                .filter(|s| !s.is_empty())
                                                .map(str::to_string)
                                                .unwrap_or_else(|| format!("cc-ask-{byte_offset}"));
                                            ask_blocks.push((tool_id, items));
                                        }
                                    } else {
                                        tool_blocks.push(rec);
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                }

                let body = text_chunks.join("\n\n").trim().to_string();
                if entry.get("isApiErrorMessage").and_then(Value::as_bool) == Some(true) {
                    flush_claude_work(state, TurnStatus::Completed, Some(&at));
                    let err_text = if !body.is_empty() {
                        body
                    } else {
                        entry
                            .get("error")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("Claude Code API error")
                            .to_string()
                    };
                    state.turns.push(IndexedTurn {
                        byte_offset,
                        turn: TranscriptTurn {
                            id: format!("cc-err-{entry_id}"),
                            role: TranscriptTurnRole::System,
                            author: "Claude Code".to_string(),
                            at,
                            text: err_text,
                            status: Some(TurnStatus::Failed),
                            work: None,
                            question: None,
                            segments: None,
                            meta: None,
                        },
                    });
                    return;
                }

                if !body.is_empty() {
                    flush_claude_work(state, TurnStatus::Completed, Some(&at));
                    state.turns.push(IndexedTurn {
                        byte_offset,
                        turn: TranscriptTurn {
                            id: entry_id,
                            role: TranscriptTurnRole::Assistant,
                            author: "Claude Code".to_string(),
                            at: at.clone(),
                            text: body,
                            status: None,
                            work: None,
                            question: None,
                            segments: None,
                            meta: None,
                        },
                    });
                }

                if !tool_blocks.is_empty() {
                    let pending = state.pending.get_or_insert_with(|| PendingClaudeWork {
                        byte_offset,
                        id: format!("cc-work-{byte_offset}"),
                        started_at: at.clone(),
                        last_at: at.clone(),
                        steps: Vec::new(),
                        active_tool_ids: HashSet::new(),
                    });
                    pending.last_at = at.clone();
                    for (idx, blk) in tool_blocks.iter().enumerate() {
                        let step = summarize_claude_tool_use(blk, byte_offset, idx, &at);
                        pending.steps.push(step);
                        if let Some(id) = blk
                            .get("id")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                        {
                            pending.active_tool_ids.insert(id.to_string());
                        }
                    }
                }

                for (ask_id, items) in ask_blocks {
                    flush_claude_work(state, TurnStatus::Completed, Some(&at));
                    let summary_text = items
                        .iter()
                        .map(|q| q.question.as_str())
                        .collect::<Vec<_>>()
                        .join("\n");
                    let turn_idx = state.turns.len();
                    state.turns.push(IndexedTurn {
                        byte_offset,
                        turn: TranscriptTurn {
                            id: format!("cc-q-{ask_id}"),
                            role: TranscriptTurnRole::Question,
                            author: "Claude Code".to_string(),
                            at: at.clone(),
                            text: summary_text,
                            status: Some(TurnStatus::Running),
                            work: None,
                            question: Some(QuestionBlockMeta {
                                pending: true,
                                items,
                            }),
                            segments: None,
                            meta: None,
                        },
                    });
                    state.open_questions.insert(ask_id, turn_idx);
                }
            }
            "system" => {
                let subtype = entry.get("subtype").and_then(Value::as_str).unwrap_or("");
                if subtype == "api_error" {
                    flush_claude_work(state, TurnStatus::Completed, Some(&at));
                    let err_msg = entry
                        .get("error")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or("Claude Code API error")
                        .to_string();
                    state.turns.push(IndexedTurn {
                        byte_offset,
                        turn: TranscriptTurn {
                            id: format!("cc-sys-err-{byte_offset}"),
                            role: TranscriptTurnRole::System,
                            author: "Claude Code".to_string(),
                            at,
                            text: err_msg,
                            status: Some(TurnStatus::Failed),
                            work: None,
                            question: None,
                            segments: None,
                            meta: None,
                        },
                    });
                } else if subtype == "stop_hook_summary" || subtype == "turn_duration" {
                    flush_claude_work(state, TurnStatus::Completed, Some(&at));
                }
            }
            _ => {}
        }
    }

    fn snapshot(&self, state: &Self::State, is_running: bool) -> Vec<IndexedTurn> {
        let mut out = state.turns.clone();
        if let Some(pending) = &state.pending
            && !pending.steps.is_empty()
        {
            let status = if is_running || !pending.active_tool_ids.is_empty() {
                TurnStatus::Running
            } else {
                TurnStatus::Completed
            };
            out.push(materialize_claude_work(pending, status, None));
        }
        out
    }
}

// `claude -p` records sdk-cli even in default permission mode. Older logs
// without entrypoint metadata should stay visible to interactive callers.
fn claude_non_interactive(entry: &Value) -> Option<bool> {
    match entry.get("entrypoint")?.as_str()? {
        "sdk-cli" | "sdk-ts" | "sdk-py" => Some(true),
        "cli" => Some(false),
        _ => None,
    }
}

struct TailStatusResult {
    non_interactive: Option<bool>,
    ending: SessionEndingProjection,
    model: Option<String>,
    cwd: Option<String>,
    last_prompt: Option<String>,
    has_conversation: bool,
}

fn claude_prompt(block: &Value, at: &str) -> PendingPromptProjection {
    let question = block["input"]
        .as_object()
        .and_then(parse_claude_ask_user_question_items)
        .and_then(|items| items.into_iter().next());
    PendingPromptProjection {
        kind: PromptKind::AskUser,
        tool_call_id: block["id"].as_str().map(str::to_string),
        title: question
            .as_ref()
            .map(|q| q.question.clone())
            .unwrap_or_else(|| "Waiting for input".to_string()),
        multi_select: question.as_ref().and_then(|q| q.multi_select),
        options: question.map(|q| q.options),
        raised_at: at.to_string(),
    }
}

fn claude_api_error(entry: &Value) -> String {
    entry["error"]
        .as_str()
        .or_else(|| entry["error"]["message"].as_str())
        .map(str::to_string)
        .unwrap_or_else(|| extract_tool_result_text(entry["message"].get("content")))
}

fn inspect_claude_code_tail_chunk(
    chunk_text: &str,
    skip_first_line: bool,
    mtime_ms: i64,
    now: i64,
) -> TailStatusResult {
    let mut lines = chunk_text.split('\n');
    if skip_first_line {
        let _ = lines.next();
    }
    let mut pending_questions: Vec<PendingPromptProjection> = Vec::new();
    let mut open_tools: HashSet<String> = HashSet::new();
    let mut in_turn = false;
    let mut outcome = TurnOutcome::Unknown;
    let mut last_error = None;
    let mut turn_id = None;
    let mut recorded_at = epoch_ms_to_iso(mtime_ms);
    let mut model: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut last_prompt: Option<String> = None;
    let mut has_conversation = false;
    let mut non_interactive = None;

    for (i, raw_line) in lines.enumerate() {
        let line = raw_line.trim();
        if line.is_empty() || (line.starts_with('{') && !might_be_relevant_claude_line(line, true))
        {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            // A partial latest record may have superseded any earlier terminal marker.
            outcome = TurnOutcome::Unknown;
            pending_questions.clear();
            open_tools.clear();
            in_turn = false;
            turn_id = None;
            recorded_at = epoch_ms_to_iso(mtime_ms);
            continue;
        };
        if entry.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            continue;
        }
        non_interactive = non_interactive.or_else(|| claude_non_interactive(&entry));
        if let Some(c) = entry
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            cwd = Some(c.to_string());
        }
        let ty = entry.get("type").and_then(Value::as_str).unwrap_or("");
        let timestamp = || {
            entry["timestamp"]
                .as_str()
                .map(str::to_string)
                .unwrap_or_else(|| epoch_ms_to_iso(mtime_ms))
        };

        match ty {
            "last-prompt" => {
                if let Some(lp) = entry
                    .get("lastPrompt")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    last_prompt = Some(lp.to_string());
                }
            }
            "user" => {
                if entry.get("isMeta").and_then(Value::as_bool) == Some(true) {
                    continue;
                }
                has_conversation = true;
                let message = entry.get("message").and_then(Value::as_object);
                let mut had_tool_result = false;
                if let Some(arr) = message
                    .and_then(|m| m.get("content"))
                    .and_then(Value::as_array)
                {
                    for item in arr {
                        if item.get("type").and_then(Value::as_str) == Some("tool_result")
                            && let Some(id) = item.get("tool_use_id").and_then(Value::as_str)
                        {
                            had_tool_result = true;
                            pending_questions.retain(|q| q.tool_call_id.as_deref() != Some(id));
                            open_tools.remove(id);
                        }
                    }
                }
                let user_input = message
                    .is_some_and(|msg| !extract_user_text_from_message(msg).is_empty())
                    || entry["message"]["content"]
                        .as_array()
                        .is_some_and(|blocks| {
                            blocks
                                .iter()
                                .any(|b| b["type"] == "image" || b["type"] == "document")
                        });
                if user_input {
                    pending_questions.clear();
                    open_tools.clear();
                    turn_id = entry["turnId"]
                        .as_str()
                        .or_else(|| entry["promptId"].as_str())
                        .map(str::to_string);
                }
                if user_input || had_tool_result {
                    recorded_at = timestamp();
                    in_turn = true;
                    outcome = TurnOutcome::Unknown;
                    last_error = None;
                }
            }
            "assistant" => {
                has_conversation = true;
                let message = entry.get("message").and_then(Value::as_object);
                if let Some(msg_model) = message
                    .and_then(|m| m.get("model"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && *s != "<synthetic>")
                {
                    model = Some(msg_model.to_string());
                }
                recorded_at = timestamp();
                if let Some(id) = entry["turnId"].as_str() {
                    turn_id = Some(id.to_string());
                }
                last_error = None;
                outcome = match entry["message"]["stop_reason"].as_str() {
                    Some("end_turn" | "stop_sequence") => TurnOutcome::Completed,
                    Some("max_tokens" | "model_context_window_exceeded") => TurnOutcome::Truncated,
                    Some("aborted" | "interrupted" | "cancelled" | "canceled") => {
                        TurnOutcome::Aborted
                    }
                    Some("timeout" | "timed_out") => TurnOutcome::TimedOut,
                    Some("error") => TurnOutcome::Failed,
                    _ => TurnOutcome::Unknown,
                };
                if entry["isApiErrorMessage"] == true || outcome == TurnOutcome::Failed {
                    outcome = TurnOutcome::Failed;
                    last_error = Some(claude_api_error(&entry));
                }
                if outcome != TurnOutcome::Unknown {
                    pending_questions.clear();
                    open_tools.clear();
                    in_turn = false;
                    continue;
                }
                let mut has_tool_use = entry["message"]["stop_reason"] == "tool_use";
                let content = &entry["message"]["content"];
                let mut has_text = content.as_str().is_some_and(|s| !s.trim().is_empty());
                if let Some(blocks) = content.as_array() {
                    for block in blocks {
                        if block["type"] == "text" {
                            has_text |=
                                block["text"].as_str().is_some_and(|s| !s.trim().is_empty());
                        } else if block["type"] == "tool_use" {
                            has_tool_use = true;
                            let id = block["id"].as_str();
                            if block["name"] == "AskUserQuestion" {
                                pending_questions.retain(|q| q.tool_call_id.as_deref() != id);
                                pending_questions.push(claude_prompt(block, &recorded_at));
                            } else {
                                open_tools.insert(
                                    id.map(str::to_string)
                                        .unwrap_or_else(|| format!("anon-{i}")),
                                );
                            }
                        }
                    }
                }
                if has_tool_use {
                    in_turn = true;
                } else if has_text {
                    in_turn = false;
                }
            }
            "system" => {
                let subtype = entry.get("subtype").and_then(Value::as_str).unwrap_or("");
                if subtype == "api_error" {
                    recorded_at = timestamp();
                    outcome = TurnOutcome::Failed;
                    last_error = Some(claude_api_error(&entry));
                }
                if matches!(subtype, "stop_hook_summary" | "turn_duration" | "api_error") {
                    // Lifecycle bookkeeping ends activity but does not prove a successful turn.
                    in_turn = false;
                    open_tools.clear();
                    pending_questions.clear();
                }
            }
            _ => {}
        }
    }

    let activity = if outcome != TurnOutcome::Unknown {
        SessionActivity::Ended
    } else if !pending_questions.is_empty()
        || ((in_turn || !open_tools.is_empty()) && now - mtime_ms < RUNNING_FRESHNESS_MS)
    {
        SessionActivity::Running
    } else {
        SessionActivity::Idle
    };
    let mut ending = SessionEndingProjection::new(
        EndingSource::ClaudeJsonl,
        recorded_at,
        turn_id,
        activity,
        outcome,
    );
    if let Some(prompt) = pending_questions.into_iter().next() {
        ending = ending.with_prompt(prompt);
    } else if outcome == TurnOutcome::Failed {
        ending = ending.with_error(
            last_error
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or("Claude Code API error"),
        );
    }

    TailStatusResult {
        non_interactive,
        ending,
        model,
        cwd,
        last_prompt,
        has_conversation,
    }
}

pub fn inspect_claude_code_tail_status(
    jsonl_path: &Path,
    now: i64,
) -> (SessionStatus, Option<String>) {
    let Ok(meta) = fs::metadata(jsonl_path) else {
        return (SessionStatus::Idle, None);
    };
    if !meta.is_file() || meta.len() == 0 {
        return (SessionStatus::Idle, None);
    }
    let size = meta.len();
    let mtime_ms = meta.modified().map(system_time_to_ms).unwrap_or(0);
    let chunk_len = size.min(TAIL_WINDOW_BYTES);
    let Ok(buf) = read_byte_range(jsonl_path, size - chunk_len, chunk_len) else {
        return (SessionStatus::Idle, None);
    };
    let res = inspect_claude_code_tail_chunk(
        &String::from_utf8_lossy(&buf),
        size > chunk_len,
        mtime_ms,
        now,
    );
    (res.ending.status(), res.ending.status_detail())
}

#[derive(Debug, Clone)]
struct CachedClaudeMeta {
    file_identity: String,
    mtime_ms: i64,
    size: u64,
    cwd: Option<String>,
    created_at: Option<String>,
    title: Option<String>,
    summary: Option<String>,
    model: Option<String>,
    is_sidechain_only: bool,
    non_interactive: bool,
    has_conversation: bool,
    ending: SessionEndingProjection,
}

fn read_claude_session_meta(
    file_path: &Path,
    ident: String,
    mtime_ms: i64,
    size: u64,
    now: i64,
) -> Result<CachedClaudeMeta, std::io::Error> {
    let head_len = size.min(HEAD_WINDOW_BYTES);
    let head_buf = read_byte_range(file_path, 0, head_len)?;
    let head_text = String::from_utf8_lossy(&head_buf).to_string();

    let (tail_text, tail_skipped_first) = if size <= HEAD_WINDOW_BYTES {
        (head_text.clone(), false)
    } else {
        let tail_len = size.min(TAIL_WINDOW_BYTES);
        let tail_buf = read_byte_range(file_path, size - tail_len, tail_len)?;
        (String::from_utf8_lossy(&tail_buf).to_string(), true)
    };

    let mut cwd: Option<String> = None;
    let mut created_at: Option<String> = None;
    let mut title: Option<String> = None;
    let mut model: Option<String> = None;
    let mut non_interactive = None;
    let mut saw_non_sidechain = false;
    let mut saw_sidechain = false;
    let mut has_conversation = false;

    let head_lines: Vec<&str> = head_text.split('\n').collect();
    let head_limit = if size > HEAD_WINDOW_BYTES {
        head_lines.len().saturating_sub(1)
    } else {
        head_lines.len()
    };

    for raw_line in &head_lines[..head_limit] {
        let line = raw_line.trim();
        if !might_be_relevant_claude_line(line, true) {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if entry.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            saw_sidechain = true;
            continue;
        }
        saw_non_sidechain = true;
        non_interactive = non_interactive.or_else(|| claude_non_interactive(&entry));

        if cwd.is_none()
            && let Some(c) = entry
                .get("cwd")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            cwd = Some(c.to_string());
        }
        if created_at.is_none()
            && let Some(ts) = entry
                .get("timestamp")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            created_at = Some(ts.to_string());
        }

        let ty = entry.get("type").and_then(Value::as_str).unwrap_or("");
        if ty == "user" && entry.get("isMeta").and_then(Value::as_bool) != Some(true) {
            has_conversation = true;
            if title.is_none()
                && let Some(msg) = entry.get("message").and_then(Value::as_object)
            {
                let text = extract_user_text_from_message(msg);
                if !text.is_empty() {
                    title = Some(text);
                }
            }
        } else if ty == "assistant" {
            has_conversation = true;
            if model.is_none()
                && let Some(msg_model) = entry
                    .get("message")
                    .and_then(Value::as_object)
                    .and_then(|m| m.get("model"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && *s != "<synthetic>")
            {
                model = Some(msg_model.to_string());
            }
        }
    }

    let tail = inspect_claude_code_tail_chunk(&tail_text, tail_skipped_first, mtime_ms, now);
    let resolved_cwd = cwd.or(tail.cwd);
    let resolved_title = title.clone().or_else(|| tail.last_prompt.clone());
    let resolved_model = tail.model.or(model);
    let resolved_summary = tail
        .last_prompt
        .filter(|lp| title.as_deref() != Some(lp.as_str()));

    Ok(CachedClaudeMeta {
        file_identity: ident,
        mtime_ms,
        size,
        cwd: resolved_cwd,
        created_at,
        title: resolved_title,
        summary: resolved_summary,
        model: resolved_model,
        is_sidechain_only: saw_sidechain && !saw_non_sidechain,
        non_interactive: non_interactive.or(tail.non_interactive).unwrap_or(false),
        has_conversation: has_conversation || tail.has_conversation,
        ending: tail.ending,
    })
}

fn derive_project_fallback(cwd: Option<&str>) -> String {
    let Some(c) = cwd else {
        return "Claude Code".to_string();
    };
    let parts: Vec<&str> = c.split(['/', '\\']).filter(|p| !p.is_empty()).collect();
    let leaf = parts
        .last()
        .copied()
        .map(str::to_string)
        .unwrap_or_else(|| path_basename(c));
    if parts.len() >= 2
        && let Some(stripped) = parts[parts.len() - 2].strip_suffix(".worktrees")
    {
        return stripped.to_string();
    }
    if leaf.is_empty() {
        "Claude Code".to_string()
    } else {
        leaf
    }
}

pub struct ClaudeCodeProvider {
    pub claude_dir: PathBuf,
    pub projects_dir: PathBuf,
    pub runs_dir: PathBuf,
    pub exclude_ids: HashSet<String>,
    store: IncrementalJsonlStore<ClaudeCodeParser>,
    meta_cache: HashMap<PathBuf, CachedClaudeMeta>,
    session_path_index: HashMap<String, PathBuf>,
    delegated_file_cache: HashMap<PathBuf, (i64, Option<String>)>,
    delegated_scan_at: Option<i64>,
    delegated_ids: HashSet<String>,
}

impl ClaudeCodeProvider {
    pub fn new(
        claude_dir: Option<PathBuf>,
        glade_board_runs_dir: Option<PathBuf>,
        glade_board_home: Option<PathBuf>,
        exclude_ids: HashSet<String>,
    ) -> Self {
        let resolved = claude_dir
            .or_else(|| {
                env::var("CLAUDE_CONFIG_DIR")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .map(PathBuf::from)
            })
            .unwrap_or_else(|| user_home_dir().join(".claude"));
        let projects_dir = resolved.join("projects");
        let runs_dir = default_copilot_runs_dir(
            glade_board_runs_dir.as_deref(),
            glade_board_home.as_deref(),
        );
        Self {
            claude_dir: resolved,
            projects_dir,
            runs_dir,
            exclude_ids,
            store: IncrementalJsonlStore::new(ClaudeCodeParser),
            meta_cache: HashMap::new(),
            session_path_index: HashMap::new(),
            delegated_file_cache: HashMap::new(),
            delegated_scan_at: None,
            delegated_ids: HashSet::new(),
        }
    }

    fn load_delegated_claude_session_ids(&mut self, now: i64) -> &HashSet<String> {
        if let Some(last) = self.delegated_scan_at
            && now - last < DELEGATED_RUNS_SCAN_TTL_MS
        {
            return &self.delegated_ids;
        }
        let mut out = HashSet::new();
        if let Some(glade_root) = self.runs_dir.parent() {
            out.extend(load_delegated_ids_from_manifests_and_tombstones(
                glade_root, "claude",
            ));
        }
        if self.runs_dir.is_dir()
            && let Ok(assign_entries) = fs::read_dir(&self.runs_dir)
        {
            for assign_entry in assign_entries.flatten() {
                let assign_name = assign_entry.file_name();
                if !assign_name.to_string_lossy().starts_with("assign-") {
                    continue;
                }
                let assign_path = assign_entry.path();
                if !assign_path.is_dir() {
                    continue;
                }
                let Ok(att_entries) = fs::read_dir(&assign_path) else {
                    continue;
                };
                for att_entry in att_entries.flatten() {
                    let runner_dir = att_entry.path().join("runner");
                    if !runner_dir.is_dir() {
                        continue;
                    }
                    for filename in ["intent.json", "state.json"] {
                        let file_path = runner_dir.join(filename);
                        let Ok(st) = fs::metadata(&file_path) else {
                            continue;
                        };
                        if !st.is_file() {
                            continue;
                        }
                        let mtime_ms = st.modified().map(system_time_to_ms).unwrap_or(0);
                        if let Some((cached_mtime, cached_id)) =
                            self.delegated_file_cache.get(&file_path)
                            && *cached_mtime == mtime_ms
                        {
                            if let Some(id) = cached_id {
                                out.insert(id.clone());
                            }
                            continue;
                        }
                        let extracted = fs::read(&file_path)
                            .ok()
                            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                            .and_then(|val| {
                                val.get("sessionId")
                                    .and_then(Value::as_str)
                                    .map(str::trim)
                                    .filter(|s| !s.is_empty())
                                    .map(str::to_string)
                            });
                        if let Some(ref id) = extracted {
                            out.insert(id.clone());
                        }
                        self.delegated_file_cache
                            .insert(file_path, (mtime_ms, extracted));
                    }
                }
            }
        }
        self.delegated_scan_at = Some(now);
        self.delegated_ids = out;
        &self.delegated_ids
    }

    pub fn watch_paths(&self) -> Vec<PathBuf> {
        let mut paths = Vec::new();
        if self.projects_dir.exists() {
            paths.push(self.projects_dir.clone());
        } else if self.claude_dir.exists() {
            paths.push(self.claude_dir.clone());
        }
        paths
    }

    pub fn locate_session_file(&mut self, native_id: &str) -> Option<PathBuf> {
        if !is_safe_id(native_id, false) {
            return None;
        }
        if let Some(cached) = self.session_path_index.get(native_id) {
            if let Some(authorized) = is_inside_root(&self.projects_dir, cached)
                && authorized.is_file()
            {
                return Some(authorized);
            }
            self.session_path_index.remove(native_id);
        }
        if !self.projects_dir.is_dir() {
            return None;
        }
        let entries = fs::read_dir(&self.projects_dir).ok()?;
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let candidate = path.join(format!("{native_id}.jsonl"));
            if !candidate.is_file() {
                continue;
            }
            if let Some(authorized) = is_inside_root(&self.projects_dir, &candidate) {
                self.session_path_index
                    .insert(native_id.to_string(), authorized.clone());
                return Some(authorized);
            }
        }
        None
    }

    pub fn list_sessions(
        &mut self,
        opts: &ListSessionsOptions,
    ) -> Result<Vec<LocalSessionSummary>, ProviderDiagnostic> {
        if !self.projects_dir.is_dir() {
            return Ok(Vec::new());
        }
        let now = opts.now_ms.unwrap_or_else(now_ms);
        self.load_delegated_claude_session_ids(now);
        let cutoff_ms = now - opts.max_age_ms.unwrap_or(DEFAULT_MAX_AGE_MS);
        let limit = opts.limit.unwrap_or(DEFAULT_LIST_LIMIT);

        struct Candidate {
            native_id: String,
            file_path: PathBuf,
            ident: String,
            mtime_ms: i64,
            size: u64,
        }
        let mut candidates = Vec::new();

        let Ok(proj_entries) = fs::read_dir(&self.projects_dir) else {
            return Ok(Vec::new());
        };
        for proj_entry in proj_entries.flatten() {
            let proj_path = proj_entry.path();
            if !proj_path.is_dir() {
                continue;
            }
            let Ok(files) = fs::read_dir(&proj_path) else {
                continue;
            };
            for file_entry in files.flatten() {
                let file_name = file_entry.file_name();
                let name_str = file_name.to_string_lossy();
                let Some(native_id) = name_str.strip_suffix(".jsonl") else {
                    continue;
                };
                if !is_safe_id(native_id, false) {
                    continue;
                }
                let full_path = file_entry.path();
                let Ok(st) = fs::metadata(&full_path) else {
                    continue;
                };
                if !st.is_file() || st.len() == 0 {
                    continue;
                }
                let mtime_ms = st.modified().map(system_time_to_ms).unwrap_or(0);
                if mtime_ms < cutoff_ms {
                    continue;
                }
                let Some(authorized) = is_inside_root(&self.projects_dir, &full_path) else {
                    continue;
                };
                let ident = file_identity(&authorized, &st);
                self.session_path_index
                    .insert(native_id.to_string(), authorized.clone());
                candidates.push(Candidate {
                    native_id: native_id.to_string(),
                    file_path: authorized,
                    ident,
                    mtime_ms,
                    size: st.len(),
                });
            }
        }

        candidates.sort_by(|a, b| b.mtime_ms.cmp(&a.mtime_ms));

        let mut out = Vec::new();
        for item in candidates {
            if out.len() >= limit {
                break;
            }
            let meta = match self.meta_cache.get(&item.file_path) {
                Some(cached)
                    if cached.file_identity == item.ident
                        && cached.mtime_ms == item.mtime_ms
                        && cached.size == item.size =>
                {
                    cached.clone()
                }
                _ => match read_claude_session_meta(
                    &item.file_path,
                    item.ident.clone(),
                    item.mtime_ms,
                    item.size,
                    now,
                ) {
                    Ok(fresh) => {
                        self.meta_cache.insert(item.file_path.clone(), fresh.clone());
                        fresh
                    }
                    Err(_) => continue,
                },
            };

            if meta.is_sidechain_only || !meta.has_conversation {
                continue;
            }
            if self.exclude_ids.contains(&item.native_id)
                || self.delegated_ids.contains(&item.native_id)
                || is_noise_cwd(meta.cwd.as_deref())
            {
                continue;
            }

            let mut ending = meta.ending;
            if ending.status() == SessionStatus::Running
                && now - item.mtime_ms >= RUNNING_FRESHNESS_MS
            {
                ending.activity = SessionActivity::Idle;
            }

            let cwd_slice: Vec<String> = meta.cwd.iter().cloned().collect();
            let (resolved_project, _) = resolve_projects_for_workspace_paths(None, &cwd_slice);
            let project =
                resolved_project.unwrap_or_else(|| derive_project_fallback(meta.cwd.as_deref()));
            let default_title = truncate_chars(&item.native_id, 8);
            let raw_title = meta.title.as_deref().unwrap_or(&default_title);
            let title = scrub_and_truncate_with_ellipsis(&normalize_whitespace(raw_title), 82);
            let clean_summary = meta
                .summary
                .as_deref()
                .map(|s| scrub_and_truncate_chars(&normalize_whitespace(s), 160));

            out.push(LocalSessionSummary {
                host: "claude-code".to_string(),
                native_id: item.native_id,
                host_label: "Claude Code".to_string(),
                title,
                project: Some(project),
                projects: None,
                status: ending.status(),
                status_detail: ending.status_detail(),
                ending: Some(ending),
                updated_at: epoch_ms_to_iso(item.mtime_ms),
                created_at: meta.created_at,
                model: meta.model,
                summary: clean_summary,
                capabilities: SessionCapabilities::READ_ONLY_LOCAL,
                origin_kind: (!meta.non_interactive)
                    .then_some(super::types::SessionOriginKind::Interactive),
                non_interactive: Some(meta.non_interactive),
                lineage: None,
                last_turn_duration_ms: None,
                error_retry_count: None,
                local: meta.cwd.map(|c| LocalSessionMetadata {
                    cwd: Some(c.clone()),
                    workspace_paths: Some(vec![c]),
                    workspace_file: None,
                    native_href: None,
                }),
            });
        }

        Ok(out)
    }

    fn is_readable(&mut self, native_id: &str, authorized: &Path, now: i64) -> bool {
        self.load_delegated_claude_session_ids(now);
        if self.exclude_ids.contains(native_id) || self.delegated_ids.contains(native_id) {
            return false;
        }
        let Ok(st) = fs::metadata(authorized) else {
            return false;
        };
        if !st.is_file() || st.len() == 0 {
            return false;
        }
        let mtime_ms = st.modified().map(system_time_to_ms).unwrap_or(0);
        let ident = file_identity(authorized, &st);
        let meta = match self.meta_cache.get(authorized) {
            Some(cached)
                if cached.file_identity == ident
                    && cached.mtime_ms == mtime_ms
                    && cached.size == st.len() =>
            {
                cached.clone()
            }
            _ => match read_claude_session_meta(authorized, ident, mtime_ms, st.len(), now) {
                Ok(fresh) => {
                    self.meta_cache.insert(authorized.to_path_buf(), fresh.clone());
                    fresh
                }
                Err(_) => return false,
            },
        };
        if meta.is_sidechain_only || !meta.has_conversation || is_noise_cwd(meta.cwd.as_deref()) {
            return false;
        }
        true
    }

    pub fn resolve_readable_session(&mut self, native_id: &str) -> Option<(PathBuf, Option<String>)> {
        let authorized = self.locate_session_file(native_id)?;
        let now = now_ms();
        if !self.is_readable(native_id, &authorized, now) {
            return None;
        }
        let repo_root = self
            .meta_cache
            .get(&authorized)
            .and_then(|m| m.cwd.clone());
        Some((authorized, repo_root))
    }

    pub fn read_transcript(
        &mut self,
        native_id: &str,
        opts: &ReadTranscriptOptions,
    ) -> TranscriptResult<LocalTranscriptPage> {
        let Some(authorized) = self.locate_session_file(native_id) else {
            return TranscriptResult::NotFound;
        };
        let now = now_ms();
        if !self.is_readable(native_id, &authorized, now) {
            return TranscriptResult::NotFound;
        }
        let (tail_status, _) = inspect_claude_code_tail_status(&authorized, now);
        self.store.read_page(
            &authorized,
            "claude-code",
            native_id,
            tail_status == SessionStatus::Running,
            opts,
        )
    }

    pub fn read_transcript_delta(
        &mut self,
        native_id: &str,
        prev_cursor: Option<&JsonlCursor>,
    ) -> Option<JsonlDelta> {
        let authorized = self.locate_session_file(native_id)?;
        let now = now_ms();
        if !self.is_readable(native_id, &authorized, now) {
            return None;
        }
        let (tail_status, _) = inspect_claude_code_tail_status(&authorized, now);
        self.store
            .read_delta(
                &authorized,
                prev_cursor,
                tail_status == SessionStatus::Running,
            )
            .ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn list_classifies_print_sessions_by_main_entrypoint_not_permission_mode() {
        let dir = tempdir().unwrap();
        let project = dir.path().join("projects/demo");
        fs::create_dir_all(&project).unwrap();
        for (id, entrypoint, mode) in [
            ("print", Some("sdk-cli"), "default"),
            ("interactive", Some("cli"), "dontAsk"),
            ("legacy", None, "dontAsk"),
        ] {
            let sidechain = json!({"type":"user", "isSidechain":true, "entrypoint":"sdk-cli"});
            let user = json!({"type":"user", "permissionMode":mode, "entrypoint":entrypoint,
                "message":{"content":"entrypoint: sdk-cli"}});
            fs::write(
                project.join(format!("{id}.jsonl")),
                format!("{sidechain}\n{user}\n"),
            )
            .unwrap();
        }
        let mut provider =
            ClaudeCodeProvider::new(Some(dir.path().to_owned()), None, None, HashSet::new());
        let listed = provider
            .list_sessions(&ListSessionsOptions::default())
            .unwrap();
        assert_eq!(listed.len(), 3);
        for session in listed {
            assert_eq!(session.non_interactive, Some(session.native_id == "print"));
        }
    }

    #[test]
    fn print_entrypoint_can_follow_an_oversized_header() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("large.jsonl");
        let header = json!({"type":"attachment", "data":"x".repeat(HEAD_WINDOW_BYTES as usize)});
        let assistant = json!({"type":"assistant", "entrypoint":"sdk-cli"});
        let text = format!("{header}\n{assistant}\n");
        fs::write(&path, &text).unwrap();
        let meta = read_claude_session_meta(&path, String::new(), 0, text.len() as u64, 0).unwrap();
        assert!(meta.non_interactive);
    }

    #[test]
    fn claude_endings_require_structured_markers_and_supersede_prior_errors() {
        let tail = |text: &str| inspect_claude_code_tail_chunk(text, false, 0, 1).ending;
        let error = json!({
            "type":"assistant", "isApiErrorMessage": true,
            "message":{"stop_reason":"stop_sequence", "content":[{"type":"text","text":"Request failed"}]}
        });
        let failed = tail(&error.to_string());
        assert_eq!(failed.status(), SessionStatus::Failed);
        assert_eq!(failed.last_turn_outcome, TurnOutcome::Failed);
        assert_eq!(failed.blocker.unwrap().summary, "Request failed");

        let user = json!({"type":"user", "promptId":"turn-2", "message":{"content":"Retry"}});
        let done = json!({"type":"assistant", "message":{"stop_reason":"end_turn"}});
        let hook = json!({"type":"system", "subtype":"stop_hook_summary"});
        let recovered = tail(&format!("{error}\n{user}\n{done}\n{hook}"));
        assert_eq!(recovered.last_turn_outcome, TurnOutcome::Completed);
        assert_eq!(recovered.evidence.turn_id.as_deref(), Some("turn-2"));
        assert_eq!(recovered.status(), SessionStatus::Idle);
        assert!(recovered.blocker.is_none());

        let prose = json!({"type":"assistant", "message":{"content":"All done. Retry?"}});
        assert_eq!(
            tail(&format!("{done}\n{user}\n{prose}\n{hook}")).last_turn_outcome,
            TurnOutcome::Unknown
        );
        assert_eq!(
            tail(&format!("{done}\n{{")).last_turn_outcome,
            TurnOutcome::Unknown
        );
        let cutoff = json!({"type":"assistant", "message":{"stop_reason":"max_tokens"}});
        assert_eq!(
            tail(&cutoff.to_string()).last_turn_outcome,
            TurnOutcome::Truncated
        );
    }

    #[test]
    fn parses_claude_code_jsonl_work_blocks_questions_and_filters_noise() {
        let dir = tempdir().unwrap();
        let proj = dir.path().join("projects").join("-srv-demo-glade-board");
        fs::create_dir_all(&proj).unwrap();
        let now_iso = epoch_ms_to_iso(now_ms());

        let big_blob = json!({
            "type": "api-request-blob",
            "timestamp": now_iso,
            "payload": "b".repeat(90_000)
        })
        .to_string();

        let ask_path = proj.join("sess-ask-1.jsonl");
        let lines = [
            json!({
                "type": "user",
                "uuid": "u-meta",
                "isMeta": true,
                "timestamp": now_iso,
                "message": { "role": "user", "content": "Output token limit hit." }
            })
            .to_string(),
            json!({
                "type": "user",
                "uuid": "u1",
                "cwd": "/srv/demo/glade-board",
                "timestamp": now_iso,
                "message": { "role": "user", "content": "<system-reminder>skip</system-reminder>\nRefactor session discovery" }
            })
            .to_string(),
            big_blob.clone(),
            big_blob,
            json!({
                "type": "assistant",
                "uuid": "a1",
                "cwd": "/srv/demo/glade-board",
                "timestamp": now_iso,
                "message": {
                    "role": "assistant",
                    "model": "claude-opus-5-5",
                    "content": [
                        { "type": "text", "text": "Checking files." },
                        { "type": "tool_use", "id": "tu-1", "name": "Read", "input": { "file_path": "/srv/demo/src/index.ts" } },
                        { "type": "tool_use", "id": "ask-1", "name": "AskUserQuestion", "input": { "questions": [{ "question": "Proceed?", "options": [{ "label": "Yes" }, { "label": "No" }] }] } }
                    ]
                }
            })
            .to_string(),
        ]
        .join("\n")
            + "\n";
        fs::write(&ask_path, lines).unwrap();

        let mut provider = ClaudeCodeProvider::new(
            Some(dir.path().to_path_buf()),
            Some(dir.path().join("runs")),
            None,
            HashSet::new(),
        );
        let listed = provider.list_sessions(&ListSessionsOptions::default()).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].status, SessionStatus::AwaitingInput);
        let ending = listed[0].ending.as_ref().unwrap();
        assert_eq!(ending.evidence.source, EndingSource::ClaudeJsonl);
        assert_eq!(ending.last_turn_outcome, TurnOutcome::Unknown);
        let prompt = ending.pending_prompt.as_ref().unwrap();
        assert_eq!(prompt.tool_call_id.as_deref(), Some("ask-1"));
        assert_eq!(prompt.raised_at, now_iso);
        assert_eq!(prompt.title, "Proceed?");
        assert_eq!(prompt.options.as_ref().unwrap(), &["Yes", "No"]);
        assert_eq!(listed[0].model.as_deref(), Some("claude-opus-5-5"));
        assert_eq!(listed[0].title, "Refactor session discovery");

        let TranscriptResult::Ok { page } =
            provider.read_transcript("sess-ask-1", &ReadTranscriptOptions::default())
        else {
            panic!("expected ok");
        };
        assert_eq!(page.turns.len(), 4);
        assert_eq!(page.turns[0].text, "Refactor session discovery");
        assert_eq!(page.turns[1].text, "Checking files.");
        assert_eq!(page.turns[2].role, TranscriptTurnRole::Work);
        assert_eq!(page.turns[3].role, TranscriptTurnRole::Question);
        assert!(page.turns[3].question.as_ref().unwrap().pending);

        // RFC 0010: omit_work drops work turns BEFORE applying limit
        let TranscriptResult::Ok { page: no_work } = provider.read_transcript(
            "sess-ask-1",
            &ReadTranscriptOptions {
                limit: Some(3),
                omit_work: true,
                ..Default::default()
            },
        ) else {
            panic!("expected ok with omit_work");
        };
        assert_eq!(no_work.turns.len(), 3);
        assert!(no_work.turns.iter().all(|t| t.role != TranscriptTurnRole::Work));
        assert_eq!(no_work.turns[0].text, "Refactor session discovery");
        assert_eq!(no_work.turns[1].text, "Checking files.");
        assert_eq!(no_work.turns[2].role, TranscriptTurnRole::Question);

        let mut answered = fs::read_to_string(&ask_path).unwrap();
        answered.push_str(r#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"ask-1"}]}}"#);
        fs::write(&ask_path, answered).unwrap();
        let listed = provider
            .list_sessions(&ListSessionsOptions::default())
            .unwrap();
        assert_eq!(listed[0].status, SessionStatus::Running);
        assert!(listed[0].ending.as_ref().unwrap().pending_prompt.is_none());

        // Traversal blocked
        assert_eq!(
            provider.read_transcript("../escape", &ReadTranscriptOptions::default()),
            TranscriptResult::NotFound
        );
    }

    #[test]
    fn filters_delegated_glade_board_claude_runs_from_runs_dir() {
        let dir = tempdir().unwrap();
        let proj = dir.path().join("projects").join("-srv-demo-glade-board");
        fs::create_dir_all(&proj).unwrap();
        let now_iso = epoch_ms_to_iso(now_ms());

        let write_sess = |id: &str, prompt: &str| {
            let content = format!(
                "{}\n",
                json!({
                    "type": "user",
                    "uuid": format!("u-{id}"),
                    "cwd": "/srv/demo/glade-board",
                    "timestamp": now_iso,
                    "message": { "role": "user", "content": prompt }
                })
            );
            fs::write(proj.join(format!("{id}.jsonl")), content).unwrap();
        };
        write_sess("sess-human-1", "Interactive Claude Code session");
        write_sess("sess-delegated-intent", "Delegated worker task via intent");
        write_sess("sess-delegated-state", "Delegated worker task via state");

        let runs_dir = dir.path().join("runs");
        let runner1 = runs_dir
            .join("assign-aaa")
            .join("att-1")
            .join("runner");
        let runner2 = runs_dir
            .join("assign-bbb")
            .join("att-1")
            .join("runner");
        fs::create_dir_all(&runner1).unwrap();
        fs::create_dir_all(&runner2).unwrap();
        fs::write(
            runner1.join("intent.json"),
            r#"{"sessionId":"sess-delegated-intent"}"#,
        )
        .unwrap();
        fs::write(
            runner2.join("state.json"),
            r#"{"sessionId":"sess-delegated-state"}"#,
        )
        .unwrap();

        let mut provider = ClaudeCodeProvider::new(
            Some(dir.path().to_path_buf()),
            Some(runs_dir),
            None,
            HashSet::new(),
        );
        let listed = provider.list_sessions(&ListSessionsOptions::default()).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].native_id, "sess-human-1");

        // A10: read_transcript enforces the same delegated exclusion as list_sessions
        assert_eq!(
            provider.read_transcript("sess-delegated-intent", &ReadTranscriptOptions::default()),
            TranscriptResult::NotFound
        );
        assert_eq!(
            provider.read_transcript("sess-delegated-state", &ReadTranscriptOptions::default()),
            TranscriptResult::NotFound
        );
    }

    #[test]
    fn keeps_user_lines_quoting_progress_type_and_scrubs_before_truncation() {
        let quoted_progress = json!({
            "type": "user",
            "uuid": "u-quote",
            "cwd": "/srv/demo/glade-board",
            "timestamp": "2026-12-24T00:00:00Z",
            "message": {
                "role": "user",
                "content": "Why did {\"type\":\"progress\"} show up in the log?"
            }
        })
        .to_string();
        assert!(might_be_relevant_claude_line(&quoted_progress, false));

        let dir = tempdir().unwrap();
        let proj = dir.path().join("projects").join("-srv-demo-glade-board");
        fs::create_dir_all(&proj).unwrap();
        let now_iso = epoch_ms_to_iso(now_ms());
        let secret_token = "sk-proj-1234567890abcdef1234567890abcdef";
        let secret_cmd = format!(
            "curl -H 'Authorization: Bearer {}' https://api.example.com/v1/items",
            "A".repeat(80)
        );
        let sess_path = proj.join("sess-secret.jsonl");
        fs::write(
            &sess_path,
            format!(
                "{}\n{}\n",
                json!({
                    "type": "user",
                    "uuid": "u1",
                    "cwd": "/srv/demo/glade-board",
                    "timestamp": now_iso,
                    "message": { "role": "user", "content": format!("Rotate key {secret_token} right away") }
                }),
                json!({
                    "type": "assistant",
                    "uuid": "a1",
                    "cwd": "/srv/demo/glade-board",
                    "timestamp": now_iso,
                    "message": {
                        "role": "assistant",
                        "content": [{
                            "type": "tool_use",
                            "id": "tu-bash",
                            "name": "Bash",
                            "input": { "command": secret_cmd }
                        }]
                    }
                })
            ),
        )
        .unwrap();

        let mut provider = ClaudeCodeProvider::new(
            Some(dir.path().to_path_buf()),
            Some(dir.path().join("runs")),
            None,
            HashSet::new(),
        );
        let listed = provider.list_sessions(&ListSessionsOptions::default()).unwrap();
        assert_eq!(listed.len(), 1);
        assert!(!listed[0].title.contains("sk-proj-1234"));
        assert!(listed[0].title.contains("[REDACTED]"));

        let TranscriptResult::Ok { page } =
            provider.read_transcript("sess-secret", &ReadTranscriptOptions::default())
        else {
            panic!("expected ok");
        };
        let serialized = serde_json::to_string(&page).unwrap();
        assert!(!serialized.contains("sk-proj-1234"));
        assert!(!serialized.contains("AAAA"));
        assert!(serialized.contains("[REDACTED]"));
    }
}
