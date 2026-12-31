pub mod macos;
pub mod supervisor;
pub mod windows;

use serde::Serialize;
use std::{
    env,
    path::{Path, PathBuf},
};

pub const MAC_LAUNCHD_LABEL: &str = "com.gladeai.glade-board";
pub const WIN_TASK_NAME: &str = "GladeBoardSupervisor";
pub const FLEET_UPDATE_RESTART_EXIT_CODE: i32 = 75;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServicePlatform {
    Darwin,
    Win32,
    Linux,
}

impl ServicePlatform {
    pub fn current() -> Self {
        #[cfg(target_os = "macos")]
        {
            Self::Darwin
        }
        #[cfg(target_os = "windows")]
        {
            Self::Win32
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            Self::Linux
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "darwin" | "macos" => Ok(Self::Darwin),
            "win32" | "windows" => Ok(Self::Win32),
            "linux" => Ok(Self::Linux),
            other => Err(format!("unsupported --platform value: {other}")),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallResult {
    pub installed: bool,
    pub location: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub register_script: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restart_script: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallResult {
    pub uninstalled: bool,
    pub location: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestartResult {
    pub restarted: bool,
    pub migrated: bool,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub register_script: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restart_script: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRegistrationResult {
    pub synced: bool,
    pub updated: bool,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub register_script: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatusResult {
    pub installed: bool,
    pub running: bool,
    pub platform: String,
    pub label: String,
    pub location: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub launcher_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub glade_board_home: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stale_path_warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

pub fn xml_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn user_home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(p) = env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
            return PathBuf::from(p);
        }
    }
    if let Some(p) = env::var_os("HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(p);
    }
    #[cfg(windows)]
    {
        if let (Some(drive), Some(path)) = (env::var_os("HOMEDRIVE"), env::var_os("HOMEPATH")) {
            let mut combined = drive;
            combined.push(path);
            return PathBuf::from(combined);
        }
    }
    env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

pub fn os_default_glade_board_home(platform: ServicePlatform, home_dir: &Path) -> PathBuf {
    match platform {
        ServicePlatform::Win32 => env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir.join("AppData").join("Local"))
            .join("glade-board"),
        ServicePlatform::Darwin | ServicePlatform::Linux => env::var_os("XDG_DATA_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir.join(".local").join("share"))
            .join("glade-board"),
    }
}

pub fn resolve_glade_board_home(
    explicit_dir: Option<&Path>,
    platform: ServicePlatform,
    home_dir: &Path,
) -> (PathBuf, bool) {
    if let Some(dir) = explicit_dir {
        let abs = absolutize(dir);
        return (abs, true);
    }
    if let Some(env_home) = env::var_os("GLADE_BOARD_HOME").filter(|v| !v.is_empty()) {
        let abs = absolutize(Path::new(&env_home));
        let default_home = absolutize(&os_default_glade_board_home(platform, home_dir));
        let is_non_default = normalize_path_for_compare(&abs, platform)
            != normalize_path_for_compare(&default_home, platform);
        return (abs, is_non_default);
    }
    (os_default_glade_board_home(platform, home_dir), false)
}

pub fn is_explicit_or_non_default_home(
    root_dir: &Path,
    explicit_dir: bool,
    platform: ServicePlatform,
) -> bool {
    if explicit_dir {
        return true;
    }
    let home = user_home_dir();
    let default_home = absolutize(&os_default_glade_board_home(platform, &home));
    let actual = absolutize(root_dir);
    normalize_path_for_compare(&actual, platform)
        != normalize_path_for_compare(&default_home, platform)
}

fn absolutize(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    }
}

pub(crate) fn normalize_path_for_compare(path: &Path, platform: ServicePlatform) -> String {
    let raw = path.to_string_lossy().to_string();
    let trimmed = raw.trim_matches('"').trim_end_matches(['/', '\\']);
    if platform == ServicePlatform::Win32 {
        trimmed.replace('/', "\\").to_ascii_lowercase()
    } else if trimmed.is_empty() && raw.starts_with('/') {
        "/".to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn is_dir_on_path(dir: &str, path_env: &str, platform: ServicePlatform) -> bool {
    let sep = if platform == ServicePlatform::Win32 {
        ';'
    } else {
        ':'
    };
    let target = normalize_path_for_compare(Path::new(dir), platform);
    if target.is_empty() {
        return false;
    }
    path_env.split(sep).any(|entry| {
        let trimmed = entry.trim();
        !trimmed.is_empty()
            && normalize_path_for_compare(Path::new(trimmed), platform) == target
    })
}

/// Detect the Windows stale-process-`PATH` condition: the launcher directory is
/// persisted in the user `PATH` (registry), so new terminals will see it, but
/// the current shell's process `PATH` does not contain it yet.
pub fn detect_stale_process_path_warning(
    launcher_dir: &str,
    process_path: &str,
    persisted_user_path: &str,
) -> Option<String> {
    let in_user = is_dir_on_path(launcher_dir, persisted_user_path, ServicePlatform::Win32);
    let in_process = is_dir_on_path(launcher_dir, process_path, ServicePlatform::Win32);
    if in_user && !in_process {
        Some(format!(
            "Launcher directory \"{launcher_dir}\" is in your persisted user PATH, but missing from this terminal's PATH. Open a new terminal (or refresh PATH) to run `glade-board` directly."
        ))
    } else {
        None
    }
}

fn current_process_path() -> String {
    for (k, v) in env::vars() {
        if k.eq_ignore_ascii_case("path") {
            return v;
        }
    }
    "/usr/local/bin:/usr/bin:/bin".to_string()
}

fn default_worker_bin() -> String {
    env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| "glade-worker".to_string())
}

/// Prefer the Windows GUI-subsystem `glade-boardw.exe` wrapper when present so
/// Task Scheduler launches the background supervisor without opening a visible
/// blank console window. Prefers the stable outer launcher directory first so
/// future upgrades replace `glade-boardw.exe` in place without re-registering
/// the scheduled task. If only a versioned sibling `glade-boardw.exe` exists
/// next to `current_exe`, promotes it into the stable outer launcher directory
/// so `service.json` is never pinned to a prunable `versions\<ver>\` path.
fn default_windows_worker_bin(launcher_path: Option<&str>, root_dir: &Path) -> String {
    default_windows_worker_bin_with_exe(
        launcher_path,
        root_dir,
        env::current_exe().ok().as_deref(),
    )
}

fn default_windows_worker_bin_with_exe(
    launcher_path: Option<&str>,
    root_dir: &Path,
    current_exe: Option<&Path>,
) -> String {
    let stable_bin_dir = launcher_path
        .filter(|s| !s.is_empty())
        .and_then(|l| Path::new(l).parent().map(Path::to_path_buf))
        .unwrap_or_else(|| root_dir.join("bin"));

    let primary = stable_bin_dir.join("glade-boardw.exe");
    if primary.is_file() {
        return primary.to_string_lossy().to_string();
    }
    let root_bin = root_dir.join("bin").join("glade-boardw.exe");
    if root_bin.is_file() {
        return root_bin.to_string_lossy().to_string();
    }
    if let Some(dir) = current_exe.and_then(|exe| exe.parent()) {
        let sibling = dir.join("glade-boardw.exe");
        if sibling.is_file() {
            if std::fs::create_dir_all(&stable_bin_dir).is_ok()
                && crate::install::replace_windows_outer_exe(
                    &stable_bin_dir,
                    &sibling,
                    "glade-boardw.exe",
                )
                .is_ok()
                && primary.is_file()
            {
                return primary.to_string_lossy().to_string();
            }
            return sibling.to_string_lossy().to_string();
        }
    }
    default_worker_bin()
}

fn take_flag_value(args: &[String], index: &mut usize, flag: &str) -> Result<String, String> {
    let val = args
        .get(*index + 1)
        .ok_or_else(|| format!("{flag} requires a value"))?;
    *index += 2;
    Ok(val.clone())
}

pub enum ServiceRunOutcome {
    Output(String),
    Exit(i32),
}

pub fn run(args: &[String]) -> Result<ServiceRunOutcome, String> {
    let Some((subcommand, rest)) = args.split_first() else {
        return Err(service_usage().to_string());
    };
    match subcommand.as_str() {
        "--help" | "-h" | "help" => Ok(ServiceRunOutcome::Output(service_usage().to_string())),
        "install" => run_install(rest).map(ServiceRunOutcome::Output),
        "uninstall" => run_uninstall(rest).map(ServiceRunOutcome::Output),
        "status" => run_status(rest).map(ServiceRunOutcome::Output),
        "restart" => run_restart(rest).map(ServiceRunOutcome::Output),
        "sync-registration" => run_sync_registration(rest).map(ServiceRunOutcome::Output),
        "render-plist" => run_render_plist(rest).map(ServiceRunOutcome::Output),
        "run-supervisor" => run_supervisor_cmd(rest).map(ServiceRunOutcome::Exit),
        other => Err(format!("unknown service subcommand: {other}\n{}", service_usage())),
    }
}

fn service_usage() -> &'static str {
    "Usage:\n  glade-worker service install [--dir PATH] [--config PATH] [--launcher PATH] [--node PATH] [--cli PATH] [--remote|--with-workers] [--platform darwin|win32|linux] [--json]\n  glade-worker service uninstall [--dir PATH] [--platform darwin|win32|linux] [--json]\n  glade-worker service status [--dir PATH] [--launcher PATH] [--platform darwin|win32|linux] [--json]\n  glade-worker service restart [--dir PATH] [--config PATH] [--launcher PATH] [--platform darwin|win32|linux] [--json]\n  glade-worker service sync-registration [--dir PATH] [--launcher PATH] [--platform darwin|win32|linux] [--emit-scripts] [--json]\n  glade-worker service render-plist --node PATH --cli PATH --stdout-log PATH --stderr-log PATH --path-env STR --home-dir PATH --working-dir PATH [--launcher PATH] [--config PATH] [--glade-board-home PATH] [--remote|--with-workers]\n  glade-worker service run-supervisor --dir PATH [--launcher PATH | --node PATH --cli PATH] [--config PATH] [--remote|--with-workers] [--log PATH] [--restart-delay-ms N] [--update-delay-ms N] [--max-restarts N]"
}

struct CommonServiceFlags {
    dir: Option<PathBuf>,
    config: Option<String>,
    launcher: Option<String>,
    node: Option<String>,
    cli: Option<String>,
    worker_bin: Option<String>,
    remote: bool,
    platform: ServicePlatform,
    startup_dir: Option<PathBuf>,
    plist_path: Option<PathBuf>,
    home_dir: Option<PathBuf>,
    path_env: Option<String>,
    user_path: Option<String>,
    emit_scripts: bool,
    startup_fallback: bool,
    fallback_reason: Option<String>,
    dry_run: bool,
    force: bool,
    drain_timeout_ms: Option<u64>,
    json: bool,
}

fn parse_common_flags(args: &[String]) -> Result<CommonServiceFlags, String> {
    let mut flags = CommonServiceFlags {
        dir: None,
        config: None,
        launcher: None,
        node: None,
        cli: None,
        worker_bin: None,
        remote: false,
        platform: ServicePlatform::current(),
        startup_dir: None,
        plist_path: None,
        home_dir: None,
        path_env: None,
        user_path: None,
        emit_scripts: false,
        startup_fallback: false,
        fallback_reason: None,
        dry_run: false,
        force: false,
        drain_timeout_ms: None,
        json: false,
    };

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--dir" => flags.dir = Some(PathBuf::from(take_flag_value(args, &mut i, "--dir")?)),
            "--config" => flags.config = Some(take_flag_value(args, &mut i, "--config")?),
            "--launcher" => flags.launcher = Some(take_flag_value(args, &mut i, "--launcher")?),
            "--node" => flags.node = Some(take_flag_value(args, &mut i, "--node")?),
            "--cli" => flags.cli = Some(take_flag_value(args, &mut i, "--cli")?),
            "--worker-bin" => {
                flags.worker_bin = Some(take_flag_value(args, &mut i, "--worker-bin")?)
            }
            "--remote" => {
                flags.remote = true;
                i += 1;
            }
            "--with-workers" => {
                flags.remote = false;
                i += 1;
            }
            "--platform" => {
                let raw = take_flag_value(args, &mut i, "--platform")?;
                flags.platform = ServicePlatform::parse(&raw)?;
            }
            "--startup-dir" => {
                flags.startup_dir =
                    Some(PathBuf::from(take_flag_value(args, &mut i, "--startup-dir")?))
            }
            "--plist-path" => {
                flags.plist_path =
                    Some(PathBuf::from(take_flag_value(args, &mut i, "--plist-path")?))
            }
            "--home-dir" => {
                flags.home_dir = Some(PathBuf::from(take_flag_value(args, &mut i, "--home-dir")?))
            }
            "--process-path" | "--path-env" => {
                let flag = args[i].clone();
                flags.path_env = Some(take_flag_value(args, &mut i, &flag)?);
            }
            "--user-path" => {
                flags.user_path = Some(take_flag_value(args, &mut i, "--user-path")?)
            }
            "--emit-scripts" => {
                flags.emit_scripts = true;
                i += 1;
            }
            "--startup-fallback" => {
                flags.startup_fallback = true;
                i += 1;
            }
            "--fallback-reason" => {
                flags.fallback_reason = Some(take_flag_value(args, &mut i, "--fallback-reason")?)
            }
            "--dry-run" => {
                flags.dry_run = true;
                i += 1;
            }
            "--force" => {
                flags.force = true;
                i += 1;
            }
            "--drain-timeout-ms" => {
                let raw = take_flag_value(args, &mut i, "--drain-timeout-ms")?;
                flags.drain_timeout_ms = Some(
                    raw.parse::<u64>()
                        .map_err(|_| format!("invalid --drain-timeout-ms value: {raw}"))?,
                );
            }
            "--json" => {
                flags.json = true;
                i += 1;
            }
            other => return Err(format!("unknown service argument: {other}")),
        }
    }

    Ok(flags)
}

fn run_install(args: &[String]) -> Result<String, String> {
    let flags = parse_common_flags(args)?;
    let home_dir = flags.home_dir.unwrap_or_else(user_home_dir);
    let (root_dir, explicit_dir) =
        resolve_glade_board_home(flags.dir.as_deref(), flags.platform, &home_dir);
    let config_path = flags
        .config
        .map(|c| absolutize(Path::new(&c)).to_string_lossy().to_string());
    let launcher_path = flags
        .launcher
        .map(|l| absolutize(Path::new(&l)).to_string_lossy().to_string());
    let path_env = flags.path_env.unwrap_or_else(current_process_path);

    let result = match flags.platform {
        ServicePlatform::Darwin => macos::install_mac_service(&macos::MacInstallRequest {
            root_dir,
            explicit_dir,
            node_path: flags.node.unwrap_or_else(|| "node".to_string()),
            cli_path: flags.cli.unwrap_or_default(),
            launcher_path,
            config_path,
            remote: flags.remote,
            path_env,
            home_dir,
            plist_path: flags.plist_path,
            dry_run: flags.dry_run,
        })?,
        ServicePlatform::Win32 => {
            let startup_dir = flags
                .startup_dir
                .unwrap_or_else(|| windows::default_startup_dir(&home_dir));
            let worker_bin = flags
                .worker_bin
                .unwrap_or_else(|| default_windows_worker_bin(launcher_path.as_deref(), &root_dir));
            windows::install_windows_service(&windows::WindowsInstallRequest {
                root_dir,
                startup_dir,
                worker_bin,
                launcher_path,
                config_path,
                remote: flags.remote,
                emit_scripts_only: flags.emit_scripts,
                startup_fallback_only: flags.startup_fallback,
                fallback_reason: flags.fallback_reason,
                process_path: path_env,
                user_path_override: flags.user_path,
            })?
        }
        ServicePlatform::Linux => InstallResult {
            installed: false,
            location: "manual".to_string(),
            label: "Manual service mode".to_string(),
            note: Some(format!(
                "Run in background: glade-board up {}",
                if flags.remote {
                    "--remote"
                } else {
                    "--with-workers"
                }
            )),
            warning: None,
            register_script: None,
            restart_script: None,
        },
    };

    if flags.json {
        serde_json::to_string(&result).map_err(|e| format!("failed to serialize JSON: {e}"))
    } else {
        let mut out = format!("{} ({})", result.label, result.location);
        if let Some(warning) = &result.warning {
            out.push_str(&format!("\nWarning: {warning}"));
        }
        if let Some(note) = &result.note {
            out.push_str(&format!("\nNote: {note}"));
        }
        Ok(out)
    }
}

fn run_uninstall(args: &[String]) -> Result<String, String> {
    let flags = parse_common_flags(args)?;
    let home_dir = flags.home_dir.unwrap_or_else(user_home_dir);
    let (root_dir, _) = resolve_glade_board_home(flags.dir.as_deref(), flags.platform, &home_dir);

    let result = match flags.platform {
        ServicePlatform::Darwin => {
            macos::uninstall_mac_service(&home_dir, flags.plist_path.as_deref(), flags.dry_run)?
        }
        ServicePlatform::Win32 => {
            let startup_dir = flags
                .startup_dir
                .unwrap_or_else(|| windows::default_startup_dir(&home_dir));
            windows::uninstall_windows_service(&root_dir, &startup_dir, flags.dry_run)?
        }
        ServicePlatform::Linux => UninstallResult {
            uninstalled: false,
            location: "manual".to_string(),
            label: "Manual service mode".to_string(),
            note: Some("Stop your background `glade-board up` process manually.".to_string()),
        },
    };

    if flags.json {
        serde_json::to_string(&result).map_err(|e| format!("failed to serialize JSON: {e}"))
    } else {
        Ok(format!("{} ({})", result.label, result.location))
    }
}

fn run_status(args: &[String]) -> Result<String, String> {
    let flags = parse_common_flags(args)?;
    let home_dir = flags.home_dir.unwrap_or_else(user_home_dir);
    let (root_dir, _) = resolve_glade_board_home(flags.dir.as_deref(), flags.platform, &home_dir);
    let path_env = flags.path_env.unwrap_or_else(current_process_path);

    let result = match flags.platform {
        ServicePlatform::Darwin => {
            macos::mac_service_status(&home_dir, flags.plist_path.as_deref(), flags.dry_run)
        }
        ServicePlatform::Win32 => windows::windows_service_status(
            &root_dir,
            flags.launcher.as_deref(),
            &path_env,
            flags.user_path.as_deref(),
            flags.dry_run,
        ),
        ServicePlatform::Linux => ServiceStatusResult {
            installed: false,
            running: false,
            platform: "linux".to_string(),
            label: "Manual service mode".to_string(),
            location: "manual".to_string(),
            pid: None,
            mode: None,
            launcher_path: flags.launcher,
            config_path: flags.config,
            glade_board_home: Some(root_dir.to_string_lossy().to_string()),
            stale_path_warning: None,
            note: Some("Linux uses manual background supervision (`glade-board up`).".to_string()),
        },
    };

    if flags.json {
        serde_json::to_string(&result).map_err(|e| format!("failed to serialize JSON: {e}"))
    } else {
        let mut out = format!("{} ({})", result.label, result.location);
        if let Some(warning) = &result.stale_path_warning {
            out.push_str(&format!("\nWarning: {warning}"));
        }
        Ok(out)
    }
}

fn try_cooperative_supervisor_drain(
    root_dir: &Path,
    drain_timeout_ms: u64,
) -> Option<RestartResult> {
    use crate::local_ipc::{resolve_control_socket_path, send_local_http_json_blocking};
    use std::time::{Duration, Instant};

    let socket_path = resolve_control_socket_path(Some(root_dir), None);
    let health = send_local_http_json_blocking(
        &socket_path,
        "GET",
        "/v1/health",
        None,
        None,
        Duration::from_millis(1000),
    )
    .ok()?;
    let old_pid = health.get("pid").and_then(|v| v.as_u64())?;

    let drain_body = serde_json::json!({
        "reason": "service_restart",
        "restart": true,
        "waitMs": drain_timeout_ms,
    });
    let drain_resp = send_local_http_json_blocking(
        &socket_path,
        "POST",
        "/v1/supervisor/drain",
        Some(&drain_body),
        None,
        Duration::from_millis(drain_timeout_ms.saturating_add(5_000)),
    )
    .ok()?;
    let drained = drain_resp
        .get("drained")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    // Wait up to 15s for launchd / Windows supervisor loop to relaunch a fresh PID.
    let deadline = Instant::now() + Duration::from_secs(15);
    let mut old_exited = false;
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(250));
        match send_local_http_json_blocking(
            &socket_path,
            "GET",
            "/v1/health",
            None,
            None,
            Duration::from_millis(750),
        ) {
            Ok(next) => {
                if let Some(new_pid) = next.get("pid").and_then(|v| v.as_u64())
                    && new_pid != old_pid
                {
                    let version_note = next
                        .get("version")
                        .and_then(|v| v.as_str())
                        .map(|v| format!(" v{v}"))
                        .unwrap_or_default();
                    return Some(RestartResult {
                        restarted: true,
                        migrated: false,
                        detail: format!(
                            "cooperative drain and restart (pid {old_pid} -> {new_pid}{version_note})"
                        ),
                        register_script: None,
                        restart_script: None,
                    });
                }
            }
            Err(_) => {
                old_exited = true;
            }
        }
    }

    if drained && old_exited {
        return Some(RestartResult {
            restarted: true,
            migrated: false,
            detail: format!(
                "cooperative drain completed (pid {old_pid} exited; awaiting service relaunch)"
            ),
            register_script: None,
            restart_script: None,
        });
    }

    None
}

fn run_restart(args: &[String]) -> Result<String, String> {
    let flags = parse_common_flags(args)?;
    let home_dir = flags.home_dir.unwrap_or_else(user_home_dir);
    let (root_dir, explicit_dir) =
        resolve_glade_board_home(flags.dir.as_deref(), flags.platform, &home_dir);
    let config_path = flags
        .config
        .map(|c| absolutize(Path::new(&c)).to_string_lossy().to_string());
    let launcher_path = flags
        .launcher
        .map(|l| absolutize(Path::new(&l)).to_string_lossy().to_string());
    let path_env = flags.path_env.unwrap_or_else(current_process_path);

    if !flags.dry_run
        && !flags.emit_scripts
        && !flags.force
        && flags.platform == ServicePlatform::current()
    {
        let drain_timeout_ms = flags.drain_timeout_ms.unwrap_or(30_000);
        if let Some(result) = try_cooperative_supervisor_drain(&root_dir, drain_timeout_ms) {
            return if flags.json {
                serde_json::to_string(&result)
                    .map_err(|e| format!("failed to serialize JSON: {e}"))
            } else {
                Ok(result.detail)
            };
        }
    }

    let result = match flags.platform {
        ServicePlatform::Darwin => macos::restart_mac_service(&macos::MacInstallRequest {
            root_dir,
            explicit_dir,
            node_path: flags.node.unwrap_or_else(|| "node".to_string()),
            cli_path: flags.cli.unwrap_or_default(),
            launcher_path,
            config_path,
            remote: flags.remote,
            path_env,
            home_dir,
            plist_path: flags.plist_path,
            dry_run: flags.dry_run,
        })?,
        ServicePlatform::Win32 => {
            let startup_dir = flags
                .startup_dir
                .unwrap_or_else(|| windows::default_startup_dir(&home_dir));
            let worker_bin = flags
                .worker_bin
                .unwrap_or_else(|| default_windows_worker_bin(launcher_path.as_deref(), &root_dir));
            windows::restart_windows_service(&windows::WindowsInstallRequest {
                root_dir,
                startup_dir,
                worker_bin,
                launcher_path,
                config_path,
                remote: flags.remote,
                emit_scripts_only: flags.emit_scripts,
                startup_fallback_only: false,
                fallback_reason: None,
                process_path: path_env,
                user_path_override: flags.user_path,
            })?
        }
        ServicePlatform::Linux => RestartResult {
            restarted: false,
            migrated: false,
            detail: "manual service mode: restart `glade-board up` to apply".to_string(),
            register_script: None,
            restart_script: None,
        },
    };

    if flags.json {
        serde_json::to_string(&result).map_err(|e| format!("failed to serialize JSON: {e}"))
    } else {
        Ok(result.detail)
    }
}

fn run_sync_registration(args: &[String]) -> Result<String, String> {
    let flags = parse_common_flags(args)?;
    let home_dir = flags.home_dir.unwrap_or_else(user_home_dir);
    let (root_dir, _) = resolve_glade_board_home(flags.dir.as_deref(), flags.platform, &home_dir);
    let config_path = flags
        .config
        .map(|c| absolutize(Path::new(&c)).to_string_lossy().to_string());
    let launcher_path = flags
        .launcher
        .map(|l| absolutize(Path::new(&l)).to_string_lossy().to_string());
    let path_env = flags.path_env.unwrap_or_else(current_process_path);

    let result = match flags.platform {
        ServicePlatform::Win32 => {
            let startup_dir = flags
                .startup_dir
                .unwrap_or_else(|| windows::default_startup_dir(&home_dir));
            let worker_bin = flags
                .worker_bin
                .unwrap_or_else(|| default_windows_worker_bin(launcher_path.as_deref(), &root_dir));
            windows::sync_windows_service_registration(&windows::WindowsInstallRequest {
                root_dir,
                startup_dir,
                worker_bin,
                launcher_path,
                config_path,
                remote: flags.remote,
                emit_scripts_only: flags.emit_scripts,
                startup_fallback_only: false,
                fallback_reason: None,
                process_path: path_env,
                user_path_override: flags.user_path,
            })?
        }
        ServicePlatform::Darwin | ServicePlatform::Linux => SyncRegistrationResult {
            synced: true,
            updated: false,
            detail: "no registration sync needed on this platform".to_string(),
            register_script: None,
        },
    };

    if flags.json {
        serde_json::to_string(&result).map_err(|e| format!("failed to serialize JSON: {e}"))
    } else {
        Ok(result.detail)
    }
}

fn run_render_plist(args: &[String]) -> Result<String, String> {
    let mut node_path = String::new();
    let mut cli_path = String::new();
    let mut config_path = None;
    let mut remote = false;
    let mut stdout_log = String::new();
    let mut stderr_log = String::new();
    let mut path_env = String::new();
    let mut home_dir = String::new();
    let mut working_dir = String::new();
    let mut launcher_path = None;
    let mut glade_board_home = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--node" => node_path = take_flag_value(args, &mut i, "--node")?,
            "--cli" => cli_path = take_flag_value(args, &mut i, "--cli")?,
            "--config" => config_path = Some(take_flag_value(args, &mut i, "--config")?),
            "--remote" => {
                remote = true;
                i += 1;
            }
            "--with-workers" => {
                remote = false;
                i += 1;
            }
            "--stdout-log" => stdout_log = take_flag_value(args, &mut i, "--stdout-log")?,
            "--stderr-log" => stderr_log = take_flag_value(args, &mut i, "--stderr-log")?,
            "--path-env" => path_env = take_flag_value(args, &mut i, "--path-env")?,
            "--home-dir" => home_dir = take_flag_value(args, &mut i, "--home-dir")?,
            "--working-dir" => working_dir = take_flag_value(args, &mut i, "--working-dir")?,
            "--launcher" => launcher_path = Some(take_flag_value(args, &mut i, "--launcher")?),
            "--glade-board-home" => {
                glade_board_home = Some(take_flag_value(args, &mut i, "--glade-board-home")?)
            }
            other => return Err(format!("unknown render-plist argument: {other}")),
        }
    }

    Ok(macos::build_mac_launchd_plist(
        &macos::MacLaunchdPlistOptions {
            node_path,
            cli_path,
            config_path,
            remote,
            stdout_log,
            stderr_log,
            path_env,
            home_dir,
            working_dir,
            launcher_path,
            glade_board_home,
        },
    ))
}

