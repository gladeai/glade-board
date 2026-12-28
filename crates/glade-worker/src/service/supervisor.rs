use super::FLEET_UPDATE_RESTART_EXIT_CODE;
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

#[derive(Debug, Clone)]
pub struct RunSupervisorOptions {
    pub root_dir: PathBuf,
    pub launcher_path: Option<String>,
    pub node_path: Option<String>,
    pub cli_path: Option<String>,
    pub config_path: Option<String>,
    pub remote: bool,
    pub log_file: PathBuf,
    pub restart_delay_ms: u64,
    pub update_delay_ms: u64,
    pub max_backoff_ms: u64,
    pub stable_run_ms: u64,
    pub max_restarts: Option<u32>,
}

#[cfg(test)]
impl RunSupervisorOptions {
    pub fn with_defaults(root_dir: PathBuf) -> Self {
        let log_file = root_dir.join("supervisor.log");
        Self {
            root_dir,
            launcher_path: None,
            node_path: None,
            cli_path: None,
            config_path: None,
            remote: false,
            log_file,
            restart_delay_ms: 10_000,
            update_delay_ms: 1_000,
            max_backoff_ms: 60_000,
            stable_run_ms: 30_000,
            max_restarts: None,
        }
    }
}

fn resolve_fallback_glade_board_exe() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let bin_name = if cfg!(windows) {
        "glade-board.exe"
    } else {
        "glade-board"
    };
    if exe
        .file_name()
        .is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case(bin_name))
    {
        return Some(exe);
    }
    let sibling = exe.parent()?.join(bin_name);
    if sibling.is_file() {
        return Some(sibling);
    }
    None
}

fn build_child_command(opts: &RunSupervisorOptions) -> Command {
    let mode_flag = if opts.remote {
        "--remote"
    } else {
        "--with-workers"
    };

    let mut cmd = if let Some(launcher) = opts.launcher_path.as_deref().filter(|s| !s.is_empty()) {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let lower = launcher.to_ascii_lowercase();
            if lower.ends_with(".cmd") || lower.ends_with(".bat") {
                let mut c = Command::new("cmd.exe");
                // Pass the /c command line via raw_arg so Rust's MSVCRT argument
                // quoting does not backslash-escape inner quotes (cmd.exe does not
                // treat `\"` as an escaped quote). `/s` unconditionally strips the
                // outer quotes, leaving `call "%GLADE_BOARD_LAUNCHER%" up <mode>`.
                c.raw_arg(format!(
                    "/d /s /c \"call \"%GLADE_BOARD_LAUNCHER%\" up {mode_flag}\""
                ));
                c
            } else {
                let mut c = Command::new(launcher);
                c.args(["up", mode_flag]);
                c
            }
        }
        #[cfg(not(windows))]
        {
            let mut c = Command::new(launcher);
            c.args(["up", mode_flag]);
            c
        }
    } else if let (Some(node), Some(cli)) = (
        opts.node_path.as_deref().filter(|s| !s.is_empty()),
        opts.cli_path.as_deref().filter(|s| !s.is_empty()),
    ) {
        let mut c = Command::new(node);
        c.args([cli, "up", mode_flag]);
        c
    } else if let Some(native_board) = resolve_fallback_glade_board_exe() {
        let mut c = Command::new(native_board);
        c.args(["up", mode_flag]);
        c
    } else {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let mut c = Command::new("cmd.exe");
            c.raw_arg(format!(
                "/d /s /c \"glade-board up {mode_flag}\""
            ));
            c
        }
        #[cfg(not(windows))]
        {
            let mut c = Command::new("glade-board");
            c.args(["up", mode_flag]);
            c
        }
    };

    cmd.current_dir(&opts.root_dir);
    cmd.env("GLADE_BOARD_HOME", &opts.root_dir);
    cmd.env("GLADE_BOARD_HEADLESS", "1");
    cmd.env_remove("GLADE_BOARD_DISPATCHED");
    cmd.env_remove("GLADE_LAUNCHER_WORKER_BIN");
    if let Some(launcher) = opts.launcher_path.as_deref().filter(|s| !s.is_empty()) {
        cmd.env("GLADE_BOARD_LAUNCHER", launcher);
    }
    if let Some(config) = opts.config_path.as_deref().filter(|s| !s.is_empty()) {
        cmd.env("AGENT_DELEGATION_CONFIG", config);
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    cmd
}

const MAX_SUPERVISOR_LOG_BYTES: u64 = 10 * 1024 * 1024;
const SUPERVISOR_LOG_ROTATIONS: usize = 3;

