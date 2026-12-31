use crate::install::{ManagedInstallState, ReleasePlatform, read_managed_install_state};
use crate::service;
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TopLevelRoute {
    NativeFastPath,
    NodeRuntime,
}

/// Decide whether top-level `glade-board <args...>` should run natively in Rust
/// (zero Node startup) or dispatch into the bundled `@vercel/board` Node runtime.
pub fn classify_glade_board_route(args: &[String]) -> TopLevelRoute {
    let Some(first) = args.first().map(String::as_str) else {
        return TopLevelRoute::NodeRuntime;
    };
    match first {
        "--version" | "-V" | "version" | "capabilities" | "install" | "update" | "service"
        | "sessions" | "config" | "worktree" | "doctor" | "action" | "claude" | "codex"
        | "google" | "ahp" | "--target" => TopLevelRoute::NativeFastPath,
        "mcp" | "desktop-mcp" => {
            if args.iter().skip(1).any(|a| {
                matches!(a.as_str(), "--standalone" | "--help" | "-h" | "--config")
                    || a.starts_with("--config=")
            }) {
                TopLevelRoute::NodeRuntime
            } else {
                TopLevelRoute::NativeFastPath
            }
        }
        "--config" => match args.get(2).map(String::as_str) {
            Some("doctor" | "config") => TopLevelRoute::NativeFastPath,
            _ => TopLevelRoute::NodeRuntime,
        },
        _ => TopLevelRoute::NodeRuntime,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedNodeRuntime {
    pub node_bin: PathBuf,
    pub cli_script: PathBuf,
    pub managed_root: Option<PathBuf>,
}

fn node_filename() -> &'static str {
    if cfg!(windows) { "node.exe" } else { "node" }
}

fn binary_filename() -> &'static str {
    if cfg!(windows) {
        "glade-board.exe"
    } else {
        "glade-board"
    }
}

fn sibling_runtime_for_exe(exe: &Path) -> Option<ResolvedNodeRuntime> {
    let bin_dir = exe.parent()?;
    let version_root = bin_dir.parent()?;
    let runtime_dir = version_root.join("runtime");
    let node_bin = runtime_dir.join(node_filename());
    let cli_script = runtime_dir.join("cli.mjs");
    if node_bin.is_file() && cli_script.is_file() {
        let managed_root = version_root
            .parent()
            .filter(|p| p.file_name().is_some_and(|n| n == "versions"))
            .and_then(|p| p.parent())
            .map(PathBuf::from);
        return Some(ResolvedNodeRuntime {
            node_bin,
            cli_script,
            managed_root,
        });
    }
    None
}

fn managed_root_candidates_for_outer_exe(exe: &Path) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Some(env_home) = env::var_os("GLADE_BOARD_HOME").filter(|v| !v.is_empty()) {
        roots.push(PathBuf::from(env_home));
    }
    if let Some(parent) = exe.parent() {
        if parent.file_name().is_some_and(|n| n == "bin")
            && let Some(grandparent) = parent.parent()
        {
            roots.push(grandparent.to_path_buf());
        }
    }
    let home = service::user_home_dir();
    let default_root =
        service::os_default_glade_board_home(service::ServicePlatform::current(), &home);
    if !roots.iter().any(|r| r == &default_root) {
        roots.push(default_root);
    }
    roots
}

fn read_active_state_for_outer_exe(exe: &Path) -> Option<(PathBuf, ManagedInstallState)> {
    for root in managed_root_candidates_for_outer_exe(exe) {
        let state_file = root.join("current.json");
        if let Some(state) = read_managed_install_state(&state_file) {
            return Some((root, state));
        }
    }
    None
}

