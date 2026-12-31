use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    env, fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    sync::Mutex,
    thread,
    time::{Duration, Instant},
};

pub const VERIFIED_PLAYWRIGHT_MCP_VERSIONS: &[&str] = &["0.0.88"];
pub const REQUIRED_BROWSER_FEATURES: &[&str] = &[
    "playwright-mcp-embed",
    "private-pipe-launch",
    "cdp-fetch-origin-fence",
    "tool-and-arg-allowlist",
    "blind-handoff",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopBackendAttestation {
    pub name: String,
    pub version: String,
    pub verified_features: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopHealth {
    pub mode: String,
    pub confirmation: String,
    pub ready: bool,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backend: Option<DesktopBackendAttestation>,
    pub verified_features: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub harness_verification: Vec<crate::desktop_mcp::HarnessVerification>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remediation: Option<String>,
    pub details: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub version: String,
    pub config_path: Option<String>,
    pub config_exists: bool,
    pub config_error: Option<String>,
    pub targets: Vec<TargetHealth>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desktop: Option<DesktopHealth>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UsageWindow {
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub used_percent: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remaining_percent: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_in: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TargetUsage {
    pub source: String,
    pub windows: Vec<UsageWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetHealth {
    pub name: String,
    pub backend: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub ready: bool,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remediation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<TargetUsage>,
    pub details: Value,
}

#[derive(Debug, Deserialize)]
struct LooseConfig {
    #[serde(default)]
    targets: BTreeMap<String, LooseTarget>,
}

#[derive(Debug, Deserialize)]
struct LooseTarget {
    backend: String,
    #[serde(default)]
    domain: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    auth_method: Option<String>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    user_data_dir: Option<String>,
    #[serde(default)]
    codex_home: Option<String>,
    #[serde(default)]
    assignment: Option<LooseAssignment>,
}

#[derive(Debug, Deserialize)]
struct LooseAssignment {
    config: PathBuf,
    receipt: PathBuf,
}

#[derive(Debug, Deserialize)]
struct CodexConfig {
    #[serde(default)]
    model_provider: Option<String>,
    #[serde(default)]
    model_providers: BTreeMap<String, CodexModelProvider>,
}

#[derive(Debug, Deserialize)]
struct CodexModelProvider {
    #[serde(default)]
    env_key: Option<String>,
    #[serde(default)]
    base_url: Option<String>,
}

#[cfg(test)]
pub fn run(
    config_path: Option<&Path>,
    target_filter: Option<&str>,
    json_output: bool,
) -> Result<String, String> {
    let report = build_report(config_path, target_filter)?;
    render_report(&report, json_output)
}

pub async fn run_async(
    config_path: Option<&Path>,
    target_filter: Option<&str>,
    json_output: bool,
    verify_desktop_harnesses: bool,
) -> Result<String, String> {
    let mut report = build_report(config_path, target_filter)?;
    if verify_desktop_harnesses {
        let checks = verify_desktop_harnesses_zero_token().await;
        let failed: Vec<String> = checks
            .iter()
            .filter(|c| c.status == "failed")
            .map(|c| format!("{}: {}", c.harness, c.detail))
            .collect();
        let desktop = report.desktop.get_or_insert_with(|| check_desktop_health(None));
        desktop.harness_verification = checks;
        if !failed.is_empty() {
            desktop.ready = false;
            desktop.status = "degraded".into();
            desktop.reason = Some("desktop_harness_verification_failed".into());
            desktop.remediation = Some(format!(
                "One or more local harnesses rejected glade-desktop MCP injection: {}",
                failed.join("; ")
            ));
        }
    }
    render_report(&report, json_output)
}

pub async fn verify_desktop_harnesses_zero_token() -> Vec<crate::desktop_mcp::HarnessVerification> {
    let codex = crate::desktop_mcp::verify_codex_desktop_mcp_config();
    let claude = crate::desktop_mcp::verify_claude_desktop_mcp_flags();
    let ahp = crate::action::verify_ahp_desktop_mcp_handshake("code", None).await;
    vec![codex, claude, ahp]
}

fn render_report(report: &DoctorReport, json_output: bool) -> Result<String, String> {
    if json_output {
        serde_json::to_string_pretty(report)
            .map_err(|e| format!("failed to serialize doctor report: {e}"))
    } else {
        Ok(format_human_report(report))
    }
}

fn build_report(
    config_path: Option<&Path>,
    target_filter: Option<&str>,
) -> Result<DoctorReport, String> {
    let resolved_path = match config_path {
        Some(p) => Some(p.to_path_buf()),
        None => default_config_path(),
    };

    let (config_exists, config_error, targets_map, desktop) = match &resolved_path {
        Some(path) if path.exists() => match fs::read_to_string(path) {
            Ok(raw) => match toml::from_str::<LooseConfig>(&raw) {
                Ok(parsed) => match crate::config::parse_desktop_config_from_toml(&raw) {
                    Ok(desktop_cfg) => (
                        true,
                        None,
                        parsed.targets,
                        Some(check_desktop_health(desktop_cfg.as_ref())),
                    ),
                    Err(err) => (
                        true,
                        Some(format!("invalid [desktop] in {}: {err}", path.display())),
                        parsed.targets,
                        Some(DesktopHealth {
                            mode: "unknown".into(),
                            confirmation: "local-only".into(),
                            ready: false,
                            status: "degraded".into(),
                            backend: None,
                            verified_features: Vec::new(),
                            harness_verification: Vec::new(),
                            reason: Some("desktop_config_invalid".into()),
                            remediation: Some(err),
                            details: json!({}),
                        }),
                    ),
                },
                Err(err) => (
                    true,
                    Some(format!("invalid {}: {}", path.display(), err.message())),
                    BTreeMap::new(),
                    None,
                ),
            },
            Err(err) => (
                true,
                Some(format!("cannot read {}: {err}", path.display())),
                BTreeMap::new(),
                None,
            ),
        },
        Some(_) => (
            false,
            None,
            BTreeMap::new(),
            Some(check_desktop_health(None)),
        ),
        None => (
            false,
            Some("could not determine default targets.toml path".into()),
            BTreeMap::new(),
            None,
        ),
    };

    let filtered: Vec<(String, LooseTarget)> = targets_map
        .into_iter()
        .filter(|(name, _)| target_filter.is_none_or(|filter| name == filter))
        .collect();

    if let Some(filter) = target_filter
        && filtered.is_empty()
        && config_error.is_none()
    {
        return Err(format!("target {filter:?} not found in targets.toml"));
    }

    // Deduplicate `code agent ps` across AHP targets sharing the same `(code, user_data_dir)`
    // and probe targets in parallel so doctor completes in ~max(target) instead of sum(targets).
    let ahp_cache: Mutex<BTreeMap<(String, Option<String>), Result<Output, String>>> =
        Mutex::new(BTreeMap::new());
    let config_ref = resolved_path.as_deref();
    let targets: Vec<TargetHealth> = thread::scope(|scope| {
        let handles: Vec<_> = filtered
            .iter()
            .map(|(name, target)| {
                let ahp_cache = &ahp_cache;
                scope.spawn(move || check_target(name, target, config_ref, ahp_cache))
            })
            .collect();
        handles
            .into_iter()
            .map(|h| h.join().expect("doctor target probe panicked"))
            .collect()
    });

    Ok(DoctorReport {
        version: env!("CARGO_PKG_VERSION").to_string(),
        config_path: resolved_path.map(|p| p.display().to_string()),
        config_exists,
        config_error,
        targets,
        desktop,
    })
}

fn default_config_path() -> Option<PathBuf> {
    crate::targets::default_config_path()
}

fn run_command_with_timeout(mut cmd: Command, timeout: Duration) -> Result<Output, String> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|err| err.to_string())?;
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stdout_thread = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stdout_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let stderr_thread = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut pipe) = stderr_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_thread.join();
                    let _ = stderr_thread.join();
                    return Err(format!("timed out after {}s", timeout.as_secs()));
                }
                thread::sleep(Duration::from_millis(25));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_thread.join();
                let _ = stderr_thread.join();
                return Err(err.to_string());
            }
        }
    };

    let stdout = stdout_thread.join().unwrap_or_default();
    let stderr = stderr_thread.join().unwrap_or_default();
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

fn check_target(
    name: &str,
    target: &LooseTarget,
    config_path: Option<&Path>,
    ahp_cache: &Mutex<BTreeMap<(String, Option<String>), Result<Output, String>>>,
) -> TargetHealth {
    match target.backend.as_str() {
        "ahp" => check_ahp_target(name, target, config_path, ahp_cache),
        "claude" => check_claude_target(name, target),
        "google" => check_google_target(name, target),
        "codex" => check_codex_target(name, target),
        other => TargetHealth {
            name: name.to_string(),
            backend: other.to_string(),
            domain: target.domain.clone(),
            model: target.model.clone(),
            ready: false,
            status: "degraded".into(),
            reason: Some(format!("unsupported_backend:{other}")),
            remediation: Some("Use backend = \"ahp\" | \"claude\" | \"google\" | \"codex\"".into()),
            usage: None,
            details: json!({}),
        },
    }
}

pub(crate) fn resolve_vscode_cli(requested: &str) -> Result<PathBuf, String> {
    let path = env::var_os("PATH");
    let dirs: Vec<_> = path
        .as_deref()
        .into_iter()
        .flat_map(env::split_paths)
        .collect();
    let mut applications = Vec::new();
    if cfg!(target_os = "macos") {
        applications.push(PathBuf::from("/Applications"));
        if let Some(home) = env::var_os("HOME") {
            applications.push(PathBuf::from(home).join("Applications"));
        }
    }
    find_vscode_cli(requested, &dirs, &applications)
        .ok_or_else(|| format!("VS Code CLI `{requested}` not found or not executable. Install VS Code, add its CLI to PATH, or set the target's `code` to its executable path."))
}

