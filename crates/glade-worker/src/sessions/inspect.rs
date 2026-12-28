use super::{
    antigravity::parse_antigravity_user_input,
    claude_code::might_be_relevant_claude_bytes,
    codex::codex_should_parse_line,
    copilot::leading_event_type,
    engine::SessionEngine,
    paths::{
        SidecarFile, discover_allowlisted_sidecars, is_inside_root, is_valid_handle, path_basename,
        sanitize_structured_path,
    },
    scrub::{scrub_and_truncate_with_ellipsis, scrub_text, scrub_text_with_limit},
    types::{
        ListSessionsOptions, SessionOriginKind, SessionRef, TranscriptTurnRole, WorkStepKind,
        epoch_ms_to_iso, is_safe_id, normalize_whitespace, now_ms, system_time_to_ms,
        truncate_chars,
    },
};
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    fs::{self, File},
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

pub const DEFAULT_MAX_CHARS: usize = 16_000;
pub const MIN_MAX_CHARS: usize = 4_000;
pub const MAX_MAX_CHARS: usize = 32_000;
pub const MAX_TURN_PREVIEW_CHARS: usize = 4_000;
pub const DEFAULT_ORIENT_TAIL_TURNS: usize = 4;
pub const DEFAULT_PAGE_LIMIT: usize = 20;
pub const MAX_TURN_SPAN: usize = 100;
pub const DEFAULT_SEARCH_LIMIT: usize = 15;
pub const MAX_SEARCH_LIMIT: usize = 50;
pub const DEFAULT_SEARCH_MAX_AGE_HOURS: u64 = 72;
pub const MAX_SEARCH_MAX_AGE_HOURS: u64 = 8_760;
pub const MAX_SEARCH_QUERY_CHARS: usize = 256;
pub const DEFAULT_SEARCH_DEADLINE_MS: u64 = 5_000;
pub const MAX_HANDLE_ITEM_BYTES: usize = 4 * 1024 * 1024;
const STREAM_BUF_BYTES: usize = 64 * 1024;
const MAX_INSPECT_LINE_BYTES: usize = 16 * 1024 * 1024;
const REGEX_SIZE_LIMIT_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum IncludeActivity {
    #[default]
    Summary,
    Full,
    None,
}

impl IncludeActivity {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim() {
            "summary" => Ok(Self::Summary),
            "full" => Ok(Self::Full),
            "none" => Ok(Self::None),
            other => Err(format!(
                "invalid includeActivity {other:?} (expected summary, full, or none)"
            )),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum SearchScope {
    #[default]
    Prose,
    Tools,
    Errors,
    All,
}

impl SearchScope {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim() {
            "prose" => Ok(Self::Prose),
            "tools" => Ok(Self::Tools),
            "errors" => Ok(Self::Errors),
            "all" => Ok(Self::All),
            other => Err(format!(
                "invalid scope {other:?} (expected prose, tools, errors, or all)"
            )),
        }
    }

    fn includes_prose(self) -> bool {
        matches!(self, Self::Prose | Self::All)
    }

    fn includes_tools(self) -> bool {
        matches!(self, Self::Tools | Self::All)
    }