/// If `current_exe` is an outer copied launcher (e.g. `<root>/bin/glade-board.exe`
/// on Windows) without a sibling `../runtime/node`, check `current.json` and
/// return the active versioned `versions/<ver>/bin/glade-board(.exe)` target to
/// re-dispatch into.
pub fn find_outer_launcher_dispatch_target(
    raw_exe: &Path,
    canonical_exe: &Path,
) -> Option<(PathBuf, PathBuf)> {
    if env::var_os("GLADE_BOARD_DISPATCHED").is_some_and(|v| v == "1") {
        return None;
    }
    if sibling_runtime_for_exe(canonical_exe).is_some() {
        return None;
    }
    // Only binaries living inside a `bin/` launcher directory (e.g. `<root>/bin/glade-board.exe`
    // or `~/.local/bin/glade-board`) act as outer managed launchers; never redirect Cargo
    // target builds (such as `<target-dir>/debug/glade-board`) to a global managed install.
    if !raw_exe
        .parent()
        .and_then(|p| p.file_name())
        .is_some_and(|n| n == "bin")
    {
        return None;
    }
    // Never redirect builds inside a repository checkout to a globally installed managed version.
    if find_dev_cli_js(canonical_exe, None).is_some() {
        return None;
    }
    let (root, state) = read_active_state_for_outer_exe(raw_exe)?;
    let target = if !state.binary_path.is_empty() {
        PathBuf::from(&state.binary_path)
    } else {
        root.join("versions")
            .join(&state.version)
            .join("bin")
            .join(binary_filename())
    };
    if !target.is_file() {
        return None;
    }
    let target_canonical = fs::canonicalize(&target).unwrap_or_else(|_| target.clone());
    if target_canonical == canonical_exe {
        return None;
    }
    Some((root, target))
}