fn find_vscode_cli(requested: &str, dirs: &[PathBuf], applications: &[PathBuf]) -> Option<PathBuf> {
    let explicit = Path::new(requested);
    let name = if explicit.components().count() > 1 {
        if is_executable_file(explicit) {
            return std::path::absolute(explicit).ok();
        }
        // Older macOS configurations pinned VS Code's optional shell symlink.
        if applications.is_empty() || requested != "/usr/local/bin/code" {
            return None;
        }
        "code"
    } else {
        requested
    };
    let fallback = (name == "code" && !applications.is_empty()).then_some("code-insiders");
    for cli in std::iter::once(name).chain(fallback) {
        for dir in dirs {
            let candidate = dir.join(cli);
            if is_executable_file(&candidate) {
                return std::path::absolute(candidate).ok();
            }
            #[cfg(windows)]
            for ext in ["exe", "cmd", "bat"] {
                let candidate = candidate.with_extension(ext);
                if is_executable_file(&candidate) {
                    return std::path::absolute(candidate).ok();
                }
            }
        }
        let app = match cli {
            "code" => "Visual Studio Code.app",
            "code-insiders" => "Visual Studio Code - Insiders.app",
            _ => continue,
        };
        for root in applications {
            let candidate = root.join(app).join("Contents/Resources/app/bin").join(cli);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

fn check_ahp_target(
    name: &str,
    target: &LooseTarget,
    config_path: Option<&Path>,
    ahp_cache: &Mutex<BTreeMap<(String, Option<String>), Result<Output, String>>>,
) -> TargetHealth {
    let saved_chat = target.assignment.as_ref().and_then(|saved| {
        let dir = config_path.and_then(Path::parent)?;
        crate::assignment::saved_chat(&dir.join(&saved.config), &dir.join(&saved.receipt)).ok()
    });
    let code_bin = saved_chat
        .as_ref()
        .and_then(|c| c.code.as_deref())
        .or(target.code.as_deref())
        .unwrap_or("code");
    let effective_user_data_dir = saved_chat
        .as_ref()
        .and_then(|c| c.user_data_dir.as_deref())
        .or(target.user_data_dir.as_deref());
    let cache_key = (
        code_bin.to_string(),
        effective_user_data_dir.map(str::to_owned),
    );
    let output = {
        let mut cache = ahp_cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = cache.get(&cache_key) {
            cached.clone()
        } else {
            let result = resolve_vscode_cli(code_bin).and_then(|cli| {
                let mut cmd = Command::new(cli);
                cmd.args(["agent", "ps", "--all", "--json"]);
                if let Some(profile) = effective_user_data_dir {
                    cmd.args(["--user-data-dir", profile]);
                }
                run_command_with_timeout(cmd, Duration::from_secs(15)).map_err(|err| {
                    if err.contains("timed out") {
                        format!(
                            "`{code_bin} agent ps` timed out ({err}). VS Code may be busy or starting up; wait and retry."
                        )
                    } else {
                        format!("Check that `{code_bin} agent ps` runs successfully ({err}).")
                    }
                })
            });
            cache.insert(cache_key, result.clone());
            result
        }
    };
    let output = match output {
        Ok(out) => out,
        Err(err) => {
            return TargetHealth {
                name: name.to_string(),
                backend: "ahp".into(),
                domain: target.domain.clone(),
                model: target.model.clone(),
                ready: false,
                status: "degraded".into(),
                reason: Some(if err.contains("timed out") {
                    "vscode_ps_timeout".into()
                } else {
                    "vscode_cli_missing".into()
                }),
                remediation: Some(err),
                usage: None,
                details: json!({ "code": code_bin }),
            };
        }
    };

    if !output.status.success() {
        return TargetHealth {
            name: name.to_string(),
            backend: "ahp".into(),
            domain: target.domain.clone(),
            model: target.model.clone(),
            ready: false,
            status: "degraded".into(),
            reason: Some("vscode_ps_failed".into()),
            remediation: Some("Open VS Code so an Agent Host editor instance is running.".into()),
            usage: None,
            details: json!({
                "code": code_bin,
                "exitCode": output.status.code(),
            }),
        };
    }

    let hosts: Value = serde_json::from_slice(&output.stdout).unwrap_or(Value::Null);
    let instance_id = hosts
        .as_array()
        .and_then(|arr| arr.first())
        .and_then(|h| h["host"]["instanceId"].as_str())
        .map(str::to_owned);

    let Some(instance_id) = instance_id else {
        return TargetHealth {
            name: name.to_string(),
            backend: "ahp".into(),
            domain: target.domain.clone(),
            model: target.model.clone(),
            ready: false,
            status: "degraded".into(),
            reason: Some("no_live_editor".into()),
            remediation: Some("Open a VS Code window so the Agent Host is active.".into()),
            usage: None,
            details: json!({ "code": code_bin }),
        };
    };

    let effective_model = target
        .model
        .clone()
        .or_else(|| saved_chat.as_ref().map(|c| c.model.clone()));

    // Check Vercel VS Code extension status.json if this target uses a Vercel provider model.
    let uses_vercel_provider = is_vercel_provider_model(effective_model.as_deref());
    let mut vercel_status: Option<ReadyVercelProviderStatus> = None;
    if uses_vercel_provider {
        match check_vercel_provider_status(
            name,
            target.domain.as_deref(),
            effective_model.as_deref(),
            &instance_id,
            effective_user_data_dir,
        ) {
            Ok(ready_status) => {
                vercel_status = Some(ready_status);
            }
            Err(unhealthy) => return *unhealthy,
        }
    }

    let mut details = json!({
        "code": code_bin,
        "instanceId": instance_id,
        "vscodeVercelStatusChecked": uses_vercel_provider,
    });
    if let Some(status) = vercel_status {
        details["statusPath"] = json!(status.status_path.display().to_string());
        details["aiGatewayTeamId"] = json!(status.ai_gateway_team_id);
        details["selection"] = json!(status.selection);
    }

    TargetHealth {
        name: name.to_string(),
        backend: "ahp".into(),
        domain: target.domain.clone(),
        model: effective_model,
        ready: true,
        status: "ready".into(),
        reason: None,
        remediation: None,
        usage: None,
        details,
    }
}

const VERCEL_EXTENSION_STORAGE_IDS: &[&str] = &[
    "vercel.vercel-for-vscode",
    "vercel.vercel-for-vscode-internal",
    "vercel.vercel",
    "wycats.vscode-vercel",
];

#[derive(Debug, Clone, PartialEq, Eq)]
struct ReadyVercelProviderStatus {
    status_path: PathBuf,
    ai_gateway_team_id: String,
    selection: String,
}

fn is_vercel_provider_model(model: Option<&str>) -> bool {
    model.is_some_and(|m| m.starts_with("vercel/") || m.starts_with("vscode-vercel/"))
}

fn vercel_status_candidate_paths(user_data_dir: Option<&str>) -> Option<Vec<PathBuf>> {
    let base = if let Some(dir) = user_data_dir {
        PathBuf::from(dir)
    } else {
        #[cfg(target_os = "macos")]
        {
            env::var_os("HOME").map(|h| PathBuf::from(h).join("Library/Application Support/Code"))?
        }
        #[cfg(windows)]
        {
            env::var_os("APPDATA").map(|a| PathBuf::from(a).join("Code"))?
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            env::var_os("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .or_else(|| env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))?
                .join("Code")
        }
    };
    let global_storage = base.join("User").join("globalStorage");
    Some(
        VERCEL_EXTENSION_STORAGE_IDS
            .iter()
            .map(|id| global_storage.join(id).join("status.json"))
            .collect(),
    )
}

fn parse_rfc3339_utc(value: Option<&str>) -> Option<chrono::DateTime<chrono::Utc>> {
    chrono::DateTime::parse_from_rfc3339(value?)
        .ok()
        .map(|dt| dt.with_timezone(&chrono::Utc))
}

fn select_vercel_status_candidate(candidates: &[PathBuf]) -> Option<(PathBuf, Option<Value>)> {
    let mut existing: Vec<(usize, PathBuf, Option<Value>)> = candidates
        .iter()
        .enumerate()
        .filter(|(_, p)| p.exists())
        .map(|(idx, p)| {
            let parsed = fs::read_to_string(p)
                .ok()
                .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
            (idx, p.clone(), parsed)
        })
        .collect();

    if existing.is_empty() {
        return None;
    }

    // Prefer readable schemaVersion == 2 over older/unreadable files, then readable JSON over
    // corrupt JSON, then newest valid RFC 3339 updatedAt, breaking ties deterministically in
    // candidate order (`vercel.vercel-for-vscode` -> `vercel.vercel-for-vscode-internal` ->
    // `vercel.vercel` -> `wycats.vscode-vercel`).
    existing.sort_by(|a, b| {
        let a_is_v2 = a
            .2
            .as_ref()
            .is_some_and(|v| v.as_object().is_some_and(|o| o.get("schemaVersion").and_then(Value::as_u64) == Some(2)));
        let b_is_v2 = b
            .2
            .as_ref()
            .is_some_and(|v| v.as_object().is_some_and(|o| o.get("schemaVersion").and_then(Value::as_u64) == Some(2)));
        let a_parsed = a.2.is_some();
        let b_parsed = b.2.is_some();
        let a_updated = parse_rfc3339_utc(a.2.as_ref().and_then(|v| v.get("updatedAt")).and_then(Value::as_str));
        let b_updated = parse_rfc3339_utc(b.2.as_ref().and_then(|v| v.get("updatedAt")).and_then(Value::as_str));
        b_is_v2
            .cmp(&a_is_v2)
            .then_with(|| b_parsed.cmp(&a_parsed))
            .then_with(|| b_updated.cmp(&a_updated))
            .then_with(|| a.0.cmp(&b.0))
    });

    let (_, path, parsed) = existing.remove(0);
    Some((path, parsed))
}

fn is_valid_vercel_account_state(state: &str) -> bool {
    matches!(
        state,
        "signed-out"
            | "active"
            | "action-required"
            | "temporarily-unavailable"
            | "rotation-indeterminate"
            | "state-unavailable"
            | "state-newer-version"
    )
}

fn is_valid_vercel_required_action(action: &str) -> bool {
    matches!(
        action,
        "sign-in" | "authorize-team" | "select-team" | "repair-team-preference"
    )
}

fn is_valid_vercel_selection(selection: &str) -> bool {
    matches!(selection, "explicit" | "automatic")
}

fn remediation_for_vercel_required_action(
    required_action: Option<&str>,
    ai_gateway_team_id: Option<&str>,
) -> String {
    match required_action {
        Some("sign-in") => {
            "Run 'Vercel: Configure' in VS Code and sign in to your Vercel account.".into()
        }
        Some("authorize-team") => match ai_gateway_team_id {
            Some(team_id) => format!(
                "Run 'Vercel: Configure' in VS Code and click 'Authorize with SSO' for AI Gateway team {team_id}."
            ),
            None => {
                "Run 'Vercel: Configure' in VS Code and click 'Authorize with SSO' for your AI Gateway team.".into()
            }
        },
        Some("select-team") => {
            "Run 'Vercel: Configure' in VS Code and select an AI Gateway team in Account & billing (or set vercel.aiGatewayTeam).".into()
        }
        Some("repair-team-preference") => {
            "Run 'Vercel: Configure' in VS Code to repair or clear an invalid vercel.aiGatewayTeam setting.".into()
        }
        Some(_) => {
            "Run 'Vercel: Configure' in VS Code to review your Vercel account and AI Gateway team.".into()
        }
        None => {
            "Run 'Vercel: Configure' in VS Code and click Refresh to verify your Vercel account and AI Gateway team.".into()
        }
    }
}

fn invalid_vercel_status(
    name: &str,
    domain: Option<&str>,
    effective_model: Option<&str>,
    instance_id: &str,
    status_path: &Path,
    remediation: &str,
    provider_status: Option<&Value>,
) -> Box<TargetHealth> {
    let mut details = json!({
        "instanceId": instance_id,
        "statusPath": status_path.display().to_string(),
    });
    if let Some(parsed) = provider_status {
        details["providerStatus"] = parsed.clone();
    }
    Box::new(TargetHealth {
        name: name.to_string(),
        backend: "ahp".into(),
        domain: domain.map(str::to_owned),
        model: effective_model.map(str::to_owned),
        ready: false,
        status: "unknown".into(),
        reason: Some("provider_status_invalid".into()),
        remediation: Some(remediation.into()),
        usage: None,
        details,
    })
}

fn check_vercel_provider_status(
    name: &str,
    domain: Option<&str>,
    effective_model: Option<&str>,
    instance_id: &str,
    user_data_dir: Option<&str>,
) -> Result<ReadyVercelProviderStatus, Box<TargetHealth>> {
    let Some(candidates) = vercel_status_candidate_paths(user_data_dir) else {
        return Err(Box::new(TargetHealth {
            name: name.to_string(),
            backend: "ahp".into(),
            domain: domain.map(str::to_owned),
            model: effective_model.map(str::to_owned),
            ready: false,
            status: "unknown".into(),
            reason: Some("provider_status_path_unknown".into()),
            remediation: Some(
                "Set user_data_dir on the target or ensure VS Code globalStorage is accessible.".into(),
            ),
            usage: None,
            details: json!({ "instanceId": instance_id }),
        }));
    };

    let Some((status_path, parsed_opt)) = select_vercel_status_candidate(&candidates) else {
        let candidate_strings: Vec<String> = candidates
            .iter()
            .map(|p| p.display().to_string())
            .collect();
        return Err(Box::new(TargetHealth {
            name: name.to_string(),
            backend: "ahp".into(),
            domain: domain.map(str::to_owned),
            model: effective_model.map(str::to_owned),
            ready: false,
            status: "unknown".into(),
            reason: Some("provider_status_missing".into()),
            remediation: Some(
                "Reload VS Code with the updated Vercel extension so it writes status.json.".into(),
            ),
            usage: None,
            details: json!({
                "instanceId": instance_id,
                "statusPath": candidate_strings.first().cloned().unwrap_or_default(),
                "statusPaths": candidate_strings,
            }),
        }));
    };

    let Some(parsed) = parsed_opt else {
        return Err(invalid_vercel_status(
            name,
            domain,
            effective_model,
            instance_id,
            &status_path,
            "Reload VS Code with the updated Vercel extension so it writes valid status.json.",
            None,
        ));
    };

    let Some(obj) = parsed.as_object() else {
        return Err(invalid_vercel_status(
            name,
            domain,
            effective_model,
            instance_id,
            &status_path,
            "Reload VS Code with the updated Vercel extension so status.json contains a valid JSON object.",
            Some(&parsed),
        ));
    };

    let schema_version = obj.get("schemaVersion").and_then(Value::as_u64);
    if schema_version != Some(2) {
        let remediation = if schema_version == Some(1) {
            "VS Code wrote legacy status.json v1. Update the Vercel VS Code extension and reload VS Code so it writes status.json v2."
        } else {
            "Update glade-worker or the Vercel VS Code extension to matching status.json v2."
        };
        return Err(Box::new(TargetHealth {
            name: name.to_string(),
            backend: "ahp".into(),
            domain: domain.map(str::to_owned),
            model: effective_model.map(str::to_owned),
            ready: false,
            status: "unknown".into(),
            reason: Some("provider_status_schema_unsupported".into()),
            remediation: Some(remediation.into()),
            usage: None,
            details: json!({
                "instanceId": instance_id,
                "statusPath": status_path.display().to_string(),
                "schemaVersion": parsed["schemaVersion"],
            }),
        }));
    }

    let Some(ready) = obj.get("ready").and_then(Value::as_bool) else {
        return Err(invalid_vercel_status(
            name,
            domain,
            effective_model,
            instance_id,
            &status_path,
            "status.json v2 is missing a boolean `ready` field; reload VS Code to regenerate it.",
            Some(&parsed),
        ));
    };

    let Some(account_state) = obj
        .get("accountState")
        .and_then(Value::as_str)
        .filter(|s| is_valid_vercel_account_state(s))
    else {
        return Err(invalid_vercel_status(
            name,
            domain,
            effective_model,
            instance_id,
            &status_path,
            "status.json v2 has an unrecognized `accountState`; reload VS Code to regenerate it.",
            Some(&parsed),
        ));
    };

    let ai_gateway_team_id = match obj.get("aiGatewayTeamId") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if !s.trim().is_empty() => Some(s.clone()),
        _ => {
            return Err(invalid_vercel_status(
                name,
                domain,
                effective_model,
                instance_id,
                &status_path,
                "status.json v2 has an invalid `aiGatewayTeamId`; reload VS Code to regenerate it.",
                Some(&parsed),
            ));
        }
    };

    let selection = match obj.get("selection") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if is_valid_vercel_selection(s) => Some(s.clone()),
        _ => {
            return Err(invalid_vercel_status(
                name,
                domain,
                effective_model,
                instance_id,
                &status_path,
                "status.json v2 has an invalid `selection`; reload VS Code to regenerate it.",
                Some(&parsed),
            ));
        }
    };

    let required_action = match obj.get("requiredAction") {
        Some(Value::Null) => None,
        Some(Value::String(s)) if is_valid_vercel_required_action(s) => Some(s.as_str()),
        _ => {
            return Err(invalid_vercel_status(
                name,
                domain,
                effective_model,
                instance_id,
                &status_path,
                "status.json v2 has an invalid `requiredAction`; reload VS Code to regenerate it.",
                Some(&parsed),
            ));
        }
    };

    if ready {
        if account_state != "active" || required_action.is_some() {
            return Err(invalid_vercel_status(
                name,
                domain,
                effective_model,
                instance_id,
                &status_path,
                "status.json v2 claims ready=true with an inactive account or pending requiredAction; reload VS Code to regenerate it.",
                Some(&parsed),
            ));
        }
        let (Some(team_id), Some(selection)) = (ai_gateway_team_id, selection) else {
            return Err(invalid_vercel_status(
                name,
                domain,
                effective_model,
                instance_id,
                &status_path,
                "status.json v2 claims ready=true without aiGatewayTeamId and selection; reload VS Code to regenerate it.",
                Some(&parsed),
            ));
        };
        return Ok(ReadyVercelProviderStatus {
            status_path,
            ai_gateway_team_id: team_id,
            selection,
        });
    }

    let action = required_action.unwrap_or_else(|| {
        if account_state == "active" {
            "unavailable"
        } else {
            account_state
        }
    });
    Err(Box::new(TargetHealth {
        name: name.to_string(),
        backend: "ahp".into(),
        domain: domain.map(str::to_owned),
        model: effective_model.map(str::to_owned),
        ready: false,
        status: "degraded".into(),
        reason: Some(format!("provider_unconfigured:{action}")),
        remediation: Some(remediation_for_vercel_required_action(
            required_action,
            ai_gateway_team_id.as_deref(),
        )),
        usage: None,
        details: json!({
            "instanceId": instance_id,
            "statusPath": status_path.display().to_string(),
            "providerStatus": parsed,
        }),
    }))
}

fn check_claude_target(name: &str, target: &LooseTarget) -> TargetHealth {
    if let Some(m) = target.model.as_deref()
        && !crate::claude::is_valid_claude_model(m)
    {
        return TargetHealth {
            name: name.to_string(),
            backend: "claude".into(),
            domain: target.domain.clone(),
            model: target.model.clone(),
            ready: false,
            status: "degraded".into(),
            reason: Some(format!("invalid_model_slug:{m}")),
            remediation: Some(format!(
                "Target {name:?} uses model {m:?}, which is not an explicit `claude-*` slug."
            )),
            usage: None,
            details: json!({ "model": m }),
        };
    }

    // Sanitize billing env vars identically to execution so auth status reflects execution auth.
    let claude_bin = crate::claude::default_claude_bin();
    let mut cmd = Command::new(&claude_bin);
    let _ = crate::env::scrub_command(&mut cmd);
    cmd.args(["auth", "status"]);
    let output = match run_command_with_timeout(cmd, Duration::from_secs(15)) {
        Ok(out) => out,
        Err(err) => {
            let timed_out = err.contains("timed out");
            return TargetHealth {
                name: name.to_string(),
                backend: "claude".into(),
                domain: target.domain.clone(),
                model: target.model.clone(),
                ready: false,
                status: "degraded".into(),
                reason: Some(if timed_out {
                    "claude_auth_status_timeout".into()
                } else {
                    "claude_cli_missing".into()
                }),
                remediation: Some(if timed_out {
                    format!(
                        "`{claude_bin} auth status` timed out ({err}). The Claude Code CLI is installed but slow or busy; wait and retry."
                    )
                } else {
                    format!("Install Claude Code CLI ({claude_bin}) on PATH ({err}).")
                }),
                usage: None,
                details: json!({}),
            };
        }
    };

    if !output.status.success() {
        return TargetHealth {
            name: name.to_string(),
            backend: "claude".into(),
            domain: target.domain.clone(),
            model: target.model.clone(),
            ready: false,
            status: "degraded".into(),
            reason: Some("claude_auth_status_failed".into()),
            remediation: Some("Run `claude auth login` to sign in with first-party Claude.ai.".into()),
            usage: None,
            details: json!({ "exitCode": output.status.code() }),
        };
    }

    let parsed: Value = serde_json::from_slice(&output.stdout).unwrap_or(Value::Null);
    let logged_in = parsed["loggedIn"].as_bool().unwrap_or(false);
    let auth_method = parsed["authMethod"].as_str().unwrap_or("unknown");
    let api_provider = parsed["apiProvider"].as_str().unwrap_or("unknown");

    if !logged_in {
        return TargetHealth {
            name: name.to_string(),
            backend: "claude".into(),
            domain: target.domain.clone(),
            model: target.model.clone(),
            ready: false,
            status: "degraded".into(),
            reason: Some("claude_not_logged_in".into()),
            remediation: Some("Run `claude auth login` to sign in.".into()),
            usage: None,
            details: parsed,
        };
    }

    // Match claude.rs unconditionally: only first-party claude.ai subscription auth is supported.
    if let Some(configured) = target.auth_method.as_deref()
        && configured != "claude.ai"
    {
        return TargetHealth {
            name: name.to_string(),
            backend: "claude".into(),
            domain: target.domain.clone(),
            model: target.model.clone(),
            ready: false,
            status: "degraded".into(),
            reason: Some(format!("unsupported_auth_method:{configured}")),
            remediation: Some(
                "Claude runner only supports first-party `claude.ai` subscription auth; remove unsupported `auth_method` override."
                    .into(),
            ),
            usage: None,
            details: parsed,
        };
    }

    if auth_method != "claude.ai" || api_provider != "firstParty" {
        return TargetHealth {
            name: name.to_string(),
            backend: "claude".into(),
            domain: target.domain.clone(),
            model: target.model.clone(),
            ready: false,
            status: "degraded".into(),
            reason: Some(format!(
                "auth_method_mismatch:expected=claude.ai/firstParty,actual={auth_method}/{api_provider}"
            )),
            remediation: Some(format!(
                "Target {name:?} requires first-party `claude.ai` subscription auth, but `claude auth status` reports {auth_method:?}/{api_provider:?}. Sign in with `claude auth login`."
            )),
            usage: None,
            details: parsed,
        };
    }

    TargetHealth {
        name: name.to_string(),
        backend: "claude".into(),
        domain: target.domain.clone(),
        model: target.model.clone(),
        ready: true,
        status: "ready".into(),
        reason: None,
        remediation: None,
        usage: None,
        details: json!({
            "loggedIn": logged_in,
            "authMethod": auth_method,
            "apiProvider": api_provider,
        }),
    }
}

fn check_google_target(name: &str, target: &LooseTarget) -> TargetHealth {
    if let Some(m) = target.model.as_deref()
        && !crate::google::is_valid_gemini_model(m)
    {
        return TargetHealth {
            name: name.to_string(),
            backend: "google".into(),
            domain: target.domain.clone(),
            model: target.model.clone(),
            ready: false,
            status: "degraded".into(),
            reason: Some(format!("invalid_model_slug:{m}")),
            remediation: Some(format!(
                "Target {name:?} uses model {m:?}, which is not an explicit `gemini-*` slug (run `agy models`)."
            )),
            usage: None,
            details: json!({ "model": m }),
        };
    }
    let mut agy_ver_cmd = Command::new("agy");
    let _ = crate::env::scrub_command(&mut agy_ver_cmd);
    agy_ver_cmd.arg("--version");
    let output = match run_command_with_timeout(agy_ver_cmd, Duration::from_secs(15)) {
        Ok(out) => out,
        Err(err) => {
            let timed_out = err.contains("timed out");
            return TargetHealth {
                name: name.to_string(),
                backend: "google".into(),
                domain: target.domain.clone(),
                model: target.model.clone(),
                ready: false,
                status: "degraded".into(),
                reason: Some(if timed_out {
                    "agy_cli_timeout".into()
                } else {
                    "agy_cli_missing".into()
                }),
                remediation: Some(if timed_out {
                    format!(
                        "`agy --version` timed out ({err}). The Antigravity CLI is installed but slow or busy; wait and retry."
                    )
                } else {
                    format!("Install Antigravity CLI (`agy`) on PATH ({err}).")
                }),
                usage: None,
                details: json!({}),
            };
        }
    };
    if !output.status.success() {
        return TargetHealth {
            name: name.to_string(),
            backend: "google".into(),
            domain: target.domain.clone(),
            model: target.model.clone(),
            ready: false,
            status: "degraded".into(),
            reason: Some("agy_cli_error".into()),
            remediation: Some("Verify `agy --version` succeeds on PATH.".into()),
            usage: None,
            details: json!({ "exitCode": output.status.code() }),
        };
    }

    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let usage = probe_agy_usage();
    TargetHealth {
        name: name.to_string(),
        backend: "google".into(),
        domain: target.domain.clone(),
        model: target.model.clone(),
        ready: true,
        status: "ready".into(),
        reason: None,
        remediation: None,
        usage,
        details: json!({ "agyVersion": version }),
    }
}

fn probe_agy_usage() -> Option<TargetUsage> {
    let probe = crate::google::run_agy_usage_probe(None, std::time::Duration::from_secs(6)).ok()?;
    if !probe.success {
        return None;
    }
    parse_usage_json("agy usage", &probe.stdout)
        .or_else(|| parse_usage_text("agy usage", &probe.stdout))
}

/// Parse structured JSON from `agy usage --json` when an account exposes quota windows.
fn parse_usage_json(source: &str, text: &str) -> Option<TargetUsage> {
    let parsed: Value = serde_json::from_str(text.trim()).ok()?;
    let mut windows = Vec::new();
    let items = parsed
        .get("windows")
        .and_then(Value::as_array)
        .or_else(|| parsed.get("quotas").and_then(Value::as_array))
        .or_else(|| parsed.as_array())?;
    for item in items {
        let Some(obj) = item.as_object() else {
            continue;
        };
        let label = obj
            .get("label")
            .or_else(|| obj.get("window"))
            .or_else(|| obj.get("name"))
            .and_then(Value::as_str)
            .map(str::to_string)?;
        let used_percent = obj
            .get("usedPercent")
            .or_else(|| obj.get("used_percent"))
            .and_then(Value::as_f64)
            .map(|v| v.round().clamp(0.0, 100.0) as u8);
        let remaining_percent = obj
            .get("remainingPercent")
            .or_else(|| obj.get("remaining_percent"))
            .and_then(Value::as_f64)
            .map(|v| v.round().clamp(0.0, 100.0) as u8)
            .or_else(|| used_percent.map(|u| 100u8.saturating_sub(u)));
        let used_percent = used_percent
            .or_else(|| remaining_percent.map(|r| 100u8.saturating_sub(r)));
        let resets_at = obj
            .get("resetsAt")
            .or_else(|| obj.get("resets_at"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let resets_in = obj
            .get("resetsIn")
            .or_else(|| obj.get("resets_in"))
            .and_then(Value::as_str)
            .map(str::to_string);
        if used_percent.is_some() || resets_at.is_some() || resets_in.is_some() {
            windows.push(UsageWindow {
                label,
                used_percent,
                remaining_percent,
                resets_at,
                resets_in,
            });
        }
    }
    if windows.is_empty() {
        return None;
    }
    Some(TargetUsage {
        source: source.to_string(),
        windows,
        observed_at: Some(crate::provider_io::now_iso()),
    })
}

/// Best-effort parser for CLI usage/quota text lines (e.g. `5h: 78% used (resets at 2026-12-13T18:00:00Z)`
/// or `Weekly quota: 41% used, resets in 3d 4h`). Returns `None` if no window lines are present.
pub fn parse_usage_text(source: &str, text: &str) -> Option<TargetUsage> {
    let mut windows = Vec::new();
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        // Only inspect the prefix before any "resets ..." clause when classifying window labels,
        // so "5h quota ... resets in 1 day" is never misclassified as daily.
        let lower_full = line.to_ascii_lowercase();
        let label_region = match lower_full.find("resets ") {
            Some(idx) => &lower_full[..idx],
            None => lower_full.as_str(),
        };
        let label = if label_region.contains("5h")
            || label_region.contains("5-hour")
            || label_region.contains("5 hour")
        {
            Some("5h")
        } else if label_region.contains("week")
            || label_region.contains("7d")
            || label_region.contains("7-day")
        {
            Some("weekly")
        } else if label_region.contains("day")
            || label_region.contains("24h")
            || label_region.contains("daily")
        {
            Some("daily")
        } else if label_region.contains("month") || label_region.contains("30d") {
            Some("monthly")
        } else {
            None
        };
        let Some(label) = label else {
            continue;
        };

        let (used_percent, remaining_percent) = extract_percent_with_direction(line);
        let (resets_at, resets_in) = extract_reset_info(line);
        if used_percent.is_some() || resets_at.is_some() || resets_in.is_some() {
            windows.push(UsageWindow {
                label: label.to_string(),
                used_percent,
                remaining_percent,
                resets_at,
                resets_in,
            });
        }
    }
    if windows.is_empty() {
        return None;
    }
    Some(TargetUsage {
        source: source.to_string(),
        windows,
        observed_at: Some(crate::provider_io::now_iso()),
    })
}

fn extract_percent_with_direction(line: &str) -> (Option<u8>, Option<u8>) {
    let bytes = line.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] == b'%' {
            let mut start = i;
            let mut seen_dot = false;
            while start > 0 {
                let prev = bytes[start - 1];
                if prev.is_ascii_digit() {
                    start -= 1;
                } else if prev == b'.' && !seen_dot && start >= 2 && bytes[start - 2].is_ascii_digit() {
                    seen_dot = true;
                    start -= 1;
                } else {
                    break;
                }
            }
            if start < i
                && let Ok(val_f) = line[start..i].parse::<f64>()
                && (0.0..=100.0).contains(&val_f)
            {
                let p = val_f.round() as u8;
                // Check the immediate token after `%` to bind direction to THIS number.
                let after = line[i + 1..].trim_start().to_ascii_lowercase();
                if after.starts_with("remaining") || after.starts_with("left") {
                    return (Some(100u8.saturating_sub(p)), Some(p));
                }
                return (Some(p), Some(100u8.saturating_sub(p)));
            }
        }
    }
    (None, None)
}

fn extract_reset_info(line: &str) -> (Option<String>, Option<String>) {
    let lower = line.to_ascii_lowercase();
    if let Some(idx) = lower.find("resets at ") {
        let rest = line[idx + "resets at ".len()..]
            .trim()
            .trim_end_matches([')', '.', ',']);
        if !rest.is_empty() {
            return (Some(rest.to_string()), None);
        }
    }
    if let Some(idx) = lower.find("resets in ") {
        let rest = line[idx + "resets in ".len()..]
            .trim()
            .trim_end_matches([')', '.', ',']);
        if !rest.is_empty() {
            return (None, Some(rest.to_string()));
        }
    }
    (None, None)
}

pub fn check_codex_target_paths(
    name: &str,
    domain: Option<&str>,
    model: Option<&str>,
    codex_home: &Path,
) -> TargetHealth {
    let config_file = codex_home.join("config.toml");
    let config = if config_file.exists() {
        let raw = match fs::read_to_string(&config_file) {
            Ok(raw) => raw,
            Err(err) => {
                return TargetHealth {
                    name: name.to_string(),
                    backend: "codex".into(),
                    domain: domain.map(str::to_owned),
                    model: model.map(str::to_owned),
                    ready: false,
                    status: "degraded".into(),
                    reason: Some("codex_config_unreadable".into()),
                    remediation: Some(format!("Cannot read {}: {err}", config_file.display())),
                    usage: None,
                    details: json!({ "codexHome": codex_home.display().to_string() }),
                };
            }
        };
        match toml::from_str::<CodexConfig>(&raw) {
            Ok(parsed) => Some(parsed),
            Err(err) => {
                return TargetHealth {
                    name: name.to_string(),
                    backend: "codex".into(),
                    domain: domain.map(str::to_owned),
                    model: model.map(str::to_owned),
                    ready: false,
                    status: "degraded".into(),
                    reason: Some("codex_config_invalid".into()),
                    remediation: Some(format!(
                        "Fix invalid TOML in {}: {}",
                        config_file.display(),
                        err.message()
                    )),
                    usage: None,
                    details: json!({ "codexHome": codex_home.display().to_string() }),
                };
            }
        }
    } else {
        None
    };

    if let Some(cfg) = &config
        && let Some(provider_name) = &cfg.model_provider
        && let Some(provider) = cfg.model_providers.get(provider_name)
        && let Some(env_key) = &provider.env_key
        && env::var(env_key).map(|v| v.trim().is_empty()).unwrap_or(true)
    {
        return TargetHealth {
            name: name.to_string(),
            backend: "codex".into(),
            domain: domain.map(str::to_owned),
            model: model.map(str::to_owned),
            ready: false,
            status: "degraded".into(),
            reason: Some(format!("missing_env_key:{env_key}")),
            remediation: Some(format!(
                "Provider {provider_name:?} requires environment variable {env_key}, which is not set in this shell (prefer VS Code AHP for Gateway targets)."
            )),
            usage: None,
            details: json!({
                "codexHome": codex_home.display().to_string(),
                "provider": provider_name,
                "envKey": env_key,
                "baseUrl": provider.base_url,
            }),
        };
    }

    // Check models_cache.json for context_window metadata to prevent compaction loops.
    if let Some(requested_model) = model {
        let cache_file = codex_home.join("models_cache.json");
        let cache_status = check_codex_model_cache(&cache_file, requested_model);
        if let Err(reason) = cache_status {
            return TargetHealth {
                name: name.to_string(),
                backend: "codex".into(),
                domain: domain.map(str::to_owned),
                model: Some(requested_model.to_string()),
                ready: false,
                status: "degraded".into(),
                reason: Some(format!("model_metadata_missing:{requested_model}")),
                remediation: Some(format!(
                    "{reason} Use a cached model slug or route through VS Code AHP to avoid context-window compaction loops."
                )),
                usage: None,
                details: json!({
                    "codexHome": codex_home.display().to_string(),
                    "modelsCache": cache_file.display().to_string(),
                }),
            };
        }
    }

    TargetHealth {
        name: name.to_string(),
        backend: "codex".into(),
        domain: domain.map(str::to_owned),
        model: model.map(str::to_owned),
        ready: true,
        status: "ready".into(),
        reason: None,
        remediation: None,
        usage: None,
        details: json!({
            "codexHome": codex_home.display().to_string(),
        }),
    }
}

fn check_codex_target(name: &str, target: &LooseTarget) -> TargetHealth {
    let mut codex_ver_cmd = Command::new("codex");
    let _ = crate::env::scrub_command(&mut codex_ver_cmd);
    codex_ver_cmd.arg("--version");
    let codex_ver = run_command_with_timeout(codex_ver_cmd, Duration::from_secs(15));
    match codex_ver {
        Ok(out) if out.status.success() => {}
        Ok(out) => {
            return TargetHealth {
                name: name.to_string(),
                backend: "codex".into(),
                domain: target.domain.clone(),
                model: target.model.clone(),
                ready: false,
                status: "degraded".into(),
                reason: Some("codex_cli_error".into()),
                remediation: Some("Verify `codex --version` succeeds on PATH.".into()),
                usage: None,
                details: json!({ "exitCode": out.status.code() }),
            };
        }
        Err(err) => {
            let timed_out = err.contains("timed out");
            return TargetHealth {
                name: name.to_string(),
                backend: "codex".into(),
                domain: target.domain.clone(),
                model: target.model.clone(),
                ready: false,
                status: "degraded".into(),
                reason: Some(if timed_out {
                    "codex_cli_timeout".into()
                } else {
                    "codex_cli_missing".into()
                }),
                remediation: Some(if timed_out {
                    format!(
                        "`codex --version` timed out ({err}). The Codex CLI is installed but slow or busy; wait and retry."
                    )
                } else {
                    format!("Install `codex` CLI on PATH ({err}).")
                }),
                usage: None,
                details: json!({}),
            };
        }
    }

    let codex_home = target
        .codex_home
        .as_ref()
        .map(PathBuf::from)
        .or_else(|| env::var_os("CODEX_HOME").map(PathBuf::from))
        .or_else(crate::codex::default_codex_home)
        .unwrap_or_else(|| PathBuf::from(".codex"));

    check_codex_target_paths(
        name,
        target.domain.as_deref(),
        target.model.as_deref(),
        &codex_home,
    )
}

fn check_codex_model_cache(cache_file: &Path, requested_model: &str) -> Result<(), String> {
    let raw = fs::read_to_string(cache_file).map_err(|_| {
        format!(
            "Codex model cache not found at {}.",
            cache_file.display()
        )
    })?;
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|_| format!("Codex model cache {} is invalid JSON.", cache_file.display()))?;
    let models = parsed["models"].as_array().ok_or_else(|| {
        format!(
            "Codex model cache {} has no `models` array.",
            cache_file.display()
        )
    })?;
    let entry = models.iter().find(|m| m["slug"].as_str() == Some(requested_model));
    let Some(entry) = entry else {
        return Err(format!(
            "Model {requested_model:?} is not present in {}.",
            cache_file.display()
        ));
    };
    let context_window = entry["context_window"].as_u64().unwrap_or(0);
    if context_window == 0 {
        return Err(format!(
            "Model {requested_model:?} in {} is missing valid `context_window` metadata.",
            cache_file.display()
        ));
    }
    Ok(())
}

