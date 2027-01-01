use chrono::{DateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use std::{
    env,
    time::{SystemTime, UNIX_EPOCH},
};

pub const DEFAULT_MAX_AGE_MS: i64 = 3 * 86_400_000;
pub const DEFAULT_LIST_LIMIT: usize = 60;
pub const DEFAULT_READ_LIMIT: usize = 40;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct SessionRef {
    pub machine_id: String,
    pub host: String,
    pub native_id: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Running,
    AwaitingInput,
    Failed,
    Idle,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SessionActivity {
    Running,
    Idle,
    Ended,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TurnOutcome {
    Completed,
    Failed,
    Aborted,
    TimedOut,
    Truncated,
    Unknown,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PromptKind {
    AskUser,
    Permission,
    DesktopHandoff,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingPromptProjection {
    pub kind: PromptKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub multi_select: Option<bool>,
    pub raised_at: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BlockerKind {
    Prompt,
    Error,
    RetryLoop,
    DeliveryWedged,
    DelegateWaiting,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionBlocker {
    pub kind: BlockerKind,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_count: Option<u32>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EndingSource {
    AhpLocalTurns,
    CopilotSdkJsonl,
    CodexRollout,
    ClaudeJsonl,
    AntigravityDb,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EndingEvidence {
    pub source: EndingSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
    pub recorded_at: String,
    pub supersedes_prior_turns: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionEndingProjection {
    pub activity: SessionActivity,
    pub last_turn_outcome: TurnOutcome,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_prompt: Option<PendingPromptProjection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocker: Option<SessionBlocker>,
    pub evidence: EndingEvidence,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionCapabilities {
    pub transcript: bool,
    pub stream: bool,
    pub reply: bool,
    pub approvals: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archive: Option<bool>,
}

impl SessionCapabilities {
    pub const READ_ONLY_LOCAL: Self = Self {
        transcript: true,
        stream: false,
        reply: false,
        approvals: false,
        archive: Some(false),
    };
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SessionOriginKind {
    Interactive,
    SideChat,
    DelegatedWorker,
    Subagent,
    Probe,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SessionForkKind {
    SideChat,
    Bootstrap,
    Subagent,
    Delegate,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalSessionRef {
    pub host: String,
    pub native_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
}

impl LocalSessionRef {
    pub fn into_session_ref(self, default_machine_id: &str) -> SessionRef {
        SessionRef {
            machine_id: self
                .machine_id
                .unwrap_or_else(|| default_machine_id.to_string()),
            host: self.host,
            native_id: self.native_id,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct LocalSessionLineage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_ref: Option<LocalSessionRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub continued_from_ref: Option<LocalSessionRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fork_kind: Option<SessionForkKind>,
}

impl LocalSessionLineage {
    pub fn into_session_lineage(self, default_machine_id: &str) -> SessionLineage {
        SessionLineage {
            parent_ref: self
                .parent_ref
                .map(|r| r.into_session_ref(default_machine_id)),
            continued_from_ref: self
                .continued_from_ref
                .map(|r| r.into_session_ref(default_machine_id)),
            fork_kind: self.fork_kind,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SessionLineage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_ref: Option<SessionRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub continued_from_ref: Option<SessionRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fork_kind: Option<SessionForkKind>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalSessionMetadata {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_paths: Option<Vec<String>>,
    /// Machine-local `.code-workspace` path when opened from a multi-root VS Code workspace.
    /// Strictly local provenance/open-target hint; stripped before wire publishing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_href: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalSessionSummary {
    pub host: String,
    pub native_id: String,
    pub host_label: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// Canonical `owner/repo` slugs across all roots of a multi-root workspace (omitted for single-repo sessions).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub projects: Option<Vec<String>>,
    pub status: SessionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ending: Option<SessionEndingProjection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_detail: Option<String>,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub capabilities: SessionCapabilities,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_kind: Option<SessionOriginKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub non_interactive: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lineage: Option<LocalSessionLineage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_turn_duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_retry_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local: Option<LocalSessionMetadata>,
}

impl LocalSessionSummary {
    pub fn into_session_summary(self, machine_id: &str) -> SessionSummary {
        SessionSummary {
            r#ref: SessionRef {
                machine_id: machine_id.to_string(),
                host: self.host,
                native_id: self.native_id,
            },
            host_label: self.host_label,
            title: self.title,
            project: self.project,
            projects: self.projects,
            status: self.status,
            ending: self.ending,
            status_detail: self.status_detail,
            updated_at: self.updated_at,
            created_at: self.created_at,
            model: self.model,
            summary: self.summary,
            capabilities: self.capabilities,
            origin_kind: self.origin_kind,
            non_interactive: self.non_interactive,
            lineage: self
                .lineage
                .map(|lin| lin.into_session_lineage(machine_id)),
            last_turn_duration_ms: self.last_turn_duration_ms,
            error_retry_count: self.error_retry_count,
            local: self.local,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    #[serde(rename = "ref")]
    pub r#ref: SessionRef,
    pub host_label: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub projects: Option<Vec<String>>,
    pub status: SessionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ending: Option<SessionEndingProjection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_detail: Option<String>,
    pub updated_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    pub capabilities: SessionCapabilities,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_kind: Option<SessionOriginKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub non_interactive: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lineage: Option<SessionLineage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_turn_duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_retry_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local: Option<LocalSessionMetadata>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TranscriptTurnRole {
    User,
    Assistant,
    System,
    Activity,
    Work,
    Question,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TurnStatus {
    Running,
    Completed,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QuestionPromptItem {
    pub question: String,
    pub options: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub multi_select: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QuestionBlockMeta {
    pub pending: bool,
    pub items: Vec<QuestionPromptItem>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkStepKind {
    Focus,
    Edit,
    Read,
    Command,
    Subagent,
    Tool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkStepSummary {
    pub id: String,
    pub kind: WorkStepKind,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub at: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChecklistStepStatus {
    Pending,
    InProgress,
    Done,
    Skipped,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChecklistStep {
    pub title: String,
    pub status: ChecklistStepStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkBlockMeta {
    pub headline: String,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    pub step_count: usize,
    pub steps: Vec<WorkStepSummary>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub checklist: Option<Vec<ChecklistStep>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UserQuoteSegment {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quote: Option<String>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptTurnMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub colleague: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptTurn {
    pub id: String,
    pub role: TranscriptTurnRole,
    pub author: String,
    pub at: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<TurnStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub work: Option<WorkBlockMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub question: Option<QuestionBlockMeta>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segments: Option<Vec<UserQuoteSegment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub meta: Option<TranscriptTurnMeta>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalTranscriptPage {
    pub host: String,
    pub native_id: String,
    pub turns: Vec<TranscriptTurn>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_turns: Option<usize>,
    pub has_more: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tail_cursor: Option<String>,
    pub updated_at: String,
}

impl LocalTranscriptPage {
    pub fn into_transcript_page(self, machine_id: &str) -> TranscriptPage {
        TranscriptPage {
            r#ref: SessionRef {
                machine_id: machine_id.to_string(),
                host: self.host,
                native_id: self.native_id,
            },
            turns: self.turns,
            total_turns: self.total_turns,
            has_more: self.has_more,
            next_cursor: self.next_cursor,
            tail_cursor: self.tail_cursor,
            updated_at: self.updated_at,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptPage {
    #[serde(rename = "ref")]
    pub r#ref: SessionRef,
    pub turns: Vec<TranscriptTurn>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_turns: Option<usize>,
    pub has_more: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tail_cursor: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum TranscriptResult<P = TranscriptPage> {
    Ok { page: P },
    NotFound,
    Refused { reason: String },
    Offline { reason: String },
    Error { reason: String },
}

impl TranscriptResult<LocalTranscriptPage> {
    pub fn into_machine_result(self, machine_id: &str) -> TranscriptResult<TranscriptPage> {
        match self {
            Self::Ok { page } => TranscriptResult::Ok {
                page: page.into_transcript_page(machine_id),
            },
            Self::NotFound => TranscriptResult::NotFound,
            Self::Refused { reason } => TranscriptResult::Refused { reason },
            Self::Offline { reason } => TranscriptResult::Offline { reason },
            Self::Error { reason } => TranscriptResult::Error { reason },
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticCode {
    Unavailable,
    Locked,
    Timeout,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProviderDiagnostic {
    pub source: String,
    pub code: DiagnosticCode,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListSessionsResponse {
    pub machine_id: String,
    pub sessions: Vec<SessionSummary>,
    pub diagnostics: Vec<ProviderDiagnostic>,
    pub cursor: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WatchEvent {
    SessionUpserted {
        session: SessionSummary,
    },
    SessionRemoved {
        #[serde(rename = "ref")]
        r#ref: SessionRef,
    },
    TranscriptAppended {
        #[serde(rename = "ref")]
        r#ref: SessionRef,
        turns: Vec<TranscriptTurn>,
        #[serde(rename = "tailCursor")]
        tail_cursor: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        truncated: Option<bool>,
    },
    Cursor {
        cursor: String,
        at: String,
    },
    Diagnostic {
        diagnostic: ProviderDiagnostic,
    },
}

#[derive(Debug, Clone, Default)]
pub struct ListSessionsOptions {
    pub max_age_ms: Option<i64>,
    pub limit: Option<usize>,
    pub now_ms: Option<i64>,
}

#[derive(Debug, Clone, Default)]
pub struct ReadTranscriptOptions {
    pub limit: Option<usize>,
    pub before: Option<String>,
    pub after: Option<String>,
    pub include_activity: bool,
    pub omit_work: bool,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn epoch_ms_to_iso(ms: i64) -> String {
    Utc.timestamp_millis_opt(ms)
        .single()
        .unwrap_or_else(|| Utc.timestamp_millis_opt(0).single().unwrap_or_default())
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn system_time_to_ms(t: SystemTime) -> i64 {
    t.duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn parse_iso_to_ms(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.timestamp_millis());
    }
    let normalized = if trimmed.contains('T') {
        trimmed.to_string()
    } else {
        trimmed.replacen(' ', "T", 1)
    };
    if let Ok(dt) = DateTime::parse_from_rfc3339(&normalized) {
        return Some(dt.timestamp_millis());
    }
    // Handle naive SQLite timestamps without timezone suffix (treat as UTC).
    let with_z = if normalized.ends_with('Z') || normalized.contains('+') {
        normalized
    } else {
        format!("{normalized}Z")
    };
    DateTime::parse_from_rfc3339(&with_z)
        .ok()
        .map(|dt| dt.timestamp_millis())
}

pub fn parse_sqlite_iso(raw: &str) -> String {
    match parse_iso_to_ms(raw) {
        Some(ms) => epoch_ms_to_iso(ms),
        None => epoch_ms_to_iso(0),
    }
}

pub fn is_safe_id(id: &str, allow_colon: bool) -> bool {
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    let mut count = 1usize;
    for ch in chars {
        count += 1;
        if count > 128 {
            return false;
        }
        let valid = ch.is_ascii_alphanumeric()
            || matches!(ch, '.' | '_' | '-')
            || (allow_colon && ch == ':');
        if !valid {
            return false;
        }
    }
    true
}

pub fn truncate_chars(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}

pub fn truncate_with_ellipsis(s: &str, max_chars: usize) -> String {
    let count = s.chars().count();
    if count <= max_chars || max_chars == 0 {
        return s.to_string();
    }
    let prefix: String = s.chars().take(max_chars - 1).collect();
    format!("{}…", prefix.trim_end())
}

pub fn normalize_whitespace(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn default_machine_id() -> String {
    if let Ok(explicit) = env::var("GLADE_MACHINE_ID")
        && !explicit.trim().is_empty()
    {
        return explicit.trim().to_string();
    }
    let prefix = if cfg!(target_os = "macos") {
        "mac"
    } else if cfg!(target_os = "windows") {
        "win"
    } else {
        "linux"
    };
    let host = env::var("COMPUTERNAME")
        .or_else(|_| env::var("HOSTNAME"))
        .ok()
        .filter(|h| !h.trim().is_empty())
        .or_else(|| {
            std::process::Command::new("hostname")
                .output()
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .filter(|h| !h.is_empty())
        })
        .unwrap_or_else(|| "local".to_string());
    let short = host.split('.').next().unwrap_or(&host).trim();
    format!("{prefix}:{short}")
}
