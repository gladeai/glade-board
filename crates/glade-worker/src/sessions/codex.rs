use super::{
    jsonl::{
        IncrementalJsonlStore, IncrementalParser, IndexedTurn, JsonlCursor, JsonlDelta,
        read_byte_range, top_level_json_string_field,
    },
    paths::{
        is_inside_root, is_noise_cwd, parse_github_slug_from_origin_url, path_basename,
        resolve_projects_for_workspace_paths,
    },
    scrub::scrub_and_truncate_with_ellipsis,
    sqlite_watermark::{
        SqliteScanDelta, SqliteWatermark, is_sqlite_locked_error, open_readonly, probe_db_files,
        query_data_version,
    },
    types::{
        DEFAULT_LIST_LIMIT, DEFAULT_MAX_AGE_MS, DiagnosticCode, EndingSource, ListSessionsOptions,
        LocalSessionMetadata, LocalSessionSummary, LocalTranscriptPage, PendingPromptProjection,
        PromptKind, ProviderDiagnostic, ReadTranscriptOptions, SessionActivity,
        SessionCapabilities, SessionEndingProjection, TranscriptResult, TranscriptTurn,
        TranscriptTurnRole, TurnOutcome, TurnStatus, WorkBlockMeta, WorkStepKind, WorkStepSummary,
        epoch_ms_to_iso, is_safe_id, normalize_whitespace, now_ms, system_time_to_ms,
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

fn find_newest_codex_state_db(codex_dir: &Path) -> Option<PathBuf> {
    if !codex_dir.is_dir() {
        return None;
    }
    let entries = fs::read_dir(codex_dir).ok()?;
    let mut best: Option<(u64, PathBuf)> = None;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let Some(rest) = name_str.strip_prefix("state_") else {
            continue;
        };
        let Some(digits) = rest.strip_suffix(".sqlite") else {
            continue;
        };
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let Ok(num) = digits.parse::<u64>() else {
            continue;
        };
        if best.as_ref().is_none_or(|(best_n, _)| num > *best_n) {
            best = Some((num, entry.path()));
        }
    }
    best.map(|(_, p)| p)
}

fn is_codex_injected_preamble(text: &str) -> bool {
    let trimmed = text.trim();
    trimmed.starts_with("# AGENTS.md instructions")
        || trimmed.starts_with("<environment_context>")
        || trimmed.starts_with("<permissions instructions>")
        || trimmed.starts_with("<INSTRUCTIONS>")
}

fn extract_codex_cmd_label(raw_input: &str) -> Option<String> {
    let idx = raw_input.find("cmd:")?;
    let rest = raw_input[idx + "cmd:".len()..].trim_start();
    let after_quote = rest.strip_prefix('"')?;
    let close = after_quote.find('"')?;
    let cmd = &after_quote[..close];
    if cmd.is_empty() || cmd.chars().count() > 90 {
        return None;
    }
    Some(cmd.to_string())
}

fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for byte in s.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

struct PendingCodexWork {
    byte_offset: u64,
    id: String,
    started_at: String,
    last_at: String,
    steps: Vec<WorkStepSummary>,
}

pub struct CodexParserState {
    turns: Vec<IndexedTurn>,
    pending: Option<PendingCodexWork>,
}

fn materialize_codex_work(
    pending: &PendingCodexWork,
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
            author: "Codex".to_string(),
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

fn flush_codex_work(state: &mut CodexParserState, final_status: TurnStatus, ended_at: Option<&str>) {
    if let Some(pending) = state.pending.take()
        && !pending.steps.is_empty()
    {
        state
            .turns
            .push(materialize_codex_work(&pending, final_status, ended_at));
    }
}

pub(crate) fn codex_should_parse_line(raw: &[u8]) -> bool {
    let trimmed = raw.trim_ascii_start();
    if trimmed.first().copied() != Some(b'{') {
        return false;
    }
    match top_level_json_string_field(trimmed, b"type") {
        Some(b"response_item") => true,
        Some(b"event_msg") => {
            // Fast-skip noisy `event_msg` `item_completed` payloads via key-anchored scan
            // of the nested `payload` object rather than substring matching on prose.
            if let Some(payload_pos) = find_top_level_key_value_start(trimmed, b"payload")
                && let Some(payload_ty) =
                    top_level_json_string_field(&trimmed[payload_pos..], b"type")
            {
                return payload_ty != b"item_completed";
            }
            true
        }
        Some(_) => false,
        None => true,
    }
}

fn find_top_level_key_value_start(raw: &[u8], target_key: &[u8]) -> Option<usize> {
    if raw.first().copied() != Some(b'{') {
        return None;
    }
    let mut i = 1usize;
    let mut depth = 1usize;
    while i < raw.len() {
        while i < raw.len() && raw[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= raw.len() {
            return None;
        }
        if depth == 1 && raw[i] == b'"' {
            let key_start = i + 1;
            i += 1;
            let mut has_escape = false;
            while i < raw.len() && raw[i] != b'"' {
                if raw[i] == b'\\' {
                    has_escape = true;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if i >= raw.len() {
                return None;
            }
            let key = &raw[key_start..i];
            i += 1;
            while i < raw.len() && raw[i].is_ascii_whitespace() {
                i += 1;
            }
            if raw.get(i).copied() != Some(b':') {
                return None;
            }
            i += 1;
            while i < raw.len() && raw[i].is_ascii_whitespace() {
                i += 1;
            }
            if !has_escape && key == target_key {
                return Some(i);
            }
            continue;
        }
        match raw[i] {
            b'"' => {
                i += 1;
                while i < raw.len() && raw[i] != b'"' {
                    if raw[i] == b'\\' {
                        i += 2;
                    } else {
                        i += 1;
                    }
                }
                if i < raw.len() {
                    i += 1;
                }
            }
            b'{' | b'[' => {
                depth += 1;
                i += 1;
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return None;
                }
                i += 1;
            }
            _ => i += 1,
        }
    }
    None
}

pub struct CodexParser;

impl IncrementalParser for CodexParser {
    type State = CodexParserState;

    fn create_state(&self) -> Self::State {
        CodexParserState {
            turns: Vec::new(),
            pending: None,
        }
    }

    fn should_parse_line(&self, raw: &[u8]) -> bool {
        codex_should_parse_line(raw)
    }

    fn feed_line(&self, state: &mut Self::State, line: &str, byte_offset: u64) {
        if !line.starts_with('{') {
            return;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            return;
        };
        let ty = entry.get("type").and_then(Value::as_str).unwrap_or("");
        let at = entry
            .get("timestamp")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| epoch_ms_to_iso(0));
        let Some(payload) = entry.get("payload").and_then(Value::as_object) else {
            return;
        };
        let payload_type = payload.get("type").and_then(Value::as_str).unwrap_or("");

        if ty == "response_item" && payload_type == "message" {
            let role_str = payload.get("role").and_then(Value::as_str).unwrap_or("");
            let role = match role_str {
                "user" => TranscriptTurnRole::User,
                "assistant" => TranscriptTurnRole::Assistant,
                _ => return,
            };
            let parts = payload
                .get("content")
                .and_then(Value::as_array)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let mut chunks = Vec::new();
            for p in parts {
                if let Some(t) = p.get("text").and_then(Value::as_str).map(str::trim)
                    && !t.is_empty()
                {
                    chunks.push(t);
                }
            }
            let body = chunks.join("\n\n").trim().to_string();
            if body.is_empty() {
                return;
            }
            if role == TranscriptTurnRole::User && is_codex_injected_preamble(&body) {
                return;
            }

            flush_codex_work(state, TurnStatus::Completed, Some(&at));
            let id = payload
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("codex-b-{byte_offset}"));
            state.turns.push(IndexedTurn {
                byte_offset,
                turn: TranscriptTurn {
                    id,
                    role,
                    author: if role == TranscriptTurnRole::User {
                        "You".to_string()
                    } else {
                        "Codex".to_string()
                    },
                    at,
                    text: body,
                    status: None,
                    work: None,
                    question: None,
                    segments: None,
                    meta: None,
                },
            });
        } else if ty == "response_item"
            && (payload_type == "custom_tool_call" || payload_type == "function_call")
        {
            let name = payload
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("tool");
            let raw_input = payload
                .get("input")
                .and_then(Value::as_str)
                .or_else(|| payload.get("arguments").and_then(Value::as_str))
                .unwrap_or("");
            let label = match extract_codex_cmd_label(raw_input) {
                Some(cmd) => format!("$ {cmd}"),
                None => format!("Called {name}"),
            };
            let pending = state.pending.get_or_insert_with(|| PendingCodexWork {
                byte_offset,
                id: format!("codex-work-b-{byte_offset}"),
                started_at: at.clone(),
                last_at: at.clone(),
                steps: Vec::new(),
            });
            pending.last_at = at.clone();
            pending.steps.push(WorkStepSummary {
                id: format!("tool-b-{byte_offset}"),
                kind: if name == "exec" {
                    WorkStepKind::Command
                } else {
                    WorkStepKind::Tool
                },
                label,
                detail: None,
                at,
            });
        } else if ty == "event_msg" && payload_type == "turn_aborted" {
            flush_codex_work(state, TurnStatus::Completed, Some(&at));
            let reason = payload
                .get("reason")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Turn interrupted");
            state.turns.push(IndexedTurn {
                byte_offset,
                turn: TranscriptTurn {
                    id: format!("aborted-b-{byte_offset}"),
                    role: TranscriptTurnRole::System,
                    author: "Codex".to_string(),
                    at,
                    text: reason.to_string(),
                    status: Some(TurnStatus::Failed),
                    work: None,
                    question: None,
                    segments: None,
                    meta: None,
                },
            });
        }
    }

    fn snapshot(&self, state: &Self::State, is_running: bool) -> Vec<IndexedTurn> {
        let mut out = state.turns.clone();
        if let Some(pending) = &state.pending
            && !pending.steps.is_empty()
        {
            out.push(materialize_codex_work(
                pending,
                if is_running {
                    TurnStatus::Running
                } else {
                    TurnStatus::Completed
                },
                None,
            ));
        }
        out
    }
}

const TAIL_WINDOW_BYTES: u64 = 64 * 1024;
const RUNNING_FRESHNESS_MS: i64 = 5 * 60_000;

fn codex_prompt(
    name: &str,
    payload: &Value,
    call_id: Option<&str>,
    at: &str,
) -> Option<PendingPromptProjection> {
    let (kind, fallback) = match name {
        "request_user_input" | "request_user_input_request" | "ask_user" => {
            (PromptKind::AskUser, "Waiting for your answer")
        }
        "exec_approval_request"
        | "apply_patch_approval_request"
        | "approval_request"
        | "request_permissions"
        | "request_permissions_request" => (PromptKind::Permission, "Waiting for approval"),
        _ => return None,
    };
    // Response items encode function arguments as JSON strings; event_msg uses fields directly.
    let args = payload
        .get("arguments")
        .or_else(|| payload.get("input"))
        .unwrap_or(payload);
    let decoded = args
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let args = decoded.as_ref().unwrap_or(args);
    let question = args["questions"].get(0).unwrap_or(args);
    let title = [
        "question",
        "title",
        "message",
        "reason",
        "justification",
        "header",
    ]
    .iter()
    .find_map(|key| question[*key].as_str().filter(|s| !s.trim().is_empty()))
    .unwrap_or(fallback);
    let options = ["options", "choices", "available_decisions"]
        .iter()
        .find_map(|key| question[*key].as_array())
        .map(|values| {
            values
                .iter()
                .filter_map(|v| v.as_str().or_else(|| v["label"].as_str()))
                .map(str::to_owned)
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty());
    Some(PendingPromptProjection {
        kind,
        tool_call_id: call_id.map(str::to_owned),
        title: title.to_owned(),
        options,
        multi_select: question["multi_select"]
            .as_bool()
            .or_else(|| question["multiSelect"].as_bool()),
        raised_at: at.to_owned(),
    })
}

#[derive(Default)]
struct CodexTurn {
    id: Option<String>,
    at: Option<String>,
    started: bool,
    open_tools: HashSet<String>,
    prompts: Vec<PendingPromptProjection>,
    outcome: Option<TurnOutcome>,
    error: Option<String>,
}

impl CodexTurn {
    fn record(&mut self, entry: &Value, fallback_at: &str) {
        let payload = &entry["payload"];
        let ty = entry["type"].as_str().unwrap_or_default();
        let event = payload["type"].as_str().unwrap_or_default();
        let at = entry["timestamp"].as_str().unwrap_or(fallback_at);
        let turn_id = payload["turn_id"].as_str();
        let call_id = payload["call_id"]
            .as_str()
            .or_else(|| payload["request_id"].as_str())
            .or_else(|| payload["item"]["id"].as_str());
        let prompt = match (ty, event) {
            ("event_msg", _) => codex_prompt(event, payload, call_id, at),
            ("response_item", "function_call" | "custom_tool_call") => codex_prompt(
                payload["name"].as_str().unwrap_or_default(),
                payload,
                call_id,
                at,
            ),
            _ => None,
        };
        let changed = self.id.as_deref().zip(turn_id).is_some_and(|(a, b)| a != b);
        match (ty, event) {
            ("event_msg", "turn_started" | "task_started") => {
                *self = Self {
                    started: true,
                    ..Self::default()
                };
            }
            ("turn_context", _) if turn_id.is_some() => {
                if changed {
                    *self = Self::default();
                }
                self.started = self.outcome.is_none();
            }
            ("event_msg", "user_message") | ("response_item", "message")
                if event == "user_message" || payload["role"] == "user" =>
            {
                // A user message often follows task_started, but can also open a new turn alone.
                if changed || self.outcome.is_some() {
                    *self = Self::default();
                }
                self.started = true;
                self.open_tools.clear();
                self.prompts.clear();
            }
            // Delayed results from older turns must not finish the current turn.
            _ if changed && self.started => return,
            ("event_msg", "thread_rolled_back") | ("compacted", _) => *self = Self::default(),
            ("event_msg", "task_complete" | "turn_complete" | "turn_completed") => {
                self.finish(TurnOutcome::Completed);
            }
            ("response_item", "message")
                if payload["role"] == "assistant"
                    && payload["phase"] == "final_answer"
                    && (payload["status"].is_null() || payload["status"] == "completed") =>
            {
                self.finish(TurnOutcome::Completed);
            }
            ("event_msg", "turn_aborted" | "task_aborted" | "turn_interrupted") => {
                self.finish(TurnOutcome::Aborted);
            }
            ("event_msg", "error" | "turn_failed" | "task_failed") => {
                self.finish(TurnOutcome::Failed);
                self.error = Some(
                    payload["message"]
                        .as_str()
                        .or_else(|| payload["error"]["message"].as_str())
                        .or_else(|| payload["error"].as_str())
                        .unwrap_or("Codex turn failed")
                        .to_owned(),
                );
            }
            ("response_item", "function_call_output" | "custom_tool_call_output")
            | (
                "event_msg",
                "exec_command_end"
                | "patch_apply_end"
                | "mcp_tool_call_end"
                | "request_user_input_response"
                | "request_permissions_response"
                | "exec_approval_response"
                | "apply_patch_approval_response"
                | "approval_response"
                | "item_completed",
            ) => {
                if changed || !self.open_tools.remove(call_id.unwrap_or_default()) {
                    return;
                }
                self.prompts
                    .retain(|p| p.tool_call_id.as_deref() != call_id);
            }
            ("response_item", "function_call" | "custom_tool_call")
            | (
                "event_msg",
                "exec_command_begin" | "patch_apply_begin" | "mcp_tool_call_begin" | "item_started",
            ) => {
                self.open_tool(call_id, prompt, changed);
            }
            _ if prompt.is_some() => self.open_tool(call_id, prompt, changed),
            _ => return,
        }
        if let Some(id) = turn_id {
            self.id = Some(id.to_owned());
        }
        self.at = Some(at.to_owned());
    }

    fn open_tool(
        &mut self,
        call_id: Option<&str>,
        prompt: Option<PendingPromptProjection>,
        changed: bool,
    ) {
        if changed || self.outcome.is_some() {
            *self = Self::default();
        }
        self.open_tools
            .insert(call_id.unwrap_or_default().to_owned());
        self.prompts
            .retain(|p| p.tool_call_id.as_deref() != call_id);
        self.prompts.extend(prompt);
    }

    fn finish(&mut self, outcome: TurnOutcome) {
        *self = Self {
            id: self.id.take(),
            outcome: Some(outcome),
            ..Self::default()
        };
    }

    fn ending(mut self, fresh: bool, fallback_at: &str) -> SessionEndingProjection {
        let activity = if self.outcome.is_some() {
            SessionActivity::Ended
        } else if fresh && (self.started || !self.open_tools.is_empty()) {
            SessionActivity::Running
        } else {
            SessionActivity::Idle
        };
        let ending = SessionEndingProjection::new(
            EndingSource::CodexRollout,
            self.at.unwrap_or_else(|| fallback_at.to_owned()),
            self.id,
            activity,
            self.outcome.unwrap_or(TurnOutcome::Unknown),
        );
        if let Some(prompt) = self.prompts.pop() {
            ending.with_prompt(prompt)
        } else if let Some(error) = self.error {
            ending.with_error(&error)
        } else {
            ending
        }
    }
}

fn inspect_codex_tail(path: &Path, now: i64, fallback_at: &str) -> Option<SessionEndingProjection> {
    let meta = fs::metadata(path).ok()?;
    let size = meta.len();
    let start = size.saturating_sub(TAIL_WINDOW_BYTES);
    let bytes = read_byte_range(path, start, size - start).ok()?;
    let mut lines = bytes.split(|b| *b == b'\n');
    if start > 0 {
        lines.next(); // The window can begin in the middle of a JSON record.
    }
    let mut turn = CodexTurn::default();
    for line in lines.filter(|line| !line.trim_ascii().is_empty()) {
        if let Ok(entry) = serde_json::from_slice::<Value>(line)
            && entry["type"].is_string()
            && entry["payload"].is_object()
        {
            turn.record(&entry, fallback_at);
        } else {
            // Do not present an earlier completion if the newest record is unreadable.
            turn = CodexTurn::default();
        }
    }
    let mtime = meta.modified().ok().map(system_time_to_ms);
    let fresh = mtime.is_some_and(|ms| now.saturating_sub(ms) < RUNNING_FRESHNESS_MS);
    Some(turn.ending(fresh, fallback_at))
}

#[derive(Debug, Clone)]
struct CachedCodexRow {
    id: String,
    title: String,
    name: String,
    preview: String,
    source: String,
    cwd: Option<String>,
    git_origin_url: Option<String>,
    updated_at: i64,
    created_at: i64,
    rollout_path: Option<String>,
}

pub struct CodexProvider {
    pub codex_dir: PathBuf,
    pub sessions_dir: PathBuf,
    pub exclude_ids: HashSet<String>,
    store: IncrementalJsonlStore<CodexParser>,
    watermark: Option<SqliteWatermark>,
    row_cache: HashMap<String, CachedCodexRow>,
}

impl CodexProvider {
    pub fn new(codex_dir: Option<PathBuf>, exclude_ids: HashSet<String>) -> Self {
        let resolved_dir = codex_dir
            .or_else(|| {
                env::var("CODEX_HOME")
                    .ok()
                    .filter(|s| !s.trim().is_empty())
                    .map(PathBuf::from)
            })
            .unwrap_or_else(|| user_home_dir().join(".codex"));
        let sessions_dir = resolved_dir.join("sessions");
        Self {
            codex_dir: resolved_dir,
            sessions_dir,
            exclude_ids,
            store: IncrementalJsonlStore::new(CodexParser),
            watermark: None,
            row_cache: HashMap::new(),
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
        if self.codex_dir.exists() {
            paths.push(self.codex_dir.clone());
        }
        paths
    }

    fn is_noise_row(&self, row: &CachedCodexRow) -> bool {
        if self.exclude_ids.contains(&row.id) {
            return true;
        }
        if row.source == "exec" || row.source.contains("subagent") {
            return true;
        }
        is_noise_cwd(row.cwd.as_deref())
    }

    fn refresh_sqlite_cache(&mut self) -> Result<(), ProviderDiagnostic> {
        let Some(db_path) = find_newest_codex_state_db(&self.codex_dir) else {
            self.row_cache.clear();
            self.watermark = None;
            return Ok(());
        };
        let Some(probe) = probe_db_files(&db_path) else {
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

        let conn = open_readonly(&db_path).map_err(|e| ProviderDiagnostic {
            source: "local:codex".to_string(),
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
            let max_sec = self
                .watermark
                .as_ref()
                .and_then(|wm| wm.max_updated_at.as_deref())
                .and_then(|s| s.parse::<i64>().ok())
                .unwrap_or(0);

            let mut active_ids = HashSet::new();
            if let Ok(mut id_stmt) = conn.prepare("SELECT id FROM threads WHERE archived = 0")
                && let Ok(id_rows) = id_stmt.query_map([], |row| row.get::<_, String>(0))
            {
                for id in id_rows.flatten() {
                    active_ids.insert(id);
                }
                self.row_cache.retain(|k, _| active_ids.contains(k));
            }

            let mut stmt = conn
                .prepare(
                    "SELECT id, title, name, preview, source, cwd, git_origin_url, updated_at, created_at, rollout_path
                     FROM threads
                     WHERE archived = 0 AND updated_at >= ?1
                     ORDER BY updated_at DESC",
                )
                .map_err(|e| ProviderDiagnostic {
                    source: "local:codex".to_string(),
                    code: DiagnosticCode::Error,
                    message: e.to_string(),
                })?;
            let rows = stmt
                .query_map(params![max_sec], map_codex_row)
                .map_err(|e| ProviderDiagnostic {
                    source: "local:codex".to_string(),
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
                    "SELECT id, title, name, preview, source, cwd, git_origin_url, updated_at, created_at, rollout_path
                     FROM threads
                     WHERE archived = 0
                     ORDER BY updated_at DESC",
                )
                .map_err(|e| ProviderDiagnostic {
                    source: "local:codex".to_string(),
                    code: DiagnosticCode::Error,
                    message: e.to_string(),
                })?;
            let rows = stmt
                .query_map([], map_codex_row)
                .map_err(|e| ProviderDiagnostic {
                    source: "local:codex".to_string(),
                    code: DiagnosticCode::Error,
                    message: e.to_string(),
                })?;
            for row in rows.flatten() {
                self.row_cache.insert(row.id.clone(), row);
            }
        }

        let max_updated = self
            .row_cache
            .values()
            .map(|r| r.updated_at)
            .max()
            .map(|s| s.to_string());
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
        let cutoff_sec = (now - opts.max_age_ms.unwrap_or(DEFAULT_MAX_AGE_MS)) / 1000;
        let limit = opts.limit.unwrap_or(DEFAULT_LIST_LIMIT);

        let mut rows: Vec<&CachedCodexRow> = self
            .row_cache
            .values()
            .filter(|r| r.updated_at >= cutoff_sec)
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

    fn build_summary(&self, row: &CachedCodexRow, now: i64) -> Option<LocalSessionSummary> {
        let native_id = row.id.trim();
        if native_id.is_empty() || !is_safe_id(native_id, true) || self.is_noise_row(row) {
            return None;
        }

        let updated_at = epoch_ms_to_iso(row.updated_at.saturating_mul(1000));
        let created_at = (row.created_at > 0)
            .then(|| epoch_ms_to_iso(row.created_at.saturating_mul(1000)));

        let explicit_repo = row
            .git_origin_url
            .as_deref()
            .and_then(parse_github_slug_from_origin_url);
        let cwd_slice: Vec<String> = row.cwd.iter().cloned().collect();
        let (resolved_project, _) =
            resolve_projects_for_workspace_paths(explicit_repo.as_deref(), &cwd_slice);
        let project = resolved_project
            .or_else(|| row.cwd.as_deref().map(path_basename))
            .unwrap_or_else(|| "Codex".to_string());

        let raw_title = if !row.name.trim().is_empty() {
            row.name.trim()
        } else if !row.title.trim().is_empty() {
            row.title.trim()
        } else if !row.preview.trim().is_empty() {
            row.preview.trim()
        } else {
            native_id
        };
        let title = scrub_and_truncate_with_ellipsis(&normalize_whitespace(raw_title), 82);

        let ending = self
            .authorized_rollout(row.rollout_path.as_deref())
            .and_then(|path| inspect_codex_tail(&path, now, &updated_at))
            .unwrap_or_else(|| CodexTurn::default().ending(false, &updated_at));
        Some(LocalSessionSummary {
            host: "codex".to_string(),
            native_id: native_id.to_string(),
            host_label: "Codex".to_string(),
            title,
            project: Some(project),
            projects: None,
            status: ending.status(),
            status_detail: ending.status_detail(),
            ending: Some(ending),
            updated_at,
            created_at,
            model: None,
            summary: None,
            capabilities: SessionCapabilities::READ_ONLY_LOCAL,
            origin_kind: Some(super::types::SessionOriginKind::Interactive),
            non_interactive: Some(false),
            lineage: None,
            last_turn_duration_ms: None,
            error_retry_count: None,
            local: Some(LocalSessionMetadata {
                cwd: row.cwd.clone(),
                workspace_paths: row.cwd.as_ref().map(|c| vec![c.clone()]),
                workspace_file: None,
                native_href: Some(format!(
                    "codex://threads/{}",
                    encode_uri_component(native_id)
                )),
            }),
        })
    }

    pub fn scan_delta(
        &mut self,
        opts: &ListSessionsOptions,
        known_ids: &HashSet<String>,
    ) -> Result<SqliteScanDelta<LocalSessionSummary>, ProviderDiagnostic> {
        let Some(db_path) = find_newest_codex_state_db(&self.codex_dir) else {
            self.row_cache.clear();
            self.watermark = None;
            return Ok(SqliteScanDelta::Full(Vec::new()));
        };
        let Some(probe) = probe_db_files(&db_path) else {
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
        let Some(max_sec) = prev_wm
            .max_updated_at
            .as_deref()
            .and_then(|s| s.parse::<i64>().ok())
        else {
            return Ok(SqliteScanDelta::Full(self.list_sessions(opts)?));
        };

        let conn = open_readonly(&db_path).map_err(|e| ProviderDiagnostic {
            source: "local:codex".to_string(),
            code: if is_sqlite_locked_error(&e) {
                DiagnosticCode::Locked
            } else {
                DiagnosticCode::Error
            },
            message: e.to_string(),
        })?;
        let data_version = query_data_version(&conn);

        let mut active_ids = HashSet::new();
        if let Ok(mut id_stmt) = conn.prepare("SELECT id FROM threads WHERE archived = 0")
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
                "SELECT id, title, name, preview, source, cwd, git_origin_url, updated_at, created_at, rollout_path
                 FROM threads
                 WHERE archived = 0 AND updated_at >= ?1
                 ORDER BY updated_at DESC",
            )
            .map_err(|e| ProviderDiagnostic {
                source: "local:codex".to_string(),
                code: DiagnosticCode::Error,
                message: e.to_string(),
            })?;
        let rows: Vec<CachedCodexRow> = stmt
            .query_map(params![max_sec], map_codex_row)
            .map_err(|e| ProviderDiagnostic {
                source: "local:codex".to_string(),
                code: DiagnosticCode::Error,
                message: e.to_string(),
            })?
            .flatten()
            .collect();

        let rows_read = rows.len();
        let now = opts.now_ms.unwrap_or_else(now_ms);
        let cutoff_sec = (now - opts.max_age_ms.unwrap_or(DEFAULT_MAX_AGE_MS)) / 1000;
        let mut new_max = max_sec;
        let mut upserted = Vec::new();
        for row in rows {
            if row.updated_at > new_max {
                new_max = row.updated_at;
            }
            if row.updated_at >= cutoff_sec
                && let Some(summary) = self.build_summary(&row, now)
            {
                upserted.push(summary);
            }
            self.row_cache.insert(row.id.clone(), row);
        }

        self.watermark = Some(SqliteWatermark::from_probe(
            &probe,
            data_version,
            Some(new_max.to_string()),
        ));
        Ok(SqliteScanDelta::Incremental {
            upserted,
            removed_ids,
            rows_read,
        })
    }

    pub(super) fn refresh_summary(&self, id: &str, now: i64) -> Option<LocalSessionSummary> {
        if let Some(row) = self.row_cache.get(id) {
            return self.build_summary(row, now);
        }
        let row = self.read_thread(id).ok()??;
        self.build_summary(&row, now)
    }

    fn read_thread(&self, id: &str) -> Result<Option<CachedCodexRow>, String> {
        let Some(db_path) = find_newest_codex_state_db(&self.codex_dir) else {
            return Ok(None);
        };
        let conn = open_readonly(&db_path).map_err(|e| e.to_string())?;
        Ok(conn.query_row(
            "SELECT id, title, name, preview, source, cwd, git_origin_url, updated_at, created_at, rollout_path
             FROM threads WHERE id = ?1 AND archived = 0 LIMIT 1",
            [id], map_codex_row,
        ).ok())
    }

    pub fn transcript_path(&self, native_id: &str) -> Result<Option<PathBuf>, String> {
        if !is_safe_id(native_id, true) || self.exclude_ids.contains(native_id) {
            return Ok(None);
        }
        let rollout_path = if let Some(row) = self.row_cache.get(native_id) {
            if self.is_noise_row(row) {
                return Ok(None);
            }
            row.rollout_path.clone()
        } else {
            let Some(row) = self.read_thread(native_id)? else {
                return Ok(None);
            };
            if self.is_noise_row(&row) {
                return Ok(None);
            }
            row.rollout_path
        };
        Ok(self.authorized_rollout(rollout_path.as_deref()))
    }

    fn authorized_rollout(&self, rollout: Option<&str>) -> Option<PathBuf> {
        let path = Path::new(rollout?);
        if !path.is_absolute() {
            return None;
        }
        is_inside_root(&self.sessions_dir, path).filter(|path| path.is_file())
    }

    pub fn resolve_readable_session(
        &self,
        native_id: &str,
    ) -> Result<Option<(PathBuf, Option<String>)>, String> {
        let Some(authorized) = self.transcript_path(native_id)? else {
            return Ok(None);
        };
        let repo_root = self
            .row_cache
            .get(native_id)
            .and_then(|r| r.cwd.clone())
            .or_else(|| {
                let db_path = find_newest_codex_state_db(&self.codex_dir)?;
                let conn = open_readonly(&db_path).ok()?;
                conn.query_row(
                    "SELECT cwd FROM threads WHERE id = ?1 AND archived = 0 LIMIT 1",
                    params![native_id],
                    |row| row.get::<_, Option<String>>(0),
                )
                .ok()
                .flatten()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
            });
        Ok(Some((authorized, repo_root)))
    }

    pub fn read_transcript(
        &mut self,
        native_id: &str,
        opts: &ReadTranscriptOptions,
    ) -> TranscriptResult<LocalTranscriptPage> {
        let authorized = match self.transcript_path(native_id) {
            Ok(Some(p)) => p,
            Ok(None) => return TranscriptResult::NotFound,
            Err(reason) => return TranscriptResult::Error { reason },
        };
        self.store
            .read_page(&authorized, "codex", native_id, false, opts)
    }

    pub fn read_transcript_delta(
        &self,
        native_id: &str,
        prev_cursor: Option<&JsonlCursor>,
    ) -> Option<JsonlDelta> {
        let authorized = self.transcript_path(native_id).ok()??;
        self.store.read_delta(&authorized, prev_cursor, false).ok()
    }
}

fn map_codex_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<CachedCodexRow> {
    let cwd = row
        .get::<_, Option<String>>(5)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let git_origin_url = row
        .get::<_, Option<String>>(6)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let rollout_path = row
        .get::<_, Option<String>>(9)?
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    Ok(CachedCodexRow {
        id: row.get::<_, Option<String>>(0)?.unwrap_or_default(),
        title: row.get::<_, Option<String>>(1)?.unwrap_or_default(),
        name: row.get::<_, Option<String>>(2)?.unwrap_or_default(),
        preview: row.get::<_, Option<String>>(3)?.unwrap_or_default(),
        source: row.get::<_, Option<String>>(4)?.unwrap_or_default(),
        cwd,
        git_origin_url,
        updated_at: row.get::<_, Option<i64>>(7)?.unwrap_or(0),
        created_at: row.get::<_, Option<i64>>(8)?.unwrap_or(0),
        rollout_path,
    })
}

#[cfg(test)]
mod tests {
    use super::super::types::{BlockerKind, SessionStatus};
    use super::*;
    use rusqlite::Connection;
    use serde_json::json;
    use tempfile::tempdir;

    const AT: &str = "2026-12-17T00:00:00.000Z";

    fn event(payload: Value) -> Value {
        json!({"timestamp": AT, "type": "event_msg", "payload": payload})
    }

    fn response(payload: Value) -> Value {
        json!({"timestamp": AT, "type": "response_item", "payload": payload})
    }

    fn ending(records: &[Value]) -> SessionEndingProjection {
        let mut turn = CodexTurn::default();
        for record in records {
            turn.record(record, AT);
        }
        turn.ending(true, AT)
    }

    #[test]
    fn codex_latest_turn_replaces_prior_errors_and_approvals() {
        let mut records = vec![event(json!({"type": "task_started", "turn_id": "one"}))];
        let running = ending(&records);
        assert_eq!(running.activity, SessionActivity::Running);
        assert_eq!(running.evidence.source, EndingSource::CodexRollout);
        records.push(event(
            json!({"type": "error", "message": "Provider unavailable"}),
        ));
        let failure = ending(&records);
        assert_eq!(failure.last_turn_outcome, TurnOutcome::Failed);
        assert_eq!(failure.status(), SessionStatus::Failed);
        assert_eq!(failure.blocker.unwrap().kind, BlockerKind::Error);

        records.push(event(json!({"type": "turn_started", "turn_id": "two"})));
        records.push(event(json!({
            "type": "exec_approval_request", "call_id": "exec1", "reason": "Run the tests?",
            "available_decisions": ["approve", "deny"]
        })));
        records.push(event(json!({"type": "task_complete", "turn_id": "one"})));
        let pending = ending(&records);
        assert_eq!(pending.status(), SessionStatus::AwaitingInput);
        assert_eq!(pending.last_turn_outcome, TurnOutcome::Unknown);
        let prompt = pending.pending_prompt.unwrap();
        assert_eq!(prompt.kind, PromptKind::Permission);
        assert_eq!(prompt.title, "Run the tests?");
        assert_eq!(prompt.options.unwrap(), ["approve", "deny"]);
        records.push(event(
            json!({"type": "turn_aborted", "reason": "interrupted"}),
        ));
        let aborted = ending(&records);
        assert_eq!(aborted.last_turn_outcome, TurnOutcome::Aborted);
        assert!(aborted.pending_prompt.is_none() && aborted.blocker.is_none());

        records.push(event(json!({"type": "task_started", "turn_id": "three"})));
        records.push(event(json!({"type": "task_complete", "turn_id": "three"})));
        records.push(event(json!({"type": "token_count"})));
        let done = ending(&records);
        assert_eq!(done.evidence.turn_id.as_deref(), Some("three"));
        assert_eq!(done.last_turn_outcome, TurnOutcome::Completed);
        assert_eq!(done.activity, SessionActivity::Ended);
        assert!(done.pending_prompt.is_none() && done.blocker.is_none());
    }

    #[test]
    fn codex_tracks_matching_tool_output_and_structured_question_options() {
        let mut records = vec![response(json!({
            "type": "function_call", "name": "request_user_input", "call_id": "ask1",
            "arguments": json!({"questions": [{
                "question": "Which target?", "multiSelect": false,
                "options": [{"label": "Mac"}, {"label": "Linux"}]
            }]}).to_string()
        }))];
        records.push(response(
            json!({"type": "function_call_output", "call_id": "other"}),
        ));
        let prompt = ending(&records).pending_prompt.unwrap();
        assert_eq!(prompt.tool_call_id.as_deref(), Some("ask1"));
        assert_eq!(prompt.raised_at, AT);
        assert_eq!(prompt.kind, PromptKind::AskUser);
        assert_eq!(prompt.title, "Which target?");
        assert_eq!(prompt.options.unwrap(), ["Mac", "Linux"]);
        assert_eq!(prompt.multi_select, Some(false));
        records.push(response(
            json!({"type": "function_call_output", "call_id": "ask1"}),
        ));
        let answered = ending(&records);
        assert!(answered.pending_prompt.is_none());
        assert_eq!(answered.last_turn_outcome, TurnOutcome::Unknown);
        records.push(response(json!({"type": "message", "role": "assistant", "content": [{"text": "Done! Approve?"}]})));
        assert_eq!(ending(&records), answered);
    }

    #[test]
    fn codex_filters_preambles_and_discovers_newest_state_db() {
        let dir = tempdir().unwrap();
        let sessions_dir = dir.path().join("sessions");
        fs::create_dir_all(&sessions_dir).unwrap();
        let rollout_path = sessions_dir.join("rollout-1.jsonl");
        fs::write(
            &rollout_path,
            format!(
                "{}\n{}\n{}\n",
                json!({
                    "type": "response_item",
                    "timestamp": "2026-12-17T00:00:00Z",
                    "payload": {
                        "type": "message",
                        "role": "user",
                        "content": [{ "text": "# AGENTS.md instructions\nignore me" }]
                    }
                }),
                json!({
                    "type": "response_item",
                    "timestamp": "2026-12-17T00:00:01Z",
                    "payload": {
                        "type": "message",
                        "role": "user",
                        "content": [{ "text": "Ship it" }]
                    }
                }),
                json!({
                    "type": "response_item",
                    "timestamp": "2026-12-17T00:00:02Z",
                    "payload": {
                        "type": "custom_tool_call",
                        "name": "exec",
                        "input": "cmd: \"cargo test\""
                    }
                })
            ),
        )
        .unwrap();

        let db_path = dir.path().join("state_3.sqlite");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TABLE threads (
                id TEXT PRIMARY KEY,
                title TEXT,
                name TEXT,
                preview TEXT,
                source TEXT,
                cwd TEXT,
                git_origin_url TEXT,
                updated_at INTEGER,
                created_at INTEGER,
                archived INTEGER,
                rollout_path TEXT
            );",
        )
        .unwrap();
        let now_sec = now_ms() / 1000;
        conn.execute(
            "INSERT INTO threads VALUES ('thr-1', 'Port sessions', '', '', 'cli', '/tmp/repo', 'https://github.com/gladeai/glade-board.git', ?1, ?1, 0, ?2)",
            params![now_sec, rollout_path.to_string_lossy().to_string()],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads VALUES ('thr-noise', 'Exec noise', '', '', 'exec', '/tmp/repo', '', ?1, ?1, 0, ?2)",
            params![now_sec, rollout_path.to_string_lossy().to_string()],
        )
        .unwrap();
        drop(conn);

        let mut provider = CodexProvider::new(Some(dir.path().to_path_buf()), HashSet::new());
        let listed = provider.list_sessions(&ListSessionsOptions::default()).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].native_id, "thr-1");
        assert_eq!(listed[0].status, SessionStatus::Running);
        assert_eq!(listed[0].project.as_deref(), Some("gladeai/glade-board"));

        let res = provider.read_transcript("thr-1", &ReadTranscriptOptions::default());
        let TranscriptResult::Ok { page } = res else {
            panic!("expected ok");
        };
        assert_eq!(page.turns.len(), 2);
        assert_eq!(page.turns[0].text, "Ship it");
        assert_eq!(page.turns[1].role, TranscriptTurnRole::Work);
        assert_eq!(page.turns[1].work.as_ref().unwrap().steps[0].label, "$ cargo test");

        // A10: exec/noise rows cannot be read directly even when the nativeId is known
        assert_eq!(
            provider.read_transcript("thr-noise", &ReadTranscriptOptions::default()),
            TranscriptResult::NotFound
        );

        // Refresh tail evidence even when the SQLite row hasn't changed.
        let complete = event(json!({"type": "task_complete", "turn_id": "t1"}));
        fs::write(
            &rollout_path,
            format!("{}\n{complete}\n", "x".repeat(TAIL_WINDOW_BYTES as usize)),
        )
        .unwrap();
        let mut outcome = || {
            provider
                .list_sessions(&ListSessionsOptions::default())
                .unwrap()[0]
                .ending
                .as_ref()
                .unwrap()
                .last_turn_outcome
        };
        assert_eq!(outcome(), TurnOutcome::Completed);
        fs::write(&rollout_path, format!("{complete}\n{{bad json")).unwrap();
        assert_eq!(outcome(), TurnOutcome::Unknown);
        fs::remove_file(&rollout_path).unwrap();
        assert_eq!(outcome(), TurnOutcome::Unknown);

        // C4: relative rollout_path is rejected fail-closed
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO threads VALUES ('thr-rel', 'Relative rollout', '', '', 'cli', '/tmp/repo', '', ?1, ?1, 0, 'sessions/rollout-1.jsonl')",
            params![now_sec],
        )
        .unwrap();
        drop(conn);
        assert_eq!(
            provider.read_transcript("thr-rel", &ReadTranscriptOptions::default()),
            TranscriptResult::NotFound
        );
    }
}