fn desktop_degraded(
    cfg: &crate::config::DesktopConfig,
    reason: impl Into<String>,
    remediation: impl Into<String>,
    details: Value,
) -> DesktopHealth {
    DesktopHealth {
        mode: cfg.mode.as_str().into(),
        confirmation: cfg.confirmation.as_str().into(),
        ready: false,
        status: "degraded".into(),
        backend: None,
        verified_features: Vec::new(),
        harness_verification: Vec::new(),
        reason: Some(reason.into()),
        remediation: Some(remediation.into()),
        details,
    }
}

fn desktop_config_summary(cfg: &crate::config::DesktopConfig) -> serde_json::Map<String, Value> {
    let mut map = serde_json::Map::new();
    map.insert(
        "standingGrantCount".into(),
        json!(cfg.standing_grants.len()),
    );
    map.insert("profileRuleCount".into(), json!(cfg.profile_rules.len()));
    map.insert(
        "defaultGrantTtlSeconds".into(),
        json!(cfg.default_grant_ttl_seconds),
    );
    map
}

fn is_valid_feature_slug(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_lowercase()
        && bytes
            .iter()
            .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

fn is_safe_relative_subpath(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return false;
    }
    let path = Path::new(trimmed);
    if path.is_absolute() {
        return false;
    }
    path.components().all(|c| {
        matches!(
            c,
            std::path::Component::CurDir | std::path::Component::Normal(_)
        )
    })
}

