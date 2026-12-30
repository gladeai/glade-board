use super::{
    antigravity::AntigravityProvider,
    claude_code::ClaudeCodeProvider,
    codex::CodexProvider,
    copilot::CopilotProvider,
    jsonl::{JsonlCursor, JsonlDelta, hex_encode, probe_eof_cursor},
    scrub::scrub_session_summary,
    sqlite_watermark::{SqliteScanDelta, SqliteWatermark},
    types::{
        DEFAULT_LIST_LIMIT, DEFAULT_MAX_AGE_MS, DiagnosticCode, ListSessionsOptions,
        ListSessionsResponse, LocalSessionSummary, ProviderDiagnostic, ReadTranscriptOptions,
        SessionRef, SessionSummary, TranscriptPage, TranscriptResult, WatchEvent,
        default_machine_id, epoch_ms_to_iso, now_ms,
    },
};
use notify::{Config as NotifyConfig, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    io::{self, Write},
    path::PathBuf,
    sync::mpsc,
    time::{Duration, Instant},
};

pub const ALL_PROVIDERS: [&str; 5] = [
    "antigravity",
    "claude-code",
    "codex",
    "copilot",
    "vscode-copilot",
];

#[derive(Debug, Clone, Default)]
pub struct SessionsConfig {
    pub machine_id: Option<String>,
    pub enabled_providers: HashSet<String>,
    pub antigravity_db: Option<PathBuf>,
    pub antigravity_brain_dir: Option<PathBuf>,
    pub claude_dir: Option<PathBuf>,
    pub codex_dir: Option<PathBuf>,
    pub copilot_dir: Option<PathBuf>,
    pub glade_board_home: Option<PathBuf>,
    pub glade_board_runs_dir: Option<PathBuf>,
    pub exclude_claude_ids: HashSet<String>,
    pub exclude_codex_ids: HashSet<String>,
    pub exclude_copilot_ids: HashSet<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WatchCursorPayload {
    pub version: u32,
    #[serde(default)]
    pub sessions: BTreeMap<String, String>,
    #[serde(default)]
    pub transcripts: BTreeMap<String, JsonlCursor>,
    #[serde(default)]
    pub sqlite: BTreeMap<String, SqliteWatermark>,
}

fn session_key(host: &str, native_id: &str) -> String {
    format!("{host}:{native_id}")
}

fn split_session_key(key: &str) -> Option<(&str, &str)> {
    key.split_once(':')
}

fn digest_session(summary: &SessionSummary) -> String {
    let serialized = serde_json::to_string(summary).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(serialized.as_bytes());
    hex_encode(&hasher.finalize())
}

// Minimal RFC 4648 base64url (no padding) encoder/decoder for opaque cursors.
const B64_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

pub fn encode_base64url(input: &[u8]) -> String {
    let mut out = String::with_capacity((input.len() * 4).div_ceil(3));
    let mut i = 0;
    while i < input.len() {
        let b0 = input[i];
        let b1 = if i + 1 < input.len() { input[i + 1] } else { 0 };
        let b2 = if i + 2 < input.len() { input[i + 2] } else { 0 };
        out.push(B64_ALPHABET[(b0 >> 2) as usize] as char);
        out.push(B64_ALPHABET[(((b0 & 0x03) << 4) | (b1 >> 4)) as usize] as char);
        if i + 1 < input.len() {
            out.push(B64_ALPHABET[(((b1 & 0x0f) << 2) | (b2 >> 6)) as usize] as char);
        }
        if i + 2 < input.len() {
            out.push(B64_ALPHABET[(b2 & 0x3f) as usize] as char);
        }
        i += 3;
    }
    out
}

pub fn decode_base64url(input: &str) -> Result<Vec<u8>, String> {
    let mut vals = Vec::with_capacity(input.len());
    for byte in input.bytes() {
        if byte == b'=' {
            continue;
        }
        let v = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            _ => return Err("invalid base64url character in cursor".to_string()),
        };
        vals.push(v);
    }
    if vals.len() % 4 == 1 {
        return Err("invalid base64url cursor length".to_string());
    }
    let mut out = Vec::with_capacity((vals.len() * 3) / 4);
    let mut i = 0;
    while i < vals.len() {
        let a = vals[i];
        let b = vals[i + 1];
        out.push((a << 2) | (b >> 4));
        if i + 2 < vals.len() {
            let c = vals[i + 2];
            out.push((b << 4) | (c >> 2));
            if i + 3 < vals.len() {
                let d = vals[i + 3];
                out.push((c << 6) | d);
            }
        }
        i += 4;
    }
    Ok(out)
}

