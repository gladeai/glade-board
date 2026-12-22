use super::{
    InstallResult, RestartResult, ServicePlatform, ServiceStatusResult, SyncRegistrationResult,
    UninstallResult, WIN_TASK_NAME, detect_stale_process_path_warning, normalize_path_for_compare,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WindowsServiceManifest {
    pub version: u32,
    pub kind: String,
    pub worker_bin: String,
    pub root_dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub launcher_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_path: Option<String>,
    pub remote: bool,
    pub log_file: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegacyVbsInfo {
    pub remote: bool,
    pub launcher_path: Option<String>,
    pub config_path: Option<String>,
}

pub fn manifest_path(root_dir: &Path) -> PathBuf {
    root_dir.join("service.json")
}

pub fn legacy_vbs_path(root_dir: &Path) -> PathBuf {
    root_dir.join("supervisor.vbs")
}

pub fn default_startup_dir(home_dir: &Path) -> PathBuf {
    let app_data = env::var_os("APPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir.join("AppData").join("Roaming"));
    app_data
        .join("Microsoft")
        .join("Windows")
        .join("Start Menu")
        .join("Programs")
        .join("Startup")
}

/// Escape a value for embedding inside a PowerShell single-quoted string literal.
pub fn ps_single_quote(value: &str) -> String {
    value.replace('\'', "''")
}

/// Escape an argument for Windows CommandLineToArgvW parsing inside Task Scheduler `-Argument`.
pub fn quote_windows_arg(value: &str) -> String {
    if !value.is_empty() && !value.chars().any(|c| matches!(c, ' ' | '\t' | '"')) {
        return value.to_string();
    }
    let mut out = String::from("\"");
    let mut backslashes = 0usize;
    for ch in value.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                for _ in 0..(backslashes * 2 + 1) {
                    out.push('\\');
                }
                out.push('"');
                backslashes = 0;
            }
            _ => {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                backslashes = 0;
                out.push(ch);
            }
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

pub fn build_supervisor_cli_args(manifest: &WindowsServiceManifest) -> Vec<String> {
    let mut args = vec![
        "service".to_string(),
        "run-supervisor".to_string(),
        "--dir".to_string(),
        manifest.root_dir.clone(),
        if manifest.remote {
            "--remote".to_string()
        } else {
            "--with-workers".to_string()
        },
        "--log".to_string(),
        manifest.log_file.clone(),
    ];
    if let Some(launcher) = manifest
        .launcher_path
        .as_deref()
        .filter(|s| !s.is_empty())
    {
        args.push("--launcher".to_string());
        args.push(launcher.to_string());
    }
    if let Some(config) = manifest.config_path.as_deref().filter(|s| !s.is_empty()) {
        args.push("--config".to_string());
        args.push(config.to_string());
    }
    args
}

pub fn build_windows_register_script(manifest: &WindowsServiceManifest) -> String {
    let args_str = build_supervisor_cli_args(manifest)
        .iter()
        .map(|arg| quote_windows_arg(arg))
        .collect::<Vec<_>>()
        .join(" ");
    let name = format!("'{WIN_TASK_NAME}'");
    format!(
        r#"$user = "$env:USERDOMAIN\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute '{execute}' -Argument '{argument}' -WorkingDirectory '{workdir}'
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName {name} -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null"#,
        execute = ps_single_quote(&manifest.worker_bin),
        argument = ps_single_quote(&args_str),
        workdir = ps_single_quote(&manifest.root_dir),
        name = name,
    )
}

pub fn build_windows_restart_script() -> String {
    let name = format!("'{WIN_TASK_NAME}'");
    format!(
        r#"if ((Get-ScheduledTask -TaskName {name}).State -in 'Running', 'Queued') {{
  Stop-ScheduledTask -TaskName {name}
}}
Get-CimInstance Win32_Process -Filter "Name = 'glade-boardw.exe' OR Name = 'glade-board.exe' OR Name = 'glade-worker.exe'" | Where-Object {{ $_.CommandLine -match 'service\s+run-supervisor' }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {{ $_.CommandLine -match 'glade-board|agent-plugins-board' -and $_.CommandLine -match '(?:^|\s)"?up"?(?:\s|$)' }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}
Start-ScheduledTask -TaskName {name}
foreach ($attempt in 1..10) {{
  Start-Sleep -Milliseconds 200
  $state = (Get-ScheduledTask -TaskName {name}).State
  if ($state -eq 'Running') {{ break }}
}}
$state.ToString()"#
    )
}

pub fn build_windows_uninstall_script() -> String {
    let name = format!("'{WIN_TASK_NAME}'");
    format!(
        r#"$task = Get-ScheduledTask -TaskName {name} -ErrorAction SilentlyContinue
if ($null -ne $task) {{
  if ($task.State -in 'Running', 'Queued') {{
    Stop-ScheduledTask -TaskName {name} -ErrorAction SilentlyContinue
  }}
  Unregister-ScheduledTask -TaskName {name} -Confirm:$false -ErrorAction SilentlyContinue
}}
Get-CimInstance Win32_Process -Filter "Name = 'glade-boardw.exe' OR Name = 'glade-board.exe' OR Name = 'glade-worker.exe'" | Where-Object {{ $_.CommandLine -match 'service\s+run-supervisor' }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object {{ $_.CommandLine -match 'glade-board|agent-plugins-board' -and $_.CommandLine -match '(?:^|\s)"?up"?(?:\s|$)' }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}
if ($null -ne $task) {{ 'uninstalled' }} else {{ 'absent' }}"#
    )
}

pub fn build_windows_status_script() -> String {
    let name = format!("'{WIN_TASK_NAME}'");
    format!(
        r#"$task = Get-ScheduledTask -TaskName {name} -ErrorAction SilentlyContinue
if ($null -eq $task) {{ 'NotInstalled' }} else {{ $task.State.ToString() }}"#
    )
}

pub fn build_startup_fallback_cmd(manifest: &WindowsServiceManifest) -> String {
    let args_str = build_supervisor_cli_args(manifest)
        .iter()
        .map(|arg| quote_windows_arg(arg))
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        "@echo off\r\nstart \"\" /B \"{}\" {}\r\n",
        manifest.worker_bin.replace('"', "\"\""),
        args_str
    )
}

pub fn decode_utf16le_or_utf8(bytes: &[u8]) -> String {
    if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    if bytes.len() >= 4 && bytes[1] == 0 && bytes[3] == 0 {
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    String::from_utf8_lossy(bytes).to_string()
}

pub fn parse_legacy_vbs(content: &str) -> LegacyVbsInfo {
    let remote = content.contains("up --remote");
    let mut launcher_path = None;
    let mut config_path = None;
    for raw_line in content.lines() {
        let line = raw_line.trim().trim_start_matches('\u{FEFF}');
        if let Some(rest) = line.strip_prefix("env(\"GLADE_BOARD_LAUNCHER\") = \"")
            && let Some(val) = rest.strip_suffix('"')
        {
            launcher_path = Some(val.replace("\"\"", "\""));
        } else if let Some(rest) = line.strip_prefix("env(\"AGENT_DELEGATION_CONFIG\") = \"")
            && let Some(val) = rest.strip_suffix('"')
        {
            config_path = Some(val.replace("\"\"", "\""));
        }
    }
    LegacyVbsInfo {
        remote,
        launcher_path,
        config_path,
    }
}

pub fn run_windows_powershell(script: &str) -> Result<String, String> {
    let full = format!("$ErrorActionPreference = 'Stop'\n{script}");
    let utf16: Vec<u8> = full
        .encode_utf16()
        .flat_map(|u| u.to_le_bytes())
        .collect();
    let encoded = STANDARD.encode(utf16);

    let mut cmd = Command::new("powershell.exe");
    cmd.args(["-NoProfile", "-NonInteractive", "-EncodedCommand", &encoded]);
    // Strip PSModulePath case-insensitively so Windows PowerShell 5.1 finds its system modules
    // even when invoked from pwsh 7.
    for (k, _) in env::vars_os() {
        if k.to_string_lossy().eq_ignore_ascii_case("psmodulepath") {
            cmd.env_remove(&k);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = cmd
        .output()
        .map_err(|e| format!("failed to run powershell.exe: {e}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if !stderr.is_empty() {
            Err(stderr)
        } else {
            Err(format!("powershell.exe exited with {}", output.status))
        }
    }
}

pub fn query_windows_user_path(override_user_path: Option<&str>) -> Option<String> {
    if let Some(val) = override_user_path {
        return Some(val.to_string());
    }
    #[cfg(windows)]
    {
        run_windows_powershell("[Environment]::GetEnvironmentVariable('Path', 'User')").ok()
    }
    #[cfg(not(windows))]
    {
        None
    }
}

pub struct WindowsInstallRequest {
    pub root_dir: PathBuf,
    pub startup_dir: PathBuf,
    pub worker_bin: String,
    pub launcher_path: Option<String>,
    pub config_path: Option<String>,
    pub remote: bool,
    pub emit_scripts_only: bool,
    pub startup_fallback_only: bool,
    pub fallback_reason: Option<String>,
    pub process_path: String,
    pub user_path_override: Option<String>,
}

fn build_manifest(req: &WindowsInstallRequest) -> WindowsServiceManifest {
    let root_str = req.root_dir.to_string_lossy().to_string();
    let log_file = req
        .root_dir
        .join("supervisor.log")
        .to_string_lossy()
        .to_string();
    WindowsServiceManifest {
        version: 2,
        kind: "native-supervisor".to_string(),
        worker_bin: req.worker_bin.clone(),
        root_dir: root_str,
        launcher_path: req.launcher_path.clone(),
        config_path: req.config_path.clone(),
        remote: req.remote,
        log_file,
    }
}

fn compute_windows_path_warning(
    launcher_path: Option<&str>,
    process_path: &str,
    user_path_override: Option<&str>,
) -> Option<String> {
    let launcher = launcher_path?;
    let launcher_dir = Path::new(launcher).parent()?.to_string_lossy().to_string();
    if launcher_dir.is_empty() {
        return None;
    }
    let user_path = query_windows_user_path(user_path_override)?;
    detect_stale_process_path_warning(&launcher_dir, process_path, &user_path)
}

pub fn install_windows_service(req: &WindowsInstallRequest) -> Result<InstallResult, String> {
    fs::create_dir_all(&req.root_dir)
        .map_err(|e| format!("failed to create {}: {e}", req.root_dir.display()))?;

    let manifest = build_manifest(req);
    let mpath = manifest_path(&req.root_dir);
    let serialized = serde_json::to_string_pretty(&manifest)
        .map_err(|e| format!("failed to serialize service manifest: {e}"))?;
    fs::write(&mpath, format!("{serialized}\n"))
        .map_err(|e| format!("failed to write {}: {e}", mpath.display()))?;

    // Clean up legacy VBS files on native supervisor install/migration.
    let _ = fs::remove_file(legacy_vbs_path(&req.root_dir));
    let _ = fs::remove_file(req.startup_dir.join("glade-board.vbs"));

    let register_script = build_windows_register_script(&manifest);
    let restart_script = build_windows_restart_script();
    let warning = compute_windows_path_warning(
        manifest.launcher_path.as_deref(),
        &req.process_path,
        req.user_path_override.as_deref(),
    );

    if req.startup_fallback_only {
        fs::create_dir_all(&req.startup_dir)
            .map_err(|e| format!("failed to create {}: {e}", req.startup_dir.display()))?;
        let startup_cmd = req.startup_dir.join("glade-board.cmd");
        fs::write(&startup_cmd, build_startup_fallback_cmd(&manifest))
            .map_err(|e| format!("failed to write {}: {e}", startup_cmd.display()))?;
        return Ok(InstallResult {
            installed: true,
            location: startup_cmd.to_string_lossy().to_string(),
            label: "Startup folder fallback installed for next logon".to_string(),
            note: req
                .fallback_reason
                .as_deref()
                .map(|r| format!("Scheduled Task registration failed: {r}")),
            warning,
            register_script: None,
            restart_script: None,
        });
    }

    if req.emit_scripts_only {
        let _ = fs::remove_file(req.startup_dir.join("glade-board.cmd"));
        return Ok(InstallResult {
            installed: true,
            location: format!("Scheduled Task: {WIN_TASK_NAME}"),
            label: "Scheduled Task planned".to_string(),
            note: None,
            warning,
            register_script: Some(register_script),
            restart_script: Some(restart_script),
        });
    }

    if let Err(err) = run_windows_powershell(&register_script) {
        fs::create_dir_all(&req.startup_dir)
            .map_err(|e| format!("failed to create {}: {e}", req.startup_dir.display()))?;
        let startup_cmd = req.startup_dir.join("glade-board.cmd");
        fs::write(&startup_cmd, build_startup_fallback_cmd(&manifest))
            .map_err(|e| format!("failed to write {}: {e}", startup_cmd.display()))?;
        return Ok(InstallResult {
            installed: true,
            location: startup_cmd.to_string_lossy().to_string(),
            label: "Startup folder fallback installed for next logon".to_string(),
            note: Some(format!("Scheduled Task registration failed: {err}")),
            warning,
            register_script: None,
            restart_script: None,
        });
    }

    let _ = fs::remove_file(req.startup_dir.join("glade-board.cmd"));
    let state = run_windows_powershell(&restart_script)?;
    let label = if state == "Running" {
        "Scheduled Task running".to_string()
    } else {
        let s = if state.is_empty() { "unknown" } else { &state };
        format!("Scheduled Task installed (state: {s}). See glade-board logs.")
    };

    Ok(InstallResult {
        installed: true,
        location: format!("Scheduled Task: {WIN_TASK_NAME}"),
        label,
        note: None,
        warning,
        register_script: None,
        restart_script: None,
    })
}

pub fn uninstall_windows_service(
    root_dir: &Path,
    startup_dir: &Path,
    dry_run: bool,
) -> Result<UninstallResult, String> {
    let mut removed_any = false;
    if !dry_run {
        let out = run_windows_powershell(&build_windows_uninstall_script())?;
        if out == "uninstalled" {
            removed_any = true;
        }
    }
    for path in [
        manifest_path(root_dir),
        legacy_vbs_path(root_dir),
        startup_dir.join("glade-board.vbs"),
        startup_dir.join("glade-board.cmd"),
    ] {
        if path.exists() {
            fs::remove_file(&path)
                .map_err(|e| format!("failed to remove {}: {e}", path.display()))?;
            removed_any = true;
        }
    }

    Ok(UninstallResult {
        uninstalled: removed_any,
        location: format!("Scheduled Task: {WIN_TASK_NAME}"),
        label: if removed_any {
            "Windows login service uninstalled".to_string()
        } else {
            "No Windows login service installed".to_string()
        },
        note: None,
    })
}

fn same_win_path(a: &str, b: &str) -> bool {
    normalize_path_for_compare(Path::new(a), ServicePlatform::Win32)
        == normalize_path_for_compare(Path::new(b), ServicePlatform::Win32)
}

/// Non-disruptively migrate an existing Windows Scheduled Task manifest and
/// task registration onto a stable outer `worker_bin` (e.g.
/// `<root>\bin\glade-boardw.exe`) without stopping or killing the currently
/// running supervisor process.
pub fn sync_windows_service_registration(
    req: &WindowsInstallRequest,
) -> Result<SyncRegistrationResult, String> {
    let mpath = manifest_path(&req.root_dir);
    let existing_manifest: Option<WindowsServiceManifest> = fs::read_to_string(&mpath)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok());

    let Some(existing) = existing_manifest else {
        return Ok(SyncRegistrationResult {
            synced: false,
            updated: false,
            detail: "no Windows service manifest found".to_string(),
            register_script: None,
        });
    };

    let launcher_mismatch = req.launcher_path.as_deref().is_some_and(|expected| {
        existing
            .launcher_path
            .as_deref()
            .is_none_or(|cur| !same_win_path(cur, expected))
    });
    let worker_mismatch =
        !req.worker_bin.is_empty() && !same_win_path(&existing.worker_bin, &req.worker_bin);
    let needs_update = existing.version < 2
        || existing.kind != "native-supervisor"
        || worker_mismatch
        || launcher_mismatch;

    if !needs_update {
        return Ok(SyncRegistrationResult {
            synced: true,
            updated: false,
            detail: "Windows service registration already uses stable launcher".to_string(),
            register_script: None,
        });
    }

    let updated_manifest = WindowsServiceManifest {
        version: 2,
        kind: "native-supervisor".to_string(),
        worker_bin: if req.worker_bin.is_empty() {
            existing.worker_bin.clone()
        } else {
            req.worker_bin.clone()
        },
        root_dir: existing.root_dir.clone(),
        launcher_path: req.launcher_path.clone().or(existing.launcher_path.clone()),
        config_path: req.config_path.clone().or(existing.config_path.clone()),
        remote: existing.remote,
        log_file: existing.log_file.clone(),
    };

    let serialized = serde_json::to_string_pretty(&updated_manifest)
        .map_err(|e| format!("failed to serialize service manifest: {e}"))?;
    fs::write(&mpath, format!("{serialized}\n"))
        .map_err(|e| format!("failed to write {}: {e}", mpath.display()))?;

    let register_script = build_windows_register_script(&updated_manifest);
    if req.emit_scripts_only {
        return Ok(SyncRegistrationResult {
            synced: true,
            updated: true,
            detail: "Windows service registration update planned".to_string(),
            register_script: Some(register_script),
        });
    }

    run_windows_powershell(&register_script)?;
    Ok(SyncRegistrationResult {
        synced: true,
        updated: true,
        detail: format!(
            "Updated Windows Scheduled Task registration to {}",
            updated_manifest.worker_bin
        ),
        register_script: None,
    })
}

pub fn restart_windows_service(req: &WindowsInstallRequest) -> Result<RestartResult, String> {
    let mpath = manifest_path(&req.root_dir);
    let vbs_path = legacy_vbs_path(&req.root_dir);

    let existing_manifest: Option<WindowsServiceManifest> = fs::read_to_string(&mpath)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok());

    let legacy_vbs: Option<LegacyVbsInfo> = if existing_manifest.is_none() {
        fs::read(&vbs_path)
            .ok()
            .map(|bytes| parse_legacy_vbs(&decode_utf16le_or_utf8(&bytes)))
    } else {
        None
    };

    if existing_manifest.is_none() && legacy_vbs.is_none() {
        return Ok(RestartResult {
            restarted: false,
            migrated: false,
            detail: "no Windows login service installed".to_string(),
            register_script: None,
            restart_script: None,
        });
    }

    let needs_migration = match &existing_manifest {
        None => true, // Legacy supervisor.vbs -> migrate onto native Rust supervisor!
        Some(m) => {
            m.version < 2
                || m.kind != "native-supervisor"
                || req.launcher_path.as_deref().is_some_and(|expected| {
                    m.launcher_path
                        .as_deref()
                        .is_none_or(|cur| !same_win_path(cur, expected))
                })
                || req.config_path.as_deref().is_some_and(|expected| {
                    m.config_path
                        .as_deref()
                        .is_none_or(|cur| !same_win_path(cur, expected))
                })
                || (!req.worker_bin.is_empty() && !same_win_path(&m.worker_bin, &req.worker_bin))
        }
    };

    if needs_migration {
        let (remote, prev_launcher, prev_config) = if let Some(m) = existing_manifest {
            (m.remote, m.launcher_path, m.config_path)
        } else if let Some(vbs) = legacy_vbs {
            (vbs.remote, vbs.launcher_path, vbs.config_path)
        } else {
            (req.remote, None, None)
        };
        let migrated_req = WindowsInstallRequest {
            root_dir: req.root_dir.clone(),
            startup_dir: req.startup_dir.clone(),
            worker_bin: req.worker_bin.clone(),
            launcher_path: req.launcher_path.clone().or(prev_launcher),
            config_path: req.config_path.clone().or(prev_config),
            remote,
            emit_scripts_only: req.emit_scripts_only,
            startup_fallback_only: false,
            fallback_reason: None,
            process_path: req.process_path.clone(),
            user_path_override: req.user_path_override.clone(),
        };
        let installed = install_windows_service(&migrated_req)?;
        return Ok(RestartResult {
            restarted: installed.label == "Scheduled Task running" || req.emit_scripts_only,
            migrated: true,
            detail: format!("Windows service migrated ({})", installed.label),
            register_script: installed.register_script,
            restart_script: installed.restart_script,
        });
    }

    let restart_script = build_windows_restart_script();
    if req.emit_scripts_only {
        return Ok(RestartResult {
            restarted: true,
            migrated: false,
            detail: "Scheduled Task restart planned".to_string(),
            register_script: None,
            restart_script: Some(restart_script),
        });
    }

    match run_windows_powershell(&restart_script) {
        Ok(state) => {
            let s = if state.is_empty() { "unknown" } else { &state };
            Ok(RestartResult {
                restarted: state == "Running",
                migrated: false,
                detail: format!("Scheduled Task {s}"),
                register_script: None,
                restart_script: None,
            })
        }
        Err(detail) => Ok(RestartResult {
            restarted: false,
            migrated: false,
            detail,
            register_script: None,
            restart_script: None,
        }),
    }
}

pub fn windows_service_status(
    root_dir: &Path,
    launcher_override: Option<&str>,
    process_path: &str,
    user_path_override: Option<&str>,
    dry_run: bool,
) -> ServiceStatusResult {
    let mpath = manifest_path(root_dir);
    let existing_manifest: Option<WindowsServiceManifest> = fs::read_to_string(&mpath)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok());
    let has_legacy_vbs = existing_manifest.is_none() && legacy_vbs_path(root_dir).exists();

    let installed = existing_manifest.is_some() || has_legacy_vbs;
    let launcher_path = launcher_override
        .map(str::to_string)
        .or_else(|| existing_manifest.as_ref().and_then(|m| m.launcher_path.clone()));
    let stale_path_warning =
        compute_windows_path_warning(launcher_path.as_deref(), process_path, user_path_override);

    let state = if dry_run {
        if installed {
            "Ready".to_string()
        } else {
            "NotInstalled".to_string()
        }
    } else {
        run_windows_powershell(&build_windows_status_script())
            .unwrap_or_else(|_| "Unknown".to_string())
    };
    let running = state == "Running";
    let mode = existing_manifest.as_ref().map(|m| {
        if m.remote {
            "remote".to_string()
        } else {
            "with-workers".to_string()
        }
    });

    ServiceStatusResult {
        installed: installed || (state != "NotInstalled" && state != "Unknown"),
        running,
        platform: "win32".to_string(),
        label: if running {
            "Scheduled Task running".to_string()
        } else if installed {
            format!("Scheduled Task installed (state: {state})")
        } else {
            "Windows login service not installed".to_string()
        },
        location: format!("Scheduled Task: {WIN_TASK_NAME}"),
        pid: None,
        mode,
        launcher_path,
        config_path: existing_manifest.and_then(|m| m.config_path),
        glade_board_home: Some(root_dir.to_string_lossy().to_string()),
        stale_path_warning,
        note: if has_legacy_vbs {
            Some("Legacy supervisor.vbs detected; run restart or setup to migrate to native Rust supervisor.".to_string())
        } else {
            None
        },
    }
}
