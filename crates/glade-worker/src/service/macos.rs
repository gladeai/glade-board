use super::{
    InstallResult, MAC_LAUNCHD_LABEL, RestartResult, ServiceStatusResult, UninstallResult,
    is_explicit_or_non_default_home, xml_escape,
};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    thread,
    time::Duration,
};

#[derive(Debug, Clone)]
pub struct MacLaunchdPlistOptions {
    pub node_path: String,
    pub cli_path: String,
    pub config_path: Option<String>,
    pub remote: bool,
    pub stdout_log: String,
    pub stderr_log: String,
    pub path_env: String,
    pub home_dir: String,
    pub working_dir: String,
    pub launcher_path: Option<String>,
    /// Emitted as `GLADE_BOARD_HOME` when an explicit `--dir` or non-default home is configured.
    pub glade_board_home: Option<String>,
}

pub fn build_mac_launchd_plist(opts: &MacLaunchdPlistOptions) -> String {
    let mode_flag = if opts.remote {
        "--remote"
    } else {
        "--with-workers"
    };
    let program = if let Some(launcher) = opts.launcher_path.as_deref().filter(|s| !s.is_empty()) {
        format!(
            "    <string>{}</string>\n    <string>up</string>\n    <string>{mode_flag}</string>",
            xml_escape(launcher)
        )
    } else {
        format!(
            "    <string>{}</string>\n    <string>{}</string>\n    <string>up</string>\n    <string>{mode_flag}</string>",
            xml_escape(&opts.node_path),
            xml_escape(&opts.cli_path)
        )
    };

    let mut env_lines = Vec::new();
    env_lines.push(format!(
        "    <key>PATH</key>\n    <string>{}</string>",
        xml_escape(&opts.path_env)
    ));
    if let Some(cfg) = opts.config_path.as_deref().filter(|s| !s.is_empty()) {
        env_lines.push(format!(
            "    <key>AGENT_DELEGATION_CONFIG</key>\n    <string>{}</string>",
            xml_escape(cfg)
        ));
    }
    if let Some(home) = opts
        .glade_board_home
        .as_deref()
        .filter(|s| !s.is_empty())
    {
        env_lines.push(format!(
            "    <key>GLADE_BOARD_HOME</key>\n    <string>{}</string>",
            xml_escape(home)
        ));
    }
    env_lines.push(format!(
        "    <key>HOME</key>\n    <string>{}</string>",
        xml_escape(&opts.home_dir)
    ));
    let env_block = env_lines.join("\n");

    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label}</string>
  <key>ProgramArguments</key>
  <array>
{program}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
{env_block}
  </dict>
  <key>WorkingDirectory</key>
  <string>{working_dir}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ExitTimeOut</key>
  <integer>300</integer>
  <key>StandardOutPath</key>
  <string>{stdout_log}</string>
  <key>StandardErrorPath</key>
  <string>{stderr_log}</string>
</dict>
</plist>
"#,
        label = MAC_LAUNCHD_LABEL,
        program = program,
        env_block = env_block,
        working_dir = xml_escape(&opts.working_dir),
        stdout_log = xml_escape(&opts.stdout_log),
        stderr_log = xml_escape(&opts.stderr_log),
    )
}

pub fn default_plist_path(home_dir: &Path) -> PathBuf {
    home_dir
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{MAC_LAUNCHD_LABEL}.plist"))
}

#[cfg(unix)]
fn current_uid() -> Option<String> {
    // SAFETY: getuid takes no arguments and has no preconditions.
    Some(unsafe { libc::getuid() }.to_string())
}

#[cfg(not(unix))]
fn current_uid() -> Option<String> {
    None
}

fn run_launchctl(args: &[&str]) -> Result<String, String> {
    let output = Command::new("launchctl")
        .args(args)
        .output()
        .map_err(|e| format!("failed to run launchctl: {e}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        Err(if detail.is_empty() {
            format!("launchctl {} exited with {}", args.join(" "), output.status)
        } else {
            detail
        })
    }
}

