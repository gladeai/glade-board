//! Native Rust stdio MCP edges for `glade-board mcp` and `glade-board desktop-mcp`.
//!
//! Keeps the MCP host's stdio pipe open across `glade-board` upgrades without
//! running a per-chat Node.js process or holding a `versions/<ver>` disk lease.
//! Each edge computes process-local facts (delegated-worker fence, caller
//! provenance, cwd, stable connection ID, and its own `clientPid`) and forwards
//! tool discovery/execution to the local `glade-board` supervisor over its
//! mode-`0600` `control.sock` / Windows named pipe.

use crate::local_ipc::{LocalIpcError, resolve_control_socket_path, send_local_http_json};
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    env,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Arc, OnceLock},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    sync::Mutex,
    task::JoinSet,
};
use uuid::Uuid;

const BOARD_SERVER_NAME: &str = "@gladeai/glade-board";
const DESKTOP_SERVER_NAME: &str = "glade-desktop";
const DEFAULT_PROTOCOL_VERSION: &str = "2024-11-05";
const CONNECT_RETRY_CALL_BUDGET: Duration = Duration::from_secs(10);
const CONNECT_RETRY_DISCOVERY_BUDGET: Duration = Duration::from_secs(2);
const MCP_CALL_TIMEOUT: Duration = Duration::from_secs(180);
const DESKTOP_CALL_TIMEOUT: Duration = Duration::from_secs(120);
const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(5);
const CLOSE_TIMEOUT: Duration = Duration::from_millis(1500);

fn normalize_origin_host(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return None;
    }
    let normalized = match trimmed.as_str() {
        "claude" | "claude-code" => "claude-code",
        "vscode" | "vs-code" | "vscode-copilot" => "vscode-copilot",
        "copilot" | "copilot-cli" => "copilot",
        "codex" => "codex",
        "antigravity" | "agy" => "antigravity",
        other => other,
    };
    Some(normalized.to_string())
}

pub fn infer_host_from_client_name(raw_name: Option<&str>) -> Option<String> {
    let lower = raw_name?.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if lower.contains("antigravity") {
        return Some("antigravity".to_string());
    }
    if lower.contains("claude") {
        return Some("claude-code".to_string());
    }
    if lower.contains("codex") {
        return Some("codex".to_string());
    }
    if lower.contains("visual studio code") || lower.contains("vscode") || lower.contains("vs code")
    {
        return Some("vscode-copilot".to_string());
    }
    if lower.contains("copilot") {
        return Some("copilot".to_string());
    }
    normalize_origin_host(Some(&lower))
}

fn is_delegated_worker_env() -> bool {
    env::var("GLADE_DELEGATED_WORKER").is_ok_and(|v| v == "1")
        || env::var("GLADE_AUTOMATION_RUN").is_ok_and(|v| v == "1")
        || env::var("GLADE_DESKTOP_SHIM_SOCKET").is_ok_and(|v| !v.trim().is_empty())
        || env::var("GLADE_DESKTOP_BROKER_SOCKET").is_ok_and(|v| !v.trim().is_empty())
}

fn normalize_path_for_fence(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = resolved
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    if cfg!(windows) {
        s.to_ascii_lowercase()
    } else {
        s
    }
}

pub fn is_delegated_worker_cwd(cwd: &Path, root_dir: Option<&Path>) -> bool {
    let norm = normalize_path_for_fence(cwd);
    let lower = norm.to_ascii_lowercase();
    if lower.contains("/glade-board/worktrees/")
        || lower.ends_with("/glade-board/worktrees")
        || lower.contains("/glade-board/runs/")
        || lower.ends_with("/glade-board/runs")
        || lower.contains("/gbw/")
        || lower.ends_with("/gbw")
    {
        return true;
    }
    let home_candidate = root_dir.map(PathBuf::from).or_else(|| {
        env::var_os("GLADE_BOARD_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    });
    if let Some(home) = home_candidate {
        let norm_home = normalize_path_for_fence(&home);
        for sub in ["worktrees", "runs"] {
            let prefix = format!("{norm_home}/{sub}");
            if norm == prefix || norm.starts_with(&format!("{prefix}/")) {
                return true;
            }
        }
    }
    false
}

fn worker_comm_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(?:^|[/\\])glade-worker(?:\.exe)?$").unwrap())
}

fn board_comm_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(?:^|[/\\])glade-board(?:\.exe)?$").unwrap())
}

fn board_worker_arg_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?i)(?:^|[/\\])glade-board(?:\.exe)?"?\s+(?:codex|claude|google|ahp|action|worker)\b"#)
            .unwrap()
    })
}

#[cfg(unix)]
fn detect_glade_worker_ancestor() -> bool {
    let mut pid = unsafe { libc::getppid() } as u32;
    let mut visited = HashSet::new();
    for _ in 0..12 {
        if pid <= 1 || !visited.insert(pid) {
            break;
        }
        let Ok(out) = Command::new("ps")
            .args(["-o", "ppid=,comm=", "-p", &pid.to_string()])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
        else {
            break;
        };
        if !out.status.success() {
            break;
        }
        let text = String::from_utf8_lossy(&out.stdout).trim().to_string();
        let mut parts = text.splitn(2, char::is_whitespace);
        let Some(ppid_str) = parts.next() else {
            break;
        };
        let Some(comm) = parts.next().map(str::trim) else {
            break;
        };
        let next_ppid = ppid_str.trim().parse::<u32>().unwrap_or(0);
        if worker_comm_re().is_match(comm) {
            return true;
        }
        if board_comm_re().is_match(comm)
            && let Ok(args_out) = Command::new("ps")
                .args(["-o", "args=", "-p", &pid.to_string()])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
            && args_out.status.success()
        {
            let args_text = String::from_utf8_lossy(&args_out.stdout);
            if board_worker_arg_re().is_match(args_text.trim()) {
                return true;
            }
        }
        pid = next_ppid;
    }
    false
}