fn resolve_package_entrypoint(pkg_json: &Value, default_entry: &str) -> String {
    if let Some(exports) = pkg_json.get("exports") {
        if let Some(s) = exports.as_str() {
            return s.to_string();
        }
        if let Some(root) = exports.get(".") {
            if let Some(s) = root.as_str() {
                return s.to_string();
            }
            if let Some(s) = root
                .get("import")
                .or_else(|| root.get("default"))
                .or_else(|| root.get("require"))
                .and_then(Value::as_str)
            {
                return s.to_string();
            }
        }
    }
    pkg_json
        .get("main")
        .and_then(Value::as_str)
        .unwrap_or(default_entry)
        .to_string()
}

fn is_named_package_dir(dir: &Path, expected_name: &str) -> bool {
    let pkg_path = dir.join("package.json");
    let Ok(raw) = fs::read_to_string(&pkg_path) else {
        return false;
    };
    let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    parsed.get("name").and_then(Value::as_str) == Some(expected_name)
}

fn locate_desktop_package_dir(desktop_pkg_override: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = desktop_pkg_override {
        return dir.join("package.json").is_file().then(|| dir.to_path_buf());
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    let exe_paths: Vec<PathBuf> = env::current_exe()
        .ok()
        .map(|raw| {
            let mut list = vec![raw.clone()];
            if let Ok(canon) = fs::canonicalize(&raw)
                && canon != raw
            {
                list.push(canon);
            }
            list
        })
        .unwrap_or_default();

    // 1. Sibling release archive runtime relative to active binary (`../runtime/node_modules/...`).
    for exe in &exe_paths {
        if let Some(bin_dir) = exe.parent() {
            candidates.push(
                bin_dir
                    .join("runtime")
                    .join("node_modules")
                    .join("@gladeai")
                    .join("glade-board-desktop"),
            );
            if let Some(version_root) = bin_dir.parent() {
                candidates.push(
                    version_root
                        .join("runtime")
                        .join("node_modules")
                        .join("@gladeai")
                        .join("glade-board-desktop"),
                );
                if let Some(grandparent) = version_root.parent() {
                    candidates.push(
                        grandparent
                            .join("runtime")
                            .join("node_modules")
                            .join("@gladeai")
                            .join("glade-board-desktop"),
                    );
                }
            }
        }
    }

    // 2. Managed install `current.json` runtime sibling.
    let mut managed_roots = Vec::new();
    if let Some(env_home) = env::var_os("GLADE_BOARD_HOME").filter(|v| !v.is_empty()) {
        managed_roots.push(PathBuf::from(env_home));
    }
    let home = crate::service::user_home_dir();
    let default_root = crate::service::os_default_glade_board_home(
        crate::service::ServicePlatform::current(),
        &home,
    );
    if !managed_roots.iter().any(|r| r == &default_root) {
        managed_roots.push(default_root);
    }
    for root in managed_roots {
        if let Some(state) = crate::install::read_managed_install_state(&root.join("current.json"))
        {
            if !state.cli_path.is_empty()
                && let Some(runtime_dir) = Path::new(&state.cli_path).parent()
            {
                candidates.push(
                    runtime_dir
                        .join("node_modules")
                        .join("@gladeai")
                        .join("glade-board-desktop"),
                );
            }
            if !state.version.is_empty() {
                candidates.push(
                    root.join("versions")
                        .join(&state.version)
                        .join("runtime")
                        .join("node_modules")
                        .join("@gladeai")
                        .join("glade-board-desktop"),
                );
            }
        }
    }

    // 3. Workspace checkout (`packages/desktop` or hoisted `node_modules/@gladeai/glade-board-desktop`).
    let mut search_starts: Vec<PathBuf> = exe_paths
        .iter()
        .filter_map(|p| p.parent().map(Path::to_path_buf))
        .collect();
    if let Ok(cwd) = env::current_dir() {
        search_starts.push(cwd);
    }
    for start in search_starts {
        for ancestor in start.ancestors() {
            candidates.push(ancestor.join("packages").join("desktop"));
            candidates.push(
                ancestor
                    .join("node_modules")
                    .join("@gladeai")
                    .join("glade-board-desktop"),
            );
        }
    }

    for candidate in candidates {
        if is_named_package_dir(&candidate, "@gladeai/glade-board-desktop") {
            return Some(candidate);
        }
    }
    None
}

fn find_node_module_dir(start_dirs: &[PathBuf], rel_module_path: &[&str]) -> Option<PathBuf> {
    let mut roots = Vec::new();
    for dir in start_dirs {
        roots.push(dir.clone());
        if let Ok(canon) = fs::canonicalize(dir)
            && canon != *dir
        {
            roots.push(canon);
        }
    }
    for root in roots {
        for ancestor in root.ancestors() {
            let mut candidate = ancestor.join("node_modules");
            for seg in rel_module_path {
                candidate.push(seg);
            }
            if candidate.join("package.json").is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn detect_branded_chrome(chrome_bin_override: Option<&Path>) -> Option<&'static str> {
    if let Some(explicit) = chrome_bin_override {
        return is_executable_file(explicit).then_some("override");
    }

    #[cfg(target_os = "macos")]
    {
        let system_chrome =
            Path::new("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
        if is_executable_file(system_chrome) {
            return Some("macos-application");
        }
        if let Some(home) = env::var_os("HOME") {
            let user_chrome = PathBuf::from(home)
                .join("Applications")
                .join("Google Chrome.app")
                .join("Contents")
                .join("MacOS")
                .join("Google Chrome");
            if is_executable_file(&user_chrome) {
                return Some("macos-user-application");
            }
        }
        None
    }

    #[cfg(windows)]
    {
        let roots = [
            env::var_os("ProgramFiles"),
            env::var_os("ProgramFiles(x86)"),
            env::var_os("LocalAppData"),
        ];
        for root in roots.into_iter().flatten() {
            let candidate = PathBuf::from(root)
                .join("Google")
                .join("Chrome")
                .join("Application")
                .join("chrome.exe");
            if is_executable_file(&candidate) {
                return Some("windows-standard");
            }
        }
        None
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        for path in [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/opt/google/chrome/chrome",
        ] {
            if is_executable_file(Path::new(path)) {
                return Some("linux-standard");
            }
        }
        if let Some(path_env) = env::var_os("PATH") {
            for dir in env::split_paths(&path_env) {
                for name in ["google-chrome", "google-chrome-stable"] {
                    if is_executable_file(&dir.join(name)) {
                        return Some("linux-path");
                    }
                }
            }
        }
        None
    }
}

/// Fast static desktop capability and readiness probe (RFC 0008).
/// Never launches Chrome, steals focus, or leaks local filesystem paths into
/// the returned report.
pub fn check_desktop_health(desktop: Option<&crate::config::DesktopConfig>) -> DesktopHealth {
    let pkg_override = env::var_os("GLADE_DESKTOP_PACKAGE_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    let chrome_override = env::var_os("GLADE_CHROME_BIN")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from);
    check_desktop_health_with_overrides(
        desktop,
        pkg_override.as_deref(),
        chrome_override.as_deref(),
    )
}

pub fn check_desktop_health_with_overrides(
    desktop: Option<&crate::config::DesktopConfig>,
    desktop_pkg_override: Option<&Path>,
    chrome_bin_override: Option<&Path>,
) -> DesktopHealth {
    let Some(cfg) = desktop else {
        return DesktopHealth {
            mode: "off".into(),
            confirmation: "local-only".into(),
            ready: false,
            status: "disabled".into(),
            backend: None,
            verified_features: Vec::new(),
            harness_verification: Vec::new(),
            reason: Some("desktop_disabled".into()),
            remediation: None,
            details: json!({}),
        };
    };

    let mut summary = desktop_config_summary(cfg);
    if cfg.mode == crate::config::DesktopMode::Off {
        return DesktopHealth {
            mode: cfg.mode.as_str().into(),
            confirmation: cfg.confirmation.as_str().into(),
            ready: false,
            status: "disabled".into(),
            backend: None,
            verified_features: Vec::new(),
            harness_verification: Vec::new(),
            reason: Some("desktop_disabled".into()),
            remediation: None,
            details: Value::Object(summary),
        };
    }

    if cfg.mode == crate::config::DesktopMode::Desktop {
        return desktop_degraded(
            cfg,
            "desktop_mode_unsupported_v1",
            "Phase 2 native desktop mode (`mode = \"desktop\"`) is not supported in v1; set `[desktop].mode = \"browser\"` or `\"off\"`.",
            Value::Object(summary),
        );
    }

    // 1. Locate `@gladeai/glade-board-desktop`.
    let Some(pkg_dir) = locate_desktop_package_dir(desktop_pkg_override) else {
        return desktop_degraded(
            cfg,
            "desktop_package_missing",
            "Install `@gladeai/glade-board-desktop` (bundled in the release archive or workspace `packages/desktop`) before enabling `[desktop].mode = \"browser\"`.",
            Value::Object(summary),
        );
    };

    // 2. Validate `@gladeai/glade-board-desktop/package.json`, entrypoint, and declared features.
    let pkg_json: Value = match fs::read_to_string(pkg_dir.join("package.json"))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
    {
        Some(v) => v,
        None => {
            return desktop_degraded(
                cfg,
                "desktop_package_invalid",
                "Repair or reinstall `@gladeai/glade-board-desktop`; its package.json could not be parsed.",
                Value::Object(summary),
            );
        }
    };

    let pkg_name = pkg_json.get("name").and_then(Value::as_str);
    let pkg_version = pkg_json
        .get("version")
        .and_then(Value::as_str)
        .filter(|v| !v.trim().is_empty());
    let (Some("@gladeai/glade-board-desktop"), Some(desktop_pkg_version)) = (pkg_name, pkg_version)
    else {
        return desktop_degraded(
            cfg,
            "desktop_package_invalid",
            "Package metadata for `@gladeai/glade-board-desktop` is missing a valid name or version.",
            Value::Object(summary),
        );
    };
    summary.insert(
        "desktopPackageVersion".into(),
        json!(desktop_pkg_version),
    );

    let desktop_entry = resolve_package_entrypoint(&pkg_json, "dist/index.js");
    if !is_safe_relative_subpath(&desktop_entry) || !pkg_dir.join(&desktop_entry).is_file() {
        return desktop_degraded(
            cfg,
            "desktop_entrypoint_missing",
            "Build or reinstall `@gladeai/glade-board-desktop`; its compiled entrypoint is missing.",
            Value::Object(summary),
        );
    }

    let declared_features: Vec<String> = pkg_json
        .get("gladeDesktop")
        .and_then(|g| g.get("verifiedFeatures"))
        .and_then(Value::as_array)
        .map(|arr| {
            let mut out = Vec::new();
            for item in arr {
                if let Some(s) = item.as_str()
                    && is_valid_feature_slug(s)
                    && !out.iter().any(|existing| existing == s)
                {
                    out.push(s.to_string());
                }
            }
            out
        })
        .unwrap_or_default();

    let missing_features: Vec<&str> = REQUIRED_BROWSER_FEATURES
        .iter()
        .copied()
        .filter(|req| !declared_features.iter().any(|f| f == req))
        .collect();
    if !missing_features.is_empty() {
        summary.insert("missingFeatures".into(), json!(missing_features));
        return desktop_degraded(
            cfg,
            format!("missing_required_features:{}", missing_features.join(",")),
            "Upgrade `@gladeai/glade-board-desktop` so it declares all required browser security features.",
            Value::Object(summary),
        );
    }

    // 3. Locate and verify pinned `@playwright/mcp` and `playwright-core`.
    let Some(mcp_dir) = find_node_module_dir(&[pkg_dir.clone()], &["@playwright", "mcp"]) else {
        return desktop_degraded(
            cfg,
            "playwright_mcp_missing",
            format!(
                "Install verified `@playwright/mcp` ({}) alongside `@gladeai/glade-board-desktop`.",
                VERIFIED_PLAYWRIGHT_MCP_VERSIONS.join(", ")
            ),
            Value::Object(summary),
        );
    };

    let mcp_json: Value = match fs::read_to_string(mcp_dir.join("package.json"))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
    {
        Some(v) => v,
        None => {
            return desktop_degraded(
                cfg,
                "playwright_mcp_invalid",
                "Reinstall `@playwright/mcp`; its package.json could not be parsed.",
                Value::Object(summary),
            );
        }
    };
    let mcp_name = mcp_json.get("name").and_then(Value::as_str);
    let mcp_version = mcp_json
        .get("version")
        .and_then(Value::as_str)
        .filter(|v| !v.trim().is_empty());
    let (Some("@playwright/mcp"), Some(mcp_version)) = (mcp_name, mcp_version) else {
        return desktop_degraded(
            cfg,
            "playwright_mcp_invalid",
            "Reinstall `@playwright/mcp`; its package metadata is invalid.",
            Value::Object(summary),
        );
    };
    summary.insert("playwrightMcpVersion".into(), json!(mcp_version));

    if !VERIFIED_PLAYWRIGHT_MCP_VERSIONS.contains(&mcp_version) {
        return desktop_degraded(
            cfg,
            format!("playwright_mcp_version_unverified:{mcp_version}"),
            format!(
                "Pin `@playwright/mcp` to a verified version ({}) or run the live contract test suite before updating the allowlist.",
                VERIFIED_PLAYWRIGHT_MCP_VERSIONS.join(", ")
            ),
            Value::Object(summary),
        );
    }

    let mcp_entry = resolve_package_entrypoint(&mcp_json, "index.js");
    let mcp_entry_source = if is_safe_relative_subpath(&mcp_entry) {
        fs::read_to_string(mcp_dir.join(&mcp_entry)).ok()
    } else {
        None
    };
    if !mcp_entry_source
        .as_deref()
        .is_some_and(|src| src.contains("createConnection"))
    {
        return desktop_degraded(
            cfg,
            "playwright_mcp_embed_missing",
            "Installed `@playwright/mcp` entrypoint does not export `createConnection` for in-process broker embedding.",
            Value::Object(summary),
        );
    }

    let Some(pw_core_dir) =
        find_node_module_dir(&[mcp_dir.clone(), pkg_dir.clone()], &["playwright-core"])
    else {
        return desktop_degraded(
            cfg,
            "playwright_core_missing",
            "Reinstall `@gladeai/glade-board-desktop` so `playwright-core` is present next to `@playwright/mcp`.",
            Value::Object(summary),
        );
    };
    let pw_core_version = fs::read_to_string(pw_core_dir.join("package.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .filter(|v| v.get("name").and_then(Value::as_str) == Some("playwright-core"))
        .and_then(|v| v.get("version").and_then(Value::as_str).map(str::to_owned));
    let Some(pw_core_version) = pw_core_version.filter(|v| !v.trim().is_empty()) else {
        return desktop_degraded(
            cfg,
            "playwright_core_missing",
            "Installed `playwright-core` package metadata is missing or unreadable.",
            Value::Object(summary),
        );
    };
    summary.insert("playwrightCoreVersion".into(), json!(pw_core_version));

    // 4. Verify branded Chrome binary is present on disk (no launch, no focus).
    let Some(chrome_source) = detect_branded_chrome(chrome_bin_override) else {
        summary.insert("chromeFound".into(), json!(false));
        return desktop_degraded(
            cfg,
            "branded_chrome_missing",
            "Install Google Chrome (branded Chrome; Chromium for Testing is not used for authenticated dedicated personas) or set `GLADE_CHROME_BIN` to the Chrome executable.",
            Value::Object(summary),
        );
    };
    summary.insert("chromeFound".into(), json!(true));
    summary.insert("chromeSource".into(), json!(chrome_source));

    let backend = DesktopBackendAttestation {
        name: "@playwright/mcp".into(),
        version: mcp_version.to_string(),
        verified_features: declared_features.clone(),
    };
    DesktopHealth {
        mode: cfg.mode.as_str().into(),
        confirmation: cfg.confirmation.as_str().into(),
        ready: true,
        status: "ready".into(),
        backend: Some(backend),
        verified_features: declared_features,
        harness_verification: Vec::new(),
        reason: None,
        remediation: None,
        details: Value::Object(summary),
    }
}

fn format_human_report(report: &DoctorReport) -> String {
    let mut out = format!("glade-worker doctor (v{})\n", report.version);
    if let Some(path) = &report.config_path {
        out.push_str(&format!(
            "Config: {} ({})\n",
            path,
            if report.config_exists { "found" } else { "missing" }
        ));
    }
    if let Some(err) = &report.config_error {
        out.push_str(&format!("Config error: {err}\n"));
    }
    if report.targets.is_empty() {
        out.push_str("Targets: (none)\n");
    } else {
        for t in &report.targets {
            let badge = match t.status.as_str() {
                "ready" => "READY",
                "unknown" => "UNKNOWN",
                _ => "DEGRADED",
            };
            let model = t.model.as_deref().unwrap_or("-");
            out.push_str(&format!("  [{badge}] {} ({}, model={model})\n", t.name, t.backend));
            if let Some(usage) = &t.usage {
                let summary: Vec<String> = usage
                    .windows
                    .iter()
                    .map(|w| {
                        let pct = w
                            .used_percent
                            .map(|p| format!("{p}% used"))
                            .unwrap_or_else(|| "-".into());
                        let reset = w
                            .resets_at
                            .as_ref()
                            .map(|r| format!(" resets {r}"))
                            .or_else(|| w.resets_in.as_ref().map(|r| format!(" resets in {r}")))
                            .unwrap_or_default();
                        format!("{}: {pct}{reset}", w.label)
                    })
                    .collect();
                if !summary.is_empty() {
                    out.push_str(&format!("          usage:  {}\n", summary.join(" · ")));
                }
            }
            if let Some(reason) = &t.reason {
                out.push_str(&format!("          reason: {reason}\n"));
            }
            if let Some(fix) = &t.remediation {
                out.push_str(&format!("          fix:    {fix}\n"));
            }
        }
    }
    if let Some(desktop) = &report.desktop {
        let badge = match desktop.status.as_str() {
            "ready" => "READY",
            "disabled" => "DISABLED",
            _ => "DEGRADED",
        };
        let backend_label = desktop
            .backend
            .as_ref()
            .map(|b| format!("{}@{}", b.name, b.version))
            .unwrap_or_else(|| "-".into());
        out.push_str(&format!(
            "Desktop:\n  [{badge}] mode={} confirmation={} backend={backend_label}\n",
            desktop.mode, desktop.confirmation
        ));
        if !desktop.verified_features.is_empty() {
            out.push_str(&format!(
                "          features: {}\n",
                desktop.verified_features.join(", ")
            ));
        }
        if !desktop.harness_verification.is_empty() {
            out.push_str("  Desktop Harnesses (zero-token verification):\n");
            for check in &desktop.harness_verification {
                let tag = match check.status.as_str() {
                    "passed" => "PASS",
                    "skipped" => "SKIP",
                    _ => "FAIL",
                };
                out.push_str(&format!(
                    "    [{tag}] {}: {}\n",
                    check.harness, check.detail
                ));
            }
        }
        if let Some(reason) = &desktop.reason {
            out.push_str(&format!("          reason:   {reason}\n"));
        }
        if let Some(fix) = &desktop.remediation {
            out.push_str(&format!("          fix:      {fix}\n"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[cfg(unix)]
    #[test]
    fn vscode_cli_prefers_executable_path_then_application_bundles() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir().unwrap();
        let bins = [dir.path().join("bin")];
        let apps = [dir.path().join("Applications")];
        let on_path = bins[0].join("code");
        let stable = apps[0].join("Visual Studio Code.app/Contents/Resources/app/bin/code");
        let insiders = apps[0]
            .join("Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code-insiders");
        for path in [&on_path, &stable, &insiders] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "").unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(find_vscode_cli("code", &bins, &apps), Some(on_path.clone()));
        fs::set_permissions(&on_path, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(find_vscode_cli("code", &bins, &apps), Some(stable.clone()));
        fs::remove_file(stable).unwrap();
        assert_eq!(find_vscode_cli("code", &bins, &apps), Some(insiders));
        assert_eq!(find_vscode_cli("custom-code", &bins, &apps), None);
    }

    #[test]
    fn doctor_reports_missing_explicit_cli_without_spawn_error() {
        let dir = tempdir().unwrap();
        let target: LooseTarget = serde_json::from_value(json!({
            "backend": "ahp", "code": dir.path().join("missing-code")
        }))
        .unwrap();
        let health = check_ahp_target("editor", &target, None, &Mutex::default());
        assert_eq!(health.reason.as_deref(), Some("vscode_cli_missing"));
        let detail = health.remediation.unwrap();
        assert!(detail.contains("missing-code") && detail.contains("PATH"));
        assert!(!detail.contains("os error"));
    }

    #[test]
    fn codex_doctor_catches_missing_env_key_and_missing_model_metadata() {
        let dir = tempdir().unwrap();
        fs::write(
            dir.path().join("config.toml"),
            r#"
model_provider = "vercel"
[model_providers.vercel]
env_key = "AGENT_DELEGATION_TEST_MISSING_CREDENTIAL_XYZ"
base_url = "https://ai-gateway.vercel.sh/codex/v1"
"#,
        )
        .unwrap();

        let missing_env = check_codex_target_paths(
            "work-astra-cli",
            Some("work"),
            Some("gpt-6.3-astra"),
            dir.path(),
        );
        assert!(!missing_env.ready);
        assert_eq!(
            missing_env.reason.as_deref(),
            Some("missing_env_key:AGENT_DELEGATION_TEST_MISSING_CREDENTIAL_XYZ")
        );

        // Now remove env_key requirement and test missing model_metadata
        fs::write(dir.path().join("config.toml"), "").unwrap();
        fs::write(
            dir.path().join("models_cache.json"),
            r#"{"models":[{"slug":"gpt-6.2-astra","context_window":272000}]}"#,
        )
        .unwrap();

        let missing_model = check_codex_target_paths(
            "personal-astra",
            Some("personal"),
            Some("gpt-6.3-astra"),
            dir.path(),
        );
        assert!(!missing_model.ready);
        assert_eq!(
            missing_model.reason.as_deref(),
            Some("model_metadata_missing:gpt-6.3-astra")
        );

        let ready_model = check_codex_target_paths(
            "personal-astra",
            Some("personal"),
            Some("gpt-6.2-astra"),
            dir.path(),
        );
        assert!(ready_model.ready);
    }

    #[test]
    fn parses_optional_usage_windows_and_reset_timestamps() {
        let sample = "\
5-hour quota: 78% used (resets at 2026-12-13T18:00:00Z)
Weekly quota: 59% remaining, resets in 3d 4h
";
        let usage = parse_usage_text("agy /usage", sample).unwrap();
        assert_eq!(usage.source, "agy /usage");
        assert_eq!(usage.windows.len(), 2);
        assert_eq!(usage.windows[0].label, "5h");
        assert_eq!(usage.windows[0].used_percent, Some(78));
        assert_eq!(usage.windows[0].remaining_percent, Some(22));
        assert_eq!(
            usage.windows[0].resets_at.as_deref(),
            Some("2026-12-13T18:00:00Z")
        );
        assert_eq!(usage.windows[1].label, "weekly");
        assert_eq!(usage.windows[1].used_percent, Some(41));
        assert_eq!(usage.windows[1].remaining_percent, Some(59));
        assert_eq!(usage.windows[1].resets_in.as_deref(), Some("3d 4h"));
    }

    #[test]
    fn run_command_with_timeout_kills_stalled_probe_cleanly() {
        let cmd = if cfg!(windows) {
            let mut c = Command::new("cmd");
            c.args(["/C", "ping -n 6 127.0.0.1 >nul"]);
            c
        } else {
            let mut c = Command::new("sleep");
            c.arg("5");
            c
        };
        let err = run_command_with_timeout(cmd, Duration::from_millis(150)).unwrap_err();
        assert!(err.contains("timed out"), "unexpected error: {err}");
    }

    fn write_desktop_fixture(
        root: &Path,
        features: &[&str],
        mcp_version: &str,
        mcp_exports_create_connection: bool,
        include_pw_core: bool,
    ) -> (PathBuf, PathBuf) {
        let pkg_dir = root.join("desktop-pkg");
        fs::create_dir_all(pkg_dir.join("dist")).unwrap();
        fs::write(pkg_dir.join("dist/index.js"), "export const broker = true;\n").unwrap();
        fs::write(
            pkg_dir.join("package.json"),
            serde_json::to_string_pretty(&json!({
                "name": "@gladeai/glade-board-desktop",
                "version": "0.1.0",
                "exports": { ".": { "import": "./dist/index.js" } },
                "gladeDesktop": { "verifiedFeatures": features }
            }))
            .unwrap(),
        )
        .unwrap();

        let mcp_dir = pkg_dir.join("node_modules/@playwright/mcp");
        fs::create_dir_all(&mcp_dir).unwrap();
        fs::write(
            mcp_dir.join("package.json"),
            serde_json::to_string_pretty(&json!({
                "name": "@playwright/mcp",
                "version": mcp_version,
                "main": "index.js"
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            mcp_dir.join("index.js"),
            if mcp_exports_create_connection {
                "module.exports = { createConnection: () => null };\n"
            } else {
                "module.exports = {};\n"
            },
        )
        .unwrap();

        if include_pw_core {
            let pw_dir = pkg_dir.join("node_modules/playwright-core");
            fs::create_dir_all(&pw_dir).unwrap();
            fs::write(
                pw_dir.join("package.json"),
                serde_json::to_string_pretty(&json!({
                    "name": "playwright-core",
                    "version": "1.67.0-alpha-2026-12-17"
                }))
                .unwrap(),
            )
            .unwrap();
        }

        let chrome_bin = root.join("fake-chrome");
        fs::write(&chrome_bin, "#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(&chrome_bin).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(&chrome_bin, perms).unwrap();
        }

        (pkg_dir, chrome_bin)
    }

    fn browser_mode_config() -> crate::config::DesktopConfig {
        crate::config::parse_desktop_config_from_toml(
            r#"
[desktop]
mode = "browser"
confirmation = "local-only"
profile_root = "/sensitive/local/profile/root"

[[desktop.standing_grants]]
id = "local-dev"
project = "org/app"
surface = "browser-origin"
allowed_origins = ["http://localhost:3000"]
"#,
        )
        .unwrap()
        .unwrap()
    }

    #[test]
    fn desktop_doctor_reports_disabled_and_unsupported_desktop_mode() {
        let none_health = check_desktop_health_with_overrides(None, None, None);
        assert!(!none_health.ready);
        assert_eq!(none_health.status, "disabled");
        assert_eq!(none_health.mode, "off");
        assert_eq!(none_health.reason.as_deref(), Some("desktop_disabled"));

        let off_cfg = crate::config::parse_desktop_config_from_toml("[desktop]\nmode = \"off\"\n")
            .unwrap()
            .unwrap();
        let off_health = check_desktop_health_with_overrides(Some(&off_cfg), None, None);
        assert!(!off_health.ready);
        assert_eq!(off_health.status, "disabled");

        let native_cfg =
            crate::config::parse_desktop_config_from_toml("[desktop]\nmode = \"desktop\"\n")
                .unwrap()
                .unwrap();
        let native_health = check_desktop_health_with_overrides(Some(&native_cfg), None, None);
        assert!(!native_health.ready);
        assert_eq!(native_health.status, "degraded");
        assert_eq!(
            native_health.reason.as_deref(),
            Some("desktop_mode_unsupported_v1")
        );
    }

    #[test]
    fn desktop_doctor_verifies_pinned_backend_features_and_redacts_local_paths() {
        let dir = tempdir().unwrap();
        let cfg = browser_mode_config();
        let verified_ver = VERIFIED_PLAYWRIGHT_MCP_VERSIONS[0];
        let (pkg_dir, chrome_bin) = write_desktop_fixture(
            dir.path(),
            REQUIRED_BROWSER_FEATURES,
            verified_ver,
            true,
            true,
        );

        let ready =
            check_desktop_health_with_overrides(Some(&cfg), Some(&pkg_dir), Some(&chrome_bin));
        assert!(ready.ready, "expected ready, got: {ready:?}");
        assert_eq!(ready.status, "ready");
        assert_eq!(ready.verified_features.len(), REQUIRED_BROWSER_FEATURES.len());
        let backend = ready.backend.as_ref().expect("backend attestation");
        assert_eq!(backend.name, "@playwright/mcp");
        assert_eq!(backend.version, verified_ver);
        assert_eq!(backend.verified_features, ready.verified_features);

        // Serialized health report must never leak local profile_root, package dir, or Chrome binary path.
        let serialized = serde_json::to_string(&ready).unwrap();
        assert!(!serialized.contains("/sensitive/local/profile/root"));
        assert!(!serialized.contains(&pkg_dir.display().to_string()));
        assert!(!serialized.contains(&chrome_bin.display().to_string()));
    }

    #[test]
    fn desktop_doctor_fails_closed_on_missing_package_unverified_version_features_and_chrome() {
        let dir = tempdir().unwrap();
        let cfg = browser_mode_config();
        let verified_ver = VERIFIED_PLAYWRIGHT_MCP_VERSIONS[0];

        // Missing desktop package override
        let missing_pkg = check_desktop_health_with_overrides(
            Some(&cfg),
            Some(&dir.path().join("does-not-exist")),
            None,
        );
        assert!(!missing_pkg.ready);
        assert_eq!(
            missing_pkg.reason.as_deref(),
            Some("desktop_package_missing")
        );

        // Unverified @playwright/mcp version not in allowlist
        let dir_ver = tempdir().unwrap();
        let (pkg_dir, chrome_bin) = write_desktop_fixture(
            dir_ver.path(),
            REQUIRED_BROWSER_FEATURES,
            "99.0.0-unverified",
            true,
            true,
        );
        let unverified =
            check_desktop_health_with_overrides(Some(&cfg), Some(&pkg_dir), Some(&chrome_bin));
        assert!(!unverified.ready);
        assert_eq!(
            unverified.reason.as_deref(),
            Some("playwright_mcp_version_unverified:99.0.0-unverified")
        );

        // Missing required feature
        let dir_feat = tempdir().unwrap();
        let (pkg_dir, chrome_bin) = write_desktop_fixture(
            dir_feat.path(),
            &["playwright-mcp-embed", "private-pipe-launch"],
            verified_ver,
            true,
            true,
        );
        let missing_feat =
            check_desktop_health_with_overrides(Some(&cfg), Some(&pkg_dir), Some(&chrome_bin));
        assert!(!missing_feat.ready);
        assert_eq!(
            missing_feat.reason.as_deref(),
            Some("missing_required_features:cdp-fetch-origin-fence,tool-and-arg-allowlist,blind-handoff")
        );
        assert!(missing_feat.verified_features.is_empty());

        // Missing createConnection export
        let dir_embed = tempdir().unwrap();
        let (pkg_dir, chrome_bin) = write_desktop_fixture(
            dir_embed.path(),
            REQUIRED_BROWSER_FEATURES,
            verified_ver,
            false,
            true,
        );
        let missing_embed =
            check_desktop_health_with_overrides(Some(&cfg), Some(&pkg_dir), Some(&chrome_bin));
        assert!(!missing_embed.ready);
        assert_eq!(
            missing_embed.reason.as_deref(),
            Some("playwright_mcp_embed_missing")
        );

        // Missing playwright-core
        let dir_pw = tempdir().unwrap();
        let (pkg_dir, chrome_bin) = write_desktop_fixture(
            dir_pw.path(),
            REQUIRED_BROWSER_FEATURES,
            verified_ver,
            true,
            false,
        );
        let missing_pw =
            check_desktop_health_with_overrides(Some(&cfg), Some(&pkg_dir), Some(&chrome_bin));
        assert!(!missing_pw.ready);
        assert_eq!(missing_pw.reason.as_deref(), Some("playwright_core_missing"));

        // Missing branded Chrome binary
        let dir_chrome = tempdir().unwrap();
        let (pkg_dir, _) = write_desktop_fixture(
            dir_chrome.path(),
            REQUIRED_BROWSER_FEATURES,
            verified_ver,
            true,
            true,
        );
        let missing_chrome = check_desktop_health_with_overrides(
            Some(&cfg),
            Some(&pkg_dir),
            Some(&dir_chrome.path().join("no-such-chrome")),
        );
        assert!(!missing_chrome.ready);
        assert_eq!(
            missing_chrome.reason.as_deref(),
            Some("branded_chrome_missing")
        );
    }

    #[test]
    fn doctor_run_fails_closed_on_invalid_desktop_config() {
        let dir = tempdir().unwrap();
        let cfg_path = dir.path().join("targets.toml");
        fs::write(
            &cfg_path,
            r#"
[desktop]
mode = "browser"

[[desktop.standing_grants]]
id = "bad"
project = "org/app"
surface = "browser-origin"
allowed_origins = ["https://1password.com"]
"#,
        )
        .unwrap();

        let json_str = run(Some(&cfg_path), None, true).unwrap();
        let parsed: Value = serde_json::from_str(&json_str).unwrap();
        assert!(
            parsed["configError"]
                .as_str()
                .is_some_and(|s| s.contains("1password.com")),
            "expected configError mentioning 1password.com, got: {parsed}"
        );
        assert_eq!(parsed["desktop"]["ready"], json!(false));
        assert_eq!(parsed["desktop"]["status"], json!("degraded"));
        assert_eq!(
            parsed["desktop"]["reason"],
            json!("desktop_config_invalid")
        );
    }

    fn write_vercel_status(user_data_dir: &Path, extension_id: &str, body: &Value) -> PathBuf {
        let dir = user_data_dir
            .join("User")
            .join("globalStorage")
            .join(extension_id);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("status.json");
        fs::write(&path, serde_json::to_string_pretty(body).unwrap()).unwrap();
        path
    }

    #[test]
    fn vercel_provider_model_matches_marketplace_and_legacy_vendor_prefixes() {
        assert!(is_vercel_provider_model(Some("vercel/anthropic/claude-opus-4.6")));
        assert!(is_vercel_provider_model(Some("vscode-vercel/google/gemini-4-neon")));
        assert!(!is_vercel_provider_model(Some("openai/gpt-5")));
        assert!(!is_vercel_provider_model(None));
    }

    #[test]
    fn vercel_status_discovers_both_extension_ids_and_prefers_v2_then_newest() {
        let dir = tempdir().unwrap();
        let user_data = dir.path().to_str().unwrap();

        // Missing in both globalStorage locations
        let missing = check_vercel_provider_status(
            "t",
            None,
            Some("vercel/anthropic/claude-opus-4.6"),
            "inst-1",
            Some(user_data),
        )
        .unwrap_err();
        assert_eq!(missing.status, "unknown");
        assert_eq!(missing.reason.as_deref(), Some("provider_status_missing"));
        assert_eq!(
            missing.details["statusPaths"].as_array().map(Vec::len),
            Some(VERCEL_EXTENSION_STORAGE_IDS.len())
        );

        // Legacy wycats.vscode-vercel only, v2 ready
        let legacy_path = write_vercel_status(
            dir.path(),
            "wycats.vscode-vercel",
            &json!({
                "schemaVersion": 2,
                "accountState": "active",
                "ready": true,
                "aiGatewayTeamId": "team_legacy_preview",
                "selection": "explicit",
                "requiredAction": null,
                "updatedAt": "2026-12-23T10:00:00Z"
            }),
        );
        let ready_legacy = check_vercel_provider_status(
            "t",
            None,
            Some("vercel/anthropic/claude-opus-4.6"),
            "inst-1",
            Some(user_data),
        )
        .unwrap();
        assert_eq!(ready_legacy.status_path, legacy_path);
        assert_eq!(ready_legacy.ai_gateway_team_id, "team_legacy_preview");
        assert_eq!(ready_legacy.selection, "explicit");

        // Corrupt JSON in vercel.vercel while wycats.vscode-vercel has valid v2 -> valid v2 wins
        let marketplace_dir = dir
            .path()
            .join("User")
            .join("globalStorage")
            .join("vercel.vercel");
        fs::create_dir_all(&marketplace_dir).unwrap();
        fs::write(marketplace_dir.join("status.json"), "{ not valid json").unwrap();
        let after_corrupt = check_vercel_provider_status(
            "t",
            None,
            Some("vercel/anthropic/claude-opus-4.6"),
            "inst-1",
            Some(user_data),
        )
        .unwrap();
        assert_eq!(after_corrupt.status_path, legacy_path);
        assert_eq!(after_corrupt.ai_gateway_team_id, "team_legacy_preview");

        // Marketplace vercel.vercel has older v1 while wycats.vscode-vercel has v2 -> prefers v2
        write_vercel_status(
            dir.path(),
            "vercel.vercel",
            &json!({
                "schemaVersion": 1,
                "ready": true,
                "updatedAt": "2026-12-24T10:00:00Z"
            }),
        );
        let after_v1 = check_vercel_provider_status(
            "t",
            None,
            Some("vercel/anthropic/claude-opus-4.6"),
            "inst-1",
            Some(user_data),
        )
        .unwrap();
        assert_eq!(after_v1.status_path, legacy_path);
        assert_eq!(after_v1.ai_gateway_team_id, "team_legacy_preview");

        // Fractional-second RFC 3339 timestamp (`12:00:00.500Z`) beats whole-second (`12:00:00Z`)
        // and earlier timezone-shifted instant (`13:00:00+02:00` == `11:00:00Z`)
        write_vercel_status(
            dir.path(),
            "wycats.vscode-vercel",
            &json!({
                "schemaVersion": 2,
                "accountState": "active",
                "ready": true,
                "aiGatewayTeamId": "team_whole_second",
                "selection": "explicit",
                "requiredAction": null,
                "updatedAt": "2026-12-24T12:00:00Z"
            }),
        );
        let marketplace_path = write_vercel_status(
            dir.path(),
            "vercel.vercel",
            &json!({
                "schemaVersion": 2,
                "accountState": "active",
                "ready": true,
                "aiGatewayTeamId": "team_fractional_newer",
                "selection": "automatic",
                "requiredAction": null,
                "updatedAt": "2026-12-24T12:00:00.500Z"
            }),
        );
        let after_fractional = check_vercel_provider_status(
            "t",
            None,
            Some("vercel/anthropic/claude-opus-4.6"),
            "inst-1",
            Some(user_data),
        )
        .unwrap();
        assert_eq!(after_fractional.status_path, marketplace_path);
        assert_eq!(after_fractional.ai_gateway_team_id, "team_fractional_newer");
        assert_eq!(after_fractional.selection, "automatic");

        // Offset timestamp representing an earlier UTC instant loses to a later UTC instant
        write_vercel_status(
            dir.path(),
            "vercel.vercel",
            &json!({
                "schemaVersion": 2,
                "accountState": "active",
                "ready": true,
                "aiGatewayTeamId": "team_offset_earlier",
                "selection": "automatic",
                "requiredAction": null,
                "updatedAt": "2026-12-24T13:00:00+02:00"
            }),
        );
        let after_offset = check_vercel_provider_status(
            "t",
            None,
            Some("vercel/anthropic/claude-opus-4.6"),
            "inst-1",
            Some(user_data),
        )
        .unwrap();
        assert_eq!(after_offset.status_path, legacy_path);
        assert_eq!(after_offset.ai_gateway_team_id, "team_whole_second");

        // Equal updatedAt breaks ties in favor of vercel.vercel over wycats.vscode-vercel
        write_vercel_status(
            dir.path(),
            "vercel.vercel",
            &json!({
                "schemaVersion": 2,
                "accountState": "active",
                "ready": true,
                "aiGatewayTeamId": "team_tie_marketplace",
                "selection": "explicit",
                "requiredAction": null,
                "updatedAt": "2026-12-24T12:00:00Z"
            }),
        );
        let after_tie = check_vercel_provider_status(
            "t",
            None,
            Some("vercel/anthropic/claude-opus-4.6"),
            "inst-1",
            Some(user_data),
        )
        .unwrap();
        assert_eq!(after_tie.status_path, marketplace_path);
        assert_eq!(after_tie.ai_gateway_team_id, "team_tie_marketplace");

        // Internal preview (`vercel.vercel-for-vscode-internal`) and Marketplace
        // (`vercel.vercel-for-vscode`) both take priority over legacy IDs on equal updatedAt,
        // with Marketplace beating Internal on equal updatedAt.
        let internal_path = write_vercel_status(
            dir.path(),
            "vercel.vercel-for-vscode-internal",
            &json!({
                "schemaVersion": 2,
                "accountState": "active",
                "ready": true,
                "aiGatewayTeamId": "team_internal_preview",
                "selection": "explicit",
                "requiredAction": null,
                "updatedAt": "2026-12-24T12:00:00Z"
            }),
        );
        let after_internal = check_vercel_provider_status(
            "t",
            None,
            Some("vercel/anthropic/claude-opus-4.6"),
            "inst-1",
            Some(user_data),
        )
        .unwrap();
        assert_eq!(after_internal.status_path, internal_path);
        assert_eq!(after_internal.ai_gateway_team_id, "team_internal_preview");

        let official_marketplace_path = write_vercel_status(
            dir.path(),
            "vercel.vercel-for-vscode",
            &json!({
                "schemaVersion": 2,
                "accountState": "active",
                "ready": true,
                "aiGatewayTeamId": "team_official_marketplace",
                "selection": "explicit",
                "requiredAction": null,
                "updatedAt": "2026-12-24T12:00:00Z"
            }),
        );
        let after_official = check_vercel_provider_status(
            "t",
            None,
            Some("vercel/anthropic/claude-opus-4.6"),
            "inst-1",
            Some(user_data),
        )
        .unwrap();
        assert_eq!(after_official.status_path, official_marketplace_path);
        assert_eq!(after_official.ai_gateway_team_id, "team_official_marketplace");
    }

    #[test]
    fn vercel_status_fails_closed_on_corrupt_or_contradictory_v2_payloads() {
        let dir = tempdir().unwrap();
        let user_data = dir.path().to_str().unwrap();

        let corrupt_dir = dir
            .path()
            .join("User")
            .join("globalStorage")
            .join("vercel.vercel");
        fs::create_dir_all(&corrupt_dir).unwrap();
        fs::write(corrupt_dir.join("status.json"), "not-json").unwrap();
        let corrupt_err = check_vercel_provider_status(
            "t",
            None,
            Some("vercel/openai/gpt-5"),
            "inst-1",
            Some(user_data),
        )
        .unwrap_err();
        assert_eq!(corrupt_err.status, "unknown");
        assert_eq!(
            corrupt_err.reason.as_deref(),
            Some("provider_status_invalid")
        );

        let contradictory_payloads = [
            json!([]),
            json!({
                "schemaVersion": 2,
                "accountState": "active",
                "ready": true,
                "aiGatewayTeamId": null,
                "selection": "explicit",
                "requiredAction": null,
                "updatedAt": "2026-12-24T12:00:00Z"
            }),
            json!({
                "schemaVersion": 2,
                "accountState": "signed-out",
                "ready": true,
                "aiGatewayTeamId": "team_123",
                "selection": "explicit",
                "requiredAction": null,
                "updatedAt": "2026-12-24T12:00:00Z"
            }),
            json!({
                "schemaVersion": 2,
                "accountState": "active",
                "ready": true,
                "aiGatewayTeamId": "team_123",
                "selection": "explicit",
                "requiredAction": "authorize-team",
                "updatedAt": "2026-12-24T12:00:00Z"
            }),
            json!({
                "schemaVersion": 2,
                "accountState": "active",
                "ready": true,
                "aiGatewayTeamId": "team_123",
                "selection": null,
                "requiredAction": null,
                "updatedAt": "2026-12-24T12:00:00Z"
            }),
            json!({
                "schemaVersion": 2,
                "accountState": "active",
                "ready": false,
                "aiGatewayTeamId": null,
                "selection": null,
                "requiredAction": "",
                "updatedAt": "2026-12-24T12:00:00Z"
            }),
        ];

        for payload in contradictory_payloads {
            write_vercel_status(dir.path(), "vercel.vercel", &payload);
            let err = check_vercel_provider_status(
                "t",
                None,
                Some("vercel/openai/gpt-5"),
                "inst-1",
                Some(user_data),
            )
            .unwrap_err();
            assert!(!err.ready, "payload must fail closed: {payload}");
            assert_eq!(err.status, "unknown", "payload: {payload}");
            assert_eq!(
                err.reason.as_deref(),
                Some("provider_status_invalid"),
                "payload: {payload}"
            );
        }
    }

    #[test]
    fn vercel_status_rejects_v1_schema_and_maps_all_v2_required_actions() {
        let dir = tempdir().unwrap();
        let user_data = dir.path().to_str().unwrap();

        // Legacy v1 reports unsupported schema with upgrade remediation
        write_vercel_status(
            dir.path(),
            "vercel.vercel",
            &json!({
                "schemaVersion": 1,
                "ready": true,
                "updatedAt": "2026-12-23T10:00:00Z"
            }),
        );
        let v1_err = check_vercel_provider_status(
            "t",
            None,
            Some("vercel/openai/gpt-5"),
            "inst-1",
            Some(user_data),
        )
        .unwrap_err();
        assert_eq!(v1_err.status, "unknown");
        assert_eq!(
            v1_err.reason.as_deref(),
            Some("provider_status_schema_unsupported")
        );
        assert!(
            v1_err
                .remediation
                .as_deref()
                .is_some_and(|r| r.contains("legacy status.json v1") && r.contains("v2"))
        );

        let cases = [
            (
                Some("sign-in"),
                "signed-out",
                None,
                "provider_unconfigured:sign-in",
                "sign in",
            ),
            (
                Some("authorize-team"),
                "active",
                Some("team_sso_123"),
                "provider_unconfigured:authorize-team",
                "Authorize with SSO",
            ),
            (
                Some("select-team"),
                "active",
                None,
                "provider_unconfigured:select-team",
                "vercel.aiGatewayTeam",
            ),
            (
                Some("repair-team-preference"),
                "active",
                None,
                "provider_unconfigured:repair-team-preference",
                "repair or clear",
            ),
            (
                None,
                "active",
                None,
                "provider_unconfigured:unavailable",
                "Refresh",
            ),
            (
                None,
                "temporarily-unavailable",
                None,
                "provider_unconfigured:temporarily-unavailable",
                "Refresh",
            ),
        ];

        for (required_action, account_state, team_id, expected_reason, expected_hint) in cases {
            write_vercel_status(
                dir.path(),
                "vercel.vercel",
                &json!({
                    "schemaVersion": 2,
                    "accountState": account_state,
                    "ready": false,
                    "aiGatewayTeamId": team_id,
                    "selection": null,
                    "requiredAction": required_action,
                    "updatedAt": "2026-12-24T12:00:00Z"
                }),
            );
            let err = check_vercel_provider_status(
                "t",
                None,
                Some("vercel/openai/gpt-5"),
                "inst-1",
                Some(user_data),
            )
            .unwrap_err();
            assert!(!err.ready);
            assert_eq!(err.status, "degraded");
            assert_eq!(err.reason.as_deref(), Some(expected_reason));
            let remediation = err.remediation.as_deref().unwrap_or("");
            assert!(
                remediation.contains(expected_hint),
                "expected remediation {remediation:?} to contain {expected_hint:?}"
            );
            assert!(
                !remediation.contains("defaultBillingTeamId"),
                "remediation must not mention retired setting: {remediation:?}"
            );
            if let Some(tid) = team_id {
                assert!(remediation.contains(tid));
            }
        }
    }
}