pub struct MacInstallRequest {
    pub root_dir: PathBuf,
    pub explicit_dir: bool,
    pub node_path: String,
    pub cli_path: String,
    pub launcher_path: Option<String>,
    pub config_path: Option<String>,
    pub remote: bool,
    pub path_env: String,
    pub home_dir: PathBuf,
    pub plist_path: Option<PathBuf>,
    pub dry_run: bool,
}

pub fn install_mac_service(req: &MacInstallRequest) -> Result<InstallResult, String> {
    fs::create_dir_all(&req.root_dir)
        .map_err(|e| format!("failed to create {}: {e}", req.root_dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&req.root_dir, fs::Permissions::from_mode(0o700));
    }

    let plist_path = req
        .plist_path
        .clone()
        .unwrap_or_else(|| default_plist_path(&req.home_dir));
    if let Some(parent) = plist_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
    }

    let glade_board_home = if is_explicit_or_non_default_home(
        &req.root_dir,
        req.explicit_dir,
        super::ServicePlatform::Darwin,
    ) {
        Some(req.root_dir.to_string_lossy().to_string())
    } else {
        None
    };

    let plist = build_mac_launchd_plist(&MacLaunchdPlistOptions {
        node_path: req.node_path.clone(),
        cli_path: req.cli_path.clone(),
        config_path: req.config_path.clone(),
        remote: req.remote,
        stdout_log: req
            .root_dir
            .join("supervisor.stdout.log")
            .to_string_lossy()
            .to_string(),
        stderr_log: req
            .root_dir
            .join("supervisor.stderr.log")
            .to_string_lossy()
            .to_string(),
        path_env: req.path_env.clone(),
        home_dir: req.home_dir.to_string_lossy().to_string(),
        working_dir: req.home_dir.to_string_lossy().to_string(),
        launcher_path: req.launcher_path.clone(),
        glade_board_home,
    });

    fs::write(&plist_path, plist)
        .map_err(|e| format!("failed to write {}: {e}", plist_path.display()))?;

    if !req.dry_run
        && let Some(uid) = current_uid()
    {
        let service_target = format!("gui/{uid}/{MAC_LAUNCHD_LABEL}");
        let domain = format!("gui/{uid}");
        let plist_str = plist_path.to_string_lossy().to_string();
        let _ = run_launchctl(&["bootout", &service_target]);
        thread::sleep(Duration::from_millis(750));
        if run_launchctl(&["bootstrap", &domain, &plist_str]).is_err() {
            thread::sleep(Duration::from_millis(1000));
            run_launchctl(&["bootstrap", &domain, &plist_str])?;
        }
    }

    Ok(InstallResult {
        installed: true,
        location: plist_path.to_string_lossy().to_string(),
        label: "Login service installed".to_string(),
        note: None,
        warning: None,
        register_script: None,
        restart_script: None,
    })
}

pub fn uninstall_mac_service(
    home_dir: &Path,
    plist_path: Option<&Path>,
    dry_run: bool,
) -> Result<UninstallResult, String> {
    let target_plist = plist_path
        .map(PathBuf::from)
        .unwrap_or_else(|| default_plist_path(home_dir));

    if !dry_run
        && let Some(uid) = current_uid()
    {
        let service_target = format!("gui/{uid}/{MAC_LAUNCHD_LABEL}");
        let _ = run_launchctl(&["bootout", &service_target]);
    }

    let existed = target_plist.exists();
    if existed {
        fs::remove_file(&target_plist)
            .map_err(|e| format!("failed to remove {}: {e}", target_plist.display()))?;
    }

    Ok(UninstallResult {
        uninstalled: existed,
        location: target_plist.to_string_lossy().to_string(),
        label: if existed {
            "Login service uninstalled".to_string()
        } else {
            "No LaunchAgent installed".to_string()
        },
        note: None,
    })
}