#[cfg(not(unix))]
fn detect_glade_worker_ancestor() -> bool {
    false
}

pub fn detect_delegated_worker_fence(cwd: &Path, root_dir: Option<&Path>) -> bool {
    is_delegated_worker_env()
        || is_delegated_worker_cwd(cwd, root_dir)
        || detect_glade_worker_ancestor()
}

fn sha256_json_hash(val: &Value) -> String {
    let bytes = serde_json::to_vec(val).unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(&bytes);
    let digest = hasher.finalize();
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn connect_retry_budget(default: Duration) -> Duration {
    if let Ok(raw) = env::var("GLADE_MCP_CONNECT_RETRY_MS")
        && let Ok(ms) = raw.trim().parse::<u64>()
    {
        return Duration::from_millis(ms.min(60_000));
    }
    default
}

/// Retry ONLY on `LocalIpcError::ConnectUnavailable` (socket missing/refused before
/// sending any bytes, e.g. during a brief supervisor restart). Never replays after
/// bytes were transmitted.
async fn send_with_connect_retry(
    socket_path: &str,
    method: &str,
    path: &str,
    body: Option<&Value>,
    bearer_token: Option<&str>,
    request_timeout: Duration,
    connect_budget: Duration,
) -> Result<Value, LocalIpcError> {
    let start = Instant::now();
    let effective_budget = connect_retry_budget(connect_budget);
    let mut backoff = Duration::from_millis(150);
    loop {
        match send_local_http_json(
            socket_path,
            method,
            path,
            body,
            bearer_token,
            request_timeout,
        )
        .await
        {
            Ok(v) => return Ok(v),
            Err(LocalIpcError::ConnectUnavailable(msg)) => {
                let elapsed = start.elapsed();
                if elapsed >= effective_budget {
                    return Err(LocalIpcError::ConnectUnavailable(msg));
                }
                let remaining = effective_budget.saturating_sub(elapsed);
                tokio::time::sleep(backoff.min(remaining)).await;
                backoff = (backoff * 2).min(Duration::from_millis(1000));
            }
            Err(other) => return Err(other),
        }
    }
}

struct StdoutWriter {
    inner: Mutex<tokio::io::Stdout>,
}

impl StdoutWriter {
    fn new() -> Self {
        Self {
            inner: Mutex::new(tokio::io::stdout()),
        }
    }

    async fn send(&self, payload: &Value) {
        let Ok(mut line) = serde_json::to_string(payload) else {
            return;
        };
        line.push('\n');
        let mut out = self.inner.lock().await;
        let _ = out.write_all(line.as_bytes()).await;
        let _ = out.flush().await;
    }

    async fn send_result(&self, id: &Value, result: Value) {
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        }))
        .await;
    }

    async fn send_error(&self, id: &Value, code: i64, message: impl Into<String>) {
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": code,
                "message": message.into(),
            },
        }))
        .await;
    }

    async fn send_tools_list_changed(&self) {
        self.send(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/tools/list_changed",
        }))
        .await;
    }
}

fn flag_value(args: &[String], name: &str) -> Option<String> {
    let idx = args.iter().position(|a| a == name)?;
    let next = args.get(idx + 1)?;
    if next.starts_with("--") {
        return None;
    }
    Some(next.clone())
}

fn parse_git_origin_project(url: &str) -> Option<String> {
    let trimmed = url.trim().trim_end_matches(".git").trim_end_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    // ssh: git@github.com:org/repo or https://github.com/org/repo
    let path_part = if let Some(rest) = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .or_else(|| trimmed.strip_prefix("ssh://"))
    {
        let (_, path) = rest.split_once('/')?;
        path
    } else if let Some((_, path)) = trimmed.split_once(':') {
        path
    } else {
        return None;
    };
    let segments: Vec<&str> = path_part.split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() >= 2 {
        Some(format!(
            "{}/{}",
            segments[segments.len() - 2],
            segments[segments.len() - 1]
        ))
    } else {
        None
    }
}