pub fn encode_cursor_payload(payload: &WatchCursorPayload) -> String {
    let bytes = serde_json::to_vec(payload).unwrap_or_default();
    encode_base64url(&bytes)
}

pub fn decode_cursor_payload(raw: &str) -> Result<WatchCursorPayload, String> {
    let bytes = decode_base64url(raw.trim())?;
    let payload: WatchCursorPayload = serde_json::from_slice(&bytes)
        .map_err(|e| format!("malformed session watch cursor: {e}"))?;
    if payload.version != 1 {
        return Err(format!("unsupported cursor version: {}", payload.version));
    }
    Ok(payload)
}

pub struct SessionEngine {
    pub machine_id: String,
    pub enabled_providers: HashSet<String>,
    pub antigravity: AntigravityProvider,
    pub claude_code: ClaudeCodeProvider,
    pub codex: CodexProvider,
    pub copilot: CopilotProvider,
    session_digests: BTreeMap<String, String>,
    transcript_cursors: BTreeMap<String, JsonlCursor>,
}

impl SessionEngine {
    pub fn new(config: SessionsConfig) -> Self {
        let machine_id = config
            .machine_id
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(default_machine_id);
        let enabled_providers = if config.enabled_providers.is_empty() {
            ALL_PROVIDERS.iter().map(|s| (*s).to_string()).collect()
        } else {
            config.enabled_providers
        };

        let antigravity =
            AntigravityProvider::new(config.antigravity_db, config.antigravity_brain_dir);
        let claude_code = ClaudeCodeProvider::new(
            config.claude_dir,
            config.glade_board_runs_dir.clone(),
            config.glade_board_home.clone(),
            config.exclude_claude_ids,
        );
        let codex = CodexProvider::new(config.codex_dir, config.exclude_codex_ids);
        let copilot = CopilotProvider::new(
            config.copilot_dir,
            config.glade_board_runs_dir,
            config.glade_board_home,
            config.exclude_copilot_ids,
        );

        Self {
            machine_id,
            enabled_providers,
            antigravity,
            claude_code,
            codex,
            copilot,
            session_digests: BTreeMap::new(),
            transcript_cursors: BTreeMap::new(),
        }
    }

    pub fn is_enabled(&self, provider: &str) -> bool {
        self.enabled_providers.contains(provider)
    }

    pub fn watch_paths(&self) -> Vec<PathBuf> {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let mut push_all = |paths: Vec<PathBuf>| {
            for p in paths {
                if seen.insert(p.clone()) {
                    out.push(p);
                }
            }
        };
        if self.is_enabled("antigravity") {
            push_all(self.antigravity.watch_paths());
        }
        if self.is_enabled("claude-code") {
            push_all(self.claude_code.watch_paths());
        }
        if self.is_enabled("codex") {
            push_all(self.codex.watch_paths());
        }
        if self.is_enabled("copilot") || self.is_enabled("vscode-copilot") {
            push_all(self.copilot.watch_paths());
        }
        out
    }

    fn transcript_file_for(&mut self, host: &str, native_id: &str) -> Option<PathBuf> {
        match host {
            "antigravity" => self.antigravity.transcript_path(native_id),
            "claude-code" => self.claude_code.locate_session_file(native_id),
            "codex" => self.codex.transcript_path(native_id).ok().flatten(),
            "copilot" | "vscode-copilot" => self.copilot.transcript_path(native_id),
            _ => None,
        }
    }

    fn read_transcript_delta_for(
        &mut self,
        host: &str,
        native_id: &str,
        prev_cursor: Option<&JsonlCursor>,
    ) -> Option<JsonlDelta> {
        match host {
            "antigravity" => self
                .antigravity
                .read_transcript_delta(native_id, prev_cursor),
            "claude-code" => self
                .claude_code
                .read_transcript_delta(native_id, prev_cursor),
            "codex" => self.codex.read_transcript_delta(native_id, prev_cursor),
            "copilot" | "vscode-copilot" => self
                .copilot
                .read_transcript_delta(native_id, prev_cursor),
            _ => None,
        }
    }

    pub fn current_cursor_payload(&self) -> WatchCursorPayload {
        let mut sqlite = BTreeMap::new();
        if let Some(wm) = self.antigravity.watermark() {
            sqlite.insert("antigravity".to_string(), wm.clone());
        }
        if let Some(wm) = self.codex.watermark() {
            sqlite.insert("codex".to_string(), wm.clone());
        }
        if let Some(wm) = self.copilot.watermark() {
            sqlite.insert("copilot".to_string(), wm.clone());
        }
        WatchCursorPayload {
            version: 1,
            sessions: self.session_digests.clone(),
            transcripts: self.transcript_cursors.clone(),
            sqlite,
        }
    }