fn find_dev_cli_js(exe: &Path, cwd: Option<&Path>) -> Option<PathBuf> {
    if let Some(explicit) = env::var_os("GLADE_BOARD_CLI_JS").filter(|v| !v.is_empty()) {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Some(p);
        }
    }
    for start in [exe.parent(), cwd].into_iter().flatten() {
        for ancestor in start.ancestors() {
            let candidate = ancestor
                .join("packages")
                .join("glade-board")
                .join("dist")
                .join("cli.js");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub fn resolve_node_runtime(
    raw_exe: &Path,
    canonical_exe: &Path,
    cwd: Option<&Path>,
) -> Result<ResolvedNodeRuntime, String> {
    // 1. Sibling `../runtime/node(.exe)` + `../runtime/cli.mjs` relative to active binary.
    if let Some(sibling) = sibling_runtime_for_exe(canonical_exe) {
        return Ok(sibling);
    }

    // 2. Active managed install pointed to by `current.json` (when not in a dev checkout).
    let dev_cli = find_dev_cli_js(canonical_exe, cwd);
    if dev_cli.is_none()
        && let Some((root, state)) = read_active_state_for_outer_exe(raw_exe)
    {
        let node_bin = PathBuf::from(&state.node_path);
        let cli_script = PathBuf::from(&state.cli_path);
        if node_bin.is_file() && cli_script.is_file() {
            return Ok(ResolvedNodeRuntime {
                node_bin,
                cli_script,
                managed_root: Some(root),
            });
        }
    }

    // 3. Dev fallback inside a repository checkout (or `GLADE_BOARD_CLI_JS`).
    if let Some(cli_script) = dev_cli {
        let node_bin = env::var_os("GLADE_BOARD_NODE")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("node"));
        return Ok(ResolvedNodeRuntime {
            node_bin,
            cli_script,
            managed_root: None,
        });
    }

    let platform_hint = ReleasePlatform::current()
        .map(|p| p.as_str())
        .unwrap_or("your platform");
    Err(format!(
        "glade-board could not locate its bundled runtime/node + runtime/cli.mjs for {platform_hint}. \
         Reinstall with install.sh / install.ps1, or set GLADE_BOARD_CLI_JS for local development."
    ))
}

pub fn exec_child_and_exit(mut cmd: Command) -> ! {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let err = cmd.exec();
        eprintln!("glade-board: failed to execute runtime: {err}");
        std::process::exit(1);
    }
    #[cfg(not(unix))]
    {
        #[cfg(windows)]
        {
            // When launched under the headless Windows supervisor (`glade-boardw.exe`),
            // propagate `CREATE_NO_WINDOW` across outer-launcher re-dispatch and
            // bundled `runtime\node.exe` spawns so Windows never allocates a blank console.
            if env::var_os("GLADE_BOARD_HEADLESS").is_some_and(|v| v == "1") {
                use std::os::windows::process::CommandExt;
                const CREATE_NO_WINDOW: u32 = 0x0800_0000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
        }
        match cmd.status() {
            Ok(status) => std::process::exit(status.code().unwrap_or(1)),
            Err(err) => {
                eprintln!("glade-board: failed to execute runtime: {err}");
                std::process::exit(1);
            }
        }
    }
}

pub fn dispatch_to_node_runtime(args: &[String]) -> ! {
    let raw_exe = env::current_exe().unwrap_or_else(|_| PathBuf::from(binary_filename()));
    let canonical_exe = fs::canonicalize(&raw_exe).unwrap_or_else(|_| raw_exe.clone());
    let cwd = env::current_dir().ok();

    let runtime = match resolve_node_runtime(&raw_exe, &canonical_exe, cwd.as_deref()) {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("glade-board: {err}");
            std::process::exit(1);
        }
    };

    let mut cmd = Command::new(&runtime.node_bin);
    cmd.arg(&runtime.cli_script).args(args);
    // Pass the running binary as a soft launcher hint without clobbering any
    // explicit user `GLADE_WORKER_BIN` override, and clear outer-launcher
    // dispatch suppression so spawned children resolve `current.json` cleanly.
    cmd.env("GLADE_LAUNCHER_WORKER_BIN", &canonical_exe);
    cmd.env_remove("GLADE_BOARD_DISPATCHED");

    if env::var_os("GLADE_BOARD_LAUNCHER").is_none() && raw_exe != canonical_exe {
        cmd.env("GLADE_BOARD_LAUNCHER", &raw_exe);
    }
    if let Some(root) = runtime.managed_root
        && env::var_os("GLADE_BOARD_MANAGED_ROOT").is_none()
    {
        cmd.env("GLADE_BOARD_MANAGED_ROOT", root);
    }

    exec_child_and_exit(cmd);
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn routes_native_and_node_commands_accurately() {
        for native in [
            vec!["--version"],
            vec!["-V"],
            vec!["install", "status", "--json"],
            vec!["update", "--version", "0.5.0"],
            vec!["service", "status", "--json"],
            vec!["sessions", "list", "--json"],
            vec!["config", "load"],
            vec!["worktree", "inspect-head"],
            vec!["doctor", "--json"],
            vec!["--config", "/tmp/targets.toml", "doctor", "--json"],
            vec!["action", "status", "store", "req.json"],
            vec!["claude", "--help"],
            vec!["codex", "--help"],
            vec!["google", "--help"],
            vec!["ahp", "--help"],
            vec!["mcp"],
            vec!["mcp", "--dir", "/tmp/home"],
            vec!["desktop-mcp"],
            vec!["desktop-mcp", "--project", "gladeai/glade-board"],
        ] {
            let owned: Vec<String> = native.into_iter().map(str::to_string).collect();
            assert_eq!(
                classify_glade_board_route(&owned),
                TopLevelRoute::NativeFastPath,
                "expected native fast path for {owned:?}"
            );
        }

        for node in [
            vec![],
            vec!["--help"],
            vec!["-h"],
            vec!["up", "--remote"],
            vec!["mcp", "--standalone"],
            vec!["mcp", "--config", "/tmp/custom.toml"],
            vec!["mcp", "--help"],
            vec!["desktop-mcp", "--standalone"],
            vec!["desktop-mcp", "-h"],
            vec!["delegate", "reviewer", "check this"],
            vec!["inspect", "msg_1"],
            vec!["cancel", "msg_1"],
            vec!["review", "msg_1"],
            vec!["status"],
            vec!["logs"],
            vec!["stop"],
            vec!["setup"],
            vec!["init"],
            vec!["project", "add"],
            vec!["targets"],
            vec!["worker", "--target", "reviewer"],
            vec!["unblock", "msg_1"],
            vec!["fetch", "msg_1"],
            vec!["publish", "msg_1"],
            vec!["fleet", "update"],
            vec!["--unknown-flag"],
        ] {
            let owned: Vec<String> = node.into_iter().map(str::to_string).collect();
            assert_eq!(
                classify_glade_board_route(&owned),
                TopLevelRoute::NodeRuntime,
                "expected Node runtime route for {owned:?}"
            );
        }
    }

    #[test]
    fn resolves_sibling_runtime_before_anything_else() {
        let tmp = tempdir().unwrap();
        let ver_dir = tmp.path().join("versions").join("0.5.0");
        let bin_path = ver_dir.join("bin").join(binary_filename());
        let node_path = ver_dir.join("runtime").join(node_filename());
        let cli_path = ver_dir.join("runtime").join("cli.mjs");
        fs::create_dir_all(bin_path.parent().unwrap()).unwrap();
        fs::create_dir_all(node_path.parent().unwrap()).unwrap();
        fs::write(&bin_path, b"bin").unwrap();
        fs::write(&node_path, b"node").unwrap();
        fs::write(&cli_path, b"cli").unwrap();

        let resolved = resolve_node_runtime(&bin_path, &bin_path, None).unwrap();
        assert_eq!(resolved.node_bin, node_path);
        assert_eq!(resolved.cli_script, cli_path);
        assert_eq!(resolved.managed_root.as_deref(), Some(tmp.path()));
    }
}