fn resolve_desktop_project(explicit: Option<&str>, cwd: &Path) -> String {
    if let Some(p) = explicit.map(str::trim).filter(|s| !s.is_empty()) {
        return p.to_string();
    }
    if let Ok(env_proj) = env::var("GLADE_DESKTOP_PROJECT") {
        let trimmed = env_proj.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(out) = Command::new("git")
        .args(["remote", "get-url", "origin"])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        && out.status.success()
        && let Some(project) = parse_git_origin_project(&String::from_utf8_lossy(&out.stdout))
    {
        return project;
    }
    let slug: String = cwd
        .file_name()
        .map(|n| n.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    if slug.is_empty() {
        "local/interactive".to_string()
    } else {
        format!("local/{slug}")
    }
}

// ---------------------------------------------------------------------------
// Board MCP Edge (`glade-board mcp`)
// ---------------------------------------------------------------------------

struct BoardEdgeState {
    socket_path: String,
    connection_id: String,
    client_pid: u32,
    fenced: bool,
    cwd: String,
    env_origin_host: Option<String>,
    env_origin_session_id: Option<String>,
    env_origin_label: Option<String>,
    client_origin_host: Mutex<Option<String>>,
    last_supervisor_version: Mutex<Option<String>>,
    last_tools_hash: Mutex<Option<String>>,
    writer: Arc<StdoutWriter>,
}

impl BoardEdgeState {
    async fn effective_origin_host(&self) -> Option<String> {
        if self.env_origin_host.is_some() {
            return self.env_origin_host.clone();
        }
        self.client_origin_host.lock().await.clone()
    }

    async fn fetch_tools_from_supervisor(
        &self,
        budget: Duration,
    ) -> Option<(Option<String>, Value)> {
        let path = if self.fenced {
            "/v1/mcp/tools?fenced=1"
        } else {
            "/v1/mcp/tools?fenced=0"
        };
        let resp = send_with_connect_retry(
            &self.socket_path,
            "GET",
            path,
            None,
            None,
            DISCOVERY_TIMEOUT,
            budget,
        )
        .await
        .ok()?;
        let version = resp
            .get("version")
            .and_then(Value::as_str)
            .map(str::to_string);
        let tools = resp.get("tools")?.clone();
        Some((version, tools))
    }

    async fn maybe_notify_schema_change(&self, observed_version: Option<&str>) {
        let Some(ver) = observed_version else {
            return;
        };
        let should_refresh = {
            let mut guard = self.last_supervisor_version.lock().await;
            match guard.as_deref() {
                Some(prev) if prev == ver => false,
                Some(_) => {
                    *guard = Some(ver.to_string());
                    true
                }
                None => {
                    *guard = Some(ver.to_string());
                    false
                }
            }
        };
        if !should_refresh {
            return;
        }
        if let Some((_, tools)) = self
            .fetch_tools_from_supervisor(Duration::from_millis(500))
            .await
        {
            let new_hash = sha256_json_hash(&tools);
            let changed = {
                let mut hash_guard = self.last_tools_hash.lock().await;
                let changed = hash_guard.as_deref().is_some_and(|prev| prev != new_hash);
                *hash_guard = Some(new_hash);
                changed
            };
            if changed {
                self.writer.send_tools_list_changed().await;
            }
        }
    }

    async fn handle_request(&self, req: Value) {
        let method = req.get("method").and_then(Value::as_str).unwrap_or("");
        let id = req.get("id");
        if method == "notifications/initialized" || method == "notifications/cancelled" {
            return;
        }
        let Some(id) = id else {
            return;
        };
        if id.is_null() {
            return;
        }
        let params = req.get("params").and_then(Value::as_object);

        match method {
            "initialize" => {
                let proto = params
                    .and_then(|p| p.get("protocolVersion"))
                    .and_then(Value::as_str)
                    .unwrap_or(DEFAULT_PROTOCOL_VERSION);
                if let Some(client_name) = params
                    .and_then(|p| p.get("clientInfo"))
                    .and_then(Value::as_object)
                    .and_then(|c| c.get("name"))
                    .and_then(Value::as_str)
                    && let Some(inferred) = infer_host_from_client_name(Some(client_name))
                {
                    *self.client_origin_host.lock().await = Some(inferred);
                }
                self.writer
                    .send_result(
                        id,
                        json!({
                            "protocolVersion": proto,
                            "capabilities": {
                                "tools": {
                                    "listChanged": true
                                }
                            },
                            "serverInfo": {
                                "name": BOARD_SERVER_NAME,
                                "version": env!("CARGO_PKG_VERSION"),
                            }
                        }),
                    )
                    .await;
            }
            "ping" => {
                self.writer.send_result(id, json!({})).await;
            }
            "tools/list" => {
                let (version, tools) = match self
                    .fetch_tools_from_supervisor(CONNECT_RETRY_DISCOVERY_BUDGET)
                    .await
                {
                    Some((v, t)) => (v, t),
                    None => (None, static_board_mcp_tools(self.fenced)),
                };
                if let Some(v) = version {
                    *self.last_supervisor_version.lock().await = Some(v);
                }
                *self.last_tools_hash.lock().await = Some(sha256_json_hash(&tools));
                self.writer.send_result(id, json!({ "tools": tools })).await;
            }
            "tools/call" => {
                let tool_name = params
                    .and_then(|p| p.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let tool_args = params
                    .and_then(|p| p.get("arguments"))
                    .filter(|v| v.is_object())
                    .cloned()
                    .unwrap_or_else(|| json!({}));

                let mut payload = serde_json::Map::new();
                payload.insert("connectionId".into(), json!(self.connection_id));
                payload.insert("clientPid".into(), json!(self.client_pid));
                payload.insert("name".into(), json!(tool_name));
                payload.insert("arguments".into(), tool_args);
                payload.insert("fenced".into(), json!(self.fenced));
                payload.insert("cwd".into(), json!(self.cwd));
                if let Some(host) = self.effective_origin_host().await {
                    payload.insert("originHost".into(), json!(host));
                }
                if let Some(sid) = &self.env_origin_session_id {
                    payload.insert("originSessionId".into(), json!(sid));
                }
                if let Some(lbl) = &self.env_origin_label {
                    payload.insert("originLabel".into(), json!(lbl));
                }
                let body = Value::Object(payload);

                match send_with_connect_retry(
                    &self.socket_path,
                    "POST",
                    "/v1/mcp/call",
                    Some(&body),
                    None,
                    MCP_CALL_TIMEOUT,
                    CONNECT_RETRY_CALL_BUDGET,
                )
                .await
                {
                    Ok(resp) => {
                        let observed_version = resp
                            .get("version")
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        let text = resp
                            .get("text")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .unwrap_or_else(|| {
                                serde_json::to_string_pretty(
                                    resp.get("result").unwrap_or(&Value::Null),
                                )
                                .unwrap_or_else(|_| "{}".to_string())
                            });
                        self.writer
                            .send_result(
                                id,
                                json!({
                                    "content": [{ "type": "text", "text": text }]
                                }),
                            )
                            .await;
                        self.maybe_notify_schema_change(observed_version.as_deref())
                            .await;
                    }
                    Err(LocalIpcError::ConnectUnavailable(detail)) => {
                        let err_text = serde_json::to_string_pretty(&json!({
                            "status": "error",
                            "code": "supervisor_unavailable",
                            "message": format!(
                                "Local glade-board supervisor is not running ({detail})."
                            ),
                            "remediation": "Start the local supervisor with `glade-board service restart` or `glade-board up --remote`, or run `glade-board mcp --standalone` for daemonless mode."
                        }))
                        .unwrap_or_else(|_| "{\"code\":\"supervisor_unavailable\"}".to_string());
                        self.writer
                            .send_result(
                                id,
                                json!({
                                    "content": [{ "type": "text", "text": err_text }],
                                    "isError": true
                                }),
                            )
                            .await;
                    }
                    Err(LocalIpcError::HttpStatus { code, message, .. }) => {
                        if code.as_deref() == Some("mcp_unavailable")
                            || code.as_deref() == Some("not_found")
                        {
                            let err_text = serde_json::to_string_pretty(&json!({
                                "status": "error",
                                "code": "supervisor_upgrade_required",
                                "message": message,
                                "remediation": "Restart the local supervisor (`glade-board service restart`) so it exposes supervisor-hosted MCP routes."
                            }))
                            .unwrap_or_else(|_| message.clone());
                            self.writer
                                .send_result(
                                    id,
                                    json!({
                                        "content": [{ "type": "text", "text": err_text }],
                                        "isError": true
                                    }),
                                )
                                .await;
                        } else {
                            self.writer.send_error(id, -32000, message).await;
                        }
                    }
                    Err(err) => {
                        self.writer.send_error(id, -32000, err.to_string()).await;
                    }
                }
            }
            other => {
                self.writer
                    .send_error(id, -32601, format!("Method not found: {other}"))
                    .await;
            }
        }
    }

    async fn close(&self) {
        let body = json!({ "connectionId": self.connection_id });
        let _ = send_local_http_json(
            &self.socket_path,
            "POST",
            "/v1/mcp/close",
            Some(&body),
            None,
            CLOSE_TIMEOUT,
        )
        .await;
    }
}

pub async fn run_board_mcp_edge(args: &[String]) -> i32 {
    let dir_flag = flag_value(args, "--dir").map(PathBuf::from);
    let socket_path = resolve_control_socket_path(dir_flag.as_deref(), None);
    let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let fenced = detect_delegated_worker_fence(&cwd, dir_flag.as_deref());

    let env_origin_host = normalize_origin_host(env::var("GLADE_ORIGIN_HOST").ok().as_deref());
    let env_origin_session_id = env::var("GLADE_ORIGIN_SESSION_ID")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            env::var("ANTIGRAVITY_CONVERSATION_ID")
                .ok()
                .filter(|s| !s.trim().is_empty())
        })
        .or_else(|| {
            env::var("CODEX_THREAD_ID")
                .ok()
                .filter(|s| !s.trim().is_empty())
        });
    let env_origin_label = env::var("GLADE_ORIGIN_LABEL")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let state = Arc::new(BoardEdgeState {
        socket_path,
        connection_id: format!("mcp-{}", Uuid::new_v4()),
        client_pid: std::process::id(),
        fenced,
        cwd: cwd.to_string_lossy().to_string(),
        env_origin_host,
        env_origin_session_id,
        env_origin_label,
        client_origin_host: Mutex::new(None),
        last_supervisor_version: Mutex::new(None),
        last_tools_hash: Mutex::new(None),
        writer: Arc::new(StdoutWriter::new()),
    });

    run_stdio_loop(Arc::clone(&state), |st, req| async move {
        st.handle_request(req).await;
    })
    .await;

    state.close().await;
    0
}

// ---------------------------------------------------------------------------
// Desktop MCP Edge (`glade-board desktop-mcp`)
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct ActiveLeadLease {
    lead_session_id: String,
    attempt_token: String,
    shim_socket_path: String,
}

struct DesktopEdgeState {
    control_socket_path: String,
    client_pid: u32,
    project: String,
    explicit_origin_host: Option<String>,
    origin_session_id: Option<String>,
    origin_label: Option<String>,
    client_origin_host: Mutex<Option<String>>,
    lease: Mutex<Option<ActiveLeadLease>>,
    last_tools_hash: Mutex<Option<String>>,
    writer: Arc<StdoutWriter>,
}

impl DesktopEdgeState {
    async fn effective_origin_host(&self) -> Option<String> {
        if self.explicit_origin_host.is_some() {
            return self.explicit_origin_host.clone();
        }
        self.client_origin_host.lock().await.clone()
    }

    async fn ensure_lease(&self, force_refresh: bool) -> Result<ActiveLeadLease, LocalIpcError> {
        let mut guard = self.lease.lock().await;
        if !force_refresh && let Some(existing) = guard.as_ref() {
            return Ok(existing.clone());
        }
        if force_refresh {
            *guard = None;
        }
        let mut payload = serde_json::Map::new();
        payload.insert("project".into(), json!(self.project));
        payload.insert("clientPid".into(), json!(self.client_pid));
        if let Some(host) = self.effective_origin_host().await {
            payload.insert("originHost".into(), json!(host));
        }
        if let Some(sid) = &self.origin_session_id {
            payload.insert("originSessionId".into(), json!(sid));
        }
        if let Some(lbl) = &self.origin_label {
            payload.insert("originLabel".into(), json!(lbl));
        }
        let body = Value::Object(payload);
        let resp = send_with_connect_retry(
            &self.control_socket_path,
            "POST",
            "/v1/lead-sessions",
            Some(&body),
            None,
            DISCOVERY_TIMEOUT,
            CONNECT_RETRY_CALL_BUDGET,
        )
        .await?;
        let lead_session_id = resp
            .get("leadSessionId")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                LocalIpcError::InvalidResponse("missing leadSessionId in registration".to_string())
            })?
            .to_string();
        let attempt_token = resp
            .get("attemptToken")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                LocalIpcError::InvalidResponse("missing attemptToken in registration".to_string())
            })?
            .to_string();
        let shim_socket_path = resp
            .get("shimSocketPath")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                LocalIpcError::InvalidResponse("missing shimSocketPath in registration".to_string())
            })?
            .to_string();
        let lease = ActiveLeadLease {
            lead_session_id,
            attempt_token,
            shim_socket_path,
        };
        *guard = Some(lease.clone());
        Ok(lease)
    }

    async fn maybe_notify_desktop_schema_change(&self) {
        if let Ok(resp) = send_local_http_json(
            &self.control_socket_path,
            "GET",
            "/v1/desktop/tools",
            None,
            None,
            DISCOVERY_TIMEOUT,
        )
        .await
            && let Some(tools) = resp.get("tools")
        {
            let new_hash = sha256_json_hash(tools);
            let changed = {
                let mut hash_guard = self.last_tools_hash.lock().await;
                let changed = hash_guard.as_deref().is_some_and(|prev| prev != new_hash);
                *hash_guard = Some(new_hash);
                changed
            };
            if changed {
                self.writer.send_tools_list_changed().await;
            }
        }
    }

    fn tool_error_result(code: &str, message: &str) -> Value {
        json!({
            "content": [{
                "type": "text",
                "text": serde_json::to_string(&json!({
                    "error": code,
                    "message": message,
                })).unwrap_or_else(|_| format!("{{\"error\":\"{code}\"}}"))
            }],
            "isError": true
        })
    }

    async fn handle_request(&self, req: Value) {
        let method = req.get("method").and_then(Value::as_str).unwrap_or("");
        let id = req.get("id");
        if method == "notifications/initialized" || method == "notifications/cancelled" {
            return;
        }
        let Some(id) = id else {
            return;
        };
        if id.is_null() {
            return;
        }
        let params = req.get("params").and_then(Value::as_object);

        match method {
            "initialize" => {
                let proto = params
                    .and_then(|p| p.get("protocolVersion"))
                    .and_then(Value::as_str)
                    .unwrap_or(DEFAULT_PROTOCOL_VERSION);
                if let Some(client_name) = params
                    .and_then(|p| p.get("clientInfo"))
                    .and_then(Value::as_object)
                    .and_then(|c| c.get("name"))
                    .and_then(Value::as_str)
                    && let Some(inferred) = infer_host_from_client_name(Some(client_name))
                {
                    *self.client_origin_host.lock().await = Some(inferred);
                }
                self.writer
                    .send_result(
                        id,
                        json!({
                            "protocolVersion": proto,
                            "capabilities": {
                                "tools": {
                                    "listChanged": true
                                }
                            },
                            "serverInfo": {
                                "name": DESKTOP_SERVER_NAME,
                                "version": env!("CARGO_PKG_VERSION"),
                            }
                        }),
                    )
                    .await;
            }
            "ping" => {
                self.writer.send_result(id, json!({})).await;
            }
            "tools/list" => {
                let active = self.lease.lock().await.clone();
                let mut tools = None;
                if let Some(lease) = active
                    && let Ok(resp) = send_local_http_json(
                        &lease.shim_socket_path,
                        "POST",
                        "/mcp/tools/list",
                        Some(&json!({})),
                        Some(&lease.attempt_token),
                        DISCOVERY_TIMEOUT,
                    )
                    .await
                    && let Some(list) = resp.get("tools")
                {
                    tools = Some(list.clone());
                }
                if tools.is_none()
                    && let Ok(resp) = send_with_connect_retry(
                        &self.control_socket_path,
                        "GET",
                        "/v1/desktop/tools",
                        None,
                        None,
                        DISCOVERY_TIMEOUT,
                        CONNECT_RETRY_DISCOVERY_BUDGET,
                    )
                    .await
                    && let Some(list) = resp.get("tools")
                {
                    tools = Some(list.clone());
                }
                let final_tools = tools.unwrap_or_else(static_desktop_mcp_tools);
                *self.last_tools_hash.lock().await = Some(sha256_json_hash(&final_tools));
                self.writer
                    .send_result(id, json!({ "tools": final_tools }))
                    .await;
            }
            "tools/call" => {
                let tool_name = params
                    .and_then(|p| p.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let tool_args = params
                    .and_then(|p| p.get("arguments"))
                    .filter(|v| v.is_object())
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let call_body = json!({
                    "name": tool_name,
                    "arguments": tool_args,
                });

                let lease = match self.ensure_lease(false).await {
                    Ok(l) => l,
                    Err(LocalIpcError::ConnectUnavailable(detail)) => {
                        self.writer
                            .send_result(
                                id,
                                Self::tool_error_result(
                                    "supervisor_unavailable",
                                    &format!(
                                        "Local glade-board supervisor is not running ({detail}). Start it with `glade-board service restart` or `glade-board up --remote`."
                                    ),
                                ),
                            )
                            .await;
                        return;
                    }
                    Err(LocalIpcError::HttpStatus { code, message, .. }) => {
                        self.writer
                            .send_result(
                                id,
                                Self::tool_error_result(
                                    code.as_deref().unwrap_or("desktop_broker_error"),
                                    &message,
                                ),
                            )
                            .await;
                        return;
                    }
                    Err(err) => {
                        self.writer
                            .send_result(
                                id,
                                Self::tool_error_result("desktop_broker_error", &err.to_string()),
                            )
                            .await;
                        return;
                    }
                };

                let first_res = send_local_http_json(
                    &lease.shim_socket_path,
                    "POST",
                    "/mcp/tools/call",
                    Some(&call_body),
                    Some(&lease.attempt_token),
                    DESKTOP_CALL_TIMEOUT,
                )
                .await;

                let final_res = match first_res {
                    Ok(v) => Ok(v),
                    Err(LocalIpcError::ConnectUnavailable(_))
                    | Err(LocalIpcError::HttpStatus { status: 401, .. }) => {
                        // Supervisor restarted while this interactive chat stayed open;
                        // re-register once against the fresh daemon and notify if schema changed.
                        match self.ensure_lease(true).await {
                            Ok(refreshed) => {
                                self.maybe_notify_desktop_schema_change().await;
                                send_local_http_json(
                                    &refreshed.shim_socket_path,
                                    "POST",
                                    "/mcp/tools/call",
                                    Some(&call_body),
                                    Some(&refreshed.attempt_token),
                                    DESKTOP_CALL_TIMEOUT,
                                )
                                .await
                            }
                            Err(err) => Err(err),
                        }
                    }
                    Err(other) => Err(other),
                };

                match final_res {
                    Ok(result) => {
                        self.writer.send_result(id, result).await;
                    }
                    Err(LocalIpcError::ConnectUnavailable(detail)) => {
                        self.writer
                            .send_result(
                                id,
                                Self::tool_error_result(
                                    "supervisor_unavailable",
                                    &format!(
                                        "Local glade-board supervisor is not running ({detail}). Start it with `glade-board service restart` or `glade-board up --remote`."
                                    ),
                                ),
                            )
                            .await;
                    }
                    Err(LocalIpcError::HttpStatus { code, message, .. }) => {
                        self.writer
                            .send_result(
                                id,
                                Self::tool_error_result(
                                    code.as_deref().unwrap_or("desktop_broker_error"),
                                    &message,
                                ),
                            )
                            .await;
                    }
                    Err(err) => {
                        self.writer
                            .send_result(
                                id,
                                Self::tool_error_result("desktop_broker_error", &err.to_string()),
                            )
                            .await;
                    }
                }
            }
            other => {
                self.writer
                    .send_error(id, -32601, format!("Method not found: {other}"))
                    .await;
            }
        }
    }

    async fn close(&self) {
        let lease = self.lease.lock().await.take();
        if let Some(active) = lease {
            let path = format!("/v1/lead-sessions/{}/close", active.lead_session_id);
            let _ = send_local_http_json(
                &self.control_socket_path,
                "POST",
                &path,
                Some(&json!({ "reason": "turn_ended" })),
                None,
                CLOSE_TIMEOUT,
            )
            .await;
        }
    }
}