    pub fn encode_cursor(&self) -> String {
        encode_cursor_payload(&self.current_cursor_payload())
    }

    pub fn list_sessions(&mut self, opts: &ListSessionsOptions) -> ListSessionsResponse {
        let mut local_sessions: Vec<LocalSessionSummary> = Vec::new();
        let mut diagnostics: Vec<ProviderDiagnostic> = Vec::new();

        if self.is_enabled("antigravity") {
            match self.antigravity.list_sessions(opts) {
                Ok(items) => local_sessions.extend(items),
                Err(diag) => diagnostics.push(diag),
            }
        }
        if self.is_enabled("claude-code") {
            match self.claude_code.list_sessions(opts) {
                Ok(items) => local_sessions.extend(items),
                Err(diag) => diagnostics.push(diag),
            }
        }
        if self.is_enabled("codex") {
            match self.codex.list_sessions(opts) {
                Ok(items) => local_sessions.extend(items),
                Err(diag) => diagnostics.push(diag),
            }
        }
        if self.is_enabled("copilot") || self.is_enabled("vscode-copilot") {
            match self.copilot.list_sessions(opts) {
                Ok(items) => {
                    local_sessions.extend(items.into_iter().filter(|s| self.is_enabled(&s.host)));
                }
                Err(diag) => diagnostics.push(diag),
            }
        }

        let mut sessions: Vec<SessionSummary> = local_sessions
            .into_iter()
            .map(|mut s| {
                scrub_session_summary(&mut s);
                s.into_session_summary(&self.machine_id)
            })
            .collect();
        sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        let limit = opts.limit.unwrap_or(DEFAULT_LIST_LIMIT);
        if sessions.len() > limit {
            sessions.truncate(limit);
        }

        self.session_digests.clear();
        self.transcript_cursors.clear();
        for s in &sessions {
            let key = session_key(&s.r#ref.host, &s.r#ref.native_id);
            self.session_digests.insert(key.clone(), digest_session(s));
            if let Some(path) = self.transcript_file_for(&s.r#ref.host, &s.r#ref.native_id)
                && let Ok(cursor) = probe_eof_cursor(&path)
            {
                self.transcript_cursors.insert(key, cursor);
            }
        }

        let cursor = self.encode_cursor();
        ListSessionsResponse {
            machine_id: self.machine_id.clone(),
            sessions,
            diagnostics,
            cursor,
        }
    }

    pub fn read_transcript(
        &mut self,
        provider: &str,
        native_id: &str,
        opts: &ReadTranscriptOptions,
    ) -> TranscriptResult<TranscriptPage> {
        if !self.is_enabled(provider) {
            return TranscriptResult::NotFound;
        }
        let local = match provider {
            "antigravity" => self.antigravity.read_transcript(native_id, opts),
            "claude-code" => self.claude_code.read_transcript(native_id, opts),
            "codex" => self.codex.read_transcript(native_id, opts),
            "copilot" | "vscode-copilot" => self.copilot.read_transcript(provider, native_id, opts),
            _ => TranscriptResult::NotFound,
        };
        local.into_machine_result(&self.machine_id)
    }

    pub fn inspect_session(
        &mut self,
        provider: &str,
        native_id: &str,
        opts: &super::inspect::InspectOptions,
    ) -> super::inspect::InspectResult {
        super::inspect::inspect_session(self, provider, native_id, opts)
    }

    pub fn search_sessions(
        &mut self,
        opts: &super::inspect::SearchOptions,
    ) -> super::inspect::SearchResult {
        super::inspect::search_sessions(self, opts)
    }

    fn known_ids_for_host(&self, host: &str) -> HashSet<String> {
        let prefix = format!("{host}:");
        self.session_digests
            .keys()
            .filter_map(|k| k.strip_prefix(&prefix).map(str::to_string))
            .collect()
    }

    fn known_keys_for_hosts(&self, hosts: &[&str]) -> Vec<(String, String)> {
        let mut out = Vec::new();
        for host in hosts {
            let prefix = format!("{host}:");
            for key in self.session_digests.keys() {
                if let Some(id) = key.strip_prefix(&prefix) {
                    out.push(((*host).to_string(), id.to_string()));
                }
            }
        }
        out
    }

    fn upsert_summary(
        &mut self,
        key: String,
        mut local: LocalSessionSummary,
        events: &mut Vec<WatchEvent>,
    ) {
        scrub_session_summary(&mut local);
        let session = local.into_session_summary(&self.machine_id);
        let digest = digest_session(&session);
        if self.session_digests.get(&key) != Some(&digest) {
            self.session_digests.insert(key, digest);
            events.push(WatchEvent::SessionUpserted { session });
        }
    }

    fn apply_full_provider_snapshot(
        &mut self,
        hosts: &[&str],
        summaries: Vec<LocalSessionSummary>,
        events: &mut Vec<WatchEvent>,
    ) {
        let prev_keys = self.known_keys_for_hosts(hosts);
        let mut seen_keys = HashSet::new();

        for local in summaries {
            if !self.is_enabled(&local.host) {
                continue;
            }
            let key = session_key(&local.host, &local.native_id);
            seen_keys.insert(key.clone());
            self.upsert_summary(key, local, events);
        }

        for (old_host, old_id) in prev_keys {
            let key = session_key(&old_host, &old_id);
            if !seen_keys.contains(&key) {
                self.session_digests.remove(&key);
                self.transcript_cursors.remove(&key);
                events.push(WatchEvent::SessionRemoved {
                    r#ref: SessionRef {
                        machine_id: self.machine_id.clone(),
                        host: old_host,
                        native_id: old_id,
                    },
                });
            }
        }
    }

    fn apply_sqlite_delta(
        &mut self,
        hosts: &[&str],
        delta: SqliteScanDelta<LocalSessionSummary>,
        events: &mut Vec<WatchEvent>,
    ) {
        match delta {
            SqliteScanDelta::Unchanged => {}
            SqliteScanDelta::Full(summaries) => {
                self.apply_full_provider_snapshot(hosts, summaries, events);
            }
            SqliteScanDelta::Incremental {
                upserted,
                removed_ids,
                ..
            } => {
                for local in upserted {
                    if !self.is_enabled(&local.host) {
                        continue;
                    }
                    let native_id = local.native_id.clone();
                    let host = local.host.clone();
                    // If a session's host classification changed (e.g. copilot -> vscode-copilot),
                    // remove any stale key under the sibling host.
                    for sibling in hosts {
                        if *sibling != host {
                            let stale_key = session_key(sibling, &native_id);
                            if self.session_digests.remove(&stale_key).is_some() {
                                self.transcript_cursors.remove(&stale_key);
                                events.push(WatchEvent::SessionRemoved {
                                    r#ref: SessionRef {
                                        machine_id: self.machine_id.clone(),
                                        host: (*sibling).to_string(),
                                        native_id: native_id.clone(),
                                    },
                                });
                            }
                        }
                    }
                    self.upsert_summary(session_key(&host, &native_id), local, events);
                }
                for removed_id in removed_ids {
                    for host in hosts {
                        let key = session_key(host, &removed_id);
                        if self.session_digests.remove(&key).is_some() {
                            self.transcript_cursors.remove(&key);
                            events.push(WatchEvent::SessionRemoved {
                                r#ref: SessionRef {
                                    machine_id: self.machine_id.clone(),
                                    host: (*host).to_string(),
                                    native_id: removed_id.clone(),
                                },
                            });
                        }
                    }
                }
            }
        }
    }

    /// Bootstrap a watch stream from scratch (`since == None`) or catch up
    /// incrementally from a prior cursor (`since == Some(...)`).
    pub fn bootstrap_or_catchup(
        &mut self,
        since: Option<&str>,
        opts: &ListSessionsOptions,
    ) -> Result<Vec<WatchEvent>, String> {
        let Some(raw_cursor) = since else {
            let res = self.list_sessions(opts);
            let mut events = Vec::new();
            for diag in res.diagnostics {
                events.push(WatchEvent::Diagnostic { diagnostic: diag });
            }
            for session in res.sessions {
                events.push(WatchEvent::SessionUpserted { session });
            }
            events.push(WatchEvent::Cursor {
                cursor: res.cursor,
                at: epoch_ms_to_iso(opts.now_ms.unwrap_or_else(now_ms)),
            });
            return Ok(events);
        };

        let payload = decode_cursor_payload(raw_cursor)?;
        self.session_digests = payload.sessions;
        self.transcript_cursors = payload.transcripts;
        self.antigravity
            .restore_watermark(payload.sqlite.get("antigravity").cloned());
        self.codex
            .restore_watermark(payload.sqlite.get("codex").cloned());
        self.copilot
            .restore_watermark(payload.sqlite.get("copilot").cloned());

        let mut events = self.poll_delta_inner(opts);
        events.push(WatchEvent::Cursor {
            cursor: self.encode_cursor(),
            at: epoch_ms_to_iso(opts.now_ms.unwrap_or_else(now_ms)),
        });
        Ok(events)
    }

    /// Poll all enabled providers & tracked transcripts once, returning only
    /// incremental delta events (plus a trailing `Cursor` event if anything changed).
    pub fn poll_delta(&mut self, opts: &ListSessionsOptions) -> Vec<WatchEvent> {
        let mut events = self.poll_delta_inner(opts);
        if !events.is_empty() {
            events.push(WatchEvent::Cursor {
                cursor: self.encode_cursor(),
                at: epoch_ms_to_iso(opts.now_ms.unwrap_or_else(now_ms)),
            });
        }
        events
    }

    fn poll_delta_inner(&mut self, opts: &ListSessionsOptions) -> Vec<WatchEvent> {
        let mut events = Vec::new();

        if self.is_enabled("antigravity") {
            let known = self.known_ids_for_host("antigravity");
            match self.antigravity.scan_delta(opts, &known) {
                Ok(delta) => self.apply_sqlite_delta(&["antigravity"], delta, &mut events),
                Err(diag) => events.push(WatchEvent::Diagnostic { diagnostic: diag }),
            }
        }
        if self.is_enabled("codex") {
            let known = self.known_ids_for_host("codex");
            match self.codex.scan_delta(opts, &known) {
                Ok(delta) => self.apply_sqlite_delta(&["codex"], delta, &mut events),
                Err(diag) => events.push(WatchEvent::Diagnostic { diagnostic: diag }),
            }
        }
        if self.is_enabled("copilot") || self.is_enabled("vscode-copilot") {
            let mut known = self.known_ids_for_host("copilot");
            known.extend(self.known_ids_for_host("vscode-copilot"));
            match self.copilot.scan_delta(opts, &known) {
                Ok(delta) => {
                    self.apply_sqlite_delta(&["copilot", "vscode-copilot"], delta, &mut events);
                }
                Err(diag) => events.push(WatchEvent::Diagnostic { diagnostic: diag }),
            }
        }
        if self.is_enabled("claude-code") {
            match self.claude_code.list_sessions(opts) {
                Ok(summaries) => {
                    self.apply_full_provider_snapshot(&["claude-code"], summaries, &mut events);
                }
                Err(diag) => events.push(WatchEvent::Diagnostic { diagnostic: diag }),
            }
        }

        // Turn events and AHP overlays can change independently of the session
        // index. Refresh only affected summaries, even for events without prose.
        let now = opts.now_ms.unwrap_or_else(now_ms);
        let cutoff = now.saturating_sub(opts.max_age_ms.unwrap_or(DEFAULT_MAX_AGE_MS));
        let tracked_keys: Vec<String> = self.session_digests.keys().cloned().collect();
        for key in tracked_keys {
            let Some((host, native_id)) = split_session_key(&key) else {
                continue;
            };
            let prev = self.transcript_cursors.get(&key).cloned();
            let delta = self.read_transcript_delta_for(host, native_id, prev.as_ref());
            let cursor_changed = delta
                .as_ref()
                .is_some_and(|d| prev.as_ref() != Some(&d.cursor));
            let overlay_changed =
                host == "vscode-copilot" && self.copilot.overlay_changed(native_id);
            if cursor_changed || overlay_changed {
                let local = match host {
                    "codex" => self.codex.refresh_summary(native_id, now),
                    "antigravity" => self.antigravity.refresh_summary(native_id, cutoff),
                    "copilot" | "vscode-copilot" => self.copilot.refresh_summary(native_id, now),
                    _ => None,
                };
                if let Some(local) = local.filter(|s| s.host == host) {
                    self.upsert_summary(key.clone(), local, &mut events);
                }
            }
            let Some(delta) = delta else { continue };
            if cursor_changed {
                self.transcript_cursors
                    .insert(key.clone(), delta.cursor.clone());
            }
            if delta.truncated || !delta.turns.is_empty() {
                events.push(WatchEvent::TranscriptAppended {
                    r#ref: SessionRef {
                        machine_id: self.machine_id.clone(),
                        host: host.to_string(),
                        native_id: native_id.to_string(),
                    },
                    turns: delta.turns,
                    tail_cursor: format!("byte:{}", delta.cursor.byte_offset),
                    truncated: delta.truncated.then_some(true),
                });
            }
        }

        events
    }

    pub fn watch_stream<W: Write>(
        &mut self,
        opts: &ListSessionsOptions,
        since: Option<&str>,
        debounce_ms: u64,
        rescan_ms: u64,
        writer: &mut W,
    ) -> Result<(), String> {
        let initial = self.bootstrap_or_catchup(since, opts)?;
        if write_ndjson_events(writer, &initial)? {
            return Ok(());
        }

        let (tx, rx) = mpsc::channel::<notify::Result<notify::Event>>();
        let mut watcher = RecommendedWatcher::new(
            move |res| {
                let _ = tx.send(res);
            },
            NotifyConfig::default(),
        )
        .map_err(|e| format!("failed to initialize file watcher: {e}"))?;

        let mut watched_roots: HashSet<PathBuf> = HashSet::new();
        let mut register_roots = |engine: &SessionEngine, watcher: &mut RecommendedWatcher| {
            for path in engine.watch_paths() {
                if watched_roots.contains(&path) {
                    continue;
                }
                if watcher.watch(&path, RecursiveMode::Recursive).is_ok() {
                    watched_roots.insert(path);
                }
            }
        };
        register_roots(self, &mut watcher);

        let debounce = Duration::from_millis(debounce_ms.max(25));
        let rescan = Duration::from_millis(rescan_ms.max(500));
        let mut next_rescan = Instant::now() + rescan;
        let mut debounce_deadline: Option<Instant> = None;

        loop {
            let now = Instant::now();
            let target_deadline = match debounce_deadline {
                Some(d) if d < next_rescan => d,
                _ => next_rescan,
            };
            let wait = target_deadline.saturating_duration_since(now);

            match rx.recv_timeout(wait) {
                Ok(Ok(_event)) => {
                    debounce_deadline = Some(Instant::now() + debounce);
                }
                Ok(Err(err)) => {
                    let diag = WatchEvent::Diagnostic {
                        diagnostic: ProviderDiagnostic {
                            source: "watch:notify".to_string(),
                            code: DiagnosticCode::Error,
                            message: err.to_string(),
                        },
                    };
                    if write_ndjson_events(writer, &[diag])? {
                        return Ok(());
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    let triggered_rescan = Instant::now() >= next_rescan;
                    debounce_deadline = None;
                    if triggered_rescan {
                        register_roots(self, &mut watcher);
                        next_rescan = Instant::now() + rescan;
                    }
                    let delta = self.poll_delta(opts);
                    if !delta.is_empty() && write_ndjson_events(writer, &delta)? {
                        return Ok(());
                    }
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Ok(());
                }
            }
        }
    }
}