pub fn restart_mac_service(req: &MacInstallRequest) -> Result<RestartResult, String> {
    let plist_path = req
        .plist_path
        .clone()
        .unwrap_or_else(|| default_plist_path(&req.home_dir));

    let existing_plist = match fs::read_to_string(&plist_path) {
        Ok(text) => text,
        Err(_) => {
            return Ok(RestartResult {
                restarted: false,
                migrated: false,
                detail: "no LaunchAgent installed (run `glade-board setup` to install)".to_string(),
                register_script: None,
                restart_script: None,
            });
        }
    };

    let Some(uid) = current_uid() else {
        return Ok(RestartResult {
            restarted: false,
            migrated: false,
            detail: "no uid available".to_string(),
            register_script: None,
            restart_script: None,
        });
    };

    let needs_launcher_migration = req
        .launcher_path
        .as_deref()
        .filter(|s| !s.is_empty())
        .is_some_and(|launcher| {
            !existing_plist.contains(&format!("<string>{}</string>", xml_escape(launcher)))
        });

    let expected_home = if is_explicit_or_non_default_home(
        &req.root_dir,
        req.explicit_dir,
        super::ServicePlatform::Darwin,
    ) {
        Some(req.root_dir.to_string_lossy().to_string())
    } else {
        None
    };
    let needs_home_migration = expected_home.as_deref().is_some_and(|home| {
        !existing_plist.contains(&format!(
            "<key>GLADE_BOARD_HOME</key>\n    <string>{}</string>",
            xml_escape(home)
        )) && !existing_plist.contains(&format!(
            "<key>GLADE_BOARD_HOME</key><string>{}</string>",
            xml_escape(home)
        ))
    });

    if needs_launcher_migration || needs_home_migration {
        let remote = existing_plist.contains("<string>--remote</string>");
        let migrated_req = MacInstallRequest {
            root_dir: req.root_dir.clone(),
            explicit_dir: req.explicit_dir,
            node_path: req.node_path.clone(),
            cli_path: req.cli_path.clone(),
            launcher_path: req.launcher_path.clone(),
            config_path: req
                .config_path
                .clone()
                .or_else(|| extract_plist_env(&existing_plist, "AGENT_DELEGATION_CONFIG")),
            remote,
            path_env: req.path_env.clone(),
            home_dir: req.home_dir.clone(),
            plist_path: Some(plist_path),
            dry_run: req.dry_run,
        };
        install_mac_service(&migrated_req)?;
        return Ok(RestartResult {
            restarted: true,
            migrated: true,
            detail: "LaunchAgent migrated to managed launcher and reloaded".to_string(),
            register_script: None,
            restart_script: None,
        });
    }

    if req.dry_run {
        return Ok(RestartResult {
            restarted: true,
            migrated: false,
            detail: "launchd kickstart (dry-run)".to_string(),
            register_script: None,
            restart_script: None,
        });
    }

    let service_target = format!("gui/{uid}/{MAC_LAUNCHD_LABEL}");
    match run_launchctl(&["kickstart", "-k", &service_target]) {
        Ok(_) => Ok(RestartResult {
            restarted: true,
            migrated: false,
            detail: "launchd kickstart".to_string(),
            register_script: None,
            restart_script: None,
        }),
        Err(detail) => Ok(RestartResult {
            restarted: false,
            migrated: false,
            detail,
            register_script: None,
            restart_script: None,
        }),
    }
}

