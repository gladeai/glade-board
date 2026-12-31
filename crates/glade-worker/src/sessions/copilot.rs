mod ending;

use super::{
    jsonl::{
        IncrementalJsonlStore, IncrementalParser, IndexedTurn, JsonlCursor, JsonlDelta,
        read_byte_range,
    },
    paths::{
        RegisteredWorkspaceRoot, default_copilot_runs_dir, default_workspaces_toml_path,
        is_inside_root, is_noise_cwd, load_delegated_ids_from_manifests_and_tombstones,
        load_registered_workspace_roots, match_registered_workspace_slug, normalize_lexical_path,
        path_basename, resolve_git_repo_slug_from_dir,
    },
    scrub::{scrub_and_truncate_with_ellipsis, scrub_text},
    sqlite_watermark::{
        DbFileProbe, SqliteScanDelta, SqliteWatermark, is_sqlite_locked_error, open_readonly,
        probe_db_files, query_data_version,
    },
    types::{
        DEFAULT_LIST_LIMIT, DEFAULT_MAX_AGE_MS, DiagnosticCode, ListSessionsOptions,
        LocalSessionLineage, LocalSessionMetadata, LocalSessionRef, LocalSessionSummary,
        LocalTranscriptPage, ProviderDiagnostic, ReadTranscriptOptions, SessionCapabilities,
        SessionForkKind, SessionOriginKind, SessionStatus, TranscriptResult, TranscriptTurn,
        TranscriptTurnRole, TurnStatus, WorkBlockMeta, WorkStepKind, WorkStepSummary,
        epoch_ms_to_iso, is_safe_id, normalize_whitespace, now_ms, system_time_to_ms,
        truncate_chars,
    },
};
use crate::service::user_home_dir;
use ending::inspect_copilot_tail;
use rusqlite::params;
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    env, fs,
    path::{Path, PathBuf},
};

const AHP_SCAN_TTL_MS: i64 = 60_000;
const AGENT_HOST_DB_TTL_MS: i64 = 15_000;
const AHP_HEADER_READ_BYTES: u64 = 4096;
const MAX_WORKSPACE_FILE_BYTES: u64 = 256 * 1024;
const RUNNING_FRESHNESS_MS: i64 = 5 * 60_000;
const TAIL_SCAN_MAX_BYTES: u64 = 262_144;

#[derive(Debug, Clone)]
struct AgentHostChatMeta {
    chat_uri: String,
    title: Option<String>,
    origin_kind: Option<String>,
    archived: bool,
    native_href: Option<String>,
    parent_sdk_id: Option<String>,
    workspace_paths: Vec<String>,
}

fn has_uri_scheme(s: &str) -> bool {
    let Some((scheme, _)) = s.split_once(':') else {
        return false;
    };
    // Single-letter prefixes (`C:\...`, `C:/...`) are Windows drive paths, not URI schemes.
    let bytes = scheme.as_bytes();
    bytes.len() >= 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
}

fn decode_file_uri(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let url = url::Url::parse(trimmed).ok()?;
    if url.scheme() != "file" {
        return None;
    }
    let path = url.to_file_path().ok()?;
    let normalized = normalize_lexical_path(&path);
    let out = normalized.to_string_lossy().to_string();
    (!out.is_empty()).then_some(out)
}

fn decode_file_uri_or_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if has_uri_scheme(trimmed) {
        return decode_file_uri(trimmed);
    }
    let normalized = normalize_lexical_path(Path::new(trimmed));
    let out = normalized.to_string_lossy().to_string();
    (!out.is_empty()).then_some(out)
}

fn push_unique_workspace_path(dest: &mut Vec<String>, seen: &mut HashSet<String>, raw: &str) {
    let Some(path) = decode_file_uri_or_path(raw) else {
        return;
    };
    push_unique_decoded_path(dest, seen, path);
}

fn push_unique_decoded_path(dest: &mut Vec<String>, seen: &mut HashSet<String>, path: String) {
    if path.is_empty() {
        return;
    }
    #[cfg(windows)]
    let key = path.to_ascii_lowercase();
    #[cfg(not(windows))]
    let key = path.clone();
    if seen.insert(key) {
        dest.push(path);
    }
}

fn strip_jsonc_comments_and_trailing_commas(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut no_comments = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    let mut in_string = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            no_comments.push(b);
            if b == b'\\' && i + 1 < bytes.len() {
                no_comments.push(bytes[i + 1]);
                i += 2;
                continue;
            }
            if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_string = true;
            no_comments.push(b);
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                if bytes[i] == b'\n' {
                    no_comments.push(b'\n');
                }
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        no_comments.push(b);
        i += 1;
    }

    let mut cleaned = Vec::with_capacity(no_comments.len());
    let mut j = 0usize;
    let mut in_str = false;
    while j < no_comments.len() {
        let b = no_comments[j];
        if in_str {
            cleaned.push(b);
            if b == b'\\' && j + 1 < no_comments.len() {
                cleaned.push(no_comments[j + 1]);
                j += 2;
                continue;
            }
            if b == b'"' {
                in_str = false;
            }
            j += 1;
            continue;
        }
        if b == b'"' {
            in_str = true;
            cleaned.push(b);
            j += 1;
            continue;
        }
        if b == b',' {
            let mut look = j + 1;
            while look < no_comments.len() && no_comments[look].is_ascii_whitespace() {
                look += 1;
            }
            if look < no_comments.len() && matches!(no_comments[look], b']' | b'}') {
                j += 1;
                continue;
            }
        }
        cleaned.push(b);
        j += 1;
    }
    String::from_utf8_lossy(&cleaned).into_owned()
}

fn read_workspace_file_folders(workspace_file_path: &str) -> Vec<String> {
    let ws_path = Path::new(workspace_file_path);
    let Ok(meta) = fs::metadata(ws_path) else {
        return Vec::new();
    };
    if !meta.is_file() || meta.len() > MAX_WORKSPACE_FILE_BYTES {
        return Vec::new();
    }
    let Ok(raw) = fs::read_to_string(ws_path) else {
        return Vec::new();
    };
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    let parsed = serde_json::from_str::<Value>(raw).or_else(|_| {
        serde_json::from_str::<Value>(&strip_jsonc_comments_and_trailing_commas(raw))
    });
    let Ok(val) = parsed else {
        return Vec::new();
    };
    let Some(folders) = val.get("folders").and_then(Value::as_array) else {
        return Vec::new();
    };
    let base_dir = ws_path.parent().unwrap_or_else(|| Path::new(""));
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for entry in folders {
        if let Some(uri) = entry
            .get("uri")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(decoded) = decode_file_uri(uri) {
                push_unique_decoded_path(&mut out, &mut seen, decoded);
            }
        } else if let Some(rel_or_abs) = entry
            .get("path")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let joined = if Path::new(rel_or_abs).is_absolute() {
                PathBuf::from(rel_or_abs)
            } else {
                base_dir.join(rel_or_abs)
            };
            push_unique_workspace_path(&mut out, &mut seen, &joined.to_string_lossy());
        }
    }
    out
}

fn parse_session_v2_workspace_paths(
    working_dirs_json: Option<&str>,
    workspace_file_raw: Option<&str>,
    workspace_file_cache: &mut HashMap<String, Vec<String>>,
) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if let Some(raw_dirs) = working_dirs_json
        && let Ok(Value::Array(items)) = serde_json::from_str::<Value>(raw_dirs)
    {
        for item in items {
            if let Some(entry) = item.as_str() {
                push_unique_workspace_path(&mut out, &mut seen, entry);
            }
        }
    }
    if let Some(ws_path) = workspace_file_raw.and_then(decode_file_uri_or_path) {
        let folders = workspace_file_cache
            .entry(ws_path.clone())
            .or_insert_with(|| read_workspace_file_folders(&ws_path));
        for folder in folders {
            push_unique_workspace_path(&mut out, &mut seen, folder);
        }
    }
    out
}

fn default_vscode_agent_host_db_path() -> PathBuf {
    if let Ok(explicit) = env::var("GLADE_VSCODE_AGENT_HOST_DB")
        && !explicit.trim().is_empty()
    {
        return PathBuf::from(explicit.trim());
    }
    let home = user_home_dir();
    #[cfg(target_os = "macos")]
    {
        home.join("Library")
            .join("Application Support")
            .join("Code")
            .join("User")
            .join("globalStorage")
            .join("agent-host.db")
    }
    #[cfg(target_os = "windows")]
    {
        let base = env::var("APPDATA")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"));
        base.join("Code")
            .join("User")
            .join("globalStorage")
            .join("agent-host.db")
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let base = env::var("XDG_CONFIG_HOME")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"));
        base.join("Code")
            .join("User")
            .join("globalStorage")
            .join("agent-host.db")
    }
}

fn extract_owner_session_id(owner_session_uri: &str) -> Option<String> {
    let trimmed = owner_session_uri.trim();
    let id = trimmed
        .strip_prefix("copilotcli:/")
        .or_else(|| trimmed.strip_prefix("ahp-session:/"))
        .or_else(|| trimmed.strip_prefix("agent-host-copilotcli:/"))
        .map(|s| s.trim_start_matches('/'))?;
    if !is_safe_id(id, false) {
        return None;
    }
    Some(id.to_string())
}

fn extract_owner_session_href(owner_session_uri: &str) -> Option<String> {
    let id = extract_owner_session_id(owner_session_uri)?;
    Some(format!("agent-host-copilotcli:/{id}"))
}

fn is_raw_side_chat_summary(raw: &str) -> bool {
    raw.trim_start().starts_with("<side-chat-context>")
}