fn run_supervisor_cmd(args: &[String]) -> Result<i32, String> {
    let home = user_home_dir();
    let (default_root, _) = resolve_glade_board_home(None, ServicePlatform::current(), &home);
    let mut dir: Option<PathBuf> = None;
    let mut launcher = None;
    let mut node = None;
    let mut cli = None;
    let mut config = None;
    let mut remote = false;
    let mut log_file: Option<PathBuf> = None;
    let mut restart_delay_ms = 10_000u64;
    let mut update_delay_ms = 1_000u64;
    let mut max_backoff_ms = 60_000u64;
    let mut stable_run_ms = 30_000u64;
    let mut max_restarts: Option<u32> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--dir" => dir = Some(PathBuf::from(take_flag_value(args, &mut i, "--dir")?)),
            "--launcher" => launcher = Some(take_flag_value(args, &mut i, "--launcher")?),
            "--node" => node = Some(take_flag_value(args, &mut i, "--node")?),
            "--cli" => cli = Some(take_flag_value(args, &mut i, "--cli")?),
            "--config" => config = Some(take_flag_value(args, &mut i, "--config")?),
            "--remote" => {
                remote = true;
                i += 1;
            }
            "--with-workers" => {
                remote = false;
                i += 1;
            }
            "--log" => log_file = Some(PathBuf::from(take_flag_value(args, &mut i, "--log")?)),
            "--restart-delay-ms" => {
                let raw = take_flag_value(args, &mut i, "--restart-delay-ms")?;
                restart_delay_ms = raw
                    .parse::<u64>()
                    .map_err(|_| format!("invalid --restart-delay-ms: {raw}"))?;
            }
            "--update-delay-ms" => {
                let raw = take_flag_value(args, &mut i, "--update-delay-ms")?;
                update_delay_ms = raw
                    .parse::<u64>()
                    .map_err(|_| format!("invalid --update-delay-ms: {raw}"))?;
            }
            "--max-backoff-ms" => {
                let raw = take_flag_value(args, &mut i, "--max-backoff-ms")?;
                max_backoff_ms = raw
                    .parse::<u64>()
                    .map_err(|_| format!("invalid --max-backoff-ms: {raw}"))?;
            }
            "--stable-run-ms" => {
                let raw = take_flag_value(args, &mut i, "--stable-run-ms")?;
                stable_run_ms = raw
                    .parse::<u64>()
                    .map_err(|_| format!("invalid --stable-run-ms: {raw}"))?;
            }
            "--max-restarts" => {
                let raw = take_flag_value(args, &mut i, "--max-restarts")?;
                max_restarts = Some(
                    raw.parse::<u32>()
                        .map_err(|_| format!("invalid --max-restarts: {raw}"))?,
                );
            }
            other => return Err(format!("unknown run-supervisor argument: {other}")),
        }
    }

    let root_dir = dir.map(|d| absolutize(&d)).unwrap_or(default_root);
    let log_file = log_file.unwrap_or_else(|| root_dir.join("supervisor.log"));
    let opts = supervisor::RunSupervisorOptions {
        root_dir,
        launcher_path: launcher,
        node_path: node,
        cli_path: cli,
        config_path: config,
        remote,
        log_file,
        restart_delay_ms,
        update_delay_ms,
        max_backoff_ms,
        stable_run_ms,
        max_restarts,
    };
    supervisor::run_supervisor(&opts)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn mac_launchd_plist_emits_glade_board_home_for_explicit_dir_and_escapes_xml() {
        let plist = macos::build_mac_launchd_plist(&macos::MacLaunchdPlistOptions {
            node_path: "/usr/local/bin/node".into(),
            cli_path: "/opt/glade-board/cli.js".into(),
            config_path: Some("/tmp/work & home/targets.toml".into()),
            remote: true,
            stdout_log: "/tmp/out.log".into(),
            stderr_log: "/tmp/err.log".into(),
            path_env: "/usr/local/bin:/usr/bin".into(),
            home_dir: "/tmp/home".into(),
            working_dir: "/tmp/home".into(),
            launcher_path: Some("/tmp/custom & dir/bin/glade-board".into()),
            glade_board_home: Some("/tmp/custom & dir".into()),
        });
        assert!(plist.contains("<key>GLADE_BOARD_HOME</key>"));
        assert!(plist.contains("<string>/tmp/custom &amp; dir</string>"));
        assert!(plist.contains("work &amp; home/targets.toml"));
        assert!(plist.contains("<string>--remote</string>"));
        assert!(plist.contains("<string>com.gladeai.glade-board</string>"));
        assert!(!plist.contains("/opt/glade-board/cli.js"));
    }

    #[test]
    fn mac_install_emits_glade_board_home_when_explicit_dir_is_passed() {
        let tmp = tempdir().unwrap();
        let home = tmp.path().join("home");
        let custom_dir = tmp.path().join("custom-board-home");
        let plist_path = tmp.path().join("agent.plist");
        let res = macos::install_mac_service(&macos::MacInstallRequest {
            root_dir: custom_dir.clone(),
            explicit_dir: true,
            node_path: "/usr/local/bin/node".into(),
            cli_path: "/opt/cli.js".into(),
            launcher_path: Some("/tmp/bin/glade-board".into()),
            config_path: None,
            remote: false,
            path_env: "/usr/bin".into(),
            home_dir: home,
            plist_path: Some(plist_path.clone()),
            dry_run: true,
        })
        .unwrap();
        assert!(res.installed);
        let content = fs::read_to_string(&plist_path).unwrap();
        assert!(content.contains("<key>GLADE_BOARD_HOME</key>"));
        assert!(content.contains(&custom_dir.to_string_lossy().to_string()));
        assert!(content.contains("<string>--with-workers</string>"));
    }

    #[test]
    fn stale_windows_process_path_warning_triggers_only_when_persisted_but_missing_in_process() {
        let dir = r"C:\Users\dev\AppData\Local\glade-board\bin";
        let warn = detect_stale_process_path_warning(
            dir,
            r"C:\Windows\System32;C:\Program Files\nodejs",
            r"C:\Users\dev\AppData\Local\glade-board\bin;C:\Tools",
        );
        assert!(warn.is_some());
        assert!(warn.unwrap().contains("persisted user PATH"));

        // Present in both -> no warning (case-insensitive & trailing slash tolerant).
        let ok = detect_stale_process_path_warning(
            dir,
            r"c:\users\dev\appdata\local\glade-board\bin\;C:\Windows\System32",
            r"C:\Users\dev\AppData\Local\glade-board\bin",
        );
        assert!(ok.is_none());

        // Missing from persisted user PATH -> not a stale-process-PATH warning.
        let absent = detect_stale_process_path_warning(
            dir,
            r"C:\Windows\System32",
            r"C:\Tools",
        );
        assert!(absent.is_none());
    }

    #[test]
    fn windows_install_generates_native_supervisor_task_and_migrates_legacy_vbs() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("Board's test & root");
        let startup = tmp.path().join("Startup");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&startup).unwrap();

        // Seed legacy UTF-16LE supervisor.vbs
        let legacy_vbs = [
            "\u{FEFF}Set WshShell = CreateObject(\"WScript.Shell\")",
            "env(\"GLADE_BOARD_LAUNCHER\") = \"C:\\glade\\bin\\glade-board.cmd\"",
            "env(\"AGENT_DELEGATION_CONFIG\") = \"C:\\glade\\targets.toml\"",
            "WshShell.Run(\"cmd.exe /d /c call \"\"%GLADE_BOARD_LAUNCHER%\"\" up --remote >> \"\"supervisor.log\"\" 2>&1\", 0, True)",
        ]
        .join("\r\n");
        let utf16: Vec<u8> = legacy_vbs
            .encode_utf16()
            .flat_map(|u| u.to_le_bytes())
            .collect();
        fs::write(root.join("supervisor.vbs"), utf16).unwrap();

        let restarted = windows::restart_windows_service(&windows::WindowsInstallRequest {
            root_dir: root.clone(),
            startup_dir: startup.clone(),
            worker_bin: r"C:\glade\bin\glade-worker.exe".into(),
            launcher_path: None,
            config_path: None,
            remote: false,
            emit_scripts_only: true,
            startup_fallback_only: false,
            fallback_reason: None,
            process_path: r"C:\Windows\System32".into(),
            user_path_override: Some(r"C:\glade\bin".into()),
        })
        .unwrap();
        assert!(restarted.migrated);
        assert!(restarted.restarted);
        assert!(!root.join("supervisor.vbs").exists());
        assert!(root.join("service.json").exists());

        let reg = restarted.register_script.unwrap();
        assert!(reg.contains("glade-worker.exe"));
        assert!(reg.contains("service run-supervisor"));
        assert!(reg.contains("--remote"));
        assert!(reg.contains("--launcher"));
        assert!(reg.contains("glade-board.cmd"));
        assert!(!reg.contains("wscript.exe"));
        assert!(!reg.contains("supervisor.vbs"));
    }

    #[cfg(unix)]
    #[test]
    fn native_supervisor_restarts_on_crash_and_exit_75_then_exits_cleanly_on_zero() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempdir().unwrap();
        let root = tmp.path().join("home");
        fs::create_dir_all(&root).unwrap();
        let counter_file = root.join("count.txt");
        let script = root.join("fake-launcher.sh");
        // Run 1 -> crash (exit 2), Run 2 -> fleet update (exit 75), Run 3 -> clean exit (0).
        let body = format!(
            r#"#!/bin/sh
n=0
if [ -f "{counter}" ]; then
  n=$(cat "{counter}")
fi
n=$((n + 1))
echo "$n" > "{counter}"
echo "run $n args=$* home=$GLADE_BOARD_HOME"
if [ "$n" -eq 1 ]; then
  exit 2
elif [ "$n" -eq 2 ]; then
  exit 75
fi
exit 0
"#,
            counter = counter_file.display()
        );
        fs::write(&script, body).unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();

        let mut opts = supervisor::RunSupervisorOptions::with_defaults(root.clone());
        opts.launcher_path = Some(script.to_string_lossy().to_string());
        opts.remote = true;
        opts.restart_delay_ms = 10;
        opts.update_delay_ms = 10;
        opts.max_backoff_ms = 50;

        let code = supervisor::run_supervisor(&opts).unwrap();
        assert_eq!(code, 0);
        assert_eq!(fs::read_to_string(&counter_file).unwrap().trim(), "3");
        let log = fs::read_to_string(&opts.log_file).unwrap();
        assert!(log.contains("run 1 args=up --remote"));
        assert!(log.contains("crashed with exit code 2"));
        assert!(log.contains("run 2 args=up --remote"));
        assert!(log.contains("exited with code 75 (fleet update restart)"));
        assert!(log.contains("run 3 args=up --remote"));
    }

    #[test]
    fn parse_launchctl_print_ignores_nested_endpoint_state_lines() {
        let sample = "\
gui/501/com.gladeai.glade-board = {
\tactive count = 1
\tpath = /tmp/example/Library/LaunchAgents/com.gladeai.glade-board.plist
\ttype = LaunchAgent
\tstate = running
\tpid = 85101
\tendpoints = {
\t\tstate = active
\t\tstate = active
\t}
\tjob state = running
}
";
        assert_eq!(macos::parse_launchctl_print(sample), (true, Some(85101)));

        let stopped = "\
gui/501/com.gladeai.glade-board = {
\tstate = waiting
\tendpoints = {
\t\tstate = active
\t}
}
";
        assert_eq!(macos::parse_launchctl_print(stopped), (false, None));
    }

    #[test]
    fn default_windows_worker_bin_prefers_outer_glade_boardw_exe() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("glade-board");
        let bin_dir = root.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        let launcher = bin_dir.join("glade-board.exe");
        let headless = bin_dir.join("glade-boardw.exe");
        fs::write(&launcher, b"cli").unwrap();
        fs::write(&headless, b"gui").unwrap();

        let resolved = default_windows_worker_bin(Some(&launcher.to_string_lossy()), &root);
        assert_eq!(PathBuf::from(resolved), headless);
    }

    #[test]
    fn default_windows_worker_bin_promotes_sibling_glade_boardw_into_stable_bin() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("glade-board");
        let outer_bin = root.join("bin");
        let versioned_bin = root.join("versions").join("0.5.1").join("bin");
        fs::create_dir_all(&outer_bin).unwrap();
        fs::create_dir_all(&versioned_bin).unwrap();
        let launcher = outer_bin.join("glade-board.exe");
        let versioned_exe = versioned_bin.join("glade-board.exe");
        let versioned_headless = versioned_bin.join("glade-boardw.exe");
        fs::write(&launcher, b"outer-cli").unwrap();
        fs::write(&versioned_exe, b"versioned-cli").unwrap();
        fs::write(&versioned_headless, b"versioned-gui").unwrap();

        let resolved = default_windows_worker_bin_with_exe(
            Some(&launcher.to_string_lossy()),
            &root,
            Some(&versioned_exe),
        );
        let expected_stable = outer_bin.join("glade-boardw.exe");
        assert_eq!(PathBuf::from(&resolved), expected_stable);
        assert!(expected_stable.is_file());
        assert_eq!(fs::read(&expected_stable).unwrap(), b"versioned-gui");
    }

    #[test]
    fn sync_windows_service_registration_updates_versioned_manifest_without_stopping_task() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("glade-board");
        let startup = tmp.path().join("Startup");
        let stable_launcher = root.join("bin").join("glade-board.exe");
        let stable_headless = root.join("bin").join("glade-boardw.exe");
        let versioned_headless = root
            .join("versions")
            .join("0.5.1")
            .join("bin")
            .join("glade-boardw.exe");
        fs::create_dir_all(root.join("bin")).unwrap();
        fs::write(&stable_launcher, b"cli").unwrap();
        fs::write(&stable_headless, b"gui").unwrap();

        let initial_manifest = windows::WindowsServiceManifest {
            version: 2,
            kind: "native-supervisor".to_string(),
            worker_bin: versioned_headless.to_string_lossy().to_string(),
            root_dir: root.to_string_lossy().to_string(),
            launcher_path: Some(stable_launcher.to_string_lossy().to_string()),
            config_path: None,
            remote: true,
            log_file: root.join("supervisor.log").to_string_lossy().to_string(),
        };
        fs::write(
            windows::manifest_path(&root),
            serde_json::to_string_pretty(&initial_manifest).unwrap(),
        )
        .unwrap();

        let synced = windows::sync_windows_service_registration(&windows::WindowsInstallRequest {
            root_dir: root.clone(),
            startup_dir: startup.clone(),
            worker_bin: stable_headless.to_string_lossy().to_string(),
            launcher_path: Some(stable_launcher.to_string_lossy().to_string()),
            config_path: None,
            remote: false,
            emit_scripts_only: true,
            startup_fallback_only: false,
            fallback_reason: None,
            process_path: String::new(),
            user_path_override: None,
        })
        .unwrap();
        assert!(synced.synced);
        assert!(synced.updated);
        let script = synced.register_script.unwrap();
        assert!(script.contains("Register-ScheduledTask"));
        assert!(script.contains(&stable_headless.to_string_lossy().to_string()));
        assert!(!script.contains("Stop-ScheduledTask"));
        assert!(!script.contains("Stop-Process"));

        let saved: windows::WindowsServiceManifest =
            serde_json::from_str(&fs::read_to_string(windows::manifest_path(&root)).unwrap())
                .unwrap();
        assert_eq!(saved.worker_bin, stable_headless.to_string_lossy());
        assert!(saved.remote, "sync must preserve existing remote flag");

        // Second sync is a no-op.
        let noop = windows::sync_windows_service_registration(&windows::WindowsInstallRequest {
            root_dir: root,
            startup_dir: startup,
            worker_bin: stable_headless.to_string_lossy().to_string(),
            launcher_path: Some(stable_launcher.to_string_lossy().to_string()),
            config_path: None,
            remote: false,
            emit_scripts_only: true,
            startup_fallback_only: false,
            fallback_reason: None,
            process_path: String::new(),
            user_path_override: None,
        })
        .unwrap();
        assert!(noop.synced);
        assert!(!noop.updated);
        assert!(noop.register_script.is_none());
    }
}