pub fn mac_service_status(
    home_dir: &Path,
    plist_path: Option<&Path>,
    dry_run: bool,
) -> ServiceStatusResult {
    let target_plist = plist_path
        .map(PathBuf::from)
        .unwrap_or_else(|| default_plist_path(home_dir));

    let Ok(existing_plist) = fs::read_to_string(&target_plist) else {
        return ServiceStatusResult {
            installed: false,
            running: false,
            platform: "darwin".to_string(),
            label: "LaunchAgent not installed".to_string(),
            location: target_plist.to_string_lossy().to_string(),
            pid: None,
            mode: None,
            launcher_path: None,
            config_path: None,
            glade_board_home: None,
            stale_path_warning: None,
            note: None,
        };
    };

    let mode = if existing_plist.contains("<string>--remote</string>") {
        Some("remote".to_string())
    } else if existing_plist.contains("<string>--with-workers</string>") {
        Some("with-workers".to_string())
    } else {
        None
    };

    let config_path = extract_plist_env(&existing_plist, "AGENT_DELEGATION_CONFIG");
    let glade_board_home = extract_plist_env(&existing_plist, "GLADE_BOARD_HOME");
    let launcher_path = extract_plist_first_program_arg(&existing_plist);

    let (running, pid) = if dry_run {
        (false, None)
    } else if let Some(uid) = current_uid() {
        let service_target = format!("gui/{uid}/{MAC_LAUNCHD_LABEL}");
        match run_launchctl(&["print", &service_target]) {
            Ok(out) => parse_launchctl_print(&out),
            Err(_) => (false, None),
        }
    } else {
        (false, None)
    };

    ServiceStatusResult {
        installed: true,
        running,
        platform: "darwin".to_string(),
        label: if running {
            "LaunchAgent running".to_string()
        } else {
            "LaunchAgent installed (not running)".to_string()
        },
        location: target_plist.to_string_lossy().to_string(),
        pid,
        mode,
        launcher_path,
        config_path,
        glade_board_home,
        stale_path_warning: None,
        note: None,
    }
}

pub(crate) fn extract_plist_env(plist: &str, key: &str) -> Option<String> {
    let needle = format!("<key>{key}</key>");
    let start = plist.find(&needle)? + needle.len();
    let rest = &plist[start..];
    let open = rest.find("<string>")? + "<string>".len();
    let after_open = &rest[open..];
    let close = after_open.find("</string>")?;
    Some(xml_unescape(&after_open[..close]))
}

fn extract_plist_first_program_arg(plist: &str) -> Option<String> {
    let needle = "<key>ProgramArguments</key>";
    let start = plist.find(needle)? + needle.len();
    let rest = &plist[start..];
    let open = rest.find("<string>")? + "<string>".len();
    let after_open = &rest[open..];
    let close = after_open.find("</string>")?;
    let first = xml_unescape(&after_open[..close]);
    let after_first = &after_open[close + "</string>".len()..];
    // If the second arg is "up", the first arg is a managed launcher (not node + cli.js).
    let second_open = after_first.find("<string>")? + "<string>".len();
    let after_second = &after_first[second_open..];
    let second_close = after_second.find("</string>")?;
    if &after_second[..second_close] == "up" {
        Some(first)
    } else {
        None
    }
}

fn xml_unescape(s: &str) -> String {
    s.replace("&apos;", "'")
        .replace("&quot;", "\"")
        .replace("&gt;", ">")
        .replace("&lt;", "<")
        .replace("&amp;", "&")
}

pub(crate) fn parse_launchctl_print(output: &str) -> (bool, Option<u32>) {
    let mut top_state: Option<&str> = None;
    let mut job_state: Option<&str> = None;
    let mut pid = None;
    for line in output.lines() {
        let trimmed = line.trim();
        // `launchctl print` prints a top-level `\tstate = running` (or `\tjob state = running`)
        // followed later by nested `\t\tstate = active` entries inside endpoints/properties.
        // Only record the top-level service state so nested blocks never overwrite it.
        if top_state.is_none()
            && line.starts_with('\t')
            && !line.starts_with("\t\t")
            && let Some(rest) = trimmed.strip_prefix("state = ")
        {
            top_state = Some(rest.trim());
        } else if job_state.is_none()
            && let Some(rest) = trimmed.strip_prefix("job state = ")
        {
            job_state = Some(rest.trim());
        } else if pid.is_none()
            && let Some(rest) = trimmed.strip_prefix("pid = ")
        {
            pid = rest.trim().parse::<u32>().ok();
        }
    }
    let state = top_state.or(job_state).or_else(|| {
        output
            .lines()
            .find_map(|l| l.trim().strip_prefix("state = ").map(str::trim))
    });
    (state == Some("running"), pid)
}