fn is_hex_uuid(candidate: &str) -> bool {
    let bytes = candidate.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (idx, b) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if *b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn extract_bootstrap_antigravity_uuid(raw: &str) -> Option<String> {
    let trimmed = raw.trim_start();
    let rest = trimmed.strip_prefix("/bootstrap-antigravity-chat")?;
    let first_ch = rest.chars().next()?;
    if !first_ch.is_whitespace() {
        return None;
    }
    let after = rest.trim_start();
    let token = after.split_whitespace().next()?;
    let cleaned = token.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-');
    if is_hex_uuid(cleaned) {
        Some(cleaned.to_ascii_lowercase())
    } else {
        None
    }
}

fn clean_copilot_fallback_title(raw: &str) -> String {
    let trimmed = raw.trim();
    if is_raw_side_chat_summary(trimmed) {
        return "Side chat".to_string();
    }
    if let Some(rest) = trimmed.strip_prefix('/') {
        // Strip leading slash-command token (e.g. `/bootstrap-antigravity-chat <uuid> ...`)
        // when meaningful trailing context exists; otherwise keep the command name.
        if let Some(space_idx) = rest.find(char::is_whitespace) {
            let after = rest[space_idx..].trim();
            if !after.is_empty() {
                // If the first argument is a bare UUID (e.g. `/bootstrap-antigravity-chat <uuid> task`),
                // strip it when descriptive trailing prompt text follows.
                if let Some((first, tail)) = after.split_once(char::is_whitespace) {
                    let tail = tail.trim();
                    if is_hex_uuid(first.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-'))
                        && !tail.is_empty()
                    {
                        return normalize_whitespace(tail);
                    }
                }
                return normalize_whitespace(after);
            }
        }
    }
    normalize_whitespace(trimmed)
}

struct PendingCopilotWork {
    byte_offset: u64,
    id: String,
    started_at: String,
    last_at: String,
    steps: Vec<WorkStepSummary>,
    active_tools: usize,
}

pub struct CopilotParserState {
    turns: Vec<IndexedTurn>,
    pending: Option<PendingCopilotWork>,
    in_turn: bool,
}

fn summarize_copilot_tool(
    data: &serde_json::Map<String, Value>,
    byte_offset: u64,
    at: &str,
) -> WorkStepSummary {
    let tool_name = data
        .get("toolName")
        .and_then(Value::as_str)
        .unwrap_or("tool");
    let args = data.get("arguments").and_then(Value::as_object);
    let id = data
        .get("toolCallId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("cp-tool-{byte_offset}"));

    match tool_name {
        "bash" | "shell" => {
            let desc = args
                .and_then(|a| a.get("description"))
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            let cmd = args
                .and_then(|a| a.get("command"))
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
        "edit" | "create" | "write" => {
            let path_str = args
                .and_then(|a| a.get("path"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let verb = if tool_name == "create" || tool_name == "write" {
                "Wrote"
            } else {
                "Edited"
            };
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
        "view" | "read" => {
            let path_str = args
                .and_then(|a| a.get("path"))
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
        other => WorkStepSummary {
            id,
            kind: WorkStepKind::Tool,
            label: format!("Called {other}"),
            detail: None,
            at: at.to_string(),
        },
    }
}

fn materialize_copilot_work(
    pending: &PendingCopilotWork,
    final_status: TurnStatus,
    ended_at: Option<&str>,
) -> IndexedTurn {
    let n = pending.steps.len();
    let headline = format!("Ran {n} tool step{}", if n == 1 { "" } else { "s" });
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
            author: "Copilot".to_string(),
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

fn flush_copilot_work(
    state: &mut CopilotParserState,
    final_status: TurnStatus,
    ended_at: Option<&str>,
) {
    if let Some(pending) = state.pending.take()
        && !pending.steps.is_empty()
    {
        state
            .turns
            .push(materialize_copilot_work(&pending, final_status, ended_at));
    }
}

/// Event types `CopilotParser::feed_line` acts on; every other type is ignored,
/// so lines carrying them (e.g. ~1 MiB `session.binary_asset` PNGs, `hook.start`
/// / `hook.end` payloads) can be skipped before UTF-8 decoding or JSON parsing.
const COPILOT_PARSED_EVENT_TYPES: &[&str] = &[
    "user.message",
    "assistant.turn_start",
    "assistant.turn_end",
    "tool.execution_start",
    "tool.execution_complete",
    "assistant.message",
    "session.error",
];

/// Cheaply read the event type when it is the leading key (`{"type":"..."`), as
/// Copilot writes it. Returns `None` for any other shape so callers fall back to
/// a full parse.
pub(crate) fn leading_event_type(raw: &[u8]) -> Option<&[u8]> {
    let rest = raw.trim_ascii_start().strip_prefix(b"{\"type\":\"")?;
    let end = rest.iter().position(|&b| b == b'"' || b == b'\\')?;
    (rest[end] == b'"').then(|| &rest[..end])
}

fn copilot_event_at(timestamp: Option<&Value>) -> String {
    timestamp
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| epoch_ms_to_iso(0))
}

/// `tool.execution_complete` payloads can carry megabytes of tool output, but the
/// parser only needs the timestamp; serde skips the rest without allocating it.
#[derive(Deserialize)]
struct CopilotTimestampOnly {
    timestamp: Option<Value>,
}

pub struct CopilotParser;

impl IncrementalParser for CopilotParser {
    type State = CopilotParserState;

    fn create_state(&self) -> Self::State {
        CopilotParserState {
            turns: Vec::new(),
            pending: None,
            in_turn: false,
        }
    }

    fn should_parse_line(&self, raw: &[u8]) -> bool {
        match leading_event_type(raw) {
            Some(ty) => COPILOT_PARSED_EVENT_TYPES
                .iter()
                .any(|known| known.as_bytes() == ty),
            None => true,
        }
    }

    fn feed_line(&self, state: &mut Self::State, line: &str, byte_offset: u64) {
        if !line.starts_with('{') {
            return;
        }
        if leading_event_type(line.as_bytes()) == Some(b"tool.execution_complete".as_slice()) {
            if let Some(pending) = state.pending.as_mut()
                && let Ok(entry) = serde_json::from_str::<CopilotTimestampOnly>(line)
            {
                pending.last_at = copilot_event_at(entry.timestamp.as_ref());
                pending.active_tools = pending.active_tools.saturating_sub(1);
            }
            return;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            return;
        };
        let ty = entry.get("type").and_then(Value::as_str).unwrap_or("");
        let at = copilot_event_at(entry.get("timestamp"));
        let empty_map = serde_json::Map::new();
        let data = entry
            .get("data")
            .and_then(Value::as_object)
            .unwrap_or(&empty_map);

        match ty {
            "user.message" => {
                flush_copilot_work(state, TurnStatus::Completed, Some(&at));
                let content = data
                    .get("content")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                if content.is_empty() {
                    return;
                }
                let id = entry
                    .get("id")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("cp-u-{byte_offset}"));
                state.turns.push(IndexedTurn {
                    byte_offset,
                    turn: TranscriptTurn {
                        id,
                        role: TranscriptTurnRole::User,
                        author: "You".to_string(),
                        at,
                        text: content.to_string(),
                        status: None,
                        work: None,
                        question: None,
                        segments: None,
                        meta: None,
                    },
                });
            }
            "assistant.turn_start" => state.in_turn = true,
            "assistant.turn_end" => state.in_turn = false,
            "tool.execution_start" => {
                let pending = state.pending.get_or_insert_with(|| PendingCopilotWork {
                    byte_offset,
                    id: format!("cp-work-{byte_offset}"),
                    started_at: at.clone(),
                    last_at: at.clone(),
                    steps: Vec::new(),
                    active_tools: 0,
                });
                pending.last_at = at.clone();
                pending.active_tools += 1;
                pending
                    .steps
                    .push(summarize_copilot_tool(data, byte_offset, &at));
            }
            "tool.execution_complete" => {
                if let Some(pending) = state.pending.as_mut() {
                    pending.last_at = at;
                    pending.active_tools = pending.active_tools.saturating_sub(1);
                }
            }
            "assistant.message" => {
                let content = data
                    .get("content")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .unwrap_or("");
                if content.is_empty() {
                    return;
                }
                flush_copilot_work(state, TurnStatus::Completed, Some(&at));
                let id = data
                    .get("messageId")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("cp-a-{byte_offset}"));
                state.turns.push(IndexedTurn {
                    byte_offset,
                    turn: TranscriptTurn {
                        id,
                        role: TranscriptTurnRole::Assistant,
                        author: "Copilot".to_string(),
                        at,
                        text: content.to_string(),
                        status: None,
                        work: None,
                        question: None,
                        segments: None,
                        meta: None,
                    },
                });
            }
            "session.error" => {
                flush_copilot_work(state, TurnStatus::Completed, Some(&at));
                let message = data
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Session error");
                state.turns.push(IndexedTurn {
                    byte_offset,
                    turn: TranscriptTurn {
                        id: format!("cp-err-{byte_offset}"),
                        role: TranscriptTurnRole::System,
                        author: "Error".to_string(),
                        at,
                        text: message.to_string(),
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
        if let Some(pending) = &state.pending
            && !pending.steps.is_empty()
        {
            let status = if is_running || pending.active_tools > 0 {
                TurnStatus::Running
            } else {
                TurnStatus::Completed
            };
            out.push(materialize_copilot_work(pending, status, None));
        }
        out
    }
}

pub fn inspect_copilot_tail_status(events_path: &Path, now: i64) -> (SessionStatus, Option<String>) {
    let inspected = inspect_copilot_tail(events_path, now);
    (inspected.status, inspected.status_detail)
}

/// Resolve the local Copilot `events.jsonl` path for an AHP session URI
/// (`ahp-session:/<uuid>`), `copilotcli:/<uuid>`, or bare session UUID.
pub(crate) fn copilot_session_events_path(session_uri_or_id: &str) -> Option<PathBuf> {
    let trimmed = session_uri_or_id.trim();
    let raw_id = trimmed
        .strip_prefix("ahp-session:/")
        .or_else(|| trimmed.strip_prefix("copilotcli:/"))
        .unwrap_or(trimmed)
        .trim_start_matches('/');
    if !is_safe_id(raw_id, false) {
        return None;
    }
    let copilot_dir = env::var("COPILOT_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| user_home_dir().join(".copilot"));
    Some(copilot_dir.join("session-state").join(raw_id).join("events.jsonl"))
}

/// Inspect a local Copilot `events.jsonl` file for a `session.shutdown` or
/// terminal `session.error` recorded at or after `since` (with a small skew
/// margin for coarse filesystem/clock resolution). Returns the terminal event
/// kind when the session ended outside an active turn.
pub(crate) fn detect_copilot_session_terminal_after(
    events_path: &Path,
    since: std::time::SystemTime,
) -> Option<&'static str> {
    let meta = fs::metadata(events_path).ok()?;
    let mtime = meta.modified().ok();
    let cutoff = since
        .checked_sub(std::time::Duration::from_secs(2))
        .unwrap_or(std::time::UNIX_EPOCH);
    if let Some(modified) = mtime
        && modified < cutoff
    {
        return None;
    }
    let raw = fs::read_to_string(events_path).ok()?;
    let cutoff_ms = system_time_to_ms(cutoff);
    let mut in_turn = false;
    let mut shut_down = false;
    let mut last_error = false;
    let mut terminal_ts_ms: Option<i64> = None;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(v) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let event_ts_ms = v
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.timestamp_millis());
        match v.get("type").and_then(Value::as_str).unwrap_or("") {
            "user.message" | "assistant.turn_start" => {
                in_turn = true;
                shut_down = false;
                last_error = false;
                terminal_ts_ms = None;
            }
            "assistant.turn_end" => {
                in_turn = false;
            }
            "session.shutdown" => {
                shut_down = true;
                in_turn = false;
                terminal_ts_ms = event_ts_ms;
            }
            "session.error" => {
                last_error = true;
                terminal_ts_ms = event_ts_ms;
            }
            _ => {}
        }
    }

    if let Some(ts) = terminal_ts_ms
        && ts < cutoff_ms
    {
        return None;
    }
    if shut_down {
        return Some("session.shutdown");
    }
    if last_error && !in_turn {
        return Some("session.error");
    }
    None
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct CopilotLocalSessionCheck {
    pub user_messages: usize,
    pub active_or_waiting: bool,
}

/// Passively inspect a local Copilot `events.jsonl` file before disposal to
/// detect active/waiting turns or extra externally-resumed `user.message`
/// turns beyond what `glade-board` locally dispatched.
pub(crate) fn inspect_copilot_session_for_disposal(
    events_path: &Path,
) -> Option<CopilotLocalSessionCheck> {
    let raw = fs::read_to_string(events_path).ok()?;
    let mut user_messages = 0usize;
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(trimmed)
            && v.get("type").and_then(Value::as_str) == Some("user.message")
        {
            user_messages += 1;
        }
    }
    let (status, _) = inspect_copilot_tail_status(events_path, now_ms());
    let active_or_waiting = matches!(status, SessionStatus::Running | SessionStatus::AwaitingInput);
    Some(CopilotLocalSessionCheck {
        user_messages,
        active_or_waiting,
    })
}

fn extract_recorded_input_prefixes_from_header(header: &str) -> Vec<String> {
    let marker = "\"recordedInput\":";
    let Some(idx) = header.find(marker) else {
        return Vec::new();
    };
    let slice = &header[idx + marker.len()..];
    let mut out = Vec::new();
    let bytes = slice.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'"' {
            // Read key string
            let key_start = i + 1;
            let mut k = key_start;
            while k < bytes.len() && bytes[k] != b'"' && bytes[k] != b'\\' && k - key_start <= 80 {
                k += 1;
            }
            if k < bytes.len() && bytes[k] == b'"' && k > key_start {
                let mut pos = k + 1;
                while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
                    pos += 1;
                }
                if pos < bytes.len() && bytes[pos] == b':' {
                    pos += 1;
                    while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
                        pos += 1;
                    }
                    if pos < bytes.len() && bytes[pos] == b'"' {
                        let val_start = pos + 1;
                        let mut v = val_start;
                        while v < bytes.len() && v - val_start < 500 {
                            if bytes[v] == b'\\' {
                                v += 2;
                                continue;
                            }
                            if bytes[v] == b'"' {
                                break;
                            }
                            v += 1;
                        }
                        let val_end = v.min(bytes.len());
                        if val_end - val_start >= 24 {
                            let raw = slice[val_start..val_end].trim_end_matches('\\');
                            let decoded = serde_json::from_str::<String>(&format!("\"{raw}\""))
                                .unwrap_or_else(|_| {
                                    raw.replace("\\n", " ")
                                        .replace("\\t", " ")
                                        .replace("\\\"", "\"")
                                });
                            let norm = truncate_chars(&normalize_whitespace(&decoded), 60);
                            if norm.chars().count() >= 24 {
                                out.push(norm);
                            }
                        }
                        i = val_end.saturating_add(1);
                        continue;
                    }
                }
            }
        }
        i += 1;
    }
    out
}

#[derive(Debug, Clone)]
struct CachedCopilotRow {
    id: String,
    cwd: Option<String>,
    repository: Option<String>,
    summary: Option<String>,
    created_at: Option<String>,
    updated_at: String,
}

pub struct CopilotProvider {
    pub copilot_dir: PathBuf,
    pub runs_dir: PathBuf,
    pub db_path: PathBuf,
    pub state_dir: PathBuf,
    pub agent_host_db_path: PathBuf,
    pub workspaces_toml_path: PathBuf,
    pub exclude_ids: HashSet<String>,
    store: IncrementalJsonlStore<CopilotParser>,
    watermark: Option<SqliteWatermark>,
    row_cache: HashMap<String, CachedCopilotRow>,
    ahp_record_cache: HashMap<PathBuf, (i64, Vec<String>)>,
    ahp_scan_at: Option<i64>,
    ahp_prefixes: HashSet<String>,
    delegated_session_ids: HashSet<String>,
    agent_host_scan_at: Option<i64>,
    host_has_local_turns: bool,
    overlay_probes: HashMap<String, DbFileProbe>,
    agent_host_meta: HashMap<String, AgentHostChatMeta>,
    registered_workspaces: Vec<RegisteredWorkspaceRoot>,
}

impl CopilotProvider {
    pub fn new(
        copilot_dir: Option<PathBuf>,
        glade_board_runs_dir: Option<PathBuf>,
        glade_board_home: Option<PathBuf>,
        exclude_ids: HashSet<String>,
    ) -> Self {
        let resolved_copilot = copilot_dir
            .or_else(|| {
                env::var("COPILOT_HOME")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .map(PathBuf::from)
            })
            .unwrap_or_else(|| user_home_dir().join(".copilot"));
        let runs_dir = default_copilot_runs_dir(
            glade_board_runs_dir.as_deref(),
            glade_board_home.as_deref(),
        );
        let db_path = resolved_copilot.join("session-store.db");
        let state_dir = resolved_copilot.join("session-state");
        Self {
            copilot_dir: resolved_copilot,
            runs_dir,
            db_path,
            state_dir,
            agent_host_db_path: default_vscode_agent_host_db_path(),
            workspaces_toml_path: default_workspaces_toml_path(),
            exclude_ids,
            store: IncrementalJsonlStore::new(CopilotParser),
            watermark: None,
            row_cache: HashMap::new(),
            ahp_record_cache: HashMap::new(),
            ahp_scan_at: None,
            ahp_prefixes: HashSet::new(),
            delegated_session_ids: HashSet::new(),
            agent_host_scan_at: None,
            host_has_local_turns: false,
            overlay_probes: HashMap::new(),
            agent_host_meta: HashMap::new(),
            registered_workspaces: Vec::new(),
        }
    }

    #[cfg(test)]
    pub fn with_agent_host_db_path(mut self, path: PathBuf) -> Self {
        self.agent_host_db_path = path;
        self
    }

    #[cfg(test)]
    pub fn with_workspaces_toml_path(mut self, path: PathBuf) -> Self {
        self.workspaces_toml_path = path;
        self
    }

    fn load_agent_host_metadata(&mut self, now: i64) {
        if let Some(last) = self.agent_host_scan_at
            && now - last < AGENT_HOST_DB_TTL_MS
        {
            return;
        }
        self.agent_host_scan_at = Some(now);
        self.registered_workspaces = load_registered_workspace_roots(&self.workspaces_toml_path);
        if !self.agent_host_db_path.is_file() {
            self.agent_host_meta.clear();
            return;
        }
        let Ok(conn) = open_readonly(&self.agent_host_db_path) else {
            return;
        };
        self.host_has_local_turns = conn.table_exists(None, "local_turns").unwrap_or(false);

        let mut owner_uri_to_workspace_paths: HashMap<String, Vec<String>> = HashMap::new();
        if conn.table_exists(None, "sessions_v2").unwrap_or(false)
            && let Ok(mut ws_stmt) = conn.prepare(
                "SELECT session_uri,
                        json_extract(payload, '$.data.workingDirectories'),
                        json_extract(payload, '$.data._meta.multiRoot.workspaceFile')
                 FROM sessions_v2
                 WHERE payload IS NOT NULL AND json_valid(payload)",
            )
            && let Ok(ws_rows) = ws_stmt.query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
        {
            let mut workspace_file_cache: HashMap<String, Vec<String>> = HashMap::new();
            for item in ws_rows.flatten() {
                let (session_uri, working_dirs_json, workspace_file_raw) = item;
                let paths = parse_session_v2_workspace_paths(
                    working_dirs_json.as_deref(),
                    workspace_file_raw.as_deref(),
                    &mut workspace_file_cache,
                );
                if !paths.is_empty() {
                    owner_uri_to_workspace_paths.insert(session_uri, paths);
                }
            }
        }
        let Ok(mut stmt) = conn.prepare(
            "SELECT owner_session_uri, origin, archived, provider_data, metadata, chat_uri
             FROM chats_v2
             WHERE tombstoned = 0",
        ) else {
            return;
        };
        let Ok(rows) = stmt.query_map([], |row| {
            Ok((
                row.get::<_, Option<String>>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<i64>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, String>(5)?,
            ))
        }) else {
            return;
        };

        struct ParsedAgentHostRow {
            chat_uri: String,
            sdk_id: String,
            owner_uri: Option<String>,
            origin_kind: Option<String>,
            title: Option<String>,
            archived: bool,
        }

        let mut parsed_rows: Vec<ParsedAgentHostRow> = Vec::new();
        let mut owner_uri_to_primary_sdk: HashMap<String, String> = HashMap::new();

        for item in rows.flatten() {
            let (owner_uri, origin_json, archived_int, provider_data_json, metadata_json, chat_uri) =
                item;
            let Some(pd_str) = provider_data_json else {
                continue;
            };
            let Ok(pd) = serde_json::from_str::<Value>(&pd_str) else {
                continue;
            };
            let Some(sdk_id) = pd
                .get("sdkSessionId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let origin_kind = origin_json.as_deref().and_then(|raw| {
                serde_json::from_str::<Value>(raw).ok().and_then(|v| {
                    v.get("kind")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
            });
            let title = metadata_json.as_deref().and_then(|raw| {
                serde_json::from_str::<Value>(raw).ok().and_then(|v| {
                    v.get("data")
                        .and_then(|d| d.get("summary").or_else(|| d.get("title")))
                        .or_else(|| v.get("summary").or_else(|| v.get("title")))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                })
            });
            let archived = archived_int.unwrap_or(0) != 0;
            if !matches!(origin_kind.as_deref(), Some("sideChat" | "tool"))
                && let Some(uri) = owner_uri.as_deref()
            {
                owner_uri_to_primary_sdk
                    .entry(uri.to_string())
                    .or_insert_with(|| sdk_id.to_string());
            }
            parsed_rows.push(ParsedAgentHostRow {
                chat_uri,
                sdk_id: sdk_id.to_string(),
                owner_uri,
                origin_kind,
                title,
                archived,
            });
        }

        let mut map = HashMap::new();
        for row in parsed_rows {
            let native_href = row
                .owner_uri
                .as_deref()
                .and_then(extract_owner_session_href);
            let parent_sdk_id = if row.origin_kind.as_deref() == Some("sideChat") {
                row.owner_uri
                    .as_deref()
                    .and_then(|uri| {
                        owner_uri_to_primary_sdk
                            .get(uri)
                            .cloned()
                            .or_else(|| extract_owner_session_id(uri))
                    })
                    .filter(|parent| parent != &row.sdk_id)
            } else {
                None
            };
            let workspace_paths = row
                .owner_uri
                .as_deref()
                .and_then(|uri| owner_uri_to_workspace_paths.get(uri))
                .cloned()
                .unwrap_or_default();
            map.insert(
                row.sdk_id,
                AgentHostChatMeta {
                    chat_uri: row.chat_uri,
                    title: row.title,
                    origin_kind: row.origin_kind,
                    archived: row.archived,
                    native_href,
                    parent_sdk_id,
                    workspace_paths,
                },
            );
        }
        self.agent_host_meta = map;
    }

    pub fn watermark(&self) -> Option<&SqliteWatermark> {
        self.watermark.as_ref()
    }

    pub fn restore_watermark(&mut self, wm: Option<SqliteWatermark>) {
        self.watermark = wm;
    }

    pub fn watch_paths(&self) -> Vec<PathBuf> {
        let mut paths = Vec::new();
        if self.copilot_dir.exists() {
            paths.push(self.copilot_dir.clone());
        }
        if let Some(dir) = self.agent_data_dir().filter(|dir| dir.is_dir()) {
            paths.push(dir);
        }
        paths
    }

    fn load_ahp_worker_prompt_prefixes(&mut self, now: i64) -> &HashSet<String> {
        if let Some(last) = self.ahp_scan_at
            && now - last < AHP_SCAN_TTL_MS
        {
            return &self.ahp_prefixes;
        }
        let mut out = HashSet::new();
        let threads_dir = self.runs_dir.join("threads");
        if threads_dir.is_dir()
            && let Ok(thread_entries) = fs::read_dir(&threads_dir)
        {
            for thread_entry in thread_entries.flatten() {
                let store_dir = thread_entry.path().join("ahp-action-store");
                if !store_dir.is_dir() {
                    continue;
                }
                let Ok(op_entries) = fs::read_dir(&store_dir) else {
                    continue;
                };
                for op_entry in op_entries.flatten() {
                    let record_path = op_entry.path().join("record.json");
                    let Ok(st) = fs::metadata(&record_path) else {
                        continue;
                    };
                    if !st.is_file() {
                        continue;
                    }
                    let mtime_ms = st.modified().map(system_time_to_ms).unwrap_or(0);
                    if let Some((cached_mtime, prefixes)) = self.ahp_record_cache.get(&record_path)
                        && *cached_mtime == mtime_ms
                    {
                        for p in prefixes {
                            out.insert(p.clone());
                        }
                        continue;
                    }
                    let read_len = st.len().min(AHP_HEADER_READ_BYTES);
                    if let Ok(buf) = read_byte_range(&record_path, 0, read_len) {
                        let header = String::from_utf8_lossy(&buf);
                        let prefixes = extract_recorded_input_prefixes_from_header(&header);
                        for p in &prefixes {
                            out.insert(p.clone());
                        }
                        self.ahp_record_cache
                            .insert(record_path, (mtime_ms, prefixes));
                    }
                }
            }
        }
        self.ahp_scan_at = Some(now);
        self.ahp_prefixes = out;
        if let Some(glade_root) = self.runs_dir.parent() {
            self.delegated_session_ids =
                load_delegated_ids_from_manifests_and_tombstones(glade_root, "ahp");
        }
        &self.ahp_prefixes
    }

    fn is_noise_row(&self, row: &CachedCopilotRow) -> bool {
        if self.exclude_ids.contains(&row.id)
            || self.delegated_session_ids.contains(&row.id)
            || is_noise_cwd(row.cwd.as_deref())
        {
            return true;
        }
        if let Some(summary) = &row.summary
            && !self.ahp_prefixes.is_empty()
        {
            let norm = truncate_chars(&normalize_whitespace(summary), 60);
            if norm.chars().count() >= 24 && self.ahp_prefixes.contains(&norm) {
                return true;
            }
        }
        false
    }

    fn refresh_sqlite_cache(&mut self) -> Result<(), ProviderDiagnostic> {
        let Some(probe) = probe_db_files(&self.db_path) else {
            self.row_cache.clear();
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
            source: "local:copilot".to_string(),
            code: if is_sqlite_locked_error(&e) {
                DiagnosticCode::Locked
            } else {
                DiagnosticCode::Error
            },
            message: e.to_string(),
        })?;
        let data_version = query_data_version(&conn);

        let can_incremental = self
            .watermark
            .as_ref()
            .is_some_and(|wm| wm.same_db_file(&probe) && wm.max_updated_at.is_some())
            && !self.row_cache.is_empty();

        if can_incremental {
            let max_iso = self
                .watermark
                .as_ref()
                .and_then(|wm| wm.max_updated_at.clone())
                .unwrap_or_default();

            let mut active_ids = HashSet::new();
            if let Ok(mut id_stmt) = conn.prepare("SELECT id FROM sessions")
                && let Ok(id_rows) = id_stmt.query_map([], |row| row.get::<_, String>(0))
            {
                for id in id_rows.flatten() {
                    active_ids.insert(id);
                }
                self.row_cache.retain(|k, _| active_ids.contains(k));
            }

            let mut stmt = conn
                .prepare(
                    "SELECT id, cwd, repository, summary, created_at, updated_at
                     FROM sessions
                     WHERE updated_at >= ?1
                     ORDER BY updated_at DESC",
                )
                .map_err(|e| ProviderDiagnostic {
                    source: "local:copilot".to_string(),
                    code: DiagnosticCode::Error,
                    message: e.to_string(),
                })?;
            let rows = stmt
                .query_map(params![max_iso], map_copilot_row)
                .map_err(|e| ProviderDiagnostic {
                    source: "local:copilot".to_string(),
                    code: DiagnosticCode::Error,
                    message: e.to_string(),
                })?;
            for row in rows.flatten() {
                self.row_cache.insert(row.id.clone(), row);
            }
        } else {
            self.row_cache.clear();
            let mut stmt = conn
                .prepare(
                    "SELECT id, cwd, repository, summary, created_at, updated_at
                     FROM sessions
                     ORDER BY updated_at DESC",
                )
                .map_err(|e| ProviderDiagnostic {
                    source: "local:copilot".to_string(),
                    code: DiagnosticCode::Error,
                    message: e.to_string(),
                })?;
            let rows = stmt
                .query_map([], map_copilot_row)
                .map_err(|e| ProviderDiagnostic {
                    source: "local:copilot".to_string(),
                    code: DiagnosticCode::Error,
                    message: e.to_string(),
                })?;
            for row in rows.flatten() {
                self.row_cache.insert(row.id.clone(), row);
            }
        }

        let max_updated = self.row_cache.values().map(|r| r.updated_at.clone()).max();
        self.watermark = Some(SqliteWatermark::from_probe(&probe, data_version, max_updated));
        Ok(())
    }

    pub fn list_sessions(
        &mut self,
        opts: &ListSessionsOptions,
    ) -> Result<Vec<LocalSessionSummary>, ProviderDiagnostic> {
        let now = opts.now_ms.unwrap_or_else(now_ms);
        self.load_ahp_worker_prompt_prefixes(now);
        self.load_agent_host_metadata(now);
        self.refresh_sqlite_cache()?;
        if self.row_cache.is_empty() {
            return Ok(Vec::new());
        }

        let cutoff_iso = epoch_ms_to_iso(now - opts.max_age_ms.unwrap_or(DEFAULT_MAX_AGE_MS));
        let limit = opts.limit.unwrap_or(DEFAULT_LIST_LIMIT);

        let mut rows: Vec<&CachedCopilotRow> = self
            .row_cache
            .values()
            .filter(|r| r.updated_at >= cutoff_iso)
            .collect();
        rows.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));

        let mut out = Vec::new();
        for row in rows {
            if out.len() >= limit {
                break;
            }
            if let Some(summary) = self.build_summary(row, now) {
                out.push(summary);
            }
        }
        Ok(out)
    }

    fn is_vscode_agent_host(&self, native_id: &str) -> bool {
        let path = self.state_dir.join(native_id).join("workspace.yaml");
        let Ok(content) = fs::read_to_string(&path) else {
            return false;
        };
        for raw_line in content.lines() {
            let line = raw_line.trim();
            if let Some(val) = line
                .strip_prefix("client_name:")
                .or_else(|| line.strip_prefix("last_client_name:"))
            {
                let cleaned = val.trim().trim_matches(|c| c == '\'' || c == '"');
                if cleaned == "vscode-agent-host" {
                    return true;
                }
            }
        }
        false
    }

    fn build_summary(&self, row: &CachedCopilotRow, now: i64) -> Option<LocalSessionSummary> {
        let native_id = row.id.trim();
        if native_id.is_empty() || !is_safe_id(native_id, false) || self.is_noise_row(row) {
            return None;
        }

        let ah_meta = self.agent_host_meta.get(native_id);
        if let Some(meta) = ah_meta
            && (meta.archived || meta.origin_kind.as_deref() == Some("tool"))
        {
            return None;
        }

        let is_side_chat = ah_meta
            .and_then(|m| m.origin_kind.as_deref())
            .is_some_and(|k| k == "sideChat");
        // Drop orphaned raw `<side-chat-context>` rows that lack an agent-host.db
        // record (no parent linkage or human title).
        if !is_side_chat
            && row
                .summary
                .as_deref()
                .is_some_and(is_raw_side_chat_summary)
        {
            return None;
        }

        let is_vscode = ah_meta.is_some() || self.is_vscode_agent_host(native_id);
        let (host, host_label) = if is_vscode {
            ("vscode-copilot", "VS Code Copilot")
        } else {
            ("copilot", "Copilot")
        };

        let mut workspace_paths = Vec::new();
        let mut seen_workspace_paths = HashSet::new();
        if let Some(cwd) = row.cwd.as_deref() {
            push_unique_workspace_path(&mut workspace_paths, &mut seen_workspace_paths, cwd);
        }
        if let Some(meta) = ah_meta {
            for path in &meta.workspace_paths {
                push_unique_workspace_path(&mut workspace_paths, &mut seen_workspace_paths, path);
            }
        }

        let repo = row
            .repository
            .as_deref()
            .filter(|r| r.contains('/'))
            .map(str::to_string);
        let project = repo
            .or_else(|| {
                workspace_paths.iter().find_map(|dir| {
                    match_registered_workspace_slug(dir, &self.registered_workspaces)
                        .or_else(|| resolve_git_repo_slug_from_dir(dir))
                })
            })
            .or_else(|| {
                row.cwd
                    .as_deref()
                    .or_else(|| workspace_paths.first().map(String::as_str))
                    .map(path_basename)
            })
            .unwrap_or_else(|| host_label.to_string());

        // Extract cross-harness `/bootstrap-antigravity-chat <uuid>` lineage
        // BEFORE title normalization strips leading slash tokens.
        let continued_from_ag = row
            .summary
            .as_deref()
            .and_then(extract_bootstrap_antigravity_uuid);

        let parent_ref = if is_side_chat {
            ah_meta
                .and_then(|m| m.parent_sdk_id.as_ref())
                .map(|parent_id| LocalSessionRef {
                    host: host.to_string(),
                    native_id: parent_id.clone(),
                    machine_id: None,
                })
        } else {
            None
        };

        let continued_from_ref = continued_from_ag.map(|uuid| LocalSessionRef {
            host: "antigravity".to_string(),
            native_id: uuid,
            machine_id: None,
        });

        let lineage = if parent_ref.is_some() || continued_from_ref.is_some() || is_side_chat {
            let fork_kind = if is_side_chat {
                Some(SessionForkKind::SideChat)
            } else if continued_from_ref.is_some() {
                Some(SessionForkKind::Bootstrap)
            } else {
                None
            };
            Some(LocalSessionLineage {
                parent_ref,
                continued_from_ref,
                fork_kind,
            })
        } else {
            None
        };

        let origin_kind = if is_side_chat {
            SessionOriginKind::SideChat
        } else {
            SessionOriginKind::Interactive
        };

        let cleaned_title = ah_meta
            .and_then(|m| m.title.as_deref())
            .map(normalize_whitespace)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                row.summary
                    .as_deref()
                    .map(clean_copilot_fallback_title)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| native_id.to_string())
            });
        let title = scrub_and_truncate_with_ellipsis(&cleaned_title, 82);

        let events_path = self.transcript_path(native_id).unwrap_or_default();
        let overlay = ah_meta.and_then(|meta| self.read_local_turn(meta));
        let tail = ending::inspect_tail(&events_path, now, &row.updated_at, overlay);
        let native_href = ah_meta.and_then(|m| m.native_href.clone());

        let local_cwd = row.cwd.clone().or_else(|| workspace_paths.first().cloned());
        let local = if local_cwd.is_some() || !workspace_paths.is_empty() || native_href.is_some() {
            Some(LocalSessionMetadata {
                cwd: local_cwd,
                workspace_paths: (!workspace_paths.is_empty()).then_some(workspace_paths),
                native_href,
            })
        } else {
            None
        };

        Some(LocalSessionSummary {
            host: host.to_string(),
            native_id: native_id.to_string(),
            host_label: host_label.to_string(),
            title,
            project: Some(project),
            status: tail.status,
            ending: Some(tail.ending),
            status_detail: tail.status_detail,
            updated_at: row.updated_at.clone(),
            created_at: row.created_at.clone(),
            model: None,
            summary: None,
            capabilities: SessionCapabilities::READ_ONLY_LOCAL,
            origin_kind: Some(origin_kind),
            non_interactive: Some(false),
            lineage,
            last_turn_duration_ms: tail.last_turn_duration_ms,
            error_retry_count: tail.error_retry_count,
            local,
        })
    }

    pub fn scan_delta(
        &mut self,
        opts: &ListSessionsOptions,
        known_ids: &HashSet<String>,
    ) -> Result<SqliteScanDelta<LocalSessionSummary>, ProviderDiagnostic> {
        let now = opts.now_ms.unwrap_or_else(now_ms);
        self.load_ahp_worker_prompt_prefixes(now);
        self.load_agent_host_metadata(now);

        let Some(probe) = probe_db_files(&self.db_path) else {
            self.row_cache.clear();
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
        let Some(max_iso) = prev_wm.max_updated_at.clone() else {
            return Ok(SqliteScanDelta::Full(self.list_sessions(opts)?));
        };

        let conn = open_readonly(&self.db_path).map_err(|e| ProviderDiagnostic {
            source: "local:copilot".to_string(),
            code: if is_sqlite_locked_error(&e) {
                DiagnosticCode::Locked
            } else {
                DiagnosticCode::Error
            },
            message: e.to_string(),
        })?;
        let data_version = query_data_version(&conn);

        let mut active_ids = HashSet::new();
        if let Ok(mut id_stmt) = conn.prepare("SELECT id FROM sessions")
            && let Ok(id_rows) = id_stmt.query_map([], |row| row.get::<_, String>(0))
        {
            for id in id_rows.flatten() {
                active_ids.insert(id);
            }
        }
        let removed_ids: Vec<String> = known_ids
            .iter()
            .filter(|id| !active_ids.contains(*id))
            .cloned()
            .collect();
        self.row_cache.retain(|k, _| active_ids.contains(k));

        let mut stmt = conn
            .prepare(
                "SELECT id, cwd, repository, summary, created_at, updated_at
                 FROM sessions
                 WHERE updated_at >= ?1
                 ORDER BY updated_at DESC",
            )
            .map_err(|e| ProviderDiagnostic {
                source: "local:copilot".to_string(),
                code: DiagnosticCode::Error,
                message: e.to_string(),
            })?;
        let rows: Vec<CachedCopilotRow> = stmt
            .query_map(params![&max_iso], map_copilot_row)
            .map_err(|e| ProviderDiagnostic {
                source: "local:copilot".to_string(),
                code: DiagnosticCode::Error,
                message: e.to_string(),
            })?
            .flatten()
            .collect();

        let rows_read = rows.len();
        let cutoff_iso = epoch_ms_to_iso(now - opts.max_age_ms.unwrap_or(DEFAULT_MAX_AGE_MS));
        let mut new_max = max_iso;
        let mut upserted = Vec::new();
        for row in rows {
            if row.updated_at > new_max {
                new_max = row.updated_at.clone();
            }
            if row.updated_at >= cutoff_iso
                && let Some(summary) = self.build_summary(&row, now)
            {
                upserted.push(summary);
            }
            self.row_cache.insert(row.id.clone(), row);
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

    pub(super) fn overlay_changed(&mut self, id: &str) -> bool {
        let probe = self
            .agent_host_meta
            .get(id)
            .and_then(|meta| self.local_turn_db(meta))
            .and_then(|db| probe_db_files(&db));
        if let Some(probe) = probe {
            if self.overlay_probes.get(id) == Some(&probe) {
                return false;
            }
            self.overlay_probes.insert(id.to_string(), probe);
            return true;
        }
        self.overlay_probes.remove(id).is_some()
    }

    pub(super) fn refresh_summary(&self, id: &str, now: i64) -> Option<LocalSessionSummary> {
        if let Some(row) = self.row_cache.get(id) {
            return self.build_summary(row, now);
        }
        self.build_summary(&self.read_session_row(id)?, now)
    }

    fn read_session_row(&self, id: &str) -> Option<CachedCopilotRow> {
        open_readonly(&self.db_path).ok()?.query_row(
            "SELECT id, cwd, repository, summary, created_at, updated_at FROM sessions WHERE id = ?1",
            [id], map_copilot_row,
        ).ok()
    }

    fn is_readable(&mut self, native_id: &str, now: i64) -> bool {
        if !is_safe_id(native_id, false) {
            return false;
        }
        self.load_ahp_worker_prompt_prefixes(now);
        self.load_agent_host_metadata(now);
        if self.exclude_ids.contains(native_id) || self.delegated_session_ids.contains(native_id) {
            return false;
        }
        let ah_meta = self.agent_host_meta.get(native_id);
        if let Some(meta) = ah_meta
            && (meta.archived || meta.origin_kind.as_deref() == Some("tool"))
        {
            return false;
        }
        let is_mapped_side_chat = ah_meta
            .and_then(|m| m.origin_kind.as_deref())
            .is_some_and(|k| k == "sideChat");
        if let Some(row) = self.row_cache.get(native_id) {
            if self.is_noise_row(row) {
                return false;
            }
            if !is_mapped_side_chat
                && let Some(summary) = row.summary.as_deref()
                && is_raw_side_chat_summary(summary)
            {
                return false;
            }
            return true;
        }
        if !self.db_path.is_file() {
            return true;
        }
        let Some(row) = self.read_session_row(native_id) else {
            return false;
        };
        if self.is_noise_row(&row) {
            return false;
        }
        if !is_mapped_side_chat
            && let Some(summary) = row.summary.as_deref()
            && is_raw_side_chat_summary(summary)
        {
            return false;
        }
        true
    }

    pub fn transcript_path(&self, native_id: &str) -> Option<PathBuf> {
        if !is_safe_id(native_id, false) {
            return None;
        }
        let candidate = self.state_dir.join(native_id).join("events.jsonl");
        let authorized = is_inside_root(&self.state_dir, &candidate)?;
        authorized.is_file().then_some(authorized)
    }

    pub fn sidecar_dir(&self, native_id: &str) -> Option<(PathBuf, PathBuf)> {
        if !is_safe_id(native_id, false) {
            return None;
        }
        let dir = self.state_dir.join(native_id).join("checkpoints");
        Some((self.state_dir.clone(), dir))
    }

    pub fn resolve_readable_session(&mut self, native_id: &str) -> Option<(PathBuf, Option<String>)> {
        let now = now_ms();
        if !self.is_readable(native_id, now) {
            return None;
        }
        let authorized = self.transcript_path(native_id)?;
        let repo_root = self
            .row_cache
            .get(native_id)
            .and_then(|r| r.cwd.clone())
            .or_else(|| {
                let conn = open_readonly(&self.db_path).ok()?;
                conn.query_row(
                    "SELECT cwd FROM sessions WHERE id = ?1 LIMIT 1",
                    params![native_id],
                    |row| row.get::<_, Option<String>>(0),
                )
                .ok()
                .flatten()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
            });
        Some((authorized, repo_root))
    }

    pub fn read_transcript(
        &mut self,
        host: &str,
        native_id: &str,
        opts: &ReadTranscriptOptions,
    ) -> TranscriptResult<LocalTranscriptPage> {
        let now = now_ms();
        if !self.is_readable(native_id, now) {
            return TranscriptResult::NotFound;
        }
        let Some(authorized) = self.transcript_path(native_id) else {
            return TranscriptResult::NotFound;
        };
        let (status, _) = inspect_copilot_tail_status(&authorized, now);
        self.store.read_page(
            &authorized,
            host,
            native_id,
            status == SessionStatus::Running,
            opts,
        )
    }

    pub fn read_transcript_delta(
        &mut self,
        native_id: &str,
        prev_cursor: Option<&JsonlCursor>,
    ) -> Option<JsonlDelta> {
        let now = now_ms();
        if !self.is_readable(native_id, now) {
            return None;
        }
        let authorized = self.transcript_path(native_id)?;
        // The unchanged fast path emits no turns; avoid parsing the SDK tail on every poll.
        let unchanged = prev_cursor.is_some_and(|cursor| {
            fs::metadata(&authorized).is_ok_and(|meta| {
                meta.len() == cursor.byte_offset
                    && super::jsonl::file_identity(&authorized, &meta) == cursor.file_identity
            })
        });
        let running =
            !unchanged && inspect_copilot_tail_status(&authorized, now).0 == SessionStatus::Running;
        self.store
            .read_delta(&authorized, prev_cursor, running)
            .ok()
    }
}

fn map_copilot_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<CachedCopilotRow> {
    let cwd = row
        .get::<_, Option<String>>(1)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let repository = row
        .get::<_, Option<String>>(2)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let summary = row
        .get::<_, Option<String>>(3)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let created_at = row
        .get::<_, Option<String>>(4)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let updated_at = row
        .get::<_, Option<String>>(5)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| epoch_ms_to_iso(0));
    Ok(CachedCopilotRow {
        id: row.get::<_, Option<String>>(0)?.unwrap_or_default(),
        cwd,
        repository,
        summary,
        created_at,
        updated_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn discovers_copilot_sessions_detects_permissions_and_filters_ahp_worker_prompts() {
        let dir = tempdir().unwrap();
        let runs_dir = dir.path().join("board-home").join("runs");
        let rec_dir = runs_dir
            .join("threads")
            .join("thr-1")
            .join("ahp-action-store")
            .join("op-1");
        fs::create_dir_all(&rec_dir).unwrap();
        fs::write(
            rec_dir.join("record.json"),
            r#"{"recordedInput":{"prompt":"Internal automated AHP worker delegation prompt for testing"}}"#,
        )
        .unwrap();

        let copilot_dir = dir.path().join("copilot");
        fs::create_dir_all(&copilot_dir).unwrap();
        let db = Connection::open(copilot_dir.join("session-store.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                cwd TEXT,
                repository TEXT,
                host_type TEXT,
                branch TEXT,
                summary TEXT,
                created_at TEXT,
                updated_at TEXT
            );",
        )
        .unwrap();
        let now_iso = epoch_ms_to_iso(now_ms());
        db.execute(
            "INSERT INTO sessions VALUES ('sess-1', '/tmp/demo', 'gladeai/glade-board', 'cli', 'main', 'Audit session provider', ?1, ?1)",
            params![now_iso],
        )
        .unwrap();
        db.execute(
            "INSERT INTO sessions VALUES ('sess-ahp', '/tmp/demo', 'gladeai/glade-board', 'cli', 'main', 'Internal automated AHP worker delegation prompt for testing', ?1, ?1)",
            params![now_iso],
        )
        .unwrap();
        drop(db);

        let state_dir = copilot_dir.join("session-state").join("sess-1");
        fs::create_dir_all(&state_dir).unwrap();
        let events_path = state_dir.join("events.jsonl");
        fs::write(
            &events_path,
            format!(
                "{}\n{}\n",
                json!({
                    "type": "user.message",
                    "id": "u1",
                    "timestamp": now_iso,
                    "data": { "content": "Check deployment" }
                }),
                json!({
                    "type": "permission.requested",
                    "timestamp": now_iso,
                    "data": {
                        "requestId": "perm-1",
                        "permissionRequest": { "toolName": "deployProd" }
                    }
                })
            ),
        )
        .unwrap();

        let mut provider = CopilotProvider::new(
            Some(copilot_dir),
            None,
            Some(dir.path().join("board-home")),
            HashSet::new(),
        )
        .with_agent_host_db_path(dir.path().join("missing-agent-host.db"));
        let listed = provider.list_sessions(&ListSessionsOptions::default()).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].native_id, "sess-1");
        assert_eq!(listed[0].status, SessionStatus::AwaitingInput);
        assert_eq!(
            listed[0].status_detail.as_deref(),
            Some("Waiting to approve deployProd")
        );

        let res = provider.read_transcript("copilot", "sess-1", &ReadTranscriptOptions::default());
        let TranscriptResult::Ok { page } = res else {
            panic!("expected ok");
        };
        assert_eq!(page.turns.len(), 1);
        assert_eq!(page.turns[0].text, "Check deployment");
    }

    #[test]
    fn classifies_vscode_agent_host_tracks_ask_user_and_running_and_filters_child_state_cwd() {
        let dir = tempdir().unwrap();
        let copilot_dir = dir.path().join("copilot");
        fs::create_dir_all(&copilot_dir).unwrap();
        let db = Connection::open(copilot_dir.join("session-store.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                cwd TEXT,
                repository TEXT,
                host_type TEXT,
                branch TEXT,
                summary TEXT,
                created_at TEXT,
                updated_at TEXT
            );",
        )
        .unwrap();
        let now_iso = epoch_ms_to_iso(now_ms());
        db.execute(
            "INSERT INTO sessions VALUES ('sess-vsc-ask', '/srv/demo/glade-board', 'gladeai/glade-board', 'github', 'main', 'Mode 1 sprint', ?1, ?1)",
            params![now_iso],
        )
        .unwrap();
        db.execute(
            "INSERT INTO sessions VALUES ('sess-vsc-run', '/srv/demo/glade-board', 'gladeai/glade-board', 'github', 'main', 'Active tool run', ?1, ?1)",
            params![now_iso],
        )
        .unwrap();
        db.execute(
            "INSERT INTO sessions VALUES ('sess-child', '/srv/demo/.copilot/session-state/parent/files', 'files', 'github', 'main', 'Child subagent', ?1, ?1)",
            params![now_iso],
        )
        .unwrap();
        drop(db);

        let ask_dir = copilot_dir.join("session-state").join("sess-vsc-ask");
        fs::create_dir_all(&ask_dir).unwrap();
        fs::write(
            ask_dir.join("workspace.yaml"),
            "id: sess-vsc-ask\nclient_name: vscode-agent-host\n",
        )
        .unwrap();
        fs::write(
            ask_dir.join("events.jsonl"),
            format!(
                "{}\n{}\n",
                json!({
                    "type": "assistant.turn_start",
                    "timestamp": now_iso,
                    "data": {}
                }),
                json!({
                    "type": "tool.execution_start",
                    "timestamp": now_iso,
                    "data": {
                        "toolCallId": "call-ask-1",
                        "toolName": "ask_user",
                        "arguments": { "message": "Confirm phase scope?" }
                    }
                })
            ),
        )
        .unwrap();

        let run_dir = copilot_dir.join("session-state").join("sess-vsc-run");
        fs::create_dir_all(&run_dir).unwrap();
        fs::write(
            run_dir.join("workspace.yaml"),
            "id: sess-vsc-run\nlast_client_name: vscode-agent-host\n",
        )
        .unwrap();
        // Put a >40KB blob before tool.execution_start so assistant.turn_start is older than 32KB
        let big_blob = json!({
            "type": "tool.execution_complete",
            "timestamp": now_iso,
            "data": { "toolCallId": "call-old", "result": "x".repeat(45_000) }
        });
        fs::write(
            run_dir.join("events.jsonl"),
            format!(
                "{}\n{}\n{}\n",
                json!({ "type": "assistant.turn_start", "timestamp": now_iso, "data": {} }),
                big_blob,
                json!({
                    "type": "tool.execution_start",
                    "timestamp": now_iso,
                    "data": { "toolCallId": "call-bash-1", "toolName": "bash" }
                })
            ),
        )
        .unwrap();

        let mut provider = CopilotProvider::new(
            Some(copilot_dir),
            Some(dir.path().join("runs")),
            None,
            HashSet::new(),
        )
        .with_agent_host_db_path(dir.path().join("missing-agent-host.db"));
        let listed = provider.list_sessions(&ListSessionsOptions::default()).unwrap();
        assert_eq!(listed.len(), 2, "child session-state cwd should be filtered");

        let ask = listed.iter().find(|s| s.native_id == "sess-vsc-ask").unwrap();
        assert_eq!(ask.host, "vscode-copilot");
        assert_eq!(ask.host_label, "VS Code Copilot");
        assert_eq!(ask.status, SessionStatus::AwaitingInput);
        assert_eq!(ask.status_detail.as_deref(), Some("Confirm phase scope?"));

        let run = listed.iter().find(|s| s.native_id == "sess-vsc-run").unwrap();
        assert_eq!(run.host, "vscode-copilot");
        assert_eq!(run.status, SessionStatus::Running);

        let TranscriptResult::Ok { page } =
            provider.read_transcript("vscode-copilot", "sess-vsc-ask", &ReadTranscriptOptions::default())
        else {
            panic!("expected transcript ok");
        };
        assert_eq!(page.host, "vscode-copilot");
    }

    #[test]
    fn enriches_vscode_titles_and_native_href_from_agent_host_db_and_filters_side_chats() {
        let dir = tempdir().unwrap();
        let copilot_dir = dir.path().join("copilot");
        fs::create_dir_all(&copilot_dir).unwrap();
        let db = Connection::open(copilot_dir.join("session-store.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                cwd TEXT,
                repository TEXT,
                host_type TEXT,
                branch TEXT,
                summary TEXT,
                created_at TEXT,
                updated_at TEXT
            );",
        )
        .unwrap();
        let now_iso = epoch_ms_to_iso(now_ms());
        db.execute(
            "INSERT INTO sessions VALUES ('sdk-main', '/srv/demo/glade-board', 'gladeai/glade-board', 'github', 'main', '/bootstrap-antigravity-chat Raw noisy prompt', ?1, ?1)",
            params![now_iso],
        )
        .unwrap();
        db.execute(
            "INSERT INTO sessions VALUES ('sdk-side', '/srv/demo/glade-board', 'gladeai/glade-board', 'github', 'main', '<side-chat-context>\nlength=210\nThis is a side conversation.', ?1, ?1)",
            params![now_iso],
        )
        .unwrap();
        db.execute(
            "INSERT INTO sessions VALUES ('sdk-tool', '/srv/demo/glade-board', 'gladeai/glade-board', 'github', 'main', 'Colleague review subagent', ?1, ?1)",
            params![now_iso],
        )
        .unwrap();
        db.execute(
            "INSERT INTO sessions VALUES ('sdk-archived', '/srv/demo/glade-board', 'gladeai/glade-board', 'github', 'main', 'Old archived session', ?1, ?1)",
            params![now_iso],
        )
        .unwrap();
        db.execute(
            "INSERT INTO sessions VALUES ('sdk-unmapped-side', '/srv/demo/glade-board', 'gladeai/glade-board', 'github', 'main', '<side-chat-context>\nlength=99', ?1, ?1)",
            params![now_iso],
        )
        .unwrap();
        db.execute(
            "INSERT INTO sessions VALUES ('sdk-unmapped-slash', '/srv/demo/glade-board', 'gladeai/glade-board', 'github', 'main', '/bootstrap-antigravity-chat 67bfa42a-ef4a-4c12-bc26-142395ec23b7 Clean trailing task', ?1, ?1)",
            params![now_iso],
        )
        .unwrap();
        drop(db);

        let ah_db_path = dir.path().join("agent-host.db");
        let ah_db = Connection::open(&ah_db_path).unwrap();
        ah_db
            .execute_batch(
                "CREATE TABLE chats_v2 (
                    chat_uri TEXT PRIMARY KEY,
                    owner_session_uri TEXT NOT NULL,
                    origin TEXT,
                    archived INTEGER NOT NULL DEFAULT 0,
                    provider_data TEXT,
                    metadata TEXT NOT NULL,
                    tombstoned INTEGER NOT NULL DEFAULT 0
                );",
            )
            .unwrap();
        ah_db
            .execute(
                "INSERT INTO chats_v2 VALUES ('ahp-chat://default/1', 'copilotcli:/owner-uuid-1', NULL, 0, '{\"sdkSessionId\":\"sdk-main\"}', '{\"data\":{\"summary\":\"VS Code Mode 1 and Workbench trust fixes\"}}', 0)",
                [],
            )
            .unwrap();
        ah_db
            .execute(
                "INSERT INTO chats_v2 VALUES ('ahp-chat://side/1', 'copilotcli:/owner-uuid-1', '{\"kind\":\"sideChat\"}', 0, '{\"sdkSessionId\":\"sdk-side\"}', '{\"data\":{\"summary\":\"Polish VS Code extension\"}}', 0)",
                [],
            )
            .unwrap();
        ah_db
            .execute(
                "INSERT INTO chats_v2 VALUES ('ahp-chat://tool/1', 'copilotcli:/owner-uuid-1', '{\"kind\":\"tool\"}', 0, '{\"sdkSessionId\":\"sdk-tool\"}', '{\"data\":{\"summary\":\"Subagent run\"}}', 0)",
                [],
            )
            .unwrap();
        ah_db
            .execute(
                "INSERT INTO chats_v2 VALUES ('ahp-chat://arch/1', 'copilotcli:/owner-uuid-2', '{\"kind\":\"user\"}', 1, '{\"sdkSessionId\":\"sdk-archived\"}', '{\"data\":{\"summary\":\"Archived chat\"}}', 0)",
                [],
            )
            .unwrap();
        drop(ah_db);

        let mut provider = CopilotProvider::new(
            Some(copilot_dir),
            Some(dir.path().join("runs")),
            None,
            HashSet::new(),
        )
        .with_agent_host_db_path(ah_db_path);
        let listed = provider.list_sessions(&ListSessionsOptions::default()).unwrap();
        assert_eq!(
            listed.len(),
            3,
            "mapped sideChat is preserved with parent lineage; tool, archived, and unmapped raw side-chat rows must be filtered"
        );

        let main_sess = listed.iter().find(|s| s.native_id == "sdk-main").unwrap();
        assert_eq!(main_sess.host, "vscode-copilot");
        assert_eq!(main_sess.title, "VS Code Mode 1 and Workbench trust fixes");
        assert_eq!(main_sess.origin_kind, Some(SessionOriginKind::Interactive));
        assert_eq!(
            main_sess.local.as_ref().and_then(|l| l.native_href.as_deref()),
            Some("agent-host-copilotcli:/owner-uuid-1")
        );

        let side_sess = listed.iter().find(|s| s.native_id == "sdk-side").unwrap();
        assert_eq!(side_sess.host, "vscode-copilot");
        assert_eq!(side_sess.title, "Polish VS Code extension");
        assert_eq!(side_sess.origin_kind, Some(SessionOriginKind::SideChat));
        let side_lineage = side_sess.lineage.as_ref().expect("side chat lineage");
        assert_eq!(side_lineage.fork_kind, Some(SessionForkKind::SideChat));
        assert_eq!(
            side_lineage.parent_ref.as_ref().map(|r| (r.host.as_str(), r.native_id.as_str())),
            Some(("vscode-copilot", "sdk-main"))
        );

        let slash_sess = listed
            .iter()
            .find(|s| s.native_id == "sdk-unmapped-slash")
            .unwrap();
        assert_eq!(slash_sess.title, "Clean trailing task");
        let boot_lineage = slash_sess.lineage.as_ref().expect("bootstrap lineage");
        assert_eq!(boot_lineage.fork_kind, Some(SessionForkKind::Bootstrap));
        assert_eq!(
            boot_lineage
                .continued_from_ref
                .as_ref()
                .map(|r| (r.host.as_str(), r.native_id.as_str())),
            Some(("antigravity", "67bfa42a-ef4a-4c12-bc26-142395ec23b7"))
        );

        // Mapped sideChat transcripts are readable for nested inspection.
        let side_state = provider.state_dir.join("sdk-side");
        fs::create_dir_all(&side_state).unwrap();
        fs::write(
            side_state.join("events.jsonl"),
            json!({
                "type": "user.message",
                "timestamp": now_iso,
                "data": { "content": "side chat message" }
            })
            .to_string()
                + "\n",
        )
        .unwrap();
        assert!(matches!(
            provider.read_transcript("vscode-copilot", "sdk-side", &ReadTranscriptOptions::default()),
            TranscriptResult::Ok { .. }
        ));

        // A10: tool, archived, and unmapped raw side-chat sessions cannot be read directly even when events.jsonl exists
        for hidden_id in ["sdk-tool", "sdk-archived", "sdk-unmapped-side"] {
            let state = provider.state_dir.join(hidden_id);
            fs::create_dir_all(&state).unwrap();
            fs::write(
                state.join("events.jsonl"),
                json!({
                    "type": "user.message",
                    "timestamp": now_iso,
                    "data": { "content": "hidden content" }
                })
                .to_string()
                    + "\n",
            )
            .unwrap();
            assert_eq!(
                provider.read_transcript("vscode-copilot", hidden_id, &ReadTranscriptOptions::default()),
                TranscriptResult::NotFound,
                "{hidden_id} must not be readable"
            );
        }
    }

    #[test]
    fn clears_ghost_ask_user_on_abort_and_turn_end_and_tracks_turn_metrics() {
        let dir = tempdir().unwrap();
        let events = dir.path().join("events.jsonl");
        let t0 = chrono::Utc::now() - chrono::Duration::seconds(10);
        let t1 = t0 + chrono::Duration::milliseconds(4_250);
        let now = now_ms();

        // 1. Aborted ask_user without tool.execution_complete must resolve to Idle.
        fs::write(
            &events,
            format!(
                "{}\n{}\n{}\n{}\n",
                json!({"type": "user.message", "timestamp": t0.to_rfc3339(), "data": {"content": "Help"}}),
                json!({"type": "tool.execution_start", "timestamp": t0.to_rfc3339(), "data": {"toolCallId": "call-ask-1", "toolName": "ask_user", "arguments": {"message": "Proceed?"}}}),
                json!({"type": "abort", "timestamp": t1.to_rfc3339(), "data": {"reason": "user_initiated"}}),
                json!({"type": "assistant.turn_end", "timestamp": t1.to_rfc3339(), "data": {}})
            ),
        )
        .unwrap();
        let res = inspect_copilot_tail(&events, now);
        assert_eq!(res.status, SessionStatus::Idle);
        assert_eq!(res.status_detail, None);

        // 2. Orphaned ask_user followed by assistant.turn_end clears pending_questions and records turn duration.
        fs::write(
            &events,
            format!(
                "{}\n{}\n{}\n{}\n",
                json!({"type": "user.message", "timestamp": t0.to_rfc3339(), "data": {"content": "Run check"}}),
                json!({"type": "session.error", "timestamp": t0.to_rfc3339(), "data": {"message": "transient retry"}}),
                json!({"type": "tool.execution_start", "timestamp": t0.to_rfc3339(), "data": {"toolCallId": "call-ask-2", "toolName": "ask_user", "arguments": {"message": "Still there?"}}}),
                json!({"type": "assistant.turn_end", "timestamp": t1.to_rfc3339(), "data": {}})
            ),
        )
        .unwrap();
        let res = inspect_copilot_tail(&events, now);
        assert_eq!(res.status, SessionStatus::Idle);
        assert_eq!(res.status_detail, None);
        assert_eq!(res.last_turn_duration_ms, Some(4_250));
        assert_eq!(res.error_retry_count, Some(1));

        // 3. Genuine live ask_user without abort or turn_end remains AwaitingInput.
        fs::write(
            &events,
            format!(
                "{}\n{}\n",
                json!({"type": "assistant.turn_start", "timestamp": t0.to_rfc3339(), "data": {}}),
                json!({"type": "tool.execution_start", "timestamp": t1.to_rfc3339(), "data": {"toolCallId": "call-ask-3", "toolName": "ask_user", "arguments": {"message": "Pick a color?"}}})
            ),
        )
        .unwrap();
        let res = inspect_copilot_tail(&events, now);
        assert_eq!(res.status, SessionStatus::AwaitingInput);
        assert_eq!(res.status_detail.as_deref(), Some("Pick a color?"));
    }

    #[test]
    fn detects_copilot_session_shutdown_and_ignores_stale_or_restarted_turns() {
        let dir = tempdir().unwrap();
        let events = dir.path().join("events.jsonl");
        let now = std::time::SystemTime::now();
        let past_iso = (chrono::Utc::now() - chrono::Duration::minutes(10)).to_rfc3339();
        let now_iso = chrono::Utc::now().to_rfc3339();

        // 1. Stale session.shutdown from 10m ago before `since` is ignored.
        fs::write(
            &events,
            format!("{{\"type\":\"session.shutdown\",\"timestamp\":\"{past_iso}\"}}\n"),
        )
        .unwrap();
        assert_eq!(detect_copilot_session_terminal_after(&events, now), None);

        // 2. Fresh session.shutdown after `since` is detected immediately.
        fs::write(
            &events,
            format!(
                "{{\"type\":\"assistant.turn_start\",\"timestamp\":\"{now_iso}\"}}\n\
                 {{\"type\":\"session.shutdown\",\"timestamp\":\"{now_iso}\"}}\n"
            ),
        )
        .unwrap();
        assert_eq!(
            detect_copilot_session_terminal_after(&events, now),
            Some("session.shutdown")
        );

        // 3. New assistant.turn_start after an earlier shutdown clears shut_down.
        fs::write(
            &events,
            format!(
                "{{\"type\":\"session.shutdown\",\"timestamp\":\"{past_iso}\"}}\n\
                 {{\"type\":\"assistant.turn_start\",\"timestamp\":\"{now_iso}\"}}\n"
            ),
        )
        .unwrap();
        assert_eq!(detect_copilot_session_terminal_after(&events, now), None);

        // 4. Terminal session.error outside an active turn is detected.
        fs::write(
            &events,
            format!(
                "{{\"type\":\"assistant.turn_start\",\"timestamp\":\"{now_iso}\"}}\n\
                 {{\"type\":\"assistant.turn_end\",\"timestamp\":\"{now_iso}\"}}\n\
                 {{\"type\":\"session.error\",\"timestamp\":\"{now_iso}\"}}\n"
            ),
        )
        .unwrap();
        assert_eq!(
            detect_copilot_session_terminal_after(&events, now),
            Some("session.error")
        );
    }

    /// Copilot writes `type` as the leading key; `json!` would sort keys, so build
    /// the envelope by hand.
    fn copilot_event(ty: &str, ts: &str, data: Value) -> String {
        format!("{{\"type\":\"{ty}\",\"timestamp\":\"{ts}\",\"data\":{data}}}\n")
    }

    #[test]
    fn fast_skips_binary_assets_and_hooks_without_dropping_turns() {
        let blob = "iVBORw0KGgo".repeat(20_000);
        let asset = |ts: &str| {
            copilot_event(
                "session.binary_asset",
                ts,
                json!({ "mimeType": "image/png", "data": blob.as_str() }),
            )
        };
        let lines = [
            copilot_event("session.start", "2026-12-01T00:00:00Z", json!({})),
            copilot_event(
                "user.message",
                "2026-12-01T00:00:01Z",
                json!({ "content": "Render the chart" }),
            ),
            asset("2026-12-01T00:00:02Z"),
            copilot_event(
                "hook.start",
                "2026-12-01T00:00:03Z",
                json!({ "hookType": "preToolUse", "input": blob.as_str() }),
            ),
            copilot_event("assistant.turn_start", "2026-12-01T00:00:04Z", json!({})),
            copilot_event(
                "tool.execution_start",
                "2026-12-01T00:00:05Z",
                json!({ "toolCallId": "c1", "toolName": "bash", "arguments": { "command": "ls" } }),
            ),
            copilot_event(
                "hook.end",
                "2026-12-01T00:00:06Z",
                json!({ "output": blob.as_str() }),
            ),
            copilot_event(
                "tool.execution_complete",
                "2026-12-01T00:00:07Z",
                json!({ "toolCallId": "c1", "result": blob.as_str() }),
            ),
            copilot_event(
                "assistant.message",
                "2026-12-01T00:00:08Z",
                json!({ "messageId": "m1", "content": "Here is the chart" }),
            ),
            asset("2026-12-01T00:00:09Z"),
            copilot_event(
                "user.message",
                "2026-12-01T00:00:10Z",
                json!({ "content": "Thanks" }),
            ),
            copilot_event(
                "tool.execution_start",
                "2026-12-01T00:00:11Z",
                json!({ "toolCallId": "c2", "toolName": "view", "arguments": { "path": "chart.png" } }),
            ),
            copilot_event(
                "tool.execution_complete",
                "2026-12-01T00:00:12Z",
                json!({ "toolCallId": "c2", "result": blob.as_str() }),
            ),
        ];

        let parser = CopilotParser;
        for skipped in [2, 3, 6, 9] {
            assert!(!parser.should_parse_line(lines[skipped].trim().as_bytes()));
        }
        for parsed in [1, 4, 5, 7, 8, 10] {
            assert!(parser.should_parse_line(lines[parsed].trim().as_bytes()));
        }
        // Non-leading `type` keys fall back to a full parse.
        assert!(parser.should_parse_line(br#"{"data":{},"type":"hook.start"}"#));

        // Reference: feed every line through the full parser with no pre-filter.
        let mut reference = parser.create_state();
        let mut offset = 0u64;
        for line in &lines {
            parser.feed_line(&mut reference, line.trim(), offset);
            offset += line.len() as u64;
        }
        let expected: Vec<(String, String)> = parser
            .snapshot(&reference, false)
            .into_iter()
            .map(|t| (t.turn.id, t.turn.text))
            .collect();

        let dir = tempdir().unwrap();
        let path = dir.path().join("events.jsonl");
        fs::write(&path, lines.concat()).unwrap();
        let mut store = IncrementalJsonlStore::new(CopilotParser);
        let TranscriptResult::Ok { page } = store.read_page(
            &path,
            "copilot",
            "sess-assets",
            false,
            &ReadTranscriptOptions {
                limit: Some(100),
                ..Default::default()
            },
        ) else {
            panic!("expected ok");
        };
        let got: Vec<(String, String)> = page
            .turns
            .iter()
            .map(|t| (t.id.clone(), t.text.clone()))
            .collect();
        assert_eq!(got, expected);
        assert_eq!(
            page.turns.iter().map(|t| t.text.as_str()).collect::<Vec<_>>(),
            vec![
                "Render the chart",
                "Ran 1 tool step",
                "Here is the chart",
                "Thanks",
                "Ran 1 tool step"
            ]
        );
        // The trailing completion goes through the timestamp-only fast path.
        let last = page.turns.last().unwrap();
        assert_eq!(last.status, Some(TurnStatus::Completed));
        assert_eq!(
            last.work.as_ref().and_then(|w| w.ended_at.as_deref()),
            Some("2026-12-01T00:00:12Z")
        );
    }

    #[test]
    fn pages_copilot_sessions_larger_than_read_cap_padded_with_binary_assets() {
        let blob = "A".repeat(20_000);
        let mut content = String::new();
        for n in 1..=10 {
            let ts = format!("2026-12-01T00:{n:02}:00Z");
            content.push_str(&copilot_event(
                "user.message",
                &ts,
                json!({ "content": format!("Prompt {n}") }),
            ));
            for _ in 0..3 {
                content.push_str(&copilot_event(
                    "session.binary_asset",
                    &ts,
                    json!({ "data": blob.as_str() }),
                ));
            }
            content.push_str(&copilot_event("hook.end", &ts, json!({ "output": "ok" })));
        }
        let max_read = 64 * 1024;
        assert!(content.len() as u64 > max_read);
        let dir = tempdir().unwrap();
        let path = dir.path().join("events.jsonl");
        fs::write(&path, &content).unwrap();

        let mut store = IncrementalJsonlStore::with_initial_tail_bytes(CopilotParser, 4096)
            .with_max_full_read_bytes(max_read);
        let mut before: Option<String> = None;
        let mut prompts: Vec<String> = Vec::new();
        for _ in 0..20 {
            let opts = ReadTranscriptOptions {
                limit: Some(5),
                before: before.take(),
                ..Default::default()
            };
            let res = store.read_page(&path, "copilot", "sess-big", false, &opts);
            let TranscriptResult::Ok { page } = res else {
                panic!("expected ok, got {res:?}");
            };
            let mut older: Vec<String> = page.turns.iter().map(|t| t.text.clone()).collect();
            older.extend(prompts);
            prompts = older;
            if !page.has_more {
                break;
            }
            before = page.next_cursor;
        }
        let expected: Vec<String> = (1..=10).map(|n| format!("Prompt {n}")).collect();
        assert_eq!(prompts, expected);
    }

    #[test]
    fn resolves_multiroot_vscode_project_from_working_directories_and_workspace_file() {
        let dir = tempdir().unwrap();
        let copilot_dir = dir.path().join("copilot");
        fs::create_dir_all(&copilot_dir).unwrap();

        // Real git repo for `workingDirectories` resolution (folder 2 behind a non-git wrapper).
        let git_repo_dir = dir.path().join("code").join("alpha-repo");
        fs::create_dir_all(git_repo_dir.join(".git")).unwrap();
        fs::write(
            git_repo_dir.join(".git").join("config"),
            "[remote \"origin\"]\n\turl = https://github.com/acme/alpha-repo.git\n",
        )
        .unwrap();

        // Registered Exo3 workspace root (no .git needed — matched via workspaces.toml)
        // plus a sibling directory whose name shares a string prefix (`locald-state`)
        // to verify component-boundary matching.
        let registered_dir = dir.path().join("code").join("locald");
        let sibling_prefix_dir = dir.path().join("code").join("locald-state");
        fs::create_dir_all(&registered_dir).unwrap();
        fs::create_dir_all(&sibling_prefix_dir).unwrap();

        // JSONC `.code-workspace` file with UTF-8 BOM, `//` comments, empty `uri` falling back
        // to `path`, remote URI skipped, relative `.`, absolute folder path, and trailing commas.
        let wrapper_dir = dir.path().join("workspaces").join("locald-wrapper");
        fs::create_dir_all(&wrapper_dir).unwrap();
        let ws_file = wrapper_dir.join("locald.code-workspace");
        let registered_json = serde_json::to_string(&registered_dir.to_string_lossy()).unwrap();
        fs::write(
            &ws_file,
            format!(
                "\u{feff}// Leading wrapper + main repository\n\
                 {{\n\
                   \"folders\": [\n\
                     {{ \"name\": \"Remote\", \"uri\": \"vscode-remote://ssh-remote+box/srv/app\" }},\n\
                     {{ \"name\": \"Notes\", \"uri\": \"\", \"path\": \".\", }},\n\
                     {{ \"name\": \"Repo\", \"path\": {registered_json}, }},\n\
                   ],\n\
                   /* comment with url-like text */\n\
                 }}\n"
            ),
        )
        .unwrap();

        let workspaces_toml = dir.path().join("workspaces.toml");
        fs::write(
            &workspaces_toml,
            format!(
                "version = 1\n\n[workspaces.\"acme/locald\"]\nroot = {}\n",
                serde_json::to_string(&registered_dir.to_string_lossy()).unwrap()
            ),
        )
        .unwrap();

        let db = Connection::open(copilot_dir.join("session-store.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                cwd TEXT,
                repository TEXT,
                host_type TEXT,
                branch TEXT,
                summary TEXT,
                created_at TEXT,
                updated_at TEXT
            );",
        )
        .unwrap();
        let now_iso = epoch_ms_to_iso(now_ms());
        // 1. Leading non-git cwd, real git repo in workingDirectories[1].
        db.execute(
            "INSERT INTO sessions VALUES ('sdk-multi-git', '/srv/notes-root', NULL, 'github', NULL, 'Multi-root git work', ?1, ?1)",
            params![now_iso],
        )
        .unwrap();
        // 2. Leading non-git cwd, deleted worktree in workingDirectories[1], live registered repo in .code-workspace.
        db.execute(
            "INSERT INTO sessions VALUES ('sdk-multi-ws', '/srv/locald-wrapper', NULL, 'github', NULL, 'Multi-root workspace file work', ?1, ?1)",
            params![now_iso],
        )
        .unwrap();
        // 3. Only sibling prefix dir (`locald-state`) — must NOT match `acme/locald`, falls back to basename.
        db.execute(
            "INSERT INTO sessions VALUES ('sdk-prefix-guard', '/srv/plain-notes', NULL, 'github', NULL, 'Prefix boundary check', ?1, ?1)",
            params![now_iso],
        )
        .unwrap();
        // 4. Corrupt sessions_v2 JSON payload — skipped cleanly, session still listed with cwd fallback.
        db.execute(
            "INSERT INTO sessions VALUES ('sdk-corrupt', '/srv/fallback-dir', NULL, 'github', NULL, 'Corrupt payload check', ?1, ?1)",
            params![now_iso],
        )
        .unwrap();
        drop(db);

        let ah_db_path = dir.path().join("agent-host.db");
        let ah_db = Connection::open(&ah_db_path).unwrap();
        ah_db
            .execute_batch(
                "CREATE TABLE chats_v2 (
                    chat_uri TEXT PRIMARY KEY,
                    owner_session_uri TEXT NOT NULL,
                    origin TEXT,
                    archived INTEGER NOT NULL DEFAULT 0,
                    provider_data TEXT,
                    metadata TEXT NOT NULL,
                    tombstoned INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE sessions_v2 (
                    session_uri TEXT PRIMARY KEY NOT NULL,
                    payload TEXT
                );",
            )
            .unwrap();

        let notes_dir = dir.path().join("notes-root");
        let plain_notes_dir = dir.path().join("plain-notes");
        fs::create_dir_all(&notes_dir).unwrap();
        fs::create_dir_all(&plain_notes_dir).unwrap();

        let notes_uri = url::Url::from_file_path(&notes_dir).unwrap().to_string();
        let plain_notes_uri = url::Url::from_file_path(&plain_notes_dir)
            .unwrap()
            .to_string();
        let wrapper_uri = url::Url::from_file_path(&wrapper_dir).unwrap().to_string();
        let git_repo_uri = url::Url::from_file_path(&git_repo_dir)
            .unwrap()
            .to_string()
            .replacen("file://", "FILE://", 1);
        let ws_file_uri = url::Url::from_file_path(&ws_file).unwrap().to_string();
        let deleted_wt_uri = url::Url::from_file_path(dir.path().join("deleted-worktree"))
            .unwrap()
            .to_string();
        let sibling_uri = url::Url::from_file_path(&sibling_prefix_dir)
            .unwrap()
            .to_string();

        ah_db
            .execute(
                "INSERT INTO chats_v2 VALUES ('ahp-chat://1', 'copilotcli:/own-1', NULL, 0, '{\"sdkSessionId\":\"sdk-multi-git\"}', '{\"data\":{\"summary\":\"Alpha multi-root\"}}', 0)",
                [],
            )
            .unwrap();
        ah_db
            .execute(
                "INSERT INTO sessions_v2 VALUES ('copilotcli:/own-1', ?1)",
                params![
                    json!({
                        "data": {
                            "workingDirectories": [
                                "vscode-remote://ssh-remote+box/srv/app",
                                "untitled:Untitled-1",
                                notes_uri,
                                git_repo_uri
                            ]
                        }
                    })
                    .to_string()
                ],
            )
            .unwrap();

        ah_db
            .execute(
                "INSERT INTO chats_v2 VALUES ('ahp-chat://2', 'copilotcli:/own-2', NULL, 0, '{\"sdkSessionId\":\"sdk-multi-ws\"}', '{\"data\":{\"summary\":\"Locald multi-root\"}}', 0)",
                [],
            )
            .unwrap();
        ah_db
            .execute(
                "INSERT INTO sessions_v2 VALUES ('copilotcli:/own-2', ?1)",
                params![
                    json!({
                        "data": {
                            "workingDirectories": [wrapper_uri, deleted_wt_uri],
                            "_meta": {
                                "multiRoot": {
                                    "workspaceFile": ws_file_uri
                                }
                            }
                        }
                    })
                    .to_string()
                ],
            )
            .unwrap();

        ah_db
            .execute(
                "INSERT INTO chats_v2 VALUES ('ahp-chat://3', 'copilotcli:/own-3', NULL, 0, '{\"sdkSessionId\":\"sdk-prefix-guard\"}', '{\"data\":{\"summary\":\"Prefix guard\"}}', 0)",
                [],
            )
            .unwrap();
        ah_db
            .execute(
                "INSERT INTO sessions_v2 VALUES ('copilotcli:/own-3', ?1)",
                params![
                    json!({
                        "data": {
                            "workingDirectories": [plain_notes_uri, sibling_uri]
                        }
                    })
                    .to_string()
                ],
            )
            .unwrap();

        ah_db
            .execute(
                "INSERT INTO chats_v2 VALUES ('ahp-chat://4', 'copilotcli:/own-4', NULL, 0, '{\"sdkSessionId\":\"sdk-corrupt\"}', '{\"data\":{\"summary\":\"Corrupt JSON\"}}', 0)",
                [],
            )
            .unwrap();
        ah_db
            .execute(
                "INSERT INTO sessions_v2 VALUES ('copilotcli:/own-4', '{not valid json')",
                [],
            )
            .unwrap();
        drop(ah_db);

        let mut provider = CopilotProvider::new(
            Some(copilot_dir),
            Some(dir.path().join("runs")),
            None,
            HashSet::new(),
        )
        .with_agent_host_db_path(ah_db_path)
        .with_workspaces_toml_path(workspaces_toml);

        let listed = provider
            .list_sessions(&ListSessionsOptions::default())
            .unwrap();

        let multi_git = listed
            .iter()
            .find(|s| s.native_id == "sdk-multi-git")
            .unwrap();
        assert_eq!(multi_git.project.as_deref(), Some("acme/alpha-repo"));
        let git_paths = multi_git
            .local
            .as_ref()
            .and_then(|l| l.workspace_paths.as_ref())
            .unwrap();
        assert!(
            git_paths
                .iter()
                .all(|p| !p.contains("vscode-remote") && !p.contains("untitled:")),
            "non-file URIs must be ignored rather than turned into bogus local paths: {git_paths:?}"
        );
        assert!(
            git_paths.contains(&notes_dir.to_string_lossy().to_string()),
            "workspace_paths should include leading workingDirectory: {git_paths:?}"
        );
        assert!(
            git_paths.contains(&git_repo_dir.to_string_lossy().to_string()),
            "workspace_paths should include git repo workingDirectory: {git_paths:?}"
        );

        let multi_ws = listed
            .iter()
            .find(|s| s.native_id == "sdk-multi-ws")
            .unwrap();
        assert_eq!(multi_ws.project.as_deref(), Some("acme/locald"));
        let ws_paths = multi_ws
            .local
            .as_ref()
            .and_then(|l| l.workspace_paths.as_ref())
            .unwrap();
        assert!(
            ws_paths.contains(&registered_dir.to_string_lossy().to_string()),
            "workspace_paths should include folder roots from .code-workspace: {ws_paths:?}"
        );
        assert!(
            ws_paths.contains(&wrapper_dir.to_string_lossy().to_string()),
            "workspace_paths should resolve relative `.` folder against workspace file dir: {ws_paths:?}"
        );

        let prefix_guard = listed
            .iter()
            .find(|s| s.native_id == "sdk-prefix-guard")
            .unwrap();
        assert_eq!(prefix_guard.project.as_deref(), Some("plain-notes"));

        let corrupt = listed
            .iter()
            .find(|s| s.native_id == "sdk-corrupt")
            .unwrap();
        assert_eq!(corrupt.project.as_deref(), Some("fallback-dir"));
    }
}