fn rotate_supervisor_log_if_oversized(log_path: &Path) {
    let Ok(meta) = fs::metadata(log_path) else {
        return;
    };
    if meta.len() <= MAX_SUPERVISOR_LOG_BYTES {
        return;
    }
    for i in (1..=SUPERVISOR_LOG_ROTATIONS).rev() {
        let dst = PathBuf::from(format!("{}.{i}", log_path.display()));
        let src = if i == 1 {
            log_path.to_path_buf()
        } else {
            PathBuf::from(format!("{}.{}", log_path.display(), i - 1))
        };
        if !src.exists() {
            continue;
        }
        let _ = fs::rename(&src, &dst);
    }
}

fn append_supervisor_note(log_path: &Path, line: &str) {
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(log_path) {
        let _ = writeln!(file, "[glade-supervisor] {line}");
    }
}

/// Native headless supervisor loop matching macOS `launchd` `KeepAlive`:
/// - Exit 0: clean exit, do not restart.
/// - Exit 75 (`FLEET_UPDATE_RESTART_EXIT_CODE`): fleet self-update, pause briefly and relaunch
///   immediately onto the promoted launcher with crash backoff reset.
/// - Any other non-zero exit (crash): restart with throttled backoff (resets after a stable run).
pub fn run_supervisor(opts: &RunSupervisorOptions) -> Result<i32, String> {
    run_supervisor_with_stop(opts, Arc::new(AtomicBool::new(false)))
}

pub fn run_supervisor_with_stop(
    opts: &RunSupervisorOptions,
    stop: Arc<AtomicBool>,
) -> Result<i32, String> {
    let _version_lease = crate::install::acquire_current_version_lease();
    fs::create_dir_all(&opts.root_dir)
        .map_err(|e| format!("failed to create {}: {e}", opts.root_dir.display()))?;
    if let Some(parent) = opts.log_file.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
    }

    let mut restarts: u32 = 0;
    let mut backoff_ms = opts.restart_delay_ms.max(10);

    loop {
        if stop.load(Ordering::SeqCst) {
            return Ok(0);
        }

        rotate_supervisor_log_if_oversized(&opts.log_file);

        let stdout_file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&opts.log_file)
            .map_err(|e| format!("failed to open log {}: {e}", opts.log_file.display()))?;
        let stderr_file = stdout_file
            .try_clone()
            .map_err(|e| format!("failed to clone log handle: {e}"))?;

        let started = Instant::now();
        let mut cmd = build_child_command(opts);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::from(stdout_file))
            .stderr(Stdio::from(stderr_file));

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("failed to spawn supervised process: {e}"))?;

        let status = child
            .wait()
            .map_err(|e| format!("failed to wait on supervised process: {e}"))?;
        let elapsed_ms = started.elapsed().as_millis() as u64;
        let code = status.code().unwrap_or(1);

        if code == 0 {
            return Ok(0);
        }

        if stop.load(Ordering::SeqCst) {
            return Ok(code);
        }

        if let Some(max) = opts.max_restarts
            && restarts >= max
        {
            append_supervisor_note(
                &opts.log_file,
                &format!("exited with code {code}; reached max restarts ({max}), stopping"),
            );
            return Ok(code);
        }

        restarts = restarts.saturating_add(1);

        if code == FLEET_UPDATE_RESTART_EXIT_CODE {
            append_supervisor_note(
                &opts.log_file,
                &format!(
                    "exited with code {code} (fleet update restart); relaunching in {}ms",
                    opts.update_delay_ms
                ),
            );
            backoff_ms = opts.restart_delay_ms.max(10);
            if opts.update_delay_ms > 0 {
                thread::sleep(Duration::from_millis(opts.update_delay_ms));
            }
            continue;
        }

        if elapsed_ms >= opts.stable_run_ms {
            backoff_ms = opts.restart_delay_ms.max(10);
        }
        let sleep_ms = backoff_ms.min(opts.max_backoff_ms.max(backoff_ms));
        append_supervisor_note(
            &opts.log_file,
            &format!("crashed with exit code {code} after {elapsed_ms}ms; restarting in {sleep_ms}ms"),
        );
        if sleep_ms > 0 {
            thread::sleep(Duration::from_millis(sleep_ms));
        }
        backoff_ms = backoff_ms
            .saturating_mul(2)
            .min(opts.max_backoff_ms.max(opts.restart_delay_ms.max(10)));
    }
}