/// Returns `Ok(true)` if the output pipe was closed cleanly (`BrokenPipe`).
fn write_ndjson_events<W: Write>(writer: &mut W, events: &[WatchEvent]) -> Result<bool, String> {
    for ev in events {
        let line = serde_json::to_string(ev)
            .map_err(|e| format!("failed to serialize watch event: {e}"))?;
        if let Err(e) = writeln!(writer, "{line}") {
            if e.kind() == io::ErrorKind::BrokenPipe {
                return Ok(true);
            }
            return Err(format!("failed to write watch event: {e}"));
        }
    }
    if let Err(e) = writer.flush() {
        if e.kind() == io::ErrorKind::BrokenPipe {
            return Ok(true);
        }
        return Err(format!("failed to flush watch output: {e}"));
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use serde_json::json;
    use std::fs;
    use tempfile::tempdir;

    fn write_claude_line(path: &std::path::Path, val: serde_json::Value) {
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .unwrap();
        writeln!(f, "{val}").unwrap();
    }

    #[test]
    fn cursor_roundtrip_and_incremental_watch_catchup_truncation_and_removal() {
        let dir = tempdir().unwrap();
        let claude_dir = dir.path().join("claude");
        let proj = claude_dir.join("projects").join("demo");
        fs::create_dir_all(&proj).unwrap();

        let sess_file = proj.join("sess-alpha.jsonl");
        write_claude_line(
            &sess_file,
            json!({
                "type": "user",
                "cwd": "/repo/demo",
                "timestamp": "2026-12-16T20:00:00.000Z",
                "message": { "role": "user", "content": "Hello incremental engine" }
            }),
        );
        write_claude_line(
            &sess_file,
            json!({
                "type": "assistant",
                "timestamp": "2026-12-16T20:00:02.000Z",
                "message": {
                    "role": "assistant",
                    "model": "claude-opus-4-6",
                    "stop_reason": "end_turn",
                    "content": [{ "type": "text", "text": "Initial reply" }]
                }
            }),
        );

        let make_config = || SessionsConfig {
            machine_id: Some("mac:test".to_string()),
            enabled_providers: HashSet::from(["claude-code".to_string()]),
            claude_dir: Some(claude_dir.clone()),
            ..Default::default()
        };

        // 1. Initial list produces a cursor positioned at EOF of existing transcript.
        let mut engine1 = SessionEngine::new(make_config());
        let list = engine1.list_sessions(&ListSessionsOptions::default());
        assert_eq!(list.sessions.len(), 1);
        assert_eq!(list.sessions[0].r#ref.native_id, "sess-alpha");
        let cursor1 = list.cursor.clone();

        // 2. Append one new assistant turn while no watcher is running.
        write_claude_line(
            &sess_file,
            json!({
                "type": "assistant",
                "timestamp": "2026-12-16T20:00:10.000Z",
                "message": {
                    "role": "assistant",
                    "model": "claude-opus-4-6",
                    "stop_reason": "end_turn",
                    "content": [{ "type": "text", "text": "Appended while offline" }]
                }
            }),
        );

        // 3. Fresh engine catches up from cursor1: receives ONLY the newly appended turn!
        let mut engine2 = SessionEngine::new(make_config());
        let catchup = engine2
            .bootstrap_or_catchup(Some(&cursor1), &ListSessionsOptions::default())
            .unwrap();
        let appended: Vec<&WatchEvent> = catchup
            .iter()
            .filter(|e| matches!(e, WatchEvent::TranscriptAppended { .. }))
            .collect();
        assert_eq!(appended.len(), 1);
        let WatchEvent::TranscriptAppended {
            turns, truncated, ..
        } = appended[0]
        else {
            panic!("expected transcript_appended");
        };
        assert_eq!(*truncated, None);
        assert_eq!(turns.len(), 1);
        assert_eq!(turns[0].text, "Appended while offline");

        let cursor2 = catchup
            .iter()
            .rev()
            .find_map(|e| match e {
                WatchEvent::Cursor { cursor, .. } => Some(cursor.clone()),
                _ => None,
            })
            .unwrap();

        // 4. Truncate & rewrite file -> fresh catch-up detects mismatch, falls back to full read with truncated=true.
        fs::write(
            &sess_file,
            format!(
                "{}\n",
                json!({
                    "type": "user",
                    "cwd": "/repo/demo",
                    "timestamp": "2026-12-16T20:01:00.000Z",
                    "message": { "role": "user", "content": "Rotated conversation" }
                })
            ),
        )
        .unwrap();

        let mut engine3 = SessionEngine::new(make_config());
        let rot_events = engine3
            .bootstrap_or_catchup(Some(&cursor2), &ListSessionsOptions::default())
            .unwrap();
        let rot_appended = rot_events.iter().find_map(|e| match e {
            WatchEvent::TranscriptAppended {
                turns, truncated, ..
            } => Some((turns, *truncated)),
            _ => None,
        });
        let (rot_turns, rot_trunc) = rot_appended.expect("expected truncated transcript_appended");
        assert_eq!(rot_trunc, Some(true));
        assert_eq!(rot_turns.len(), 1);
        assert_eq!(rot_turns[0].text, "Rotated conversation");

        // 5. Delete session file -> poll_delta emits session_removed.
        fs::remove_file(&sess_file).unwrap();
        let rem_events = engine3.poll_delta(&ListSessionsOptions::default());
        assert!(rem_events.iter().any(|e| matches!(
            e,
            WatchEvent::SessionRemoved { r#ref } if r#ref.native_id == "sess-alpha"
        )));
    }

    #[test]
    fn watch_tracks_sdk_prompt_and_ahp_failure_without_session_index_updates() {
        let dir = tempdir().unwrap();
        let state = dir.path().join("session-state/session1");
        fs::create_dir_all(&state).unwrap();
        let db = Connection::open(dir.path().join("session-store.db")).unwrap();
        db.execute_batch(
            "CREATE TABLE sessions (id, cwd, repository, summary, created_at, updated_at)",
        )
        .unwrap();
        db.execute(
            "INSERT INTO sessions VALUES ('session1', NULL, NULL, 'Test', NULL, ?1)",
            [epoch_ms_to_iso(now_ms())],
        )
        .unwrap();
        let events = state.join("events.jsonl");
        fs::write(&events, "{\"type\":\"assistant.turn_start\"}\n").unwrap();
        let host = dir.path().join("agent-host.db");
        let ahp = Connection::open(&host).unwrap();
        ahp.execute_batch(r#"
            CREATE TABLE chats_v2(chat_uri, owner_session_uri, origin, archived, provider_data, metadata, tombstoned);
            INSERT INTO chats_v2 VALUES ('chat', 'copilotcli:/owner', NULL, 0, '{"sdkSessionId":"session1"}', '{}', 0);
            CREATE TABLE local_turns(turn_id, chat_uri, seq, payload);
            PRAGMA journal_mode=WAL;
        "#).unwrap();
        let config = SessionsConfig {
            enabled_providers: HashSet::from(["vscode-copilot".to_string()]),
            copilot_dir: Some(dir.path().to_path_buf()),
            ..Default::default()
        };
        let opts = ListSessionsOptions::default();
        let make_engine = || {
            let mut engine = SessionEngine::new(config.clone());
            engine.copilot.agent_host_db_path = host.clone();
            engine
        };
        let cursor = make_engine().list_sessions(&opts).cursor;
        let mut resumed = make_engine();
        let mut file = fs::OpenOptions::new().append(true).open(&events).unwrap();
        writeln!(
            file,
            "{}",
            json!({"type":"permission.requested", "data":{"requestId":"approval"}})
        )
        .unwrap();
        let caught_up = resumed.bootstrap_or_catchup(Some(&cursor), &opts).unwrap();
        assert!(caught_up.iter().any(|event| matches!(event, WatchEvent::SessionUpserted { session } if session.ending.as_ref().unwrap().pending_prompt.is_some())));
        assert!(resumed.poll_delta(&opts).is_empty());
        ahp.execute(
            "INSERT INTO local_turns VALUES ('t1', 'chat', 1, ?1)",
            [json!({"startedAt": epoch_ms_to_iso(now_ms()+1000), "state":"error"}).to_string()],
        )
        .unwrap();
        assert!(resumed.poll_delta(&opts).iter().any(|event| matches!(event,
            WatchEvent::SessionUpserted { session } if session.status == crate::sessions::types::SessionStatus::Failed
        )));
        assert!(resumed.poll_delta(&opts).is_empty());
    }

    #[test]
    fn sqlite_watermark_bootstrap_reads_only_changed_rows() {
        let dir = tempdir().unwrap();
        let codex_dir = dir.path().join("codex");
        fs::create_dir_all(codex_dir.join("sessions")).unwrap();
        let db_path = codex_dir.join("state_5.sqlite");

        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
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
            )",
            [],
        )
        .unwrap();

        let now_sec = now_ms() / 1000;
        for i in 1..=5 {
            conn.execute(
                "INSERT INTO threads VALUES (?1, ?2, '', '', 'vscode', '/repo/work', 'https://github.com/org/repo', ?3, ?3, 0, '')",
                rusqlite::params![format!("t{i}"), format!("Thread {i}"), now_sec - (100 - i)],
            )
            .unwrap();
        }
        drop(conn);

        let make_config = || SessionsConfig {
            machine_id: Some("mac:test".to_string()),
            enabled_providers: HashSet::from(["codex".to_string()]),
            codex_dir: Some(codex_dir.clone()),
            ..Default::default()
        };

        // Initial list captures SQLite watermark.
        let mut engine1 = SessionEngine::new(make_config());
        let list = engine1.list_sessions(&ListSessionsOptions::default());
        assert_eq!(list.sessions.len(), 5);
        let cursor = list.cursor;

        // Fresh engine with unchanged DB skips SQLite entirely.
        let mut engine_unchanged = SessionEngine::new(make_config());
        let payload = decode_cursor_payload(&cursor).unwrap();
        engine_unchanged
            .codex
            .restore_watermark(payload.sqlite.get("codex").cloned());
        let known: HashSet<String> = (1..=5).map(|i| format!("t{i}")).collect();
        let delta0 = engine_unchanged
            .codex
            .scan_delta(&ListSessionsOptions::default(), &known)
            .unwrap();
        assert!(matches!(delta0, SqliteScanDelta::Unchanged));

        // Insert 1 new thread with newer timestamp -> incremental scan reads ONLY 2 rows (boundary + new row), not all 6.
        let conn = Connection::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO threads VALUES ('t6', 'Brand New Thread', '', '', 'vscode', '/repo/work', 'https://github.com/org/repo', ?1, ?1, 0, '')",
            rusqlite::params![now_sec],
        )
        .unwrap();
        drop(conn);

        let mut engine_probe = SessionEngine::new(make_config());
        engine_probe
            .codex
            .restore_watermark(payload.sqlite.get("codex").cloned());
        let delta1 = engine_probe
            .codex
            .scan_delta(&ListSessionsOptions::default(), &known)
            .unwrap();
        match delta1 {
            SqliteScanDelta::Incremental {
                rows_read,
                upserted,
                ..
            } => {
                assert!(rows_read <= 2, "expected <= 2 rows read, got {rows_read}");
                assert!(upserted.iter().any(|s| s.native_id == "t6"));
            }
            other => panic!("expected incremental delta, got {other:?}"),
        }

        let mut engine_changed = SessionEngine::new(make_config());
        let events = engine_changed
            .bootstrap_or_catchup(Some(&cursor), &ListSessionsOptions::default())
            .unwrap();
        let upserted_ids: Vec<String> = events
            .iter()
            .filter_map(|e| match e {
                WatchEvent::SessionUpserted { session } => Some(session.r#ref.native_id.clone()),
                _ => None,
            })
            .collect();
        assert_eq!(upserted_ids, vec!["t6"]);
    }
}