pub async fn run_desktop_mcp_edge(args: &[String]) -> i32 {
    let dir_flag = flag_value(args, "--dir").map(PathBuf::from);
    let control_socket_path = resolve_control_socket_path(dir_flag.as_deref(), None);
    let cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let project = resolve_desktop_project(flag_value(args, "--project").as_deref(), &cwd);

    let explicit_origin_host = normalize_origin_host(
        flag_value(args, "--origin-host")
            .or_else(|| env::var("GLADE_ORIGIN_HOST").ok())
            .as_deref(),
    );
    let origin_session_id = flag_value(args, "--origin-session")
        .or_else(|| env::var("GLADE_ORIGIN_SESSION_ID").ok())
        .or_else(|| env::var("ANTIGRAVITY_CONVERSATION_ID").ok())
        .or_else(|| env::var("CODEX_THREAD_ID").ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let origin_label = flag_value(args, "--origin-label")
        .or_else(|| env::var("GLADE_ORIGIN_LABEL").ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let state = Arc::new(DesktopEdgeState {
        control_socket_path,
        client_pid: std::process::id(),
        project,
        explicit_origin_host,
        origin_session_id,
        origin_label,
        client_origin_host: Mutex::new(None),
        lease: Mutex::new(None),
        last_tools_hash: Mutex::new(None),
        writer: Arc::new(StdoutWriter::new()),
    });

    run_stdio_loop(Arc::clone(&state), |st, req| async move {
        st.handle_request(req).await;
    })
    .await;

    state.close().await;
    0
}

// ---------------------------------------------------------------------------
// Shared concurrent line-delimited JSON-RPC 2.0 stdio loop
// ---------------------------------------------------------------------------

async fn run_stdio_loop<S, F, Fut>(state: Arc<S>, handler: F)
where
    S: Send + Sync + 'static,
    F: Fn(Arc<S>, Value) -> Fut + Send + Sync + Copy + 'static,
    Fut: std::future::Future<Output = ()> + Send + 'static,
{
    let stdin = tokio::io::stdin();
    let mut lines = BufReader::new(stdin).lines();
    let mut tasks = JoinSet::new();

    #[cfg(unix)]
    let mut sigterm =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();

    loop {
        #[cfg(unix)]
        let next_line = tokio::select! {
            res = lines.next_line() => res,
            _ = tokio::signal::ctrl_c() => Ok(None),
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => Ok(None),
        };
        #[cfg(not(unix))]
        let next_line = tokio::select! {
            res = lines.next_line() => res,
            _ = tokio::signal::ctrl_c() => Ok(None),
        };

        let Ok(Some(line)) = next_line else {
            break;
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let st = Arc::clone(&state);
        tasks.spawn(async move {
            handler(st, req).await;
        });

        while tasks.try_join_next().is_some() {}
    }

    while tasks.join_next().await.is_some() {}
}

// ---------------------------------------------------------------------------
// Offline fallback static tool catalogs (used only when supervisor is stopped
// during initial `tools/list`; live catalogs are always served from supervisor)
// ---------------------------------------------------------------------------

fn static_board_mcp_tools(fenced: bool) -> Value {
    let mut tools = vec![
        json!({
            "name": "board_list_colleagues",
            "description": "List configured delegation targets, role aliases, project policies, local doctor readiness, and live Board worker presence across machines.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "board_list_threads",
            "description": "List active, open, or recent Board delegation threads across machines.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project": { "type": "string" },
                    "state": { "type": "string", "enum": ["active", "open", "recent", "completed", "failed", "canceled", "all"] },
                    "limit": { "type": "number" }
                }
            }
        }),
        json!({
            "name": "board_delegate",
            "description": "Create a delegated assignment task on the Board and return immediately.",
            "inputSchema": {
                "type": "object",
                "required": ["project", "colleague", "summary", "originLabel"],
                "properties": {
                    "project": { "type": "string" },
                    "colleague": { "type": "string" },
                    "summary": { "type": "string" },
                    "originLabel": { "type": "string" },
                    "originHost": { "type": "string" },
                    "originSessionId": { "type": "string" },
                    "reviewer": { "type": "string", "enum": ["coordinator", "human"] },
                    "workspace": { "type": "string" },
                    "workspaceMode": { "type": "string", "enum": ["required", "none", "worktree"] },
                    "revision": { "type": "string" },
                    "dirty": { "type": "boolean" },
                    "trackedOnly": { "type": "boolean" },
                    "artifactRefs": { "type": "array", "items": { "type": "string" } },
                    "host": { "type": "string" },
                    "machine": { "type": "string" },
                    "model": { "type": "string" },
                    "account": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "board_cancel",
            "description": "Cancel a ready, blocked, or claimed assignment from its originating coordinator session.",
            "inputSchema": {
                "type": "object",
                "required": ["threadId", "assignmentId", "reason"],
                "properties": {
                    "threadId": { "type": "string" },
                    "assignmentId": { "type": "string" },
                    "reason": { "type": "string" },
                    "originHost": { "type": "string" },
                    "originSessionId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "board_inspect",
            "description": "Inspect a Board delegation thread, returning task state, deliveries, verdicts, receipts, reviews, and disposition.",
            "inputSchema": {
                "type": "object",
                "required": ["threadId", "role"],
                "properties": {
                    "threadId": { "type": "string" },
                    "role": { "type": "string", "enum": ["owner", "observer"] },
                    "full": { "type": "boolean" },
                    "maxVerdictChars": { "type": "integer" },
                    "sessionId": { "type": "string" }
                }
            }
        }),
        json!({
            "name": "board_review",
            "description": "Record an explicit review bound to a specific verdict message (accepted, rejected, or needs_followup).",
            "inputSchema": {
                "type": "object",
                "required": ["threadId", "verdictMessageId", "decision", "notes"],
                "properties": {
                    "threadId": { "type": "string" },
                    "verdictMessageId": { "type": "string" },
                    "decision": { "type": "string", "enum": ["accepted", "rejected", "needs_followup"] },
                    "notes": { "type": "string" },
                    "followUpSummary": { "type": "string" },
                    "cold": { "type": "boolean" },
                    "machine": { "type": "string" },
                    "originLabel": { "type": "string" },
                    "originSessionId": { "type": "string" }
                }
            }
        }),
    ];
    if !fenced {
        tools.extend([
            json!({
                "name": "session_list",
                "description": "List recent local and remote top-level agent sessions across harnesses and machines.",
                "inputSchema": {
                    "type": "object",
                    "properties": {
                        "host": { "type": "string" },
                        "project": { "type": "string" },
                        "machine": { "type": "string" },
                        "status": { "type": "string", "enum": ["running", "awaiting_input", "idle", "failed"] },
                        "limit": { "type": "integer" },
                        "maxAgeHours": { "type": "number" },
                        "localOnly": { "type": "boolean" }
                    }
                }
            }),
            json!({
                "name": "session_read",
                "description": "Inspect a local or remote session discovered via session_list.",
                "inputSchema": {
                    "type": "object",
                    "required": ["host", "nativeId"],
                    "properties": {
                        "host": { "type": "string" },
                        "nativeId": { "type": "string" },
                        "machineId": { "type": "string" },
                        "turns": { "type": "string" },
                        "before": { "type": "string" },
                        "handle": { "type": "string" },
                        "offsetChars": { "type": "integer" },
                        "limit": { "type": "integer" },
                        "includeActivity": { "type": "string", "enum": ["summary", "full", "none"] },
                        "maxChars": { "type": "integer" }
                    }
                }
            }),
            json!({
                "name": "session_search",
                "description": "Search scrubbed transcript content on a single machine.",
                "inputSchema": {
                    "type": "object",
                    "required": ["query"],
                    "properties": {
                        "query": { "type": "string" },
                        "regex": { "type": "boolean" },
                        "scope": { "type": "string", "enum": ["prose", "tools", "errors", "all"] },
                        "host": { "type": "string" },
                        "nativeId": { "type": "string" },
                        "machineId": { "type": "string" },
                        "limit": { "type": "integer" },
                        "maxAgeHours": { "type": "number" },
                        "maxChars": { "type": "integer" }
                    }
                }
            }),
        ]);
    }
    Value::Array(tools)
}

fn static_desktop_mcp_tools() -> Value {
    json!([
        { "name": "browser_navigate", "description": "Navigate the active origin-scoped browser tab to an allowlisted URL.", "inputSchema": { "type": "object", "required": ["url"], "properties": { "url": { "type": "string" } }, "additionalProperties": false } },
        { "name": "browser_navigate_back", "description": "Navigate back in the active browser tab history.", "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false } },
        { "name": "browser_snapshot", "description": "Capture an accessibility tree snapshot of the current page.", "inputSchema": { "type": "object", "properties": { "target": { "type": "string" }, "depth": { "type": "number" }, "boxes": { "type": "boolean" } }, "additionalProperties": false } },
        { "name": "browser_take_screenshot", "description": "Capture a screenshot of the current page or element.", "inputSchema": { "type": "object", "properties": { "type": { "type": "string", "enum": ["png", "jpeg", "webp"] }, "fullPage": { "type": "boolean" }, "element": { "type": "string" }, "target": { "type": "string" }, "scale": { "type": "string", "enum": ["css", "device"] }, "omitBackground": { "type": "boolean" } }, "additionalProperties": false } },
        { "name": "browser_click", "description": "Click an element identified by a generation-bound target ref.", "inputSchema": { "type": "object", "required": ["target"], "properties": { "element": { "type": "string" }, "target": { "type": "string" }, "doubleClick": { "type": "boolean" }, "button": { "type": "string", "enum": ["left", "right", "middle"] }, "modifiers": { "type": "array", "items": { "type": "string" } } }, "additionalProperties": false } },
        { "name": "browser_hover", "description": "Hover over an element identified by a generation-bound target ref.", "inputSchema": { "type": "object", "required": ["target"], "properties": { "element": { "type": "string" }, "target": { "type": "string" } }, "additionalProperties": false } },
        { "name": "browser_type", "description": "Type text into an editable element.", "inputSchema": { "type": "object", "required": ["target", "text"], "properties": { "element": { "type": "string" }, "target": { "type": "string" }, "text": { "type": "string" }, "submit": { "type": "boolean" }, "slowly": { "type": "boolean" } }, "additionalProperties": false } },
        { "name": "browser_fill_form", "description": "Fill multiple form fields using generation-bound target refs.", "inputSchema": { "type": "object", "required": ["fields"], "properties": { "fields": { "type": "array", "items": { "type": "object" } } }, "additionalProperties": false } },
        { "name": "browser_select_option", "description": "Select option(s) in a dropdown element.", "inputSchema": { "type": "object", "required": ["target", "values"], "properties": { "element": { "type": "string" }, "target": { "type": "string" }, "values": { "type": "array", "items": { "type": "string" } } }, "additionalProperties": false } },
        { "name": "browser_drag", "description": "Drag from one generation-bound element target ref to another.", "inputSchema": { "type": "object", "required": ["startTarget", "endTarget"], "properties": { "startElement": { "type": "string" }, "startTarget": { "type": "string" }, "endElement": { "type": "string" }, "endTarget": { "type": "string" } }, "additionalProperties": false } },
        { "name": "browser_press_key", "description": "Press a keyboard key.", "inputSchema": { "type": "object", "required": ["key"], "properties": { "key": { "type": "string" } }, "additionalProperties": false } },
        { "name": "browser_wait_for", "description": "Wait for text to appear/disappear or for a brief duration.", "inputSchema": { "type": "object", "properties": { "time": { "type": "number" }, "text": { "type": "string" }, "textGone": { "type": "string" } }, "additionalProperties": false } },
        { "name": "browser_handle_dialog", "description": "Accept or dismiss an active browser dialog.", "inputSchema": { "type": "object", "required": ["accept"], "properties": { "accept": { "type": "boolean" }, "promptText": { "type": "string" } }, "additionalProperties": false } },
        { "name": "browser_resize", "description": "Resize the browser viewport.", "inputSchema": { "type": "object", "required": ["width", "height"], "properties": { "width": { "type": "number" }, "height": { "type": "number" } }, "additionalProperties": false } },
        { "name": "browser_tabs", "description": "List, select, close, or open tabs within the active context.", "inputSchema": { "type": "object", "required": ["action"], "properties": { "action": { "type": "string", "enum": ["list", "new", "close", "select"] }, "index": { "type": "number" }, "url": { "type": "string" } }, "additionalProperties": false } },
        { "name": "browser_find", "description": "Search the page snapshot by literal text or regex.", "inputSchema": { "type": "object", "properties": { "text": { "type": "string" }, "regex": { "type": "string" }, "maxResults": { "type": "number" } }, "additionalProperties": false } },
        { "name": "desktop_request", "description": "Request local human confirmation for browser origin access or a blind human handoff.", "inputSchema": { "type": "object", "required": ["kind", "reason"], "properties": { "kind": { "type": "string", "enum": ["handoff", "expand"] }, "reason": { "type": "string" }, "addOrigins": { "type": "array", "items": { "type": "string" } }, "postcondition": { "type": "object" }, "autoNavigateUrl": { "type": "string" }, "ttlSeconds": { "type": "number" }, "waitSeconds": { "type": "number" } }, "additionalProperties": false } },
        { "name": "desktop_wait", "description": "Wait for a pending desktop_request to settle.", "inputSchema": { "type": "object", "required": ["requestId"], "properties": { "requestId": { "type": "string" }, "timeoutSeconds": { "type": "number" } }, "additionalProperties": false } },
        { "name": "desktop_cancel", "description": "Cancel a pending desktop_request.", "inputSchema": { "type": "object", "required": ["requestId"], "properties": { "requestId": { "type": "string" } }, "additionalProperties": false } }
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_git_remote_urls_into_org_repo() {
        assert_eq!(
            parse_git_origin_project("git@github.com:gladeai/glade-board.git").as_deref(),
            Some("gladeai/glade-board")
        );
        assert_eq!(
            parse_git_origin_project("https://github.com/gladeai/workbench.git").as_deref(),
            Some("gladeai/workbench")
        );
        assert_eq!(
            parse_git_origin_project("https://github.com/gladeai/workbench/").as_deref(),
            Some("gladeai/workbench")
        );
    }

    #[test]
    fn infers_canonical_host_from_mcp_client_name() {
        assert_eq!(
            infer_host_from_client_name(Some("Visual Studio Code")).as_deref(),
            Some("vscode-copilot")
        );
        assert_eq!(
            infer_host_from_client_name(Some("Antigravity IDE")).as_deref(),
            Some("antigravity")
        );
        assert_eq!(
            infer_host_from_client_name(Some("Claude Code")).as_deref(),
            Some("claude-code")
        );
        assert_eq!(
            infer_host_from_client_name(Some("Codex CLI")).as_deref(),
            Some("codex")
        );
    }

    #[test]
    fn detects_delegated_worker_cwd_paths() {
        assert!(is_delegated_worker_cwd(
            Path::new("/tmp/glade-board/worktrees/assign-1"),
            None
        ));
        assert!(is_delegated_worker_cwd(
            Path::new("/tmp/glade-board/runs/att-1"),
            None
        ));
        assert!(!is_delegated_worker_cwd(
            Path::new("/tmp/my-normal-project"),
            None
        ));
    }

    #[test]
    fn static_board_catalog_respects_worker_fence() {
        let unfenced = static_board_mcp_tools(false);
        let fenced = static_board_mcp_tools(true);
        assert_eq!(unfenced.as_array().unwrap().len(), 9);
        assert_eq!(fenced.as_array().unwrap().len(), 6);
        assert_eq!(static_desktop_mcp_tools().as_array().unwrap().len(), 19);
    }
}