    fn includes_errors(self) -> bool {
        matches!(self, Self::Errors | Self::All)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TurnRange {
    pub start: usize,
    pub end: usize,
}

/// Parse 1-based inclusive turn range (`"42"` or `"42..55"`), max span 100.
pub fn parse_turn_range(raw: &str) -> Result<TurnRange, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("turns range cannot be empty".to_string());
    }
    let (start, end) = if let Some((a, b)) = trimmed.split_once("..") {
        if b.contains("..") {
            return Err(format!("invalid turns range {raw:?}"));
        }
        let s = a
            .trim()
            .parse::<usize>()
            .map_err(|_| format!("invalid turns range start in {raw:?}"))?;
        let e = b
            .trim()
            .parse::<usize>()
            .map_err(|_| format!("invalid turns range end in {raw:?}"))?;
        (s, e)
    } else {
        let n = trimmed
            .parse::<usize>()
            .map_err(|_| format!("invalid turn number {raw:?}"))?;
        (n, n)
    };
    if start < 1 {
        return Err("turn numbers are 1-based; start must be >= 1".to_string());
    }
    if end < start {
        return Err(format!(
            "turns range end ({end}) must be >= start ({start})"
        ));
    }
    if end - start + 1 > MAX_TURN_SPAN {
        return Err(format!(
            "turns range span ({}) exceeds maximum of {MAX_TURN_SPAN} turns",
            end - start + 1
        ));
    }
    Ok(TurnRange { start, end })
}

#[derive(Debug, Clone, Default)]
pub struct InspectOptions {
    pub turns: Option<String>,
    pub before: Option<String>,
    pub handle: Option<String>,
    pub limit: Option<usize>,
    pub offset_chars: Option<usize>,
    pub include_activity: Option<IncludeActivity>,
    pub max_chars: Option<usize>,
}

#[derive(Debug, Clone)]
pub struct SearchOptions {
    pub query: String,
    pub regex: bool,
    pub host: Option<String>,
    pub native_id: Option<String>,
    pub scope: SearchScope,
    pub limit: Option<usize>,
    pub max_age_hours: Option<u64>,
    pub max_chars: Option<usize>,
    pub deadline_ms: Option<u64>,
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            query: String::new(),
            regex: false,
            host: None,
            native_id: None,
            scope: SearchScope::Prose,
            limit: None,
            max_age_hours: None,
            max_chars: None,
            deadline_ms: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InspectStats {
    pub total_turns: usize,
    pub user_prompts: usize,
    pub tool_calls: usize,
    pub error_count: usize,
    pub checkpoint_count: usize,
    pub binary_asset_count: usize,
    pub source_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromptLandmark {
    pub turn: usize,
    pub at: String,
    pub preview: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EditedFileLandmark {
    pub path: String,
    pub edits: usize,
    pub last_turn: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ErrorLandmark {
    pub turn: usize,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    pub preview: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CheckpointLandmark {
    pub turn: usize,
    pub preview: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RefLandmark {
    #[serde(rename = "ref")]
    pub reference: String,
    pub turn: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SidecarStub {
    pub handle: String,
    pub name: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BinaryAssetStub {
    pub turn: usize,
    pub mime_type: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BinaryAssetsSummary {
    pub count: usize,
    pub total_bytes: u64,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub recent: Vec<BinaryAssetStub>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InspectOutline {
    pub prompts: Vec<PromptLandmark>,
    #[serde(skip_serializing_if = "is_zero", default)]
    pub omitted_prompts: usize,
    pub edited_files: Vec<EditedFileLandmark>,
    #[serde(skip_serializing_if = "is_zero", default)]
    pub omitted_edited_files: usize,
    pub errors: Vec<ErrorLandmark>,
    #[serde(skip_serializing_if = "is_zero", default)]
    pub omitted_errors: usize,
    pub checkpoints: Vec<CheckpointLandmark>,
    #[serde(skip_serializing_if = "is_zero", default)]
    pub omitted_checkpoints: usize,
    pub refs: Vec<RefLandmark>,
    #[serde(skip_serializing_if = "is_zero", default)]
    pub omitted_refs: usize,
    pub sidecars: Vec<SidecarStub>,
    pub assets: BinaryAssetsSummary,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InspectActivityStep {
    pub kind: WorkStepKind,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub failed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InspectTurn {
    pub turn_number: usize,
    pub role: TranscriptTurnRole,
    pub author: String,
    pub at: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity_summary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<Vec<InspectActivityStep>>,
    #[serde(skip_serializing_if = "Vec::is_empty", default)]
    pub handles: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OrientPayload {
    pub status: &'static str,
    pub untrusted: bool,
    pub source: SessionRef,
    pub mode: &'static str,
    pub truncated: bool,
    pub updated_at: String,
    pub include_activity: IncludeActivity,
    pub stats: InspectStats,
    pub outline: InspectOutline,
    pub tail: Vec<InspectTurn>,
    pub has_more: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TurnsSlicePayload {
    pub status: &'static str,
    pub untrusted: bool,
    pub source: SessionRef,
    pub mode: &'static str,
    pub truncated: bool,
    pub updated_at: String,
    pub include_activity: IncludeActivity,
    pub total_turns: usize,
    pub turns: Vec<InspectTurn>,
    pub has_more: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HandlePayload {
    pub status: &'static str,
    pub untrusted: bool,
    pub source: SessionRef,
    pub mode: &'static str,
    pub truncated: bool,
    pub updated_at: String,
    pub handle: String,
    pub kind: String,
    pub total_chars: usize,
    pub offset_chars: usize,
    pub has_more: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_offset_chars: Option<usize>,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InspectFailure {
    pub status: &'static str,
    pub code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum InspectResult {
    Orient(Box<OrientPayload>),
    Slice(TurnsSlicePayload),
    Handle(HandlePayload),
    Failure(InspectFailure),
}

impl InspectResult {
    pub fn not_found() -> Self {
        Self::Failure(InspectFailure {
            status: "not_found",
            code: "not_found",
            message: None,
        })
    }

    pub fn invalid_arguments(message: impl Into<String>) -> Self {
        Self::Failure(InspectFailure {
            status: "refused",
            code: "invalid_arguments",
            message: Some(message.into()),
        })
    }

    pub fn read_failed(message: impl Into<String>) -> Self {
        Self::Failure(InspectFailure {
            status: "error",
            code: "read_failed",
            message: Some(message.into()),
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub source: SessionRef,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn: Option<usize>,
    pub field: String,
    pub excerpt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handle: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SearchOkPayload {
    pub status: &'static str,
    pub untrusted: bool,
    pub truncated: bool,
    pub hits: Vec<SearchHit>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum SearchResult {
    Ok(SearchOkPayload),
    Failure(InspectFailure),
}

impl SearchResult {
    pub fn invalid_arguments(message: impl Into<String>) -> Self {
        Self::Failure(InspectFailure {
            status: "refused",
            code: "invalid_arguments",
            message: Some(message.into()),
        })
    }
}

fn is_zero(n: &usize) -> bool {
    *n == 0
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InspectMode {
    Orient,
    Turns(TurnRange),
    Page(PageCursor),
    Handle,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PageCursor {
    Turn(usize),
    Byte(u64),
    Idx(usize),
}

fn parse_page_cursor(raw: &str) -> Result<PageCursor, String> {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("turn:") {
        let n = rest
            .parse::<usize>()
            .map_err(|_| format!("invalid turn cursor {raw:?}"))?;
        if n < 1 {
            return Err("turn cursor must be >= 1".to_string());
        }
        return Ok(PageCursor::Turn(n));
    }
    if let Some(rest) = trimmed.strip_prefix("byte:") {
        let b = rest
            .parse::<u64>()
            .map_err(|_| format!("invalid byte cursor {raw:?}"))?;
        return Ok(PageCursor::Byte(b));
    }
    if let Some(rest) = trimmed.strip_prefix("idx:") {
        let i = rest
            .parse::<usize>()
            .map_err(|_| format!("invalid idx cursor {raw:?}"))?;
        return Ok(PageCursor::Idx(i));
    }
    Err(format!(
        "malformed before cursor {raw:?} (expected turn:<n>, byte:<n>, or idx:<n>)"
    ))
}

fn validate_max_chars(raw: Option<usize>) -> Result<usize, String> {
    let val = raw.unwrap_or(DEFAULT_MAX_CHARS);
    if !(MIN_MAX_CHARS..=MAX_MAX_CHARS).contains(&val) {
        return Err(format!(
            "maxChars ({val}) must be between {MIN_MAX_CHARS} and {MAX_MAX_CHARS}"
        ));
    }
    Ok(val)
}

fn validate_limit(raw: Option<usize>, default: usize, max: usize) -> Result<usize, String> {
    let val = raw.unwrap_or(default);
    if val < 1 || val > max {
        return Err(format!("limit ({val}) must be between 1 and {max}"));
    }
    Ok(val)
}

fn resolve_mode(
    opts: &InspectOptions,
) -> Result<(InspectMode, usize, usize, IncludeActivity), String> {
    let selector_count = usize::from(opts.turns.is_some())
        + usize::from(opts.before.is_some())
        + usize::from(opts.handle.is_some());
    if selector_count > 1 {
        return Err("turns, before, and handle are mutually exclusive".to_string());
    }
    let max_chars = validate_max_chars(opts.max_chars)?;

    if let Some(handle) = opts.handle.as_deref() {
        if opts.limit.is_some() {
            return Err("limit is not allowed with handle".to_string());
        }
        if opts.include_activity.is_some() {
            return Err("includeActivity is not allowed with handle".to_string());
        }
        if !is_valid_handle(handle) {
            return Err(format!("malformed handle syntax {handle:?}"));
        }
        return Ok((InspectMode::Handle, max_chars, 0, IncludeActivity::None));
    }

    if opts.offset_chars.is_some() {
        return Err("offsetChars is only allowed with handle".to_string());
    }

    let activity = opts.include_activity.unwrap_or(IncludeActivity::Summary);

    if let Some(turns_raw) = opts.turns.as_deref() {
        if opts.limit.is_some() {
            return Err("limit is not allowed with turns".to_string());
        }
        let range = parse_turn_range(turns_raw)?;
        return Ok((InspectMode::Turns(range), max_chars, 0, activity));
    }

    if let Some(before_raw) = opts.before.as_deref() {
        let cursor = parse_page_cursor(before_raw)?;
        let limit = validate_limit(opts.limit, DEFAULT_PAGE_LIMIT, MAX_TURN_SPAN)?;
        return Ok((InspectMode::Page(cursor), max_chars, limit, activity));
    }

    let tail_limit = validate_limit(opts.limit, DEFAULT_ORIENT_TAIL_TURNS, MAX_TURN_SPAN)?;
    Ok((InspectMode::Orient, max_chars, tail_limit, activity))
}

#[derive(Debug, Clone)]
struct RawToolStep {
    kind: WorkStepKind,
    tool_tag: String,
    label: String,
    path: Option<String>,
    detail: Option<String>,
    failed: bool,
    exit_code: Option<i32>,
    error_preview: Option<String>,
    handle: Option<String>,
    searchable_text: String,
}

#[derive(Debug, Clone)]
struct RawTurn {
    turn_number: usize,
    byte_offset: u64,
    role: TranscriptTurnRole,
    author: String,
    at: String,
    text: String,
    tools: Vec<RawToolStep>,
}

#[derive(Debug, Clone)]
struct RawCheckpoint {
    turn_number: usize,
    preview: String,
    handle: Option<String>,
}

#[derive(Debug, Clone)]
struct RawBinaryAsset {
    turn_number: usize,
    mime_type: String,
    bytes: u64,
}

#[derive(Debug, Clone)]
struct RawError {
    turn_number: usize,
    kind: String,
    exit_code: Option<i32>,
    preview: String,
    handle: Option<String>,
}

/// Zero-allocation Copilot `tool.execution_complete` projection: serde skips
/// megabyte `result` and `toolTelemetry` payloads without allocating `Value`.
#[derive(Deserialize)]
struct CopilotToolCompleteFast {
    data: Option<CopilotToolCompleteDataFast>,
}

#[derive(Deserialize)]
struct CopilotToolCompleteDataFast {
    #[serde(rename = "toolCallId")]
    tool_call_id: Option<String>,
    success: Option<bool>,
    error: Option<CopilotToolErrorFast>,
}

#[derive(Deserialize)]
struct CopilotToolErrorFast {
    message: Option<String>,
    code: Option<String>,
}

/// Zero-allocation Copilot `session.binary_asset` projection: skips base64 `"data"`.
#[derive(Deserialize)]
struct CopilotBinaryAssetFast {
    data: Option<CopilotBinaryAssetDataFast>,
}

#[derive(Deserialize)]
struct CopilotBinaryAssetDataFast {
    #[serde(rename = "mimeType")]
    mime_type: Option<String>,
    #[serde(rename = "byteLength")]
    byte_length: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProviderKind {
    Antigravity,
    ClaudeCode,
    Codex,
    Copilot,
}

impl ProviderKind {
    fn from_host(host: &str) -> Option<Self> {
        match host {
            "antigravity" => Some(Self::Antigravity),
            "claude-code" => Some(Self::ClaudeCode),
            "codex" => Some(Self::Codex),
            "copilot" | "vscode-copilot" => Some(Self::Copilot),
            _ => None,
        }
    }
}

trait StreamSink {
    fn on_turn_ready(&mut self, turn: RawTurn);
    fn on_checkpoint(&mut self, cp: RawCheckpoint);
    fn on_binary_asset(&mut self, asset: RawBinaryAsset);
    fn on_error(&mut self, err: RawError);
    fn should_stop(&self) -> bool {
        false
    }
}

/// Folding state that enforces RFC 0012 Section 2:
/// contiguous tool/activity blocks attach to the immediately following `assistant`
/// turn when present, otherwise to the preceding conversational turn—never
/// inventing an extra turn number.
struct TurnFolder<'a, S: StreamSink> {
    sink: &'a mut S,
    turn_counter: usize,
    held_turn: Option<RawTurn>,
    pending_tools: Vec<RawToolStep>,
    /// Tracks recent tool call IDs -> (index in `pending_tools`, tool name) so
    /// completion events (`tool.execution_complete`, `tool_result`) can mark failures.
    pending_by_call_id: HashMap<String, usize>,
    has_full_transcript: bool,
    last_turn_number: usize,
}

impl<'a, S: StreamSink> TurnFolder<'a, S> {
    fn new(sink: &'a mut S, has_full_transcript: bool) -> Self {
        Self {
            sink,
            turn_counter: 0,
            held_turn: None,
            pending_tools: Vec::new(),
            pending_by_call_id: HashMap::new(),
            has_full_transcript,
            last_turn_number: 0,
        }
    }

    fn flush_held(&mut self) {
        if let Some(turn) = self.held_turn.take() {
            self.sink.on_turn_ready(turn);
        }
    }

    fn attach_pending_to_held(&mut self) {
        if self.pending_tools.is_empty() {
            return;
        }
        if let Some(held) = self.held_turn.as_mut() {
            held.tools.append(&mut self.pending_tools);
        } else {
            // Tool calls before the very first conversational turn: drop onto nothing
            // rather than inventing turn 0, while errors/landmarks already fired.
            self.pending_tools.clear();
        }
        self.pending_by_call_id.clear();
    }

    fn push_tool(&mut self, call_id: Option<String>, step: RawToolStep) {
        let idx = self.pending_tools.len();
        self.pending_tools.push(step);
        if let Some(id) = call_id.filter(|s| !s.is_empty()) {
            self.pending_by_call_id.insert(id, idx);
        }
    }

    fn mark_tool_failed(
        &mut self,
        call_id: Option<&str>,
        exit_code: Option<i32>,
        error_preview: String,
        handle: Option<String>,
    ) {
        let turn_num = self.turn_counter.max(1);
        let preview = scrub_and_truncate_with_ellipsis(&normalize_whitespace(&error_preview), 180);
        let mut kind_label = "tool_error".to_string();

        let target_idx = call_id
            .and_then(|id| self.pending_by_call_id.get(id).copied())
            .filter(|&idx| idx < self.pending_tools.len());
        let target = match target_idx {
            Some(idx) => self.pending_tools.get_mut(idx),
            None => self.pending_tools.last_mut(),
        };

        if let Some(step) = target {
            step.failed = true;
            if exit_code.is_some() {
                step.exit_code = exit_code;
            }
            if !preview.is_empty() {
                step.error_preview = Some(preview.clone());
                if !step.searchable_text.is_empty() {
                    step.searchable_text.push('\n');
                }
                step.searchable_text.push_str(&preview);
            }
            if handle.is_some() {
                step.handle = handle.clone();
            }
            kind_label = step.tool_tag.clone();
        }

        self.sink.on_error(RawError {
            turn_number: turn_num,
            kind: kind_label,
            exit_code,
            preview: if preview.is_empty() {
                "Tool execution failed".to_string()
            } else {
                preview
            },
            handle,
        });
    }

    fn push_turn(
        &mut self,
        byte_offset: u64,
        role: TranscriptTurnRole,
        author: String,
        at: String,
        text: String,
    ) -> usize {
        self.turn_counter += 1;
        let num = self.turn_counter;
        self.last_turn_number = num;

        if role == TranscriptTurnRole::Assistant {
            // Contiguous pending tool steps attach to this assistant turn.
            self.flush_held();
            let tools = std::mem::take(&mut self.pending_tools);
            self.pending_by_call_id.clear();
            self.held_turn = Some(RawTurn {
                turn_number: num,
                byte_offset,
                role,
                author,
                at,
                text,
                tools,
            });
        } else {
            // Non-assistant turn: attach any pending tools to the preceding conversational turn.
            self.attach_pending_to_held();
            self.flush_held();
            self.held_turn = Some(RawTurn {
                turn_number: num,
                byte_offset,
                role,
                author,
                at,
                text,
                tools: Vec::new(),
            });
        }
        num
    }

    fn finish(mut self) -> usize {
        self.attach_pending_to_held();
        self.flush_held();
        self.turn_counter
    }
}

fn unwrap_ag_arg(val: Option<&Value>) -> String {
    let Some(raw) = val.and_then(Value::as_str) else {
        return String::new();
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if trimmed.starts_with('"')
        && trimmed.ends_with('"')
        && trimmed.len() >= 2
        && let Ok(Value::String(parsed)) = serde_json::from_str::<Value>(trimmed)
    {
        return parsed.trim().to_string();
    }
    trimmed
        .trim_matches('"')
        .replace("\\\"", "\"")
        .replace("\\n", " ")
        .trim()
        .to_string()
}

fn feed_antigravity_line<S: StreamSink>(
    folder: &mut TurnFolder<'_, S>,
    line: &str,
    byte_offset: u64,
    repo_root: Option<&str>,
) {
    let Ok(entry) = serde_json::from_str::<Value>(line) else {
        return;
    };
    let ty = entry.get("type").and_then(Value::as_str).unwrap_or("");
    let at = entry
        .get("created_at")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| epoch_ms_to_iso(0));
    let step_idx = entry.get("step_index").and_then(Value::as_u64);
    let has_truncated_fields = entry
        .get("truncated_fields")
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty())
        || entry
            .get("content")
            .and_then(Value::as_str)
            .is_some_and(|c| c.contains("output was truncated due to being too long"));

    match ty {
        "USER_INPUT" => {
            let content = entry.get("content").and_then(Value::as_str).unwrap_or("");
            let (text, _) = parse_antigravity_user_input(content);
            if text.is_empty() {
                return;
            }
            let scrubbed = scrub_text(&text);
            folder.push_turn(
                byte_offset,
                TranscriptTurnRole::User,
                "You".to_string(),
                at,
                scrubbed,
            );
        }
        "PLANNER_RESPONSE" => {
            let content = entry
                .get("content")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if let Some(calls) = entry.get("tool_calls").and_then(Value::as_array) {
                for tc in calls {
                    let Some(rec) = tc.as_object() else {
                        continue;
                    };
                    let name = rec.get("name").and_then(Value::as_str).unwrap_or("");
                    let args = rec.get("args").and_then(Value::as_object);
                    if name == "ask_question" {
                        if let Some(qs_raw) = args
                            .and_then(|a| a.get("questions"))
                            .and_then(Value::as_str)
                            && let Ok(Value::Array(items)) = serde_json::from_str::<Value>(qs_raw)
                        {
                            let joined: Vec<String> = items
                                .iter()
                                .filter_map(|it| it.get("question").and_then(Value::as_str))
                                .map(scrub_text)
                                .collect();
                            if !joined.is_empty() {
                                folder.push_turn(
                                    byte_offset,
                                    TranscriptTurnRole::Question,
                                    "Antigravity".to_string(),
                                    at.clone(),
                                    joined.join("\n\n"),
                                );
                            }
                        }
                        continue;
                    }
                    if name.is_empty() || name == "update_focus" || name == "update_steps" {
                        continue;
                    }
                    let (kind, tag, label, path, detail) = match name {
                        "edit_file" | "write_file" => {
                            let raw_path = unwrap_ag_arg(args.and_then(|a| a.get("Path")));
                            let safe_path = sanitize_structured_path(&raw_path, repo_root);
                            let short = safe_path
                                .as_deref()
                                .map(path_basename)
                                .unwrap_or_else(|| "file".to_string());
                            let verb = if name == "write_file" {
                                "Wrote"
                            } else {
                                "Edited"
                            };
                            (
                                WorkStepKind::Edit,
                                "edit".to_string(),
                                format!("{verb} {short}"),
                                safe_path,
                                None,
                            )
                        }
                        "read_file" => {
                            let raw_path = unwrap_ag_arg(args.and_then(|a| a.get("Path")));
                            let safe_path = sanitize_structured_path(&raw_path, repo_root);
                            let short = safe_path
                                .as_deref()
                                .map(path_basename)
                                .unwrap_or_else(|| "file".to_string());
                            (
                                WorkStepKind::Read,
                                "read".to_string(),
                                format!("Read {short}"),
                                safe_path,
                                None,
                            )
                        }
                        "run_command" => {
                            let summary =
                                scrub_text(&unwrap_ag_arg(args.and_then(|a| a.get("toolSummary"))));
                            let cmd =
                                scrub_text(&unwrap_ag_arg(args.and_then(|a| a.get("CommandLine"))));
                            let label = if !summary.is_empty() {
                                summary
                            } else if !cmd.is_empty() {
                                format!("$ {}", truncate_chars(&cmd, 72))
                            } else {
                                "Ran command".to_string()
                            };
                            let detail = (!cmd.is_empty()).then(|| truncate_chars(&cmd, 140));
                            (
                                WorkStepKind::Command,
                                "bash".to_string(),
                                label,
                                None,
                                detail,
                            )
                        }
                        "invoke_subagent" => {
                            let role = unwrap_ag_arg(args.and_then(|a| a.get("Role")));
                            let label = if role.is_empty() {
                                "Delegated to subagent".to_string()
                            } else {
                                format!("Delegated to {}", scrub_text(&role))
                            };
                            (
                                WorkStepKind::Subagent,
                                "subagent".to_string(),
                                label,
                                None,
                                None,
                            )
                        }
                        other => {
                            let clean = other.strip_prefix("mcp_").unwrap_or(other).to_string();
                            (
                                WorkStepKind::Tool,
                                clean.clone(),
                                format!("Called {clean}"),
                                None,
                                None,
                            )
                        }
                    };
                    let mut searchable = label.clone();
                    if let Some(p) = &path {
                        searchable.push(' ');
                        searchable.push_str(p);
                    }
                    if let Some(d) = &detail {
                        searchable.push(' ');
                        searchable.push_str(d);
                    }
                    let handle = step_idx
                        .filter(|_| folder.has_full_transcript && has_truncated_fields)
                        .map(|idx| format!("h:step:{idx}"));
                    folder.push_tool(
                        None,
                        RawToolStep {
                            kind,
                            tool_tag: tag,
                            label,
                            path,
                            detail,
                            failed: false,
                            exit_code: None,
                            error_preview: None,
                            handle,
                            searchable_text: searchable,
                        },
                    );
                }
            }
            if !content.is_empty() {
                let scrubbed = scrub_text(content);
                folder.push_turn(
                    byte_offset,
                    TranscriptTurnRole::Assistant,
                    "Antigravity".to_string(),
                    at,
                    scrubbed,
                );
            }
        }
        "GENERIC" => {
            let exit_code = entry
                .get("exit_code")
                .and_then(Value::as_i64)
                .and_then(|n| i32::try_from(n).ok());
            let content = entry.get("content").and_then(Value::as_str).unwrap_or("");
            let handle = step_idx
                .filter(|_| folder.has_full_transcript)
                .map(|idx| format!("h:step:{idx}"))
                .or_else(|| Some(format!("h:tool:b:{byte_offset}")));

            if let Some(code) = exit_code
                && code != 0
            {
                let preview = if content.trim().is_empty() {
                    format!("Command exited with code {code}")
                } else {
                    content.to_string()
                };
                folder.mark_tool_failed(None, Some(code), preview, handle);
            } else if let Some(last) = folder.pending_tools.last_mut() {
                let scrubbed = scrub_text(content);
                if !scrubbed.is_empty() {
                    if !last.searchable_text.is_empty() {
                        last.searchable_text.push('\n');
                    }
                    last.searchable_text
                        .push_str(&truncate_chars(&scrubbed, 2000));
                    if (scrubbed.chars().count() > 512 || has_truncated_fields)
                        && last.handle.is_none()
                    {
                        last.handle = handle;
                    }
                }
            }
        }
        "CHECKPOINT" => {
            let raw = entry
                .get("content")
                .or_else(|| entry.get("summary"))
                .and_then(Value::as_str)
                .unwrap_or("Checkpoint");
            let preview = scrub_and_truncate_with_ellipsis(&normalize_whitespace(raw), 160);
            let handle = step_idx
                .filter(|_| folder.has_full_transcript)
                .map(|idx| format!("h:step:{idx}"));
            folder.sink.on_checkpoint(RawCheckpoint {
                turn_number: folder.turn_counter.max(1),
                preview,
                handle,
            });
        }
        "ERROR_MESSAGE" => {
            let err = entry
                .get("error")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .or_else(|| entry.get("content").and_then(Value::as_str))
                .unwrap_or("Session error");
            let scrubbed = scrub_text(err.trim());
            let turn_num = folder.push_turn(
                byte_offset,
                TranscriptTurnRole::System,
                "Error".to_string(),
                at,
                scrubbed.clone(),
            );
            let handle = step_idx
                .filter(|_| folder.has_full_transcript)
                .map(|idx| format!("h:step:{idx}"));
            folder.sink.on_error(RawError {
                turn_number: turn_num,
                kind: "session_error".to_string(),
                exit_code: None,
                preview: truncate_chars(&normalize_whitespace(&scrubbed), 180),
                handle,
            });
        }
        _ => {}
    }
}

fn feed_copilot_line<S: StreamSink>(
    folder: &mut TurnFolder<'_, S>,
    raw: &[u8],
    byte_offset: u64,
    repo_root: Option<&str>,
) {
    let lead = leading_event_type(raw);
    if let Some(ty) = lead {
        match ty {
            b"user.message"
            | b"assistant.message"
            | b"tool.execution_start"
            | b"tool.execution_complete"
            | b"session.error"
            | b"session.binary_asset" => {}
            // Fast-skip `permission.requested`, `hook.*`, `assistant.turn_*`, etc.
            _ => return,
        }
    }

    let line = String::from_utf8_lossy(raw);
    let trimmed = line.trim();
    if !trimmed.starts_with('{') {
        return;
    }

    if lead == Some(b"session.binary_asset".as_slice()) {
        if let Ok(ev) = serde_json::from_str::<CopilotBinaryAssetFast>(trimmed)
            && let Some(data) = ev.data
        {
            folder.sink.on_binary_asset(RawBinaryAsset {
                turn_number: folder.turn_counter.max(1),
                mime_type: data
                    .mime_type
                    .unwrap_or_else(|| "application/octet-stream".to_string()),
                bytes: data.byte_length.unwrap_or(0),
            });
        }
        return;
    }

    if lead == Some(b"tool.execution_complete".as_slice()) {
        if let Ok(ev) = serde_json::from_str::<CopilotToolCompleteFast>(trimmed)
            && let Some(data) = ev.data
        {
            let failed = data.success == Some(false) || data.error.is_some();
            if failed {
                let err_msg = data
                    .error
                    .as_ref()
                    .and_then(|e| e.message.as_deref().or(e.code.as_deref()))
                    .unwrap_or("Tool execution failed")
                    .to_string();
                folder.mark_tool_failed(
                    data.tool_call_id.as_deref(),
                    None,
                    err_msg,
                    Some(format!("h:tool:b:{byte_offset}")),
                );
            } else if raw.len() > 1024
                && let Some(target) = data
                    .tool_call_id
                    .as_deref()
                    .and_then(|id| folder.pending_by_call_id.get(id).copied())
                    .and_then(|idx| folder.pending_tools.get_mut(idx))
                && target.handle.is_none()
            {
                target.handle = Some(format!("h:tool:b:{byte_offset}"));
            }
        }
        return;
    }

    let Ok(entry) = serde_json::from_str::<Value>(trimmed) else {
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
    let Some(data) = entry.get("data").and_then(Value::as_object) else {
        return;
    };

    match ty {
        "user.message" => {
            let content = data
                .get("content")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            if content.is_empty() {
                return;
            }
            folder.push_turn(
                byte_offset,
                TranscriptTurnRole::User,
                "You".to_string(),
                at,
                scrub_text(content),
            );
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
            folder.push_turn(
                byte_offset,
                TranscriptTurnRole::Assistant,
                "Copilot".to_string(),
                at,
                scrub_text(content),
            );
        }
        "tool.execution_start" => {
            let call_id = data
                .get("toolCallId")
                .and_then(Value::as_str)
                .map(str::to_string);
            let tool_name = data
                .get("toolName")
                .and_then(Value::as_str)
                .unwrap_or("tool");
            let args = data.get("arguments").and_then(Value::as_object);
            let (kind, tag, label, path, detail) = match tool_name {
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
                        format!("$ {}", truncate_chars(&scrubbed_cmd, 72))
                    } else {
                        "Ran command".to_string()
                    };
                    let detail =
                        (!scrubbed_cmd.is_empty()).then(|| truncate_chars(&scrubbed_cmd, 140));
                    (
                        WorkStepKind::Command,
                        "bash".to_string(),
                        label,
                        None,
                        detail,
                    )
                }
                "edit" | "create" | "write" => {
                    let raw_path = args
                        .and_then(|a| a.get("path"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let safe_path = sanitize_structured_path(raw_path, repo_root);
                    let short = safe_path
                        .as_deref()
                        .map(path_basename)
                        .unwrap_or_else(|| "file".to_string());
                    let verb = if tool_name == "edit" {
                        "Edited"
                    } else {
                        "Wrote"
                    };
                    (
                        WorkStepKind::Edit,
                        "edit".to_string(),
                        format!("{verb} {short}"),
                        safe_path,
                        None,
                    )
                }
                "view" | "read" => {
                    let raw_path = args
                        .and_then(|a| a.get("path"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let safe_path = sanitize_structured_path(raw_path, repo_root);
                    let short = safe_path
                        .as_deref()
                        .map(path_basename)
                        .unwrap_or_else(|| "file".to_string());
                    (
                        WorkStepKind::Read,
                        "read".to_string(),
                        format!("Read {short}"),
                        safe_path,
                        None,
                    )
                }
                other => (
                    WorkStepKind::Tool,
                    other.to_string(),
                    format!("Called {other}"),
                    None,
                    None,
                ),
            };
            let mut searchable = label.clone();
            if let Some(p) = &path {
                searchable.push(' ');
                searchable.push_str(p);
            }
            if let Some(d) = &detail {
                searchable.push(' ');
                searchable.push_str(d);
            }
            folder.push_tool(
                call_id,
                RawToolStep {
                    kind,
                    tool_tag: tag,
                    label,
                    path,
                    detail,
                    failed: false,
                    exit_code: None,
                    error_preview: None,
                    handle: None,
                    searchable_text: searchable,
                },
            );
        }
        "session.error" => {
            let msg = data
                .get("message")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Session error");
            let scrubbed = scrub_text(msg);
            let turn_num = folder.push_turn(
                byte_offset,
                TranscriptTurnRole::System,
                "Error".to_string(),
                at,
                scrubbed.clone(),
            );
            folder.sink.on_error(RawError {
                turn_number: turn_num,
                kind: "session_error".to_string(),
                exit_code: None,
                preview: truncate_chars(&normalize_whitespace(&scrubbed), 180),
                handle: None,
            });
        }
        "session.binary_asset" => {
            let mime = data
                .get("mimeType")
                .and_then(Value::as_str)
                .unwrap_or("application/octet-stream")
                .to_string();
            let bytes = data.get("byteLength").and_then(Value::as_u64).unwrap_or(0);
            folder.sink.on_binary_asset(RawBinaryAsset {
                turn_number: folder.turn_counter.max(1),
                mime_type: mime,
                bytes,
            });
        }
        _ => {}
    }
}

fn feed_claude_line<S: StreamSink>(
    folder: &mut TurnFolder<'_, S>,
    raw: &[u8],
    byte_offset: u64,
    repo_root: Option<&str>,
) {
    if !might_be_relevant_claude_bytes(raw, false) {
        return;
    }
    let line = String::from_utf8_lossy(raw);
    let Ok(entry) = serde_json::from_str::<Value>(line.trim()) else {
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

    match ty {
        "user" => {
            if entry.get("isMeta").and_then(Value::as_bool) == Some(true) {
                return;
            }
            let Some(message) = entry.get("message").and_then(Value::as_object) else {
                return;
            };
            let mut text_parts = Vec::new();
            if let Some(s) = message.get("content").and_then(Value::as_str) {
                if s.trim_start()
                    .starts_with("This session is being continued from a previous conversation")
                {
                    folder.sink.on_checkpoint(RawCheckpoint {
                        turn_number: folder.turn_counter.max(1),
                        preview: scrub_and_truncate_with_ellipsis(&normalize_whitespace(s), 160),
                        handle: None,
                    });
                    return;
                }
                if !s.trim().is_empty() {
                    text_parts.push(s.trim().to_string());
                }
            } else if let Some(arr) = message.get("content").and_then(Value::as_array) {
                for item in arr {
                    let Some(rec) = item.as_object() else {
                        continue;
                    };
                    match rec.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(t) = rec.get("text").and_then(Value::as_str) {
                                if t.trim_start().starts_with(
                                    "This session is being continued from a previous conversation",
                                ) {
                                    folder.sink.on_checkpoint(RawCheckpoint {
                                        turn_number: folder.turn_counter.max(1),
                                        preview: scrub_and_truncate_with_ellipsis(
                                            &normalize_whitespace(t),
                                            160,
                                        ),
                                        handle: None,
                                    });
                                } else if !t.trim().is_empty() {
                                    text_parts.push(t.trim().to_string());
                                }
                            }
                        }
                        Some("tool_result") => {
                            let call_id = rec.get("tool_use_id").and_then(Value::as_str);
                            let is_err = rec.get("is_error").and_then(Value::as_bool) == Some(true);
                            let content_str = extract_claude_content_text(rec.get("content"));
                            if is_err {
                                folder.mark_tool_failed(
                                    call_id,
                                    None,
                                    content_str,
                                    Some(format!("h:tool:b:{byte_offset}")),
                                );
                            } else if let Some(target) = call_id
                                .and_then(|id| folder.pending_by_call_id.get(id).copied())
                                .and_then(|idx| folder.pending_tools.get_mut(idx))
                            {
                                let scrubbed = scrub_text(&content_str);
                                if !scrubbed.is_empty() {
                                    target.searchable_text.push('\n');
                                    target
                                        .searchable_text
                                        .push_str(&truncate_chars(&scrubbed, 2000));
                                    if scrubbed.chars().count() > 512 && target.handle.is_none() {
                                        target.handle = Some(format!("h:tool:b:{byte_offset}"));
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            if !text_parts.is_empty() {
                let joined = scrub_text(&text_parts.join("\n\n"));
                if !joined.trim().is_empty() {
                    folder.push_turn(
                        byte_offset,
                        TranscriptTurnRole::User,
                        "You".to_string(),
                        at,
                        joined,
                    );
                }
            }
        }
        "assistant" => {
            let Some(message) = entry.get("message").and_then(Value::as_object) else {
                return;
            };
            let mut text_parts = Vec::new();
            if let Some(arr) = message.get("content").and_then(Value::as_array) {
                for item in arr {
                    let Some(rec) = item.as_object() else {
                        continue;
                    };
                    match rec.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(t) = rec.get("text").and_then(Value::as_str).map(str::trim)
                                && !t.is_empty()
                            {
                                text_parts.push(t.to_string());
                            }
                        }
                        Some("tool_use") => {
                            let call_id = rec.get("id").and_then(Value::as_str).map(str::to_string);
                            let name = rec.get("name").and_then(Value::as_str).unwrap_or("tool");
                            let input = rec.get("input").and_then(Value::as_object);
                            let (kind, tag, label, path, detail) = match name {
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
                                        format!("$ {}", truncate_chars(&scrubbed_cmd, 72))
                                    } else {
                                        "Ran command".to_string()
                                    };
                                    let detail = (!scrubbed_cmd.is_empty())
                                        .then(|| truncate_chars(&scrubbed_cmd, 140));
                                    (
                                        WorkStepKind::Command,
                                        "bash".to_string(),
                                        label,
                                        None,
                                        detail,
                                    )
                                }
                                "Edit" | "MultiEdit" | "Write" | "NotebookEdit" => {
                                    let raw_path = input
                                        .and_then(|m| {
                                            m.get("file_path").or_else(|| m.get("notebook_path"))
                                        })
                                        .and_then(Value::as_str)
                                        .unwrap_or("");
                                    let safe_path = sanitize_structured_path(raw_path, repo_root);
                                    let short = safe_path
                                        .as_deref()
                                        .map(path_basename)
                                        .unwrap_or_else(|| "file".to_string());
                                    let verb = if name == "Write" { "Wrote" } else { "Edited" };
                                    (
                                        WorkStepKind::Edit,
                                        "edit".to_string(),
                                        format!("{verb} {short}"),
                                        safe_path,
                                        None,
                                    )
                                }
                                "Read" => {
                                    let raw_path = input
                                        .and_then(|m| m.get("file_path"))
                                        .and_then(Value::as_str)
                                        .unwrap_or("");
                                    let safe_path = sanitize_structured_path(raw_path, repo_root);
                                    let short = safe_path
                                        .as_deref()
                                        .map(path_basename)
                                        .unwrap_or_else(|| "file".to_string());
                                    (
                                        WorkStepKind::Read,
                                        "read".to_string(),
                                        format!("Read {short}"),
                                        safe_path,
                                        None,
                                    )
                                }
                                "Agent" | "Task" => (
                                    WorkStepKind::Subagent,
                                    "subagent".to_string(),
                                    format!("Delegated to {name}"),
                                    None,
                                    None,
                                ),
                                other => (
                                    WorkStepKind::Tool,
                                    other.to_lowercase(),
                                    format!("Called {other}"),
                                    None,
                                    None,
                                ),
                            };
                            let mut searchable = label.clone();
                            if let Some(p) = &path {
                                searchable.push(' ');
                                searchable.push_str(p);
                            }
                            if let Some(d) = &detail {
                                searchable.push(' ');
                                searchable.push_str(d);
                            }
                            folder.push_tool(
                                call_id,
                                RawToolStep {
                                    kind,
                                    tool_tag: tag,
                                    label,
                                    path,
                                    detail,
                                    failed: false,
                                    exit_code: None,
                                    error_preview: None,
                                    handle: None,
                                    searchable_text: searchable,
                                },
                            );
                        }
                        _ => {}
                    }
                }
            }
            if !text_parts.is_empty() {
                folder.push_turn(
                    byte_offset,
                    TranscriptTurnRole::Assistant,
                    "Claude Code".to_string(),
                    at,
                    scrub_text(&text_parts.join("\n\n")),
                );
            }
        }
        "system" => {
            if let Some(subtype) = entry.get("subtype").and_then(Value::as_str)
                && subtype.contains("compact")
            {
                let preview = entry
                    .get("content")
                    .and_then(Value::as_str)
                    .map(|s| scrub_and_truncate_with_ellipsis(&normalize_whitespace(s), 160))
                    .unwrap_or_else(|| "Context compacted".to_string());
                folder.sink.on_checkpoint(RawCheckpoint {
                    turn_number: folder.turn_counter.max(1),
                    preview,
                    handle: None,
                });
            }
        }
        _ => {}
    }
}

fn extract_claude_content_text(val: Option<&Value>) -> String {
    let Some(v) = val else {
        return String::new();
    };
    if let Some(s) = v.as_str() {
        return s.trim().to_string();
    }
    if let Some(arr) = v.as_array() {
        return arr
            .iter()
            .filter_map(|item| {
                (item.get("type").and_then(Value::as_str) == Some("text"))
                    .then(|| item.get("text").and_then(Value::as_str))
                    .flatten()
            })
            .collect::<Vec<_>>()
            .join("\n");
    }
    String::new()
}

fn feed_codex_line<S: StreamSink>(
    folder: &mut TurnFolder<'_, S>,
    raw: &[u8],
    byte_offset: u64,
    repo_root: Option<&str>,
) {
    if !codex_should_parse_line(raw) {
        return;
    }
    let line = String::from_utf8_lossy(raw);
    let Ok(entry) = serde_json::from_str::<Value>(line.trim()) else {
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
        let role = match payload.get("role").and_then(Value::as_str) {
            Some("user") => TranscriptTurnRole::User,
            Some("assistant") => TranscriptTurnRole::Assistant,
            _ => return,
        };
        let parts = payload
            .get("content")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let body = parts
            .iter()
            .filter_map(|p| p.get("text").and_then(Value::as_str).map(str::trim))
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        if body.is_empty() {
            return;
        }
        if role == TranscriptTurnRole::User
            && (body.starts_with("# AGENTS.md instructions")
                || body.starts_with("<environment_context>")
                || body.starts_with("<permissions instructions>")
                || body.starts_with("<INSTRUCTIONS>"))
        {
            return;
        }
        let author = if role == TranscriptTurnRole::User {
            "You"
        } else {
            "Codex"
        };
        folder.push_turn(byte_offset, role, author.to_string(), at, scrub_text(&body));
    } else if ty == "response_item"
        && (payload_type == "custom_tool_call" || payload_type == "function_call")
    {
        let call_id = payload
            .get("call_id")
            .and_then(Value::as_str)
            .map(str::to_string);
        let name = payload
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("tool");
        let raw_input = payload
            .get("input")
            .and_then(Value::as_str)
            .or_else(|| payload.get("arguments").and_then(Value::as_str))
            .unwrap_or("");
        let scrubbed_in = scrub_text(raw_input);
        let (kind, tag, path) = if name == "exec" || name == "shell" || name == "exec_command" {
            (WorkStepKind::Command, "bash".to_string(), None)
        } else if name == "apply_patch" || name == "write_file" {
            let p = extract_patch_path(raw_input)
                .and_then(|raw_p| sanitize_structured_path(&raw_p, repo_root));
            (WorkStepKind::Edit, "edit".to_string(), p)
        } else {
            (WorkStepKind::Tool, name.to_string(), None)
        };
        let label = if kind == WorkStepKind::Command && !scrubbed_in.is_empty() {
            format!(
                "$ {}",
                truncate_chars(&normalize_whitespace(&scrubbed_in), 72)
            )
        } else if let Some(p) = &path {
            format!("Edited {}", path_basename(p))
        } else {
            format!("Called {name}")
        };
        let detail = (!scrubbed_in.is_empty()).then(|| truncate_chars(&scrubbed_in, 140));
        let mut searchable = label.clone();
        if let Some(p) = &path {
            searchable.push(' ');
            searchable.push_str(p);
        }
        if let Some(d) = &detail {
            searchable.push(' ');
            searchable.push_str(d);
        }
        folder.push_tool(
            call_id,
            RawToolStep {
                kind,
                tool_tag: tag,
                label,
                path,
                detail,
                failed: false,
                exit_code: None,
                error_preview: None,
                handle: None,
                searchable_text: searchable,
            },
        );
    } else if ty == "response_item"
        && (payload_type == "custom_tool_call_output" || payload_type == "function_call_output")
    {
        let call_id = payload.get("call_id").and_then(Value::as_str);
        let out = payload.get("output").and_then(Value::as_str).unwrap_or("");
        let exit_code = extract_codex_exit_code(out);
        if let Some(code) = exit_code
            && code != 0
        {
            folder.mark_tool_failed(
                call_id,
                Some(code),
                out.to_string(),
                Some(format!("h:tool:b:{byte_offset}")),
            );
        } else if let Some(target) = call_id
            .and_then(|id| folder.pending_by_call_id.get(id).copied())
            .and_then(|idx| folder.pending_tools.get_mut(idx))
        {
            let scrubbed = scrub_text(out);
            if !scrubbed.is_empty() {
                target.searchable_text.push('\n');
                target
                    .searchable_text
                    .push_str(&truncate_chars(&scrubbed, 2000));
                if scrubbed.chars().count() > 512 && target.handle.is_none() {
                    target.handle = Some(format!("h:tool:b:{byte_offset}"));
                }
            }
        }
    } else if ty == "event_msg" && payload_type == "turn_aborted" {
        let reason = payload
            .get("reason")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Turn interrupted");
        let scrubbed = scrub_text(reason);
        let turn_num = folder.push_turn(
            byte_offset,
            TranscriptTurnRole::System,
            "Codex".to_string(),
            at,
            scrubbed.clone(),
        );
        folder.sink.on_error(RawError {
            turn_number: turn_num,
            kind: "turn_aborted".to_string(),
            exit_code: None,
            preview: truncate_chars(&normalize_whitespace(&scrubbed), 180),
            handle: None,
        });
    }
}

fn extract_patch_path(raw: &str) -> Option<String> {
    for line in raw.lines() {
        for prefix in ["*** Update File: ", "*** Add File: ", "*** Delete File: "] {
            if let Some(rest) = line.strip_prefix(prefix) {
                let p = rest.trim();
                if !p.is_empty() {
                    return Some(p.to_string());
                }
            }
        }
    }
    None
}

fn extract_codex_exit_code(out: &str) -> Option<i32> {
    if let Some(idx) = out.find("Process exited with code ") {
        let rest = &out[idx + "Process exited with code ".len()..];
        let digits: String = rest
            .chars()
            .take_while(|c| c.is_ascii_digit() || *c == '-')
            .collect();
        return digits.parse::<i32>().ok();
    }
    None
}

fn stream_provider_file<S: StreamSink>(
    kind: ProviderKind,
    path: &Path,
    repo_root: Option<&str>,
    has_full_transcript: bool,
    sink: &mut S,
) -> io::Result<usize> {
    let file = File::open(path)?;
    let mut reader = BufReader::with_capacity(STREAM_BUF_BYTES, file);
    let mut folder = TurnFolder::new(sink, has_full_transcript);
    let mut line: Vec<u8> = Vec::new();
    let mut pos: u64 = 0;
    let mut line_start: u64 = 0;
    let mut discarding = false;

    loop {
        if folder.sink.should_stop() {
            break;
        }
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            break;
        }
        let nl = chunk.iter().position(|&b| b == b'\n');
        let take = nl.map_or(chunk.len(), |i| i + 1);
        if !discarding {
            let content = &chunk[..nl.unwrap_or(chunk.len())];
            if line.len() + content.len() > MAX_INSPECT_LINE_BYTES {
                discarding = true;
                line = Vec::new();
            } else {
                line.extend_from_slice(content);
            }
        }
        reader.consume(take);
        pos += take as u64;
        if nl.is_some() {
            if !discarding {
                let raw = line.trim_ascii();
                if !raw.is_empty() {
                    match kind {
                        ProviderKind::Antigravity => {
                            let s = String::from_utf8_lossy(raw);
                            feed_antigravity_line(&mut folder, s.trim(), line_start, repo_root);
                        }
                        ProviderKind::Copilot => {
                            feed_copilot_line(&mut folder, raw, line_start, repo_root);
                        }
                        ProviderKind::ClaudeCode => {
                            feed_claude_line(&mut folder, raw, line_start, repo_root);
                        }
                        ProviderKind::Codex => {
                            feed_codex_line(&mut folder, raw, line_start, repo_root);
                        }
                    }
                }
            }
            discarding = false;
            line.clear();
            line_start = pos;
        }
    }

    Ok(folder.finish())
}

fn summarize_activity_rollup(tools: &[RawToolStep]) -> Option<String> {
    if tools.is_empty() {
        return None;
    }
    let mut counts: BTreeMap<&str, usize> = BTreeMap::new();
    let mut err_counts: BTreeMap<&str, usize> = BTreeMap::new();
    let mut edited_files: Vec<&str> = Vec::new();

    for t in tools {
        let key = match t.kind {
            WorkStepKind::Edit => "edit",
            WorkStepKind::Read => "read",
            WorkStepKind::Command => "bash",
            WorkStepKind::Subagent => "subagent",
            _ => t.tool_tag.as_str(),
        };
        *counts.entry(key).or_insert(0) += 1;
        if t.failed {
            *err_counts.entry(key).or_insert(0) += 1;
        }
        if t.kind == WorkStepKind::Edit
            && let Some(p) = t.path.as_deref()
            && !edited_files.contains(&p)
        {
            edited_files.push(p);
        }
    }

    let mut parts = Vec::new();
    for (k, n) in counts {
        let mut part = format!("{k}x{n}");
        if k == "edit" && !edited_files.is_empty() {
            let shown: Vec<&str> = edited_files.iter().copied().take(3).collect();
            let suffix = if edited_files.len() > 3 {
                format!(", +{} more", edited_files.len() - 3)
            } else {
                String::new()
            };
            part.push_str(&format!(" files=[{}{suffix}]", shown.join(", ")));
        }
        if let Some(&errs) = err_counts.get(k)
            && errs > 0
        {
            part.push_str(&format!(" ({errs} err)"));
        }
        parts.push(part);
    }
    Some(format!("[tools: {}]", parts.join(", ")))
}

fn project_turn(
    raw: RawTurn,
    include_activity: IncludeActivity,
    truncated_flag: &mut bool,
) -> InspectTurn {
    let mut handles: Vec<String> = Vec::new();
    let text = if raw.text.chars().count() > MAX_TURN_PREVIEW_CHARS {
        *truncated_flag = true;
        handles.push(format!("h:turn:{}", raw.turn_number));
        format!("{}…", truncate_chars(&raw.text, MAX_TURN_PREVIEW_CHARS))
    } else {
        raw.text
    };

    let (activity_summary, activity) = match include_activity {
        IncludeActivity::None => (None, None),
        IncludeActivity::Summary => {
            for t in &raw.tools {
                if let Some(h) = &t.handle
                    && (t.failed || handles.len() < 4)
                    && !handles.contains(h)
                {
                    handles.push(h.clone());
                }
            }
            (summarize_activity_rollup(&raw.tools), None)
        }
        IncludeActivity::Full => {
            let summary = summarize_activity_rollup(&raw.tools);
            let steps: Vec<InspectActivityStep> = raw
                .tools
                .into_iter()
                .take(32)
                .map(|t| {
                    if let Some(h) = &t.handle
                        && !handles.contains(h)
                        && handles.len() < 8
                    {
                        handles.push(h.clone());
                    }
                    InspectActivityStep {
                        kind: t.kind,
                        label: t.label,
                        path: t.path,
                        detail: t.detail,
                        failed: t.failed.then_some(true),
                        exit_code: t.exit_code,
                        handle: t.handle,
                    }
                })
                .collect();
            (summary, (!steps.is_empty()).then_some(steps))
        }
    };

    InspectTurn {
        turn_number: raw.turn_number,
        role: raw.role,
        author: raw.author,
        at: raw.at,
        text,
        activity_summary,
        activity,
        handles,
    }
}

/// Best-effort bounded extraction of PR/issue (`org/repo#123`, `#123`) refs.
fn extract_refs_into(
    text: &str,
    turn_number: usize,
    seen: &mut HashSet<String>,
    out: &mut Vec<RefLandmark>,
    omitted: &mut usize,
) {
    const MAX_REFS: usize = 20;
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'#' {
            let num_start = i + 1;
            let mut num_end = num_start;
            while num_end < bytes.len() && bytes[num_end].is_ascii_digit() {
                num_end += 1;
            }
            let num_len = num_end - num_start;
            if (1..=6).contains(&num_len)
                && (num_end == bytes.len() || !bytes[num_end].is_ascii_alphanumeric())
            {
                // Look back for optional `org/repo` prefix.
                let mut prefix_start = i;
                while prefix_start > 0
                    && (bytes[prefix_start - 1].is_ascii_alphanumeric()
                        || matches!(bytes[prefix_start - 1], b'/' | b'-' | b'_' | b'.'))
                {
                    prefix_start -= 1;
                }
                let prefix = &text[prefix_start..i];
                let candidate =
                    if prefix.contains('/') && !prefix.starts_with('/') && !prefix.ends_with('/') {
                        format!("{prefix}#{}", &text[num_start..num_end])
                    } else if i == 0 || !bytes[i - 1].is_ascii_alphanumeric() {
                        format!("#{}", &text[num_start..num_end])
                    } else {
                        String::new()
                    };
                if !candidate.is_empty() && seen.insert(candidate.clone()) {
                    if out.len() < MAX_REFS {
                        out.push(RefLandmark {
                            reference: candidate,
                            turn: turn_number,
                        });
                    } else {
                        *omitted += 1;
                    }
                }
                i = num_end;
                continue;
            }
        }
        i += 1;
    }
}

struct OrientSink {
    tail_limit: usize,
    total_turns: usize,
    user_prompts: usize,
    tool_calls: usize,
    error_count: usize,
    checkpoint_count: usize,
    binary_asset_count: usize,
    binary_asset_total_bytes: u64,
    first_prompts: Vec<PromptLandmark>,
    recent_prompts: VecDeque<PromptLandmark>,
    edited_files: HashMap<String, (usize, usize)>,
    errors: Vec<ErrorLandmark>,
    omitted_errors: usize,
    checkpoints: Vec<CheckpointLandmark>,
    omitted_checkpoints: usize,
    seen_refs: HashSet<String>,
    refs: Vec<RefLandmark>,
    omitted_refs: usize,
    recent_assets: VecDeque<BinaryAssetStub>,
    tail: VecDeque<RawTurn>,
}

impl OrientSink {
    fn new(tail_limit: usize) -> Self {
        Self {
            tail_limit,
            total_turns: 0,
            user_prompts: 0,
            tool_calls: 0,
            error_count: 0,
            checkpoint_count: 0,
            binary_asset_count: 0,
            binary_asset_total_bytes: 0,
            first_prompts: Vec::new(),
            recent_prompts: VecDeque::new(),
            edited_files: HashMap::new(),
            errors: Vec::new(),
            omitted_errors: 0,
            checkpoints: Vec::new(),
            omitted_checkpoints: 0,
            seen_refs: HashSet::new(),
            refs: Vec::new(),
            omitted_refs: 0,
            recent_assets: VecDeque::new(),
            tail: VecDeque::new(),
        }
    }
}

impl StreamSink for OrientSink {
    fn on_turn_ready(&mut self, turn: RawTurn) {
        self.total_turns += 1;
        self.tool_calls += turn.tools.len();

        for t in &turn.tools {
            if t.kind == WorkStepKind::Edit
                && let Some(p) = &t.path
            {
                let entry = self.edited_files.entry(p.clone()).or_insert((0, 0));
                entry.0 += 1;
                entry.1 = turn.turn_number;
            }
        }

        extract_refs_into(
            &turn.text,
            turn.turn_number,
            &mut self.seen_refs,
            &mut self.refs,
            &mut self.omitted_refs,
        );

        if turn.role == TranscriptTurnRole::User {
            self.user_prompts += 1;
            let lm = PromptLandmark {
                turn: turn.turn_number,
                at: turn.at.clone(),
                preview: truncate_chars(&normalize_whitespace(&turn.text), 180),
            };
            if self.first_prompts.len() < 2 {
                self.first_prompts.push(lm);
            } else {
                if self.recent_prompts.len() >= 6 {
                    self.recent_prompts.pop_front();
                }
                self.recent_prompts.push_back(lm);
            }
        }

        if self.tail.len() >= self.tail_limit {
            self.tail.pop_front();
        }
        self.tail.push_back(turn);
    }

    fn on_checkpoint(&mut self, cp: RawCheckpoint) {
        self.checkpoint_count += 1;
        if self.checkpoints.len() < 12 {
            self.checkpoints.push(CheckpointLandmark {
                turn: cp.turn_number,
                preview: cp.preview,
                handle: cp.handle,
            });
        } else {
            self.omitted_checkpoints += 1;
        }
    }

    fn on_binary_asset(&mut self, asset: RawBinaryAsset) {
        self.binary_asset_count += 1;
        self.binary_asset_total_bytes = self.binary_asset_total_bytes.saturating_add(asset.bytes);
        if self.recent_assets.len() >= 10 {
            self.recent_assets.pop_front();
        }
        self.recent_assets.push_back(BinaryAssetStub {
            turn: asset.turn_number,
            mime_type: asset.mime_type,
            bytes: asset.bytes,
        });
    }

    fn on_error(&mut self, err: RawError) {
        self.error_count += 1;
        if self.errors.len() < 15 {
            self.errors.push(ErrorLandmark {
                turn: err.turn_number,
                kind: err.kind,
                exit_code: err.exit_code,
                preview: err.preview,
                handle: err.handle,
            });
        } else {
            self.omitted_errors += 1;
        }
    }
}

struct RangeSink {
    range: TurnRange,
    turns: Vec<RawTurn>,
}

impl StreamSink for RangeSink {
    fn on_turn_ready(&mut self, turn: RawTurn) {
        if turn.turn_number >= self.range.start && turn.turn_number <= self.range.end {
            self.turns.push(turn);
        }
    }
    fn on_checkpoint(&mut self, _cp: RawCheckpoint) {}
    fn on_binary_asset(&mut self, _asset: RawBinaryAsset) {}
    fn on_error(&mut self, _err: RawError) {}
}

struct PageSink {
    cursor: PageCursor,
    limit: usize,
    ring: VecDeque<RawTurn>,
    earlier_count: usize,
}

impl StreamSink for PageSink {
    fn on_turn_ready(&mut self, turn: RawTurn) {
        let before_cursor = match self.cursor {
            PageCursor::Turn(n) => turn.turn_number < n,
            PageCursor::Byte(b) => turn.byte_offset < b,
            PageCursor::Idx(i) => turn.turn_number <= i,
        };
        if !before_cursor {
            return;
        }
        if self.ring.len() >= self.limit {
            self.ring.pop_front();
            self.earlier_count += 1;
        }
        self.ring.push_back(turn);
    }
    fn on_checkpoint(&mut self, _cp: RawCheckpoint) {}
    fn on_binary_asset(&mut self, _asset: RawBinaryAsset) {}
    fn on_error(&mut self, _err: RawError) {}
}

fn serialized_len<T: Serialize>(val: &T) -> usize {
    serde_json::to_string(val).map(|s| s.len()).unwrap_or(0)
}

fn enforce_orient_budget(payload: &mut OrientPayload, max_chars: usize) {
    if serialized_len(payload) <= max_chars {
        return;
    }
    payload.truncated = true;

    // 1. Shrink secondary outline lists first (refs -> checkpoints -> editedFiles -> errors -> prompts).
    while serialized_len(payload) > max_chars && !payload.outline.refs.is_empty() {
        payload.outline.refs.pop();
        payload.outline.omitted_refs += 1;
    }
    while serialized_len(payload) > max_chars && payload.outline.checkpoints.len() > 3 {
        payload.outline.checkpoints.pop();
        payload.outline.omitted_checkpoints += 1;
    }
    while serialized_len(payload) > max_chars && payload.outline.edited_files.len() > 8 {
        payload.outline.edited_files.pop();
        payload.outline.omitted_edited_files += 1;
    }
    while serialized_len(payload) > max_chars && payload.outline.errors.len() > 5 {
        payload.outline.errors.pop();
        payload.outline.omitted_errors += 1;
    }
    while serialized_len(payload) > max_chars && payload.outline.prompts.len() > 4 {
        payload
            .outline
            .prompts
            .remove(payload.outline.prompts.len() / 2);
        payload.outline.omitted_prompts += 1;
    }

    // 2. Clip long tail turn texts (attaching `h:turn:<n>` handles so nothing is lost).
    for cap in [1600usize, 800, 400] {
        if serialized_len(payload) <= max_chars {
            return;
        }
        for t in &mut payload.tail {
            if t.text.chars().count() > cap {
                t.text = format!("{}…", truncate_chars(&t.text, cap));
                let h = format!("h:turn:{}", t.turn_number);
                if !t.handles.contains(&h) {
                    t.handles.push(h);
                }
            }
            t.activity = None;
        }
    }

    // 3. As a last resort, drop oldest tail turns while keeping at least the newest turn
    //    and advancing `next_cursor` to the first surviving turn.
    while serialized_len(payload) > max_chars && payload.tail.len() > 1 {
        payload.tail.remove(0);
        if let Some(first) = payload.tail.first() {
            payload.has_more = first.turn_number > 1;
            payload.next_cursor = payload
                .has_more
                .then(|| format!("turn:{}", first.turn_number));
        }
    }
}

fn enforce_slice_budget(payload: &mut TurnsSlicePayload, max_chars: usize) {
    if serialized_len(payload) <= max_chars {
        return;
    }
    payload.truncated = true;
    for cap in [2000usize, 1000, 500] {
        if serialized_len(payload) <= max_chars {
            return;
        }
        for t in &mut payload.turns {
            if t.text.chars().count() > cap {
                t.text = format!("{}…", truncate_chars(&t.text, cap));
                let h = format!("h:turn:{}", t.turn_number);
                if !t.handles.contains(&h) {
                    t.handles.push(h);
                }
            }
            if cap <= 1000 {
                t.activity = None;
            }
        }
    }
    while serialized_len(payload) > max_chars && payload.turns.len() > 1 {
        if payload.mode == "page" {
            // Preserve the turns closest to the caller's `before` boundary so
            // repeated paging backward never skips turns.
            payload.turns.remove(0);
            if let Some(first) = payload.turns.first() {
                payload.has_more = first.turn_number > 1;
                payload.next_cursor = payload
                    .has_more
                    .then(|| format!("turn:{}", first.turn_number));
            }
        } else {
            payload.turns.pop();
        }
    }
}

fn read_capped_bytes(path: &Path, max_bytes: usize) -> io::Result<(Vec<u8>, bool)> {
    let mut file = File::open(path)?;
    let mut buf = Vec::new();
    file.by_ref()
        .take((max_bytes + 1) as u64)
        .read_to_end(&mut buf)?;
    let truncated = buf.len() > max_bytes;
    if truncated {
        buf.truncate(max_bytes);
    }
    Ok((buf, truncated))
}

/// Read a single JSONL line starting at `byte_offset`, capped at `MAX_HANDLE_ITEM_BYTES`.
fn read_jsonl_line_at(path: &Path, byte_offset: u64) -> io::Result<(String, bool)> {
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(byte_offset))?;
    let mut buf = Vec::new();
    let mut reader = BufReader::with_capacity(
        STREAM_BUF_BYTES,
        file.take((MAX_HANDLE_ITEM_BYTES + 1) as u64),
    );
    reader.read_until(b'\n', &mut buf)?;
    let truncated = buf.len() > MAX_HANDLE_ITEM_BYTES;
    if truncated {
        buf.truncate(MAX_HANDLE_ITEM_BYTES);
    }
    Ok((String::from_utf8_lossy(&buf).into_owned(), truncated))
}

fn extract_tool_output_text(raw_line: &str) -> String {
    let Ok(val) = serde_json::from_str::<Value>(raw_line.trim()) else {
        return raw_line.to_string();
    };
    // Antigravity GENERIC
    if let Some(c) = val.get("content").and_then(Value::as_str) {
        return c.to_string();
    }
    // Copilot tool.execution_complete
    if let Some(data) = val.get("data").and_then(Value::as_object) {
        if let Some(err) = data.get("error") {
            let err_str = err
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| err.to_string());
            if let Some(res) = data.get("result") {
                return format!("Error: {err_str}\n\n{res}");
            }
            return err_str;
        }
        if let Some(res) = data.get("result") {
            if let Some(s) = res.as_str() {
                return s.to_string();
            }
            if let Some(content) = res.get("content").and_then(Value::as_str) {
                return content.to_string();
            }
            return serde_json::to_string_pretty(res).unwrap_or_else(|_| res.to_string());
        }
    }
    // Claude Code tool_result
    if let Some(arr) = val
        .get("message")
        .and_then(|m| m.get("content"))
        .and_then(Value::as_array)
    {
        let mut out = Vec::new();
        for item in arr {
            if item.get("type").and_then(Value::as_str) == Some("tool_result") {
                let t = extract_claude_content_text(item.get("content"));
                if !t.is_empty() {
                    out.push(t);
                }
            }
        }
        if !out.is_empty() {
            return out.join("\n\n");
        }
    }
    // Codex function_call_output / custom_tool_call_output
    if let Some(out) = val
        .get("payload")
        .and_then(|p| p.get("output"))
        .and_then(Value::as_str)
    {
        return out.to_string();
    }
    raw_line.to_string()
}

/// Stream `transcript_full.jsonl` line by line looking for `"step_index": <target>`
/// without allocating non-matching multi-megabyte lines.
fn read_antigravity_full_step(path: &Path, target_step: u64) -> io::Result<Option<(String, bool)>> {
    let file = File::open(path)?;
    let mut reader = BufReader::with_capacity(STREAM_BUF_BYTES, file);
    let needle_compact = format!("\"step_index\":{target_step}");
    let needle_spaced = format!("\"step_index\": {target_step}");

    let mut head: Vec<u8> = Vec::with_capacity(512);
    let mut captured: Vec<u8> = Vec::new();
    let mut matched = false;
    let mut line_truncated = false;
    let mut deciding = true;

    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            break;
        }
        let nl = chunk.iter().position(|&b| b == b'\n');
        let take = nl.map_or(chunk.len(), |i| i + 1);
        let content = &chunk[..nl.unwrap_or(chunk.len())];

        if deciding {
            let need = 512usize.saturating_sub(head.len()).min(content.len());
            head.extend_from_slice(&content[..need]);
            if head.len() >= 256 || nl.is_some() {
                deciding = false;
                let head_str = String::from_utf8_lossy(&head);
                matched = contains_exact_step_index(&head_str, &needle_compact)
                    || contains_exact_step_index(&head_str, &needle_spaced);
                if matched {
                    captured.extend_from_slice(&head);
                    let rest = &content[need..];
                    let allow = MAX_HANDLE_ITEM_BYTES.saturating_sub(captured.len());
                    if rest.len() > allow {
                        captured.extend_from_slice(&rest[..allow]);
                        line_truncated = true;
                    } else {
                        captured.extend_from_slice(rest);
                    }
                }
            }
        } else if matched && !line_truncated {
            let allow = MAX_HANDLE_ITEM_BYTES.saturating_sub(captured.len());
            if content.len() > allow {
                captured.extend_from_slice(&content[..allow]);
                line_truncated = true;
            } else {
                captured.extend_from_slice(content);
            }
        }

        reader.consume(take);

        if nl.is_some() {
            if matched {
                let raw_str = String::from_utf8_lossy(&captured).into_owned();
                let extracted = if !line_truncated
                    && let Ok(val) = serde_json::from_str::<Value>(raw_str.trim())
                    && val.get("step_index").and_then(Value::as_u64) == Some(target_step)
                {
                    if let Some(c) = val.get("content").and_then(Value::as_str) {
                        c.to_string()
                    } else if let Some(e) = val.get("error").and_then(Value::as_str) {
                        e.to_string()
                    } else {
                        serde_json::to_string_pretty(&val).unwrap_or(raw_str)
                    }
                } else {
                    raw_str
                };
                return Ok(Some((extracted, line_truncated)));
            }
            head.clear();
            captured.clear();
            matched = false;
            line_truncated = false;
            deciding = true;
        }
    }
    Ok(None)
}

fn contains_exact_step_index(head: &str, needle: &str) -> bool {
    let Some(idx) = head.find(needle) else {
        return false;
    };
    let after = idx + needle.len();
    head.as_bytes()
        .get(after)
        .is_none_or(|b| !b.is_ascii_digit())
}

fn slice_scrubbed_chars(
    raw_text: &str,
    source_truncated: bool,
    offset_chars: usize,
    max_chars: usize,
) -> (String, usize, bool, Option<usize>, bool) {
    let (scrubbed, scrub_truncated) = scrub_text_with_limit(raw_text, MAX_HANDLE_ITEM_BYTES);
    let total_chars = scrubbed.chars().count();
    // Reserve ~400 chars for the JSON envelope so total response fits `max_chars`.
    let window = max_chars.saturating_sub(450).max(512);
    if offset_chars >= total_chars {
        return (
            String::new(),
            total_chars,
            false,
            None,
            source_truncated || scrub_truncated,
        );
    }
    let slice: String = scrubbed.chars().skip(offset_chars).take(window).collect();
    let taken = slice.chars().count();
    let next = offset_chars + taken;
    let has_more = next < total_chars;
    (
        slice,
        total_chars,
        has_more,
        has_more.then_some(next),
        source_truncated || scrub_truncated,
    )
}

struct ResolvedSession {
    kind: ProviderKind,
    transcript_path: PathBuf,
    repo_root: Option<String>,
    full_transcript_path: Option<PathBuf>,
    sidecars: Vec<SidecarFile>,
    updated_at: String,
}

fn resolve_session_for_inspect(
    engine: &mut SessionEngine,
    provider: &str,
    native_id: &str,
) -> Result<Option<ResolvedSession>, String> {
    if !engine.is_enabled(provider) {
        return Ok(None);
    }
    let Some(kind) = ProviderKind::from_host(provider) else {
        return Ok(None);
    };
    let allow_colon = kind == ProviderKind::Codex;
    if !is_safe_id(native_id, allow_colon) {
        return Ok(None);
    }

    let resolved: Option<(PathBuf, Option<String>)> = match kind {
        ProviderKind::Antigravity => engine.antigravity.resolve_readable_session(native_id),
        ProviderKind::ClaudeCode => engine.claude_code.resolve_readable_session(native_id),
        ProviderKind::Codex => engine.codex.resolve_readable_session(native_id)?,
        ProviderKind::Copilot => engine.copilot.resolve_readable_session(native_id),
    };
    let Some((transcript_path, repo_root)) = resolved else {
        return Ok(None);
    };

    let full_transcript_path = if kind == ProviderKind::Antigravity {
        engine.antigravity.full_transcript_path(native_id)
    } else {
        None
    };

    let sidecars = match kind {
        ProviderKind::Antigravity => engine
            .antigravity
            .sidecar_dir(native_id)
            .map(|(root, dir)| discover_allowlisted_sidecars(&root, &dir))
            .unwrap_or_default(),
        ProviderKind::Copilot => engine
            .copilot
            .sidecar_dir(native_id)
            .map(|(root, dir)| discover_allowlisted_sidecars(&root, &dir))
            .unwrap_or_default(),
        _ => Vec::new(),
    };

    let updated_at = fs::metadata(&transcript_path)
        .and_then(|m| m.modified())
        .map(system_time_to_ms)
        .map(epoch_ms_to_iso)
        .unwrap_or_else(|_| epoch_ms_to_iso(now_ms()));

    Ok(Some(ResolvedSession {
        kind,
        transcript_path,
        repo_root,
        full_transcript_path,
        sidecars,
        updated_at,
    }))
}

pub fn inspect_session(
    engine: &mut SessionEngine,
    provider: &str,
    native_id: &str,
    opts: &InspectOptions,
) -> InspectResult {
    let (mode, max_chars, limit, include_activity) = match resolve_mode(opts) {
        Ok(parsed) => parsed,
        Err(msg) => return InspectResult::invalid_arguments(msg),
    };

    let resolved = match resolve_session_for_inspect(engine, provider, native_id) {
        Ok(Some(r)) => r,
        Ok(None) => return InspectResult::not_found(),
        Err(err) => return InspectResult::read_failed(err),
    };

    let source = SessionRef {
        machine_id: engine.machine_id.clone(),
        host: provider.to_string(),
        native_id: native_id.to_string(),
    };

    match mode {
        InspectMode::Orient => {
            let source_bytes = fs::metadata(&resolved.transcript_path)
                .map(|m| m.len())
                .unwrap_or(0);
            let mut sink = OrientSink::new(limit);
            if let Err(err) = stream_provider_file(
                resolved.kind,
                &resolved.transcript_path,
                resolved.repo_root.as_deref(),
                resolved.full_transcript_path.is_some(),
                &mut sink,
            ) {
                return InspectResult::read_failed(format!("failed to scan session: {err}"));
            }

            let mut prompts = sink.first_prompts;
            prompts.extend(sink.recent_prompts);
            let omitted_prompts = sink.user_prompts.saturating_sub(prompts.len());

            let mut edited_vec: Vec<EditedFileLandmark> = sink
                .edited_files
                .into_iter()
                .map(|(path, (edits, last_turn))| EditedFileLandmark {
                    path,
                    edits,
                    last_turn,
                })
                .collect();
            edited_vec.sort_by(|a, b| {
                b.edits
                    .cmp(&a.edits)
                    .then_with(|| b.last_turn.cmp(&a.last_turn))
                    .then_with(|| a.path.cmp(&b.path))
            });
            let omitted_edited_files = edited_vec.len().saturating_sub(20);
            edited_vec.truncate(20);

            let sidecar_stubs: Vec<SidecarStub> = resolved
                .sidecars
                .iter()
                .map(|s| SidecarStub {
                    handle: s.handle.clone(),
                    name: s.name.clone(),
                    bytes: s.bytes,
                })
                .collect();

            let mut truncated = false;
            let tail: Vec<InspectTurn> = sink
                .tail
                .into_iter()
                .map(|t| project_turn(t, include_activity, &mut truncated))
                .collect();
            let first_tail_turn = tail.first().map(|t| t.turn_number).unwrap_or(1);
            let has_more = first_tail_turn > 1;
            let next_cursor = has_more.then(|| format!("turn:{first_tail_turn}"));

            let mut payload = OrientPayload {
                status: "ok",
                untrusted: true,
                source,
                mode: "orient",
                truncated,
                updated_at: resolved.updated_at,
                include_activity,
                stats: InspectStats {
                    total_turns: sink.total_turns,
                    user_prompts: sink.user_prompts,
                    tool_calls: sink.tool_calls,
                    error_count: sink.error_count,
                    checkpoint_count: sink.checkpoint_count,
                    binary_asset_count: sink.binary_asset_count,
                    source_bytes,
                },
                outline: InspectOutline {
                    prompts,
                    omitted_prompts,
                    edited_files: edited_vec,
                    omitted_edited_files,
                    errors: sink.errors,
                    omitted_errors: sink.omitted_errors,
                    checkpoints: sink.checkpoints,
                    omitted_checkpoints: sink.omitted_checkpoints,
                    refs: sink.refs,
                    omitted_refs: sink.omitted_refs,
                    sidecars: sidecar_stubs,
                    assets: BinaryAssetsSummary {
                        count: sink.binary_asset_count,
                        total_bytes: sink.binary_asset_total_bytes,
                        recent: sink.recent_assets.into_iter().collect(),
                    },
                },
                tail,
                has_more,
                next_cursor,
            };
            enforce_orient_budget(&mut payload, max_chars);
            InspectResult::Orient(Box::new(payload))
        }
        InspectMode::Turns(range) => {
            let mut sink = RangeSink {
                range,
                turns: Vec::new(),
            };
            let total_turns = match stream_provider_file(
                resolved.kind,
                &resolved.transcript_path,
                resolved.repo_root.as_deref(),
                resolved.full_transcript_path.is_some(),
                &mut sink,
            ) {
                Ok(n) => n,
                Err(err) => {
                    return InspectResult::read_failed(format!("failed to scan session: {err}"));
                }
            };

            let mut truncated = false;
            let turns: Vec<InspectTurn> = sink
                .turns
                .into_iter()
                .map(|t| project_turn(t, include_activity, &mut truncated))
                .collect();
            let first_turn = turns.first().map(|t| t.turn_number);
            let has_more = first_turn.is_some_and(|n| n > 1);
            let next_cursor = first_turn.filter(|&n| n > 1).map(|n| format!("turn:{n}"));

            let mut payload = TurnsSlicePayload {
                status: "ok",
                untrusted: true,
                source,
                mode: "turns",
                truncated,
                updated_at: resolved.updated_at,
                include_activity,
                total_turns,
                turns,
                has_more,
                next_cursor,
            };
            enforce_slice_budget(&mut payload, max_chars);
            InspectResult::Slice(payload)
        }
        InspectMode::Page(cursor) => {
            let mut sink = PageSink {
                cursor,
                limit,
                ring: VecDeque::new(),
                earlier_count: 0,
            };
            let total_turns = match stream_provider_file(
                resolved.kind,
                &resolved.transcript_path,
                resolved.repo_root.as_deref(),
                resolved.full_transcript_path.is_some(),
                &mut sink,
            ) {
                Ok(n) => n,
                Err(err) => {
                    return InspectResult::read_failed(format!("failed to scan session: {err}"));
                }
            };

            let mut truncated = false;
            let turns: Vec<InspectTurn> = sink
                .ring
                .into_iter()
                .map(|t| project_turn(t, include_activity, &mut truncated))
                .collect();
            let first_turn = turns.first().map(|t| t.turn_number);
            let has_more = sink.earlier_count > 0;
            let next_cursor = has_more
                .then(|| first_turn.map(|n| format!("turn:{n}")))
                .flatten();

            let mut payload = TurnsSlicePayload {
                status: "ok",
                untrusted: true,
                source,
                mode: "page",
                truncated,
                updated_at: resolved.updated_at,
                include_activity,
                total_turns,
                turns,
                has_more,
                next_cursor,
            };
            enforce_slice_budget(&mut payload, max_chars);
            InspectResult::Slice(payload)
        }
        InspectMode::Handle => {
            let handle = opts.handle.as_deref().unwrap_or("");
            let offset_chars = opts.offset_chars.unwrap_or(0);
            resolve_handle(&resolved, source, handle, offset_chars, max_chars)
        }
    }
}

fn resolve_handle(
    resolved: &ResolvedSession,
    source: SessionRef,
    handle: &str,
    offset_chars: usize,
    max_chars: usize,
) -> InspectResult {
    let Some(rest) = handle.strip_prefix("h:") else {
        return InspectResult::not_found();
    };
    let Some((kind, suffix)) = rest.split_once(':') else {
        return InspectResult::not_found();
    };

    let (raw_text, source_truncated) = match kind {
        "turn" => {
            let Ok(target_turn) = suffix.parse::<usize>() else {
                return InspectResult::not_found();
            };
            if target_turn < 1 {
                return InspectResult::not_found();
            }
            let mut sink = RangeSink {
                range: TurnRange {
                    start: target_turn,
                    end: target_turn,
                },
                turns: Vec::new(),
            };
            if stream_provider_file(
                resolved.kind,
                &resolved.transcript_path,
                resolved.repo_root.as_deref(),
                resolved.full_transcript_path.is_some(),
                &mut sink,
            )
            .is_err()
            {
                return InspectResult::not_found();
            }
            let Some(found) = sink.turns.into_iter().next() else {
                return InspectResult::not_found();
            };
            (found.text, false)
        }
        "tool" => {
            let Some(offset_str) = suffix.strip_prefix("b:") else {
                return InspectResult::not_found();
            };
            let Ok(byte_offset) = offset_str.parse::<u64>() else {
                return InspectResult::not_found();
            };
            let Ok(meta) = fs::metadata(&resolved.transcript_path) else {
                return InspectResult::not_found();
            };
            if byte_offset >= meta.len() {
                return InspectResult::not_found();
            }
            match read_jsonl_line_at(&resolved.transcript_path, byte_offset) {
                Ok((raw_line, trunc)) => (extract_tool_output_text(&raw_line), trunc),
                Err(_) => return InspectResult::not_found(),
            }
        }
        "step" => {
            if resolved.kind != ProviderKind::Antigravity {
                return InspectResult::not_found();
            }
            let Ok(step_idx) = suffix.parse::<u64>() else {
                return InspectResult::not_found();
            };
            let Some(full_path) = resolved.full_transcript_path.as_deref() else {
                return InspectResult::not_found();
            };
            match read_antigravity_full_step(full_path, step_idx) {
                Ok(Some((text, trunc))) => (text, trunc),
                _ => return InspectResult::not_found(),
            }
        }
        "sidecar" => {
            let Some(sidecar) = resolved.sidecars.iter().find(|s| s.handle == handle) else {
                return InspectResult::not_found();
            };
            // Re-verify canonical path is still a regular file inside its parent dir.
            let Some(parent) = sidecar.path.parent() else {
                return InspectResult::not_found();
            };
            let Some(canon) = is_inside_root(parent, &sidecar.path) else {
                return InspectResult::not_found();
            };
            if !canon.is_file() {
                return InspectResult::not_found();
            }
            match read_capped_bytes(&canon, MAX_HANDLE_ITEM_BYTES) {
                Ok((bytes, trunc)) => (String::from_utf8_lossy(&bytes).into_owned(), trunc),
                Err(_) => return InspectResult::not_found(),
            }
        }
        _ => return InspectResult::not_found(),
    };

    let (content, total_chars, has_more, next_offset_chars, truncated) =
        slice_scrubbed_chars(&raw_text, source_truncated, offset_chars, max_chars);

    InspectResult::Handle(HandlePayload {
        status: "ok",
        untrusted: true,
        source,
        mode: "handle",
        truncated,
        updated_at: resolved.updated_at.clone(),
        handle: handle.to_string(),
        kind: kind.to_string(),
        total_chars,
        offset_chars,
        has_more,
        next_offset_chars,
        content,
    })
}

enum Matcher {
    Literal(String),
    Regex(Regex),
}

impl Matcher {
    fn compile(query: &str, is_regex: bool) -> Result<Self, String> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Err("search query cannot be empty".to_string());
        }
        if trimmed.chars().count() > MAX_SEARCH_QUERY_CHARS {
            return Err(format!(
                "search query exceeds maximum of {MAX_SEARCH_QUERY_CHARS} characters"
            ));
        }
        if is_regex {
            let re = RegexBuilder::new(trimmed)
                .case_insensitive(true)
                .size_limit(REGEX_SIZE_LIMIT_BYTES)
                .dfa_size_limit(REGEX_SIZE_LIMIT_BYTES)
                .build()
                .map_err(|e| format!("invalid search regex: {e}"))?;
            Ok(Self::Regex(re))
        } else {
            Ok(Self::Literal(trimmed.to_ascii_lowercase()))
        }
    }

    fn find_match_range(&self, haystack: &str) -> Option<(usize, usize)> {
        match self {
            Self::Literal(needle_lower) => {
                let hay_lower = haystack.to_ascii_lowercase();
                let start = hay_lower.find(needle_lower)?;
                // Map byte offset safely only if ASCII-aligned; fallback to char-level search on non-ASCII case folding.
                if haystack.is_char_boundary(start)
                    && haystack.is_char_boundary(start + needle_lower.len())
                {
                    Some((start, start + needle_lower.len()))
                } else {
                    let hay_chars: Vec<char> = haystack.chars().collect();
                    let needle_chars: Vec<char> = needle_lower.chars().collect();
                    if needle_chars.is_empty() || needle_chars.len() > hay_chars.len() {
                        return None;
                    }
                    for i in 0..=hay_chars.len() - needle_chars.len() {
                        if hay_chars[i..i + needle_chars.len()]
                            .iter()
                            .zip(needle_chars.iter())
                            .all(|(a, b)| a.to_lowercase().next() == Some(*b))
                        {
                            let b_start: usize = hay_chars[..i].iter().map(|c| c.len_utf8()).sum();
                            let b_len: usize = hay_chars[i..i + needle_chars.len()]
                                .iter()
                                .map(|c| c.len_utf8())
                                .sum();
                            return Some((b_start, b_start + b_len));
                        }
                    }
                    None
                }
            }
            Self::Regex(re) => re.find(haystack).map(|m| (m.start(), m.end())),
        }
    }
}

fn excerpt_around(
    haystack: &str,
    match_start: usize,
    match_end: usize,
    radius_chars: usize,
) -> String {
    let prefix = &haystack[..match_start.min(haystack.len())];
    let matched = &haystack[match_start.min(haystack.len())..match_end.min(haystack.len())];
    let suffix = &haystack[match_end.min(haystack.len())..];

    let pre_chars: Vec<char> = prefix.chars().collect();
    let lead_ellipsis = pre_chars.len() > radius_chars;
    let pre_slice: String = if lead_ellipsis {
        pre_chars[pre_chars.len() - radius_chars..].iter().collect()
    } else {
        prefix.to_string()
    };

    let suf_chars: Vec<char> = suffix.chars().collect();
    let trail_ellipsis = suf_chars.len() > radius_chars;
    let suf_slice: String = if trail_ellipsis {
        suf_chars[..radius_chars].iter().collect()
    } else {
        suffix.to_string()
    };

    let body = normalize_whitespace(&format!("{pre_slice}{matched}{suf_slice}"));
    format!(
        "{}{}{}",
        if lead_ellipsis { "…" } else { "" },
        truncate_chars(&body, radius_chars * 2 + 64),
        if trail_ellipsis { "…" } else { "" }
    )
}

struct SessionSearchSink<'a> {
    source: SessionRef,
    matcher: &'a Matcher,
    scope: SearchScope,
    limit: usize,
    max_chars: usize,
    deadline: Option<Instant>,
    hits: &'a mut Vec<SearchHit>,
    used_chars: &'a mut usize,
    truncated: &'a mut bool,
}

impl<'a> SessionSearchSink<'a> {
    fn try_record(&mut self, turn: Option<usize>, field: &str, text: &str, handle: Option<String>) {
        if self.should_stop() || text.is_empty() {
            return;
        }
        let Some((start, end)) = self.matcher.find_match_range(text) else {
            return;
        };
        let excerpt = excerpt_around(text, start, end, 110);
        let hit = SearchHit {
            source: self.source.clone(),
            turn,
            field: field.to_string(),
            excerpt,
            handle,
        };
        let cost = serde_json::to_string(&hit)
            .map(|s| s.len() + 2)
            .unwrap_or(256);
        if self.hits.len() >= self.limit || *self.used_chars + cost > self.max_chars {
            *self.truncated = true;
            return;
        }
        *self.used_chars += cost;
        self.hits.push(hit);
    }
}

impl<'a> StreamSink for SessionSearchSink<'a> {
    fn should_stop(&self) -> bool {
        if *self.truncated || self.hits.len() >= self.limit {
            return true;
        }
        if let Some(d) = self.deadline
            && Instant::now() >= d
        {
            return true;
        }
        false
    }

    fn on_turn_ready(&mut self, turn: RawTurn) {
        if self.should_stop() {
            return;
        }
        if self.scope.includes_prose() {
            let field = match turn.role {
                TranscriptTurnRole::User => "user",
                TranscriptTurnRole::Assistant => "assistant",
                TranscriptTurnRole::Question => "question",
                _ => "system",
            };
            let handle =
                (turn.text.chars().count() > 240).then(|| format!("h:turn:{}", turn.turn_number));
            self.try_record(Some(turn.turn_number), field, &turn.text, handle);
        }
        if self.scope.includes_tools() {
            for t in &turn.tools {
                if self.should_stop() {
                    break;
                }
                self.try_record(
                    Some(turn.turn_number),
                    "tool",
                    &t.searchable_text,
                    t.handle.clone(),
                );
            }
        }
    }

    fn on_checkpoint(&mut self, _cp: RawCheckpoint) {}
    fn on_binary_asset(&mut self, _asset: RawBinaryAsset) {}

    fn on_error(&mut self, err: RawError) {
        if self.should_stop() {
            return;
        }
        if self.scope.includes_errors() {
            self.try_record(Some(err.turn_number), "error", &err.preview, err.handle);
        }
    }
}

pub fn search_sessions(engine: &mut SessionEngine, opts: &SearchOptions) -> SearchResult {
    let matcher = match Matcher::compile(&opts.query, opts.regex) {
        Ok(m) => m,
        Err(msg) => return SearchResult::invalid_arguments(msg),
    };
    let limit = match validate_limit(opts.limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT) {
        Ok(v) => v,
        Err(msg) => return SearchResult::invalid_arguments(msg),
    };
    let max_chars = match validate_max_chars(opts.max_chars) {
        Ok(v) => v,
        Err(msg) => return SearchResult::invalid_arguments(msg),
    };
    let max_age_hours = opts.max_age_hours.unwrap_or(DEFAULT_SEARCH_MAX_AGE_HOURS);
    if !(1..=MAX_SEARCH_MAX_AGE_HOURS).contains(&max_age_hours) {
        return SearchResult::invalid_arguments(format!(
            "maxAgeHours ({max_age_hours}) must be between 1 and {MAX_SEARCH_MAX_AGE_HOURS}"
        ));
    }

    if let Some(host) = opts.host.as_deref()
        && !matches!(
            host,
            "antigravity" | "claude-code" | "codex" | "copilot" | "vscode-copilot"
        )
    {
        return SearchResult::invalid_arguments(format!(
            "unknown host {host:?} (expected antigravity, claude-code, codex, copilot, or vscode-copilot)"
        ));
    }
    let allow_colon = matches!(opts.host.as_deref(), None | Some("codex"));
    if let Some(native_id) = opts.native_id.as_deref()
        && !is_safe_id(native_id, allow_colon)
    {
        return SearchResult::invalid_arguments(format!("invalid nativeId {native_id:?}"));
    }

    let mut targets: Vec<(String, String)> = Vec::new();

    if let Some(native_id) = opts.native_id.as_deref() {
        if let Some(host) = opts.host.as_deref() {
            targets.push((host.to_string(), native_id.to_string()));
        } else {
            let candidates = [
                "antigravity",
                "claude-code",
                "codex",
                "copilot",
                "vscode-copilot",
            ];
            let mut matched_hosts = Vec::new();
            for h in candidates {
                if !engine.is_enabled(h) {
                    continue;
                }
                if let Ok(Some(_)) = resolve_session_for_inspect(engine, h, native_id) {
                    // `copilot` and `vscode-copilot` share state_dir; avoid false ambiguity.
                    if h == "vscode-copilot" && matched_hosts.contains(&"copilot") {
                        continue;
                    }
                    matched_hosts.push(h);
                }
            }
            if matched_hosts.len() > 1 {
                return SearchResult::invalid_arguments(format!(
                    "nativeId {native_id:?} matches multiple providers ({}); pass --host to disambiguate",
                    matched_hosts.join(", ")
                ));
            }
            if let Some(host) = matched_hosts.into_iter().next() {
                targets.push((host.to_string(), native_id.to_string()));
            }
        }
    } else {
        let list_opts = ListSessionsOptions {
            max_age_ms: Some((max_age_hours as i64) * 3_600_000),
            limit: Some(500),
            now_ms: None,
        };
        let listed = engine.list_sessions(&list_opts);
        for s in listed.sessions {
            if let Some(filter_host) = opts.host.as_deref()
                && s.r#ref.host != filter_host
            {
                continue;
            }
            if s.non_interactive == Some(true)
                || matches!(
                    s.origin_kind,
                    Some(
                        SessionOriginKind::DelegatedWorker
                            | SessionOriginKind::Subagent
                            | SessionOriginKind::Probe
                    )
                )
            {
                continue;
            }
            targets.push((s.r#ref.host, s.r#ref.native_id));
        }
    }

    let deadline = opts
        .deadline_ms
        .or_else(|| {
            opts.native_id
                .is_none()
                .then_some(DEFAULT_SEARCH_DEADLINE_MS)
        })
        .filter(|&ms| ms > 0)
        .map(|ms| Instant::now() + Duration::from_millis(ms));

    let mut hits: Vec<SearchHit> = Vec::new();
    let mut used_chars = 128usize;
    let mut truncated = false;

    for (host, native_id) in targets {
        if truncated || hits.len() >= limit {
            break;
        }
        if let Some(d) = deadline
            && Instant::now() >= d
        {
            truncated = true;
            break;
        }
        let resolved = match resolve_session_for_inspect(engine, &host, &native_id) {
            Ok(Some(r)) => r,
            _ => continue,
        };
        let source = SessionRef {
            machine_id: engine.machine_id.clone(),
            host,
            native_id,
        };
        let mut sink = SessionSearchSink {
            source,
            matcher: &matcher,
            scope: opts.scope,
            limit,
            max_chars,
            deadline,
            hits: &mut hits,
            used_chars: &mut used_chars,
            truncated: &mut truncated,
        };
        let _ = stream_provider_file(
            resolved.kind,
            &resolved.transcript_path,
            resolved.repo_root.as_deref(),
            resolved.full_transcript_path.is_some(),
            &mut sink,
        );
        if let Some(d) = deadline
            && Instant::now() >= d
        {
            truncated = true;
            break;
        }
    }

    SearchResult::Ok(SearchOkPayload {
        status: "ok",
        untrusted: true,
        truncated,
        hits,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::engine::SessionsConfig;
    use rusqlite::Connection;
    use tempfile::tempdir;

    fn setup_antigravity_fixture(
        root: &Path,
        conv_id: &str,
        compact_lines: &[&str],
        full_lines: &[&str],
    ) -> SessionsConfig {
        let db_path = root.join("antigravity.db");
        let brain_dir = root.join("brain");
        let logs_dir = brain_dir
            .join(conv_id)
            .join(".system_generated")
            .join("logs");
        fs::create_dir_all(&logs_dir).unwrap();
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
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
            )",
            [],
        )
        .unwrap();
        let repo_dir = root.join("repo");
        fs::create_dir_all(&repo_dir).unwrap();
        let workspace_uri = url::Url::from_file_path(&repo_dir).unwrap().to_string();
        let workspace_uris_json = serde_json::to_string(&[workspace_uri]).unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, 'Test Session', 'Preview', 'CASCADE_RUN_STATUS_IDLE', ?2, '2026-12-27T12:00:00Z', '', '', 0, 0, 'CORTEX_TRAJECTORY_SOURCE_IDE')",
            rusqlite::params![conv_id, workspace_uris_json],
        )
        .unwrap();
        fs::write(
            logs_dir.join("transcript.jsonl"),
            format!("{}\n", compact_lines.join("\n")),
        )
        .unwrap();
        if !full_lines.is_empty() {
            fs::write(
                logs_dir.join("transcript_full.jsonl"),
                format!("{}\n", full_lines.join("\n")),
            )
            .unwrap();
        }
        let mut cfg = SessionsConfig {
            machine_id: Some("mac:test".to_string()),
            antigravity_db: Some(db_path),
            antigravity_brain_dir: Some(brain_dir),
            ..SessionsConfig::default()
        };
        cfg.enabled_providers.insert("antigravity".to_string());
        cfg
    }

    #[test]
    fn parses_and_rejects_turn_ranges_strictly() {
        assert_eq!(
            parse_turn_range("1").unwrap(),
            TurnRange { start: 1, end: 1 }
        );
        assert_eq!(
            parse_turn_range("42..55").unwrap(),
            TurnRange { start: 42, end: 55 }
        );
        assert!(parse_turn_range("0..5").is_err());
        assert!(parse_turn_range("10..5").is_err());
        assert!(parse_turn_range("1..101").is_err());
        assert!(parse_turn_range("abc").is_err());
    }

    #[test]
    fn orient_folds_tools_sanitizes_paths_and_resolves_sidecar_and_step_handles() {
        let tmp = tempdir().unwrap();
        let conv_id = "11111111-2222-3333-4444-555555555555";
        let linker_path = tmp
            .path()
            .join("repo")
            .join("src")
            .join("build")
            .join("linker.ts");
        let quoted_linker =
            serde_json::to_string(&linker_path.to_string_lossy().to_string()).unwrap();
        let step2 = serde_json::json!({
            "step_index": 2,
            "type": "PLANNER_RESPONSE",
            "created_at": "2026-12-27T10:00:05Z",
            "tool_calls": [
                { "name": "edit_file", "args": { "Path": quoted_linker } },
                { "name": "run_command", "args": { "CommandLine": "\"cargo test\"", "toolSummary": "\"Run tests\"" } }
            ]
        })
        .to_string();
        let compact = [
            r#"{"step_index":1,"type":"USER_INPUT","created_at":"2026-12-27T10:00:00Z","content":"Fix linker failure in #67"}"#,
            step2.as_str(),
            r#"{"step_index":3,"type":"GENERIC","status":"DONE","exit_code":101,"created_at":"2026-12-27T10:00:08Z","content":"error[E0425]: undefined symbol using token ghp_1234567890abcdef1234567890abcdef1234"}"#,
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","created_at":"2026-12-27T10:00:12Z","content":"Patched linker.ts and verified PR gladeai/glade-board#67."}"#,
            r#"{"step_index":5,"type":"CHECKPOINT","created_at":"2026-12-27T10:00:20Z","content":"Summary truncated...","truncated_fields":["content"]}"#,
            r#"{"step_index":6,"type":"USER_INPUT","created_at":"2026-12-27T10:01:00Z","content":"Run final check"}"#,
            r#"{"step_index":7,"type":"PLANNER_RESPONSE","created_at":"2026-12-27T10:01:05Z","tool_calls":[{"name":"run_command","args":{"CommandLine":"\"pnpm test\""}}]}"#,
        ];
        let full = [
            r#"{"step_index":5,"type":"CHECKPOINT","content":"Full checkpoint prose with secret sk-proj-1234567890abcdef1234567890 preserved only after scrubbing."}"#,
        ];
        let cfg = setup_antigravity_fixture(tmp.path(), conv_id, &compact, &full);
        let sess_dir = tmp.path().join("brain").join(conv_id);
        fs::write(
            sess_dir.join("plan.md"),
            "# Plan\nToken: ghp_1234567890abcdef1234567890abcdef1234\nReady.",
        )
        .unwrap();
        fs::create_dir_all(sess_dir.join("scratch")).unwrap();
        fs::write(
            sess_dir.join("scratch").join("hidden.md"),
            "must stay hidden",
        )
        .unwrap();

        let mut engine = SessionEngine::new(cfg);

        // 1. Orient mode
        let orient = inspect_session(
            &mut engine,
            "antigravity",
            conv_id,
            &InspectOptions::default(),
        );
        let InspectResult::Orient(p) = orient else {
            panic!("expected orient payload, got {orient:?}");
        };
        assert_eq!(p.stats.total_turns, 3);
        assert_eq!(p.stats.user_prompts, 2);
        assert_eq!(p.stats.tool_calls, 3);
        assert_eq!(p.stats.error_count, 1);
        assert_eq!(p.stats.checkpoint_count, 1);
        assert_eq!(p.outline.edited_files.len(), 1);
        assert_eq!(p.outline.edited_files[0].path, "src/build/linker.ts");
        assert!(p.outline.refs.iter().any(|r| r.reference == "#67"));
        assert!(
            p.outline
                .refs
                .iter()
                .any(|r| r.reference == "gladeai/glade-board#67")
        );
        // Trailing tool call after turn 3 user prompt folds onto turn 3 without creating turn 4!
        assert_eq!(p.tail.len(), 3);
        assert_eq!(p.tail[1].turn_number, 2);
        assert!(
            p.tail[1]
                .activity_summary
                .as_deref()
                .unwrap_or("")
                .contains("editx1 files=[src/build/linker.ts]")
        );
        assert!(
            p.tail[1]
                .activity_summary
                .as_deref()
                .unwrap_or("")
                .contains("(1 err)")
        );
        assert_eq!(p.tail[2].turn_number, 3);
        assert_eq!(
            p.tail[2].activity_summary.as_deref(),
            Some("[tools: bashx1]")
        );

        // Only direct plan.md is discovered (scratch/hidden.md excluded).
        assert_eq!(p.outline.sidecars.len(), 1);
        let sidecar_handle = p.outline.sidecars[0].handle.clone();
        assert!(sidecar_handle.starts_with("h:sidecar:plan-"));

        // 2. Sidecar handle dereference scrubs before returning.
        let sidecar_res = inspect_session(
            &mut engine,
            "antigravity",
            conv_id,
            &InspectOptions {
                handle: Some(sidecar_handle),
                ..InspectOptions::default()
            },
        );
        let InspectResult::Handle(hp) = sidecar_res else {
            panic!("expected handle payload, got {sidecar_res:?}");
        };
        assert!(hp.content.contains("[REDACTED]"));
        assert!(!hp.content.contains("ghp_1234"));

        // 3. Antigravity h:step:5 resolves from transcript_full.jsonl and scrubs secrets.
        let step_res = inspect_session(
            &mut engine,
            "antigravity",
            conv_id,
            &InspectOptions {
                handle: Some("h:step:5".to_string()),
                ..InspectOptions::default()
            },
        );
        let InspectResult::Handle(sp) = step_res else {
            panic!("expected step payload, got {step_res:?}");
        };
        assert!(sp.content.contains("Full checkpoint prose"));
        assert!(sp.content.contains("[REDACTED]"));
        assert!(!sp.content.contains("sk-proj-1234"));

        // 4. Search scrubs before matching (so secret cannot be probed via search) and finds real prose/errors.
        let secret_probe = search_sessions(
            &mut engine,
            &SearchOptions {
                query: "ghp_1234".to_string(),
                scope: SearchScope::All,
                host: Some("antigravity".to_string()),
                native_id: Some(conv_id.to_string()),
                ..SearchOptions::default()
            },
        );
        let SearchResult::Ok(probe_ok) = secret_probe else {
            panic!("expected search ok, got {secret_probe:?}");
        };
        assert!(
            probe_ok.hits.is_empty(),
            "scrubbed secrets must never match search"
        );

        let real_hit = search_sessions(
            &mut engine,
            &SearchOptions {
                query: "E0425".to_string(),
                scope: SearchScope::Errors,
                host: Some("antigravity".to_string()),
                native_id: Some(conv_id.to_string()),
                ..SearchOptions::default()
            },
        );
        let SearchResult::Ok(err_ok) = real_hit else {
            panic!("expected search ok, got {real_hit:?}");
        };
        assert_eq!(err_ok.hits.len(), 1);
        assert_eq!(err_ok.hits[0].field, "error");
    }

    #[test]
    fn validates_mutually_exclusive_params_and_handle_errors() {
        let tmp = tempdir().unwrap();
        let conv_id = "22222222-2222-3333-4444-555555555555";
        let cfg = setup_antigravity_fixture(
            tmp.path(),
            conv_id,
            &[
                r#"{"step_index":1,"type":"USER_INPUT","created_at":"2026-12-27T10:00:00Z","content":"hello"}"#,
            ],
            &[],
        );
        let mut engine = SessionEngine::new(cfg);

        // Mutually exclusive selectors -> refused/invalid_arguments
        let bad_combo = inspect_session(
            &mut engine,
            "antigravity",
            conv_id,
            &InspectOptions {
                turns: Some("1..2".to_string()),
                before: Some("turn:2".to_string()),
                ..InspectOptions::default()
            },
        );
        assert!(matches!(
            bad_combo,
            InspectResult::Failure(InspectFailure {
                status: "refused",
                code: "invalid_arguments",
                ..
            })
        ));

        // Malformed handle syntax -> refused/invalid_arguments
        let bad_syntax = inspect_session(
            &mut engine,
            "antigravity",
            conv_id,
            &InspectOptions {
                handle: Some("../../etc/passwd".to_string()),
                ..InspectOptions::default()
            },
        );
        assert!(matches!(
            bad_syntax,
            InspectResult::Failure(InspectFailure {
                status: "refused",
                code: "invalid_arguments",
                ..
            })
        ));

        // Syntactically valid but absent handle -> opaque not_found
        let missing = inspect_session(
            &mut engine,
            "antigravity",
            conv_id,
            &InspectOptions {
                handle: Some("h:sidecar:nonexistent-abcd".to_string()),
                ..InspectOptions::default()
            },
        );
        assert!(matches!(
            missing,
            InspectResult::Failure(InspectFailure {
                status: "not_found",
                code: "not_found",
                ..
            })
        ));
    }

    #[test]
    fn copilot_binary_asset_and_tool_error_survive_fast_skip_without_leaking_base64() {
        let tmp = tempdir().unwrap();
        let copilot_dir = tmp.path().join("copilot");
        let sess_id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let sess_dir = copilot_dir.join("session-state").join(sess_id);
        fs::create_dir_all(sess_dir.join("checkpoints")).unwrap();
        fs::write(
            sess_dir.join("checkpoints").join("001-handoff.md"),
            "# Handoff\nDone.",
        )
        .unwrap();

        let db_path = copilot_dir.join("session-store.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, repository TEXT, summary TEXT, created_at TEXT, updated_at TEXT)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO sessions VALUES (?1, '/srv/demo/repo', 'gladeai/glade-board', 'Copilot test', '2026-12-27T10:00:00Z', '2026-12-27T10:05:00Z')",
            [sess_id],
        )
        .unwrap();

        let huge_b64 = "A".repeat(4096);
        let events = format!(
            concat!(
                "{{\"type\":\"user.message\",\"timestamp\":\"2026-12-27T10:00:00Z\",\"data\":{{\"content\":\"Check screenshot\"}}}}\n",
                "{{\"type\":\"session.binary_asset\",\"timestamp\":\"2026-12-27T10:00:01Z\",\"data\":{{\"mimeType\":\"image/png\",\"byteLength\":216041,\"data\":\"{b64}\"}}}}\n",
                "{{\"type\":\"tool.execution_start\",\"timestamp\":\"2026-12-27T10:00:02Z\",\"data\":{{\"toolCallId\":\"c1\",\"toolName\":\"bash\",\"arguments\":{{\"command\":\"cargo test\"}}}}}}\n",
                "{{\"type\":\"tool.execution_complete\",\"timestamp\":\"2026-12-27T10:00:03Z\",\"data\":{{\"toolCallId\":\"c1\",\"success\":false,\"error\":{{\"message\":\"test failed\",\"code\":\"failure\"}},\"result\":\"giant output\"}}}}\n",
                "{{\"type\":\"assistant.message\",\"timestamp\":\"2026-12-27T10:00:04Z\",\"data\":{{\"content\":\"Saw test failure.\"}}}}\n"
            ),
            b64 = huge_b64
        );
        fs::write(sess_dir.join("events.jsonl"), events).unwrap();

        let mut cfg = SessionsConfig {
            machine_id: Some("mac:test".to_string()),
            copilot_dir: Some(copilot_dir),
            ..SessionsConfig::default()
        };
        cfg.enabled_providers.insert("copilot".to_string());
        let mut engine = SessionEngine::new(cfg);

        let orient = inspect_session(&mut engine, "copilot", sess_id, &InspectOptions::default());
        let InspectResult::Orient(p) = orient else {
            panic!("expected orient payload, got {orient:?}");
        };
        assert_eq!(p.stats.binary_asset_count, 1);
        assert_eq!(p.outline.assets.total_bytes, 216_041);
        assert_eq!(p.outline.assets.recent[0].mime_type, "image/png");
        assert_eq!(p.stats.error_count, 1);
        assert_eq!(p.outline.errors[0].preview, "test failed");
        assert!(
            p.outline.errors[0]
                .handle
                .as_deref()
                .unwrap_or("")
                .starts_with("h:tool:b:")
        );
        assert_eq!(p.outline.sidecars.len(), 1);
        assert_eq!(p.outline.sidecars[0].name, "001-handoff.md");
        let serialized = serde_json::to_string(&p).unwrap();
        assert!(!serialized.contains(&"A".repeat(256)));
    }

    #[test]
    fn claude_code_prose_spoof_is_not_skipped_and_errors_checkpoints_search_work() {
        let tmp = tempdir().unwrap();
        let claude_dir = tmp.path().join("claude");
        let proj = claude_dir.join("projects").join("demo");
        fs::create_dir_all(&proj).unwrap();
        let sess_id = "claude-sess-01";
        let now_iso = epoch_ms_to_iso(now_ms());

        let lines = [
            // Genuine user turn whose prose literally contains `"type":"api-request"` and `"type":"progress"` — must NOT be fast-skipped.
            format!(
                r#"{{"type":"user","cwd":"/srv/demo/repo","timestamp":"{now_iso}","message":{{"role":"user","content":"Check why \"type\":\"api-request\" and \"type\":\"progress\" show up in logs"}}}}"#
            ),
            // Real top-level api-request noise line — MUST be fast-skipped.
            format!(
                r#"{{"type":"api-request","timestamp":"{now_iso}","payload":{{"body":"should never match search"}}}}"#
            ),
            // Assistant turn invoking Edit and Bash.
            format!(
                r#"{{"type":"assistant","timestamp":"{now_iso}","message":{{"role":"assistant","content":[{{"type":"tool_use","id":"tu-1","name":"Edit","input":{{"file_path":"/srv/demo/repo/crates/app/src/main.rs"}}}},{{"type":"tool_use","id":"tu-2","name":"Bash","input":{{"command":"cargo test"}}}}]}}}}"#
            ),
            // Failing tool_result for tu-2.
            format!(
                r#"{{"type":"user","timestamp":"{now_iso}","message":{{"role":"user","content":[{{"type":"tool_result","tool_use_id":"tu-2","is_error":true,"content":"fatal: linker exit status 1"}}]}}}}"#
            ),
            // Assistant prose reply.
            format!(
                r#"{{"type":"assistant","timestamp":"{now_iso}","message":{{"role":"assistant","content":[{{"type":"text","text":"Fixed main.rs after linker failure."}}]}}}}"#
            ),
            // Compaction checkpoint.
            format!(
                r#"{{"type":"system","subtype":"compact_boundary","timestamp":"{now_iso}","content":"Compacted earlier context cleanly."}}"#
            ),
        ];
        fs::write(
            proj.join(format!("{sess_id}.jsonl")),
            format!("{}\n", lines.join("\n")),
        )
        .unwrap();

        let mut cfg = SessionsConfig {
            machine_id: Some("mac:test".to_string()),
            claude_dir: Some(claude_dir),
            ..SessionsConfig::default()
        };
        cfg.enabled_providers.insert("claude-code".to_string());
        let mut engine = SessionEngine::new(cfg);

        let InspectResult::Orient(p) = inspect_session(
            &mut engine,
            "claude-code",
            sess_id,
            &InspectOptions::default(),
        ) else {
            panic!("expected orient payload");
        };
        assert_eq!(p.stats.total_turns, 2);
        assert_eq!(p.stats.user_prompts, 1);
        assert_eq!(p.stats.tool_calls, 2);
        assert_eq!(p.stats.error_count, 1);
        assert_eq!(p.stats.checkpoint_count, 1);
        assert!(p.tail[0].text.contains("\"type\":\"api-request\""));
        assert_eq!(p.outline.edited_files[0].path, "crates/app/src/main.rs");
        assert!(p.outline.errors[0].preview.contains("linker exit status 1"));

        // Search must NOT match skipped api-request noise, and MUST match prose / tools / errors.
        let noise_search = search_sessions(
            &mut engine,
            &SearchOptions {
                query: "should never match search".to_string(),
                scope: SearchScope::All,
                ..SearchOptions::default()
            },
        );
        let SearchResult::Ok(noise_ok) = noise_search else {
            panic!("expected search ok");
        };
        assert!(noise_ok.hits.is_empty());

        let tool_search = search_sessions(
            &mut engine,
            &SearchOptions {
                query: "crates/app/src/main.rs".to_string(),
                scope: SearchScope::Tools,
                ..SearchOptions::default()
            },
        );
        let SearchResult::Ok(tool_ok) = tool_search else {
            panic!("expected search ok");
        };
        assert_eq!(tool_ok.hits.len(), 1);
        assert_eq!(tool_ok.hits[0].field, "tool");
    }

    #[test]
    fn codex_fast_skips_item_completed_sanitizes_patch_paths_and_records_abort_and_exit_code() {
        let tmp = tempdir().unwrap();
        let codex_dir = tmp.path().join("codex");
        let sessions_dir = codex_dir
            .join("sessions")
            .join("2026")
            .join("12")
            .join("27");
        fs::create_dir_all(&sessions_dir).unwrap();
        let thread_id = "codex-thr-01";
        let rollout_path = sessions_dir.join(format!("rollout-2026-12-27-{thread_id}.jsonl"));

        let lines = [
            r#"{"timestamp":"2026-12-27T10:00:00Z","type":"session_meta","payload":{"id":"codex-thr-01","cwd":"/srv/demo/repo"}}"#,
            r#"{"timestamp":"2026-12-27T10:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Patch config.rs and run tests"}]}}"#,
            r#"{"timestamp":"2026-12-27T10:00:02Z","type":"event_msg","payload":{"type":"item_completed","item":{"text":"duplicate item_completed blob"}}}"#,
            r#"{"timestamp":"2026-12-27T10:00:03Z","type":"response_item","payload":{"type":"custom_tool_call","call_id":"p1","name":"apply_patch","input":"*** Begin Patch\n*** Update File: /srv/demo/repo/src/config.rs\n@@\n-a\n+b\n*** End Patch"}}"#,
            r#"{"timestamp":"2026-12-27T10:00:04Z","type":"response_item","payload":{"type":"function_call","call_id":"c1","name":"exec_command","arguments":"{\"cmd\":\"cargo test\"}"}}"#,
            r#"{"timestamp":"2026-12-27T10:00:05Z","type":"response_item","payload":{"type":"function_call_output","call_id":"c1","output":"Process exited with code 2\nassertion failed"}}"#,
            r#"{"timestamp":"2026-12-27T10:00:06Z","type":"event_msg","payload":{"type":"turn_aborted","reason":"user_interrupted"}}"#,
            r#"{"timestamp":"2026-12-27T10:00:07Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Stopped after test failure."}]}}"#,
        ];
        fs::write(&rollout_path, format!("{}\n", lines.join("\n"))).unwrap();

        let db_path = codex_dir.join("state_5.sqlite");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, created_at INTEGER, updated_at INTEGER, source TEXT, cwd TEXT, title TEXT, name TEXT, preview TEXT, git_origin_url TEXT, archived INTEGER DEFAULT 0)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO threads VALUES (?1, ?2, 1798365600, 1798365607, 'cli', '/srv/demo/repo', 'Codex test', 'Codex test', 'Patch config.rs', '', 0)",
            [thread_id, rollout_path.to_str().unwrap()],
        )
        .unwrap();

        let mut cfg = SessionsConfig {
            machine_id: Some("mac:test".to_string()),
            codex_dir: Some(codex_dir),
            ..SessionsConfig::default()
        };
        cfg.enabled_providers.insert("codex".to_string());
        let mut engine = SessionEngine::new(cfg);

        let InspectResult::Orient(p) =
            inspect_session(&mut engine, "codex", thread_id, &InspectOptions::default())
        else {
            panic!("expected orient payload");
        };
        assert_eq!(p.stats.total_turns, 3);
        assert_eq!(p.outline.edited_files.len(), 1);
        assert_eq!(p.outline.edited_files[0].path, "src/config.rs");
        assert_eq!(p.stats.error_count, 2);
        assert!(p.outline.errors.iter().any(|e| e.exit_code == Some(2)));
        assert!(p.outline.errors.iter().any(|e| e.kind == "turn_aborted"));

        // `item_completed` must have been fast-skipped without contributing to search hits.
        let skipped = search_sessions(
            &mut engine,
            &SearchOptions {
                query: "duplicate item_completed blob".to_string(),
                scope: SearchScope::All,
                host: Some("codex".to_string()),
                native_id: Some(thread_id.to_string()),
                ..SearchOptions::default()
            },
        );
        let SearchResult::Ok(skip_ok) = skipped else {
            panic!("expected search ok");
        };
        assert!(skip_ok.hits.is_empty());
    }

    #[test]
    fn turns_range_clamping_page_cursors_and_multibyte_handle_pagination() {
        let tmp = tempdir().unwrap();
        let conv_id = "33333333-2222-3333-4444-555555555555";
        let compact = [
            r#"{"step_index":1,"type":"USER_INPUT","created_at":"2026-12-27T10:00:00Z","content":"Turn one"}"#,
            r#"{"step_index":2,"type":"PLANNER_RESPONSE","created_at":"2026-12-27T10:00:01Z","content":"Turn two"}"#,
            r#"{"step_index":3,"type":"USER_INPUT","created_at":"2026-12-27T10:00:02Z","content":"Turn three"}"#,
            r#"{"step_index":4,"type":"PLANNER_RESPONSE","created_at":"2026-12-27T10:00:03Z","content":"Turn four"}"#,
            r#"{"step_index":5,"type":"USER_INPUT","created_at":"2026-12-27T10:00:04Z","content":"Turn five"}"#,
            r#"{"step_index":6,"type":"PLANNER_RESPONSE","created_at":"2026-12-27T10:00:05Z","content":"Turn six"}"#,
        ];
        let cfg = setup_antigravity_fixture(tmp.path(), conv_id, &compact, &[]);
        // Multibyte UTF-8 sidecar larger than min maxChars (4000) to verify char-boundary pagination.
        let multibyte_body = "🦀—é".repeat(2_000); // 6_000 chars (> 4_000)
        fs::write(
            tmp.path().join("brain").join(conv_id).join("notes.md"),
            &multibyte_body,
        )
        .unwrap();

        let mut engine = SessionEngine::new(cfg);

        // Bare `limit: 2` stays in `orient` and returns only the last 2 turns.
        let InspectResult::Orient(orient_2) = inspect_session(
            &mut engine,
            "antigravity",
            conv_id,
            &InspectOptions {
                limit: Some(2),
                ..InspectOptions::default()
            },
        ) else {
            panic!("expected orient");
        };
        assert_eq!(orient_2.tail.len(), 2);
        assert_eq!(orient_2.tail[0].turn_number, 5);
        assert_eq!(orient_2.next_cursor.as_deref(), Some("turn:5"));
        let sidecar_handle = orient_2.outline.sidecars[0].handle.clone();

        // `turns` range with end > totalTurns clamps cleanly.
        let InspectResult::Slice(clamped) = inspect_session(
            &mut engine,
            "antigravity",
            conv_id,
            &InspectOptions {
                turns: Some("4..50".to_string()),
                ..InspectOptions::default()
            },
        ) else {
            panic!("expected turns slice");
        };
        assert_eq!(clamped.mode, "turns");
        assert_eq!(clamped.total_turns, 6);
        assert_eq!(
            clamped
                .turns
                .iter()
                .map(|t| t.turn_number)
                .collect::<Vec<_>>(),
            vec![4, 5, 6]
        );

        // `turns` range with start > totalTurns returns empty `turns` with `totalTurns`.
        let InspectResult::Slice(past_end) = inspect_session(
            &mut engine,
            "antigravity",
            conv_id,
            &InspectOptions {
                turns: Some("20..30".to_string()),
                ..InspectOptions::default()
            },
        ) else {
            panic!("expected empty turns slice");
        };
        assert!(past_end.turns.is_empty());
        assert_eq!(past_end.total_turns, 6);

        // `before: "turn:5"` with `limit: 2` returns turns [3, 4] and nextCursor "turn:3".
        let InspectResult::Slice(page1) = inspect_session(
            &mut engine,
            "antigravity",
            conv_id,
            &InspectOptions {
                before: Some("turn:5".to_string()),
                limit: Some(2),
                ..InspectOptions::default()
            },
        ) else {
            panic!("expected page slice");
        };
        assert_eq!(page1.mode, "page");
        assert_eq!(
            page1
                .turns
                .iter()
                .map(|t| t.turn_number)
                .collect::<Vec<_>>(),
            vec![3, 4]
        );
        assert!(page1.has_more);
        assert_eq!(page1.next_cursor.as_deref(), Some("turn:3"));

        // `before: "idx:3"` legacy alias returns turns [1, 2, 3].
        let InspectResult::Slice(page_idx) = inspect_session(
            &mut engine,
            "antigravity",
            conv_id,
            &InspectOptions {
                before: Some("idx:3".to_string()),
                limit: Some(5),
                ..InspectOptions::default()
            },
        ) else {
            panic!("expected idx page slice");
        };
        assert_eq!(
            page_idx
                .turns
                .iter()
                .map(|t| t.turn_number)
                .collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        assert!(!page_idx.has_more);

        // Multibyte UTF-8 handle pagination via `offsetChars` + `nextOffsetChars`.
        let InspectResult::Handle(h1) = inspect_session(
            &mut engine,
            "antigravity",
            conv_id,
            &InspectOptions {
                handle: Some(sidecar_handle.clone()),
                max_chars: Some(4_000),
                ..InspectOptions::default()
            },
        ) else {
            panic!("expected first handle page");
        };
        assert_eq!(h1.total_chars, 6_000);
        assert!(h1.has_more);
        let next_off = h1.next_offset_chars.expect("must return nextOffsetChars");
        assert!(next_off > 0 && next_off < 6_000);

        let InspectResult::Handle(h2) = inspect_session(
            &mut engine,
            "antigravity",
            conv_id,
            &InspectOptions {
                handle: Some(sidecar_handle),
                offset_chars: Some(next_off),
                max_chars: Some(4_000),
                ..InspectOptions::default()
            },
        ) else {
            panic!("expected second handle page");
        };
        assert!(!h2.has_more);
        assert_eq!(h2.next_offset_chars, None);
        assert_eq!(format!("{}{}", h1.content, h2.content), multibyte_body);
    }

    #[test]
    fn handle_read_caps_at_4_mib_and_marks_truncated() {
        let tmp = tempdir().unwrap();
        let conv_id = "44444444-2222-3333-4444-555555555555";
        let cfg = setup_antigravity_fixture(
            tmp.path(),
            conv_id,
            &[
                r#"{"step_index":1,"type":"USER_INPUT","created_at":"2026-12-27T10:00:00Z","content":"big sidecar"}"#,
            ],
            &[],
        );
        // 4.5 MiB sidecar exceeds MAX_HANDLE_ITEM_BYTES (4 MiB).
        let big = "x".repeat(MAX_HANDLE_ITEM_BYTES + 512 * 1024);
        fs::write(tmp.path().join("brain").join(conv_id).join("huge.md"), big).unwrap();

        let mut engine = SessionEngine::new(cfg);
        let InspectResult::Orient(p) = inspect_session(
            &mut engine,
            "antigravity",
            conv_id,
            &InspectOptions::default(),
        ) else {
            panic!("expected orient");
        };
        let handle = p.outline.sidecars[0].handle.clone();
        let InspectResult::Handle(hp) = inspect_session(
            &mut engine,
            "antigravity",
            conv_id,
            &InspectOptions {
                handle: Some(handle),
                max_chars: Some(4_000),
                ..InspectOptions::default()
            },
        ) else {
            panic!("expected handle");
        };
        assert!(hp.truncated);
        assert!(hp.total_chars <= MAX_HANDLE_ITEM_BYTES);
    }
}
