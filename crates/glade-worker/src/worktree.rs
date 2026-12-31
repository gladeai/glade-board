//! Isolated Git worktree checkpoint materializer, exporter, importer, and
//! repository inspection engine.
//!
//! Exposes the `glade-worker worktree <subcommand>` CLI surface:
//! - `worktree ensure-cache --project <p> --repo <path> (--cache-dir <dir> | --glade-root <dir>) [--json]`
//! - `worktree materialize --project <p> --repo <path> (--attempt-dir <dir> | --glade-root <dir> --attempt-key <k>) [--base-commit <sha>] [--cache-dir <dir>] [--bundle-path <path> [--bundle-sha256 <hex>] [--snapshot-commit <sha>]] [--json]`
//! - `worktree export --attempt-dir <dir> --base-commit <sha> --bundle-out <path> [--bare-dir <dir> | --project <p> (--cache-dir <dir> | --glade-root <dir>) [--repo <path>]] [--message <msg>] [--max-bytes <n>] [--json]`
//! - `worktree snapshot --repo <path> --bundle-out <path> [--base-commit <sha>] [--tracked-only] [--message <msg>] [--max-bytes <n>] [--json]`
//! - `worktree import --repo <path> --bundle-path <path> --snapshot-commit <sha> (--ref <name> | --branch <name>) [--bundle-sha256 <hex>] [--force] [--json]`
//! - `worktree inspect-head --repo <path> [--json]`

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
    sync::atomic::{AtomicU64, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

/// Maximum v1 checkpoint bundle size accepted for Board attachment upload (4 MiB).
pub const MAX_CHECKPOINT_BUNDLE_BYTES: usize = 4 * 1024 * 1024;

const MAX_FULL_ATTEMPT_CLONE_BYTES: u64 = 64 * 1024 * 1024;

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

#[cfg(windows)]
const NULL_HOOKS_PATH: &str = "NUL";
#[cfg(not(windows))]
const NULL_HOOKS_PATH: &str = "/dev/null";

/// Returns `true` if `rel_path` matches a blocked secret filename pattern.
///
/// Mirrors `worktree.ts`:
/// - `/(^|\/)\.env($|\.)/i` (excluding standard non-secret templates such as
///   `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `.env.schema`,
///   and `.env.*.example`/`.sample`/`.template`)
/// - `/(^|\/)id_(rsa|ed25519|ecdsa)$/i`
/// - `/\.pem$/i`
/// - `/\.p12$/i`
/// - `/\.pfx$/i`
/// - `/\.key$/i`
pub fn is_blocked_secret_path(rel_path: &str) -> bool {
    let normalized = rel_path.replace('\\', "/");
    let lower = normalized.to_ascii_lowercase();

    for ext in [".pem", ".p12", ".pfx", ".key"] {
        if lower.ends_with(ext) {
            return true;
        }
    }

    let basename = lower.rsplit('/').next().unwrap_or(&lower);
    if basename == ".env" {
        return true;
    }
    if basename.starts_with(".env.") {
        let is_template = matches!(
            basename,
            ".env.example" | ".env.sample" | ".env.template" | ".env.dist" | ".env.schema"
        ) || basename.ends_with(".example")
            || basename.ends_with(".sample")
            || basename.ends_with(".template");
        if !is_template {
            return true;
        }
    }
    if matches!(basename, "id_rsa" | "id_ed25519" | "id_ecdsa") {
        return true;
    }

    false
}

pub fn slugify_project(project_name: &str) -> String {
    project_name
        .to_ascii_lowercase()
        .chars()
        .map(|c| {
            if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect()
}

pub fn sanitize_key(raw: &str) -> String {
    raw.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// Collision-resistant, Windows `MAX_PATH`-safe directory name for an attempt
/// key. Keeps a short readable prefix while hashing the full key so UUID
/// assignments with multiple attempts never truncate to the same directory.
pub fn attempt_dir_name(attempt_key: &str) -> String {
    let digest = sha256_hex(attempt_key.as_bytes());
    let safe = sanitize_key(attempt_key);
    let prefix: String = safe.chars().take(12).collect();
    let trimmed = prefix.trim_end_matches(['-', '_']);
    if trimmed.is_empty() {
        format!("wt-{}", &digest[..16])
    } else {
        format!("{trimmed}-{}", &digest[..12])
    }
}

pub fn resolve_worktree_root(glade_root: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(local_app_data) = env::var_os("LOCALAPPDATA")
        && !local_app_data.is_empty()
    {
        return PathBuf::from(local_app_data).join("gbw");
    }
    glade_root.join("worktrees")
}

pub fn resolve_cache_clone_path(glade_root: &Path, project_name: &str) -> PathBuf {
    glade_root
        .join("git-cache")
        .join(format!("{}.git", slugify_project(project_name)))
}

fn default_glade_root() -> Result<PathBuf, String> {
    if let Some(root) = env::var_os("GLADE_BOARD_ROOT").filter(|v| !v.is_empty()) {
        return Ok(PathBuf::from(root));
    }
    #[cfg(windows)]
    let base = env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            env::var_os("USERPROFILE")
                .filter(|v| !v.is_empty())
                .map(|p| PathBuf::from(p).join("AppData").join("Local"))
        });
    #[cfg(not(windows))]
    let base = env::var_os("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| {
            env::var_os("HOME")
                .filter(|v| !v.is_empty())
                .map(|p| PathBuf::from(p).join(".local").join("share"))
        });
    base.map(|dir| dir.join("glade-board")).ok_or_else(|| {
        "cannot resolve default cache directory; supply --cache-dir <dir> or --glade-root <dir>"
            .into()
    })
}

fn resolve_bare_dir(
    project: &str,
    cache_dir: Option<&Path>,
    glade_root: Option<&Path>,
) -> Result<PathBuf, String> {
    if let Some(cache) = cache_dir {
        let is_bare_git_dir = cache
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("git"))
            || cache.join("HEAD").is_file();
        if is_bare_git_dir {
            return Ok(cache.to_path_buf());
        }
        return Ok(cache.join(format!("{}.git", slugify_project(project))));
    }
    if let Some(root) = glade_root {
        return Ok(resolve_cache_clone_path(root, project));
    }
    Ok(resolve_cache_clone_path(&default_glade_root()?, project))
}

fn next_tmp_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{}-{nanos}-{seq}", std::process::id())
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

fn create_dir_private(path: &Path) -> Result<(), String> {
    fs::create_dir_all(path).map_err(|e| format!("cannot create {}: {e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// Run Git strictly outside any worker-writable `.git` config:
/// disables hooks, fsmonitor, autocrlf, and enables Windows long paths.
fn run_hardened_git(
    args: &[&str],
    cwd: Option<&Path>,
    extra_env: &[(&str, &str)],
) -> Result<String, String> {
    run_hardened_git_with_options(args, cwd, extra_env, true)
}

fn run_hardened_git_with_options(
    args: &[&str],
    cwd: Option<&Path>,
    extra_env: &[(&str, &str)],
    disable_autocrlf: bool,
) -> Result<String, String> {
    let mut cmd = hardened_git_command(disable_autocrlf);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    cmd.envs(extra_env.iter().copied());
    git_output(cmd, args)
}

fn hardened_git_command(disable_autocrlf: bool) -> Command {
    let mut cmd = Command::new("git");
    cmd.args([
        "-c",
        &format!("core.hooksPath={NULL_HOOKS_PATH}"),
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.longpaths=true",
        "-c",
        "commit.gpgsign=false",
    ]);
    if disable_autocrlf {
        cmd.args(["-c", "core.autocrlf=false"]);
    }
    cmd
}

/// Prevent inherited Git paths from redirecting commands out of the attempt.
fn attempt_git_command() -> Command {
    let mut cmd = hardened_git_command(true);
    for (key, _) in env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("GIT_")
        {
            cmd.env_remove(key);
        }
    }
    cmd
}

fn run_attempt_setup_git(args: &[&str]) -> Result<String, String> {
    let mut cmd = attempt_git_command();
    cmd.env("GIT_CONFIG_NOSYSTEM", "1");
    cmd.env("GIT_CONFIG_GLOBAL", NULL_HOOKS_PATH);
    git_output(cmd, args)
}

fn git_output(mut cmd: Command, args: &[&str]) -> Result<String, String> {
    cmd.args(args);
    let output = cmd
        .output()
        .map_err(|e| format!("failed to spawn git: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        let preview = args.iter().take(4).copied().collect::<Vec<_>>().join(" ");
        let code = output
            .status
            .code()
            .map(|c| c.to_string())
            .unwrap_or_else(|| "signal".into());
        return Err(format!("git {preview} failed (exit {code}): {detail}"));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

fn path_str(path: &Path) -> Result<&str, String> {
    path.to_str()
        .ok_or_else(|| format!("non-UTF-8 path: {}", path.display()))
}

fn prepare_empty_worktree_dir(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            fs::create_dir(path).map_err(|err| {
                if err.kind() == std::io::ErrorKind::AlreadyExists {
                    format!(
                        "worktree directory already exists (refusing to clobber): {}",
                        path.display()
                    )
                } else {
                    format!("cannot create {}: {err}", path.display())
                }
            })?;
        }
        Err(e) => return Err(format!("cannot inspect {}: {e}", path.display())),
        Ok(meta) => {
            if !meta.is_dir() {
                return Err(format!(
                    "worktree path is occupied by a non-directory (refusing to clobber): {}",
                    path.display()
                ));
            }
            let mut entries = fs::read_dir(path)
                .map_err(|e| format!("cannot read worktree directory {}: {e}", path.display()))?;
            if entries.next().transpose().map_err(|e| {
                format!("cannot inspect worktree directory {}: {e}", path.display())
            })?.is_some()
            {
                return Err(format!(
                    "worktree directory is already occupied (refusing to clobber): {}",
                    path.display()
                ));
            }
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// Exclusive advisory file lock guarding mutations to a shared bare cache clone
/// (`git clone --bare`, `git fetch`, `git bundle unbundle`).
struct CacheLockGuard {
    file: fs::File,
}

impl Drop for CacheLockGuard {
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

fn cache_lock_path(bare_dir: &Path) -> PathBuf {
    let mut os = bare_dir.as_os_str().to_os_string();
    os.push(".lock");
    PathBuf::from(os)
}

fn lock_bare_cache(bare_dir: &Path) -> Result<CacheLockGuard, String> {
    if let Some(parent) = bare_dir.parent()
        && !parent.as_os_str().is_empty()
    {
        create_dir_private(parent)?;
    }

    let lock_path = cache_lock_path(bare_dir);
    let file = fs::OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|e| format!("cannot open cache lock {}: {e}", lock_path.display()))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&lock_path, fs::Permissions::from_mode(0o600));
    }

    file.lock()
        .map_err(|e| format!("cannot lock bare cache {}: {e}", lock_path.display()))?;

    Ok(CacheLockGuard { file })
}

fn ensure_bare_cache_clone_unlocked(
    bare_dir: &Path,
    source_repo: &Path,
) -> Result<PathBuf, String> {
    if let Some(parent) = bare_dir.parent()
        && !parent.as_os_str().is_empty()
    {
        create_dir_private(parent)?;
    }
    let bare_s = path_str(bare_dir)?;
    let source_s = path_str(source_repo)?;

    if !bare_dir.is_dir() {
        run_hardened_git(
            &["clone", "--bare", "--no-hardlinks", source_s, bare_s],
            None,
            &[],
        )?;
    }

    // Refresh from local source checkout first, then from its origin remote if present.
    let _ = run_hardened_git(
        &[
            "--git-dir",
            bare_s,
            "fetch",
            "--quiet",
            source_s,
            "+refs/heads/*:refs/remotes/local/*",
        ],
        None,
        &[],
    );

    if let Ok(origin_url) =
        run_hardened_git(&["-C", source_s, "remote", "get-url", "origin"], None, &[])
        && !origin_url.is_empty()
    {
        let _ = run_hardened_git(
            &[
                "--git-dir",
                bare_s,
                "fetch",
                "--quiet",
                &origin_url,
                "+refs/heads/*:refs/remotes/origin/*",
            ],
            None,
            &[],
        );
    }

    Ok(bare_dir.to_path_buf())
}

/// Ensure a supervisor-owned bare cache clone exists at `bare_dir`, seeded from
/// `source_repo` and refreshed from `source_repo` + its `origin` remote.
pub fn ensure_bare_cache_clone(bare_dir: &Path, source_repo: &Path) -> Result<PathBuf, String> {
    let _guard = lock_bare_cache(bare_dir)?;
    ensure_bare_cache_clone_unlocked(bare_dir, source_repo)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterializedWorktree {
    pub bare_dir: String,
    pub worktree_dir: String,
    pub base_oid: String,
    pub tree_oid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_ref: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BundleChainEntry {
    pub bundle_path: PathBuf,
    #[serde(default)]
    pub sha256: Option<String>,
    pub commit_oid: String,
}

pub fn validate_checkpoint_pin_ref(ref_name: &str) -> Result<(), String> {
    let Some(suffix) = ref_name.strip_prefix("refs/glade/checkpoints/") else {
        return Err(format!(
            "checkpoint pin ref must start with \"refs/glade/checkpoints/\": {ref_name}"
        ));
    };
    if suffix.is_empty()
        || suffix.starts_with('/')
        || suffix.ends_with('/')
        || suffix.contains("..")
        || suffix.contains("//")
        || !suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'/'))
    {
        return Err(format!("invalid checkpoint pin ref: {ref_name}"));
    }
    Ok(())
}

pub struct MaterializeInput<'a> {
    pub project: &'a str,
    pub repo: &'a Path,
    pub base_commit: Option<&'a str>,
    pub attempt_dir: Option<&'a Path>,
    pub glade_root: Option<&'a Path>,
    pub attempt_key: Option<&'a str>,
    pub cache_dir: Option<&'a Path>,
    pub bundle_path: Option<&'a Path>,
    pub bundle_sha256: Option<&'a str>,
    pub snapshot_commit: Option<&'a str>,
    pub bundle_chain: Option<&'a [BundleChainEntry]>,
    pub pin_ref: Option<&'a str>,
}

fn materialize_attempt_dir(input: &MaterializeInput<'_>) -> Result<PathBuf, String> {
    if let Some(explicit_dir) = input.attempt_dir {
        if let Some(parent) = explicit_dir.parent()
            && !parent.as_os_str().is_empty()
        {
            create_dir_private(parent)?;
        }
        Ok(explicit_dir.to_path_buf())
    } else if let (Some(glade_root), Some(attempt_key)) = (input.glade_root, input.attempt_key) {
        let wt_root = resolve_worktree_root(glade_root);
        create_dir_private(&wt_root)?;
        Ok(wt_root.join(attempt_dir_name(attempt_key)))
    } else {
        Err("supply --attempt-dir <dir> (or --glade-root <dir> and --attempt-key <key>)".into())
    }
}

fn cache_fits_full_attempt_clone(bare_dir: &Path) -> Result<bool, String> {
    let mut remaining = MAX_FULL_ATTEMPT_CLONE_BYTES;
    let mut directories = vec![bare_dir.to_path_buf()];
    while let Some(dir) = directories.pop() {
        let entries =
            fs::read_dir(&dir).map_err(|e| format!("cannot read cache {}: {e}", dir.display()))?;
        for entry in entries {
            let entry =
                entry.map_err(|e| format!("cannot inspect cache {}: {e}", dir.display()))?;
            let metadata = entry.metadata().map_err(|e| {
                format!("cannot inspect cache entry {}: {e}", entry.path().display())
            })?;
            if metadata.is_dir() {
                directories.push(entry.path());
            } else if let Some(bytes) = remaining.checked_sub(metadata.len()) {
                remaining = bytes;
            } else {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

fn seed_attempt_repository(bare_dir: &Path, worktree_dir: &Path, oid: &str) -> Result<(), String> {
    let bare_path = std::path::absolute(bare_dir)
        .map_err(|e| format!("cannot resolve cache path {}: {e}", bare_dir.display()))?;
    let bare = path_str(&bare_path)?;
    let attempt = path_str(worktree_dir)?;
    let full_clone = cache_fits_full_attempt_clone(bare_dir)?;
    if full_clone {
        // Use Git transport when a cache borrows objects so clone never writes an
        // alternate into the attempt. Otherwise copy the object files directly.
        let object_info = bare_dir.join("objects/info");
        let clone_mode = if object_info.join("alternates").exists()
            || object_info.join("http-alternates").exists()
        {
            "--no-local"
        } else {
            "--no-hardlinks"
        };
        run_attempt_setup_git(&[
            "-c",
            "core.logAllRefUpdates=false",
            "clone",
            "--quiet",
            clone_mode,
            "--no-checkout",
            "--template=",
            "--origin=origin",
            "--",
            bare,
            attempt,
        ])?;
        run_attempt_setup_git(&["-C", attempt, "remote", "remove", "origin"])?;
    } else {
        let format =
            run_attempt_setup_git(&["--git-dir", bare, "rev-parse", "--show-object-format"])?;
        run_attempt_setup_git(&[
            "init",
            "--quiet",
            "--template=",
            &format!("--object-format={format}"),
            "--",
            attempt,
        ])?;
    }

    // A transport clone copies advertised history. Fetch an unadvertised checkpoint
    // explicitly if it was not included.
    if !full_clone || run_attempt_setup_git(&["-C", attempt, "cat-file", "-e", oid]).is_err() {
        let mut args = vec![
            "-C",
            attempt,
            "fetch",
            "--quiet",
            "--no-tags",
            "--no-write-fetch-head",
            "--no-auto-gc",
        ];
        if !full_clone {
            args.push("--depth=1");
        }
        args.extend(["--", bare, oid]);
        run_attempt_setup_git(&args)?;
    }

    for (key, value) in [
        ("core.hooksPath", NULL_HOOKS_PATH),
        ("core.fsmonitor", "false"),
        ("core.longpaths", "true"),
        ("core.autocrlf", "false"),
        ("commit.gpgsign", "false"),
        ("tag.gpgsign", "false"),
    ] {
        run_attempt_setup_git(&["-C", attempt, "config", "--local", key, value])?;
    }
    Ok(())
}

fn cache_has_commit(bare: &str, rev: &str) -> bool {
    run_hardened_git(&["--git-dir", bare, "cat-file", "-t", "--", rev], None, &[])
        .is_ok_and(|kind| kind == "commit")
}

/// Materialize a fresh hookless repository with a detached HEAD at `base_commit`
/// (or the source HEAD), optionally verifying and applying a checkpoint chain.
pub fn materialize_worktree(input: &MaterializeInput<'_>) -> Result<MaterializedWorktree, String> {
    if let Some(pin_ref) = input.pin_ref {
        validate_checkpoint_pin_ref(pin_ref)?;
    }
    let bare_dir = resolve_bare_dir(input.project, input.cache_dir, input.glade_root)?;
    let bare_s = path_str(&bare_dir)?;
    let source_s = path_str(input.repo)?;
    let worktree_dir = materialize_attempt_dir(input)?;

    // Serialize bare-cache initialization, fetches, and unbundling per project so
    // concurrent dispatches do not race on `git clone --bare` or ref locks.
    let (checkout_oid, tree_oid, pinned_ref) = {
        let _cache_guard = lock_bare_cache(&bare_dir)?;
        ensure_bare_cache_clone_unlocked(&bare_dir, input.repo)?;

        let target_oid = if let Some(rev) =
            input.base_commit.map(str::trim).filter(|s| !s.is_empty())
        {
            if !cache_has_commit(bare_s, rev) {
                if let Ok(origin_url) =
                    run_hardened_git(&["-C", source_s, "remote", "get-url", "origin"], None, &[])
                    && !origin_url.is_empty()
                {
                    let _ = run_hardened_git(
                        &[
                            "--git-dir",
                            bare_s,
                            "fetch",
                            "--quiet",
                            "--",
                            &origin_url,
                            rev,
                        ],
                        None,
                        &[],
                    );
                }
                if !cache_has_commit(bare_s, rev) {
                    return Err(format!(
                        "Requested project revision \"{rev}\" not found in local repository or origin remote."
                    ));
                }
            }
            rev.to_owned()
        } else {
            let oid = run_hardened_git(&["-C", source_s, "rev-parse", "HEAD"], None, &[]).or_else(
                |_| run_hardened_git(&["--git-dir", bare_s, "rev-parse", "HEAD"], None, &[]),
            )?;
            if !cache_has_commit(bare_s, &oid) {
                run_hardened_git(
                    &["--git-dir", bare_s, "fetch", "--quiet", source_s, "HEAD"],
                    None,
                    &[],
                )?;
            }
            oid
        };

        let mut checkout_oid = target_oid;
        if let Some(chain) = input.bundle_chain.filter(|c| !c.is_empty()) {
            for entry in chain {
                if !cache_has_commit(bare_s, &entry.commit_oid) {
                    let bytes = fs::read(&entry.bundle_path).map_err(|e| {
                        format!(
                            "cannot read inbound checkpoint bundle {}: {e}",
                            entry.bundle_path.display()
                        )
                    })?;
                    if bytes.is_empty() {
                        return Err(format!(
                            "Inbound checkpoint bundle {} is empty.",
                            entry.bundle_path.display()
                        ));
                    }
                    if let Some(expected_sha) = entry.sha256.as_deref() {
                        let actual = sha256_hex(&bytes);
                        if actual != expected_sha {
                            return Err(format!(
                                "Inbound checkpoint SHA-256 mismatch: expected {expected_sha}, got {actual}."
                            ));
                        }
                    }
                    let bundle_s = path_str(&entry.bundle_path)?;
                    run_hardened_git(
                        &["--git-dir", bare_s, "bundle", "unbundle", bundle_s],
                        None,
                        &[],
                    )?;
                    if !cache_has_commit(bare_s, &entry.commit_oid) {
                        return Err(format!(
                            "Inbound checkpoint commit \"{}\" missing after unbundle.",
                            entry.commit_oid
                        ));
                    }
                }
                checkout_oid = entry.commit_oid.clone();
            }
        } else if let Some(bundle_path) = input.bundle_path {
            let bytes = fs::read(bundle_path).map_err(|e| {
                format!(
                    "cannot read inbound checkpoint bundle {}: {e}",
                    bundle_path.display()
                )
            })?;
            if !bytes.is_empty() {
                if let Some(expected_sha) = input.bundle_sha256 {
                    let actual = sha256_hex(&bytes);
                    if actual != expected_sha {
                        return Err(format!(
                            "Inbound checkpoint SHA-256 mismatch: expected {expected_sha}, got {actual}."
                        ));
                    }
                }
                let bundle_s = path_str(bundle_path)?;
                run_hardened_git(
                    &["--git-dir", bare_s, "bundle", "unbundle", bundle_s],
                    None,
                    &[],
                )?;
                if let Some(snap_oid) = input.snapshot_commit {
                    if !cache_has_commit(bare_s, snap_oid) {
                        return Err(format!(
                            "Inbound checkpoint commit \"{snap_oid}\" missing after unbundle."
                        ));
                    }
                    checkout_oid = snap_oid.to_owned();
                }
            }
        }

        let checkout_oid = run_hardened_git(
            &[
                "--git-dir",
                bare_s,
                "rev-parse",
                "--verify",
                "--end-of-options",
                &checkout_oid,
            ],
            None,
            &[],
        )?;
        let tree_ref = format!("{checkout_oid}^{{tree}}");
        let tree_oid = run_hardened_git(&["--git-dir", bare_s, "rev-parse", &tree_ref], None, &[])?;
        prepare_empty_worktree_dir(&worktree_dir)?;
        seed_attempt_repository(&bare_dir, &worktree_dir, &checkout_oid)?;
        let pinned_ref = if let Some(pin_ref) = input.pin_ref {
            run_hardened_git(
                &["--git-dir", bare_s, "update-ref", pin_ref, &checkout_oid],
                None,
                &[],
            )?;
            Some(pin_ref.to_owned())
        } else {
            None
        };

        (checkout_oid, tree_oid, pinned_ref)
    };

    git_output(
        attempt_git_command(),
        &[
            "-C",
            path_str(&worktree_dir)?,
            "checkout",
            "--quiet",
            "--detach",
            &checkout_oid,
        ],
    )?;

    Ok(MaterializedWorktree {
        bare_dir: bare_dir.display().to_string(),
        worktree_dir: worktree_dir.display().to_string(),
        base_oid: checkout_oid,
        tree_oid,
        pinned_ref,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportedCheckpointMeta {
    pub changed: bool,
    pub base_oid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_oid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tree_oid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_ref: Option<String>,
    pub files: Vec<String>,
    pub diffstat: String,
}

pub struct ExportInput<'a> {
    pub bare_dir: &'a Path,
    pub attempt_dir: &'a Path,
    pub base_commit: &'a str,
    pub bundle_out: &'a Path,
    pub message: &'a str,
    pub max_bytes: usize,
    pub pin_ref: Option<&'a str>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportFailure {
    error: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    failed_export_tree_oid: Option<String>,
}

impl From<String> for ExportFailure {
    fn from(error: String) -> Self {
        Self {
            error,
            failed_export_tree_oid: None,
        }
    }
}

// Use the snapshot's blobs, not paths in the mutable checkout. A failed size
// lookup (e.g. too many paths for argv) must not mask the original refusal.
fn largest_changed_files(bare: &str, tree: &str, files: &[String]) -> String {
    let mut args = vec![
        "--git-dir",
        bare,
        "--literal-pathspecs",
        "ls-tree",
        "-lz",
        tree,
        "--",
    ];
    args.extend(files.iter().map(String::as_str));
    let Ok(listing) = run_hardened_git(&args, None, &[]) else {
        return String::new();
    };
    let mut sizes: Vec<_> = listing
        .split_terminator('\0')
        .filter_map(|entry| {
            let (meta, path) = entry.split_once('\t')?;
            let size = meta
                .split_ascii_whitespace()
                .next_back()?
                .parse::<u64>()
                .ok()?;
            Some((size, path))
        })
        .collect();
    if sizes.is_empty() {
        return String::new();
    }
    sizes.sort_unstable_by(|a, b| b.cmp(a));
    let files = sizes
        .iter()
        .take(3)
        .map(|(size, path)| {
            let path: String = path.chars().take(160).collect();
            format!("{path:?} ({size} bytes)")
        })
        .collect::<Vec<_>>();
    format!(
        " Largest changed files (uncompressed): {}.",
        files.join(", ")
    )
}

/// Snapshot all changes in `attempt_dir` relative to `base_commit` using a
/// temporary `GIT_INDEX_FILE` (`git read-tree` + `git add -A` + `git commit-tree`)
/// and write a thin Git bundle (`base..snap`) to `bundle_out`.
///
/// The bare cache supplies the index's starting tree and the snapshot's parent.
/// The attempt's own HEAD, index, and repository config are disposable.
/// Returns `changed = false` when the tree matches `base_commit`. Refuses new
/// gitlinks, blocked secret paths, and bundles exceeding `max_bytes`.
pub fn export_worktree_checkpoint(
    input: &ExportInput<'_>,
) -> Result<ExportedCheckpointMeta, ExportFailure> {
    if let Some(pin_ref) = input.pin_ref {
        validate_checkpoint_pin_ref(pin_ref)?;
    }
    let _cache_guard = lock_bare_cache(input.bare_dir)?;
    let bare_s = path_str(input.bare_dir)?;
    let wt_s = path_str(input.attempt_dir)?;

    let tmp_id = next_tmp_id();
    let tmp_index = env::temp_dir().join(format!("glade-idx-{tmp_id}"));
    let tmp_bundle = env::temp_dir().join(format!("glade-out-{tmp_id}.bundle"));
    let tmp_index_s = path_str(&tmp_index)?.to_owned();
    let tmp_bundle_s = path_str(&tmp_bundle)?.to_owned();

    let git_env: [(&str, &str); 5] = [
        ("GIT_INDEX_FILE", &tmp_index_s),
        ("GIT_AUTHOR_NAME", "glade-board"),
        ("GIT_AUTHOR_EMAIL", "glade-board@local"),
        ("GIT_COMMITTER_NAME", "glade-board"),
        ("GIT_COMMITTER_EMAIL", "glade-board@local"),
    ];

    let mut failed_export_tree_oid = None;
    let result = (|| -> Result<ExportedCheckpointMeta, String> {
        run_hardened_git(
            &["--git-dir", bare_s, "read-tree", input.base_commit],
            None,
            &git_env,
        )?;
        run_hardened_git(
            &["--git-dir", bare_s, "--work-tree", wt_s, "add", "-A"],
            None,
            &git_env,
        )?;
        let tree_oid = run_hardened_git(&["--git-dir", bare_s, "write-tree"], None, &git_env)?;
        // Report the exact snapshot that failed, never a later rescan of the checkout.
        failed_export_tree_oid = Some(tree_oid.clone());
        let base_tree_ref = format!("{}^{{tree}}", input.base_commit);
        let base_tree_oid = run_hardened_git(
            &["--git-dir", bare_s, "rev-parse", &base_tree_ref],
            None,
            &git_env,
        )?;

        if tree_oid == base_tree_oid {
            let pinned_ref = if let Some(pin_ref) = input.pin_ref {
                run_hardened_git(
                    &["--git-dir", bare_s, "update-ref", pin_ref, input.base_commit],
                    None,
                    &git_env,
                )?;
                Some(pin_ref.to_owned())
            } else {
                None
            };
            return Ok(ExportedCheckpointMeta {
                changed: false,
                base_oid: input.base_commit.to_owned(),
                commit_oid: None,
                tree_oid: Some(base_tree_oid),
                sha256: None,
                bundle_bytes: None,
                bundle_path: None,
                pinned_ref,
                files: Vec::new(),
                diffstat: String::new(),
            });
        }

        // Compare modes at each path. Git stages an embedded repository as a
        // gitlink, whose contents would be missing from the checkpoint. A path
        // that was already a submodule in the base may retain or update its link.
        let changed_raw = run_hardened_git(
            &[
                "--git-dir",
                bare_s,
                "diff-tree",
                "--no-commit-id",
                "--raw",
                "--no-renames",
                "--ignore-submodules=none",
                "-r",
                "-z",
                input.base_commit,
                &tree_oid,
            ],
            None,
            &git_env,
        )?;
        let mut entries = changed_raw.split_terminator('\0');
        let mut files = Vec::new();
        while let Some(header) = entries.next() {
            // With -z and --no-renames each raw header has exactly one path.
            let path = entries
                .next()
                .ok_or("missing path in git diff-tree output")?;
            let mut fields = header.split_ascii_whitespace();
            let old_mode = fields.next();
            let new_mode = fields.next();
            if new_mode == Some("160000") && old_mode != Some(":160000") {
                return Err(format!(
                    "Refusing to export unexpected gitlink at {path:?}: this path was not a submodule in the checkpoint base."
                ));
            }
            let path = path.trim();
            if !path.is_empty() {
                files.push(path.replace('\\', "/"));
            }
        }

        let blocked: Vec<&str> = files
            .iter()
            .map(String::as_str)
            .filter(|p| is_blocked_secret_path(p))
            .collect();
        if !blocked.is_empty() {
            return Err(format!(
                "Refusing to export checkpoint containing potential secret file(s): {}",
                blocked.join(", ")
            ));
        }

        let commit_oid = run_hardened_git(
            &[
                "--git-dir",
                bare_s,
                "commit-tree",
                &tree_oid,
                "-p",
                input.base_commit,
                "-m",
                input.message,
            ],
            None,
            &git_env,
        )?;

        let tmp_ref = format!("refs/glade/tmp/{tmp_id}");
        run_hardened_git(
            &["--git-dir", bare_s, "update-ref", &tmp_ref, &commit_oid],
            None,
            &git_env,
        )?;

        let bundle_res = (|| -> Result<ExportedCheckpointMeta, String> {
            let diffstat = run_hardened_git(
                &[
                    "--git-dir",
                    bare_s,
                    "diff",
                    "--stat",
                    input.base_commit,
                    &commit_oid,
                ],
                None,
                &git_env,
            )?;
            let range = format!("{}..{tmp_ref}", input.base_commit);
            run_hardened_git(
                &[
                    "--git-dir",
                    bare_s,
                    "bundle",
                    "create",
                    &tmp_bundle_s,
                    &range,
                ],
                None,
                &git_env,
            )?;
            let bytes = fs::read(&tmp_bundle).map_err(|e| {
                format!(
                    "cannot read exported checkpoint bundle {}: {e}",
                    tmp_bundle.display()
                )
            })?;
            if bytes.len() > input.max_bytes {
                return Err(format!(
                    "Checkpoint bundle ({} bytes) exceeds v1 4 MB attachment limit (max {} bytes).{}",
                    bytes.len(),
                    input.max_bytes,
                    largest_changed_files(bare_s, &tree_oid, &files)
                ));
            }
            let sha256 = sha256_hex(&bytes);
            if let Some(parent) = input.bundle_out.parent()
                && !parent.as_os_str().is_empty()
            {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
            }
            fs::write(input.bundle_out, &bytes).map_err(|e| {
                format!(
                    "cannot write checkpoint bundle to {}: {e}",
                    input.bundle_out.display()
                )
            })?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(input.bundle_out, fs::Permissions::from_mode(0o600));
            }

            let pinned_ref = if let Some(pin_ref) = input.pin_ref {
                run_hardened_git(
                    &["--git-dir", bare_s, "update-ref", pin_ref, &commit_oid],
                    None,
                    &git_env,
                )?;
                Some(pin_ref.to_owned())
            } else {
                None
            };

            Ok(ExportedCheckpointMeta {
                changed: true,
                base_oid: input.base_commit.to_owned(),
                commit_oid: Some(commit_oid),
                tree_oid: Some(tree_oid),
                sha256: Some(sha256),
                bundle_bytes: Some(bytes.len()),
                bundle_path: Some(input.bundle_out.display().to_string()),
                pinned_ref,
                files,
                diffstat,
            })
        })();

        let _ = run_hardened_git(
            &["--git-dir", bare_s, "update-ref", "-d", &tmp_ref],
            None,
            &git_env,
        );
        bundle_res
    })();

    let _ = fs::remove_file(&tmp_index);
    let _ = fs::remove_file(&tmp_bundle);
    result.map_err(|error| ExportFailure {
        error,
        failed_export_tree_oid,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSnapshotMeta {
    pub changed: bool,
    pub base_oid: String,
    pub head_oid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_oid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tree_oid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_path: Option<String>,
    pub files: Vec<String>,
    pub diffstat: String,
}

pub struct SnapshotInput<'a> {
    pub repo: &'a Path,
    pub base_commit: Option<&'a str>,
    pub tracked_only: bool,
    pub bundle_out: &'a Path,
    pub message: &'a str,
    pub max_bytes: usize,
}

fn resolve_snapshot_base_oid(
    git_dir_s: &str,
    head_oid: &str,
    explicit_base: Option<&str>,
) -> Result<String, String> {
    if let Some(raw_base) = explicit_base.map(str::trim).filter(|s| !s.is_empty()) {
        let rev_expr = format!("{raw_base}^{{commit}}");
        let base_oid = run_hardened_git(
            &["--git-dir", git_dir_s, "rev-parse", "--verify", &rev_expr],
            None,
            &[],
        )
        .map_err(|e| format!("Invalid --base-commit \"{raw_base}\": {e}"))?;
        run_hardened_git(
            &[
                "--git-dir",
                git_dir_s,
                "merge-base",
                "--is-ancestor",
                &base_oid,
                head_oid,
            ],
            None,
            &[],
        )
        .map_err(|_| {
            format!("Base commit \"{base_oid}\" is not an ancestor of HEAD ({head_oid}).")
        })?;
        return Ok(base_oid);
    }

    // If HEAD is already reachable from any `refs/remotes/origin/*` ref, use HEAD
    // directly so the thin bundle only carries uncommitted working-tree edits.
    if let Ok(containing) = run_hardened_git(
        &[
            "--git-dir",
            git_dir_s,
            "for-each-ref",
            "--contains",
            head_oid,
            "--format=%(refname)",
            "refs/remotes/origin",
        ],
        None,
        &[],
    ) && !containing.trim().is_empty()
    {
        return Ok(head_oid.to_owned());
    }

    // Otherwise, find the nearest ancestor of HEAD present on `origin` so
    // unpushed local commits travel cleanly inside the thin bundle too.
    let mut candidate_refs: Vec<String> = Vec::new();
    for preferred in [
        "@{upstream}",
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/main",
        "refs/remotes/origin/master",
    ] {
        if let Ok(oid) = run_hardened_git(
            &[
                "--git-dir",
                git_dir_s,
                "rev-parse",
                "--verify",
                "--quiet",
                preferred,
            ],
            None,
            &[],
        ) && !oid.is_empty()
            && !candidate_refs.contains(&oid)
        {
            candidate_refs.push(oid);
        }
    }
    if let Ok(origin_refs) = run_hardened_git(
        &[
            "--git-dir",
            git_dir_s,
            "for-each-ref",
            "--format=%(objectname)",
            "refs/remotes/origin",
        ],
        None,
        &[],
    ) {
        for line in origin_refs.lines() {
            let oid = line.trim();
            if !oid.is_empty() && !candidate_refs.iter().any(|existing| existing == oid) {
                candidate_refs.push(oid.to_owned());
            }
        }
    }

    let mut best: Option<(usize, String)> = None;
    for remote_oid in &candidate_refs {
        let Ok(mb) = run_hardened_git(
            &["--git-dir", git_dir_s, "merge-base", head_oid, remote_oid],
            None,
            &[],
        ) else {
            continue;
        };
        if mb.is_empty() {
            continue;
        }
        let range = format!("{mb}..{head_oid}");
        let distance = run_hardened_git(
            &["--git-dir", git_dir_s, "rev-list", "--count", &range],
            None,
            &[],
        )
        .ok()
        .and_then(|s| s.trim().parse::<usize>().ok())
        .unwrap_or(usize::MAX);
        if best.as_ref().is_none_or(|(best_d, _)| distance < *best_d) {
            best = Some((distance, mb));
            if distance == 0 {
                break;
            }
        }
    }

    Ok(best
        .map(|(_, oid)| oid)
        .unwrap_or_else(|| head_oid.to_owned()))
}

/// Snapshot uncommitted edits (and any unpushed local commits above `base_oid`)
/// from a caller's local Git checkout or linked worktree using a temporary
/// `GIT_INDEX_FILE` without modifying the caller's index or working tree.
pub fn snapshot_local_worktree(input: &SnapshotInput<'_>) -> Result<LocalSnapshotMeta, String> {
    let repo_s = path_str(input.repo)?;
    let git_dir_s = run_hardened_git(
        &["-C", repo_s, "rev-parse", "--absolute-git-dir"],
        None,
        &[],
    )?;
    let work_tree_s = run_hardened_git(&["-C", repo_s, "rev-parse", "--show-toplevel"], None, &[])?;
    let head_oid = run_hardened_git(&["--git-dir", &git_dir_s, "rev-parse", "HEAD"], None, &[])?;
    let base_oid = resolve_snapshot_base_oid(&git_dir_s, &head_oid, input.base_commit)?;

    let tmp_id = next_tmp_id();
    let tmp_index = env::temp_dir().join(format!("glade-snap-idx-{tmp_id}"));
    let tmp_bundle = env::temp_dir().join(format!("glade-snap-{tmp_id}.bundle"));
    let tmp_index_s = path_str(&tmp_index)?.to_owned();
    let tmp_bundle_s = path_str(&tmp_bundle)?.to_owned();

    let git_env: [(&str, &str); 5] = [
        ("GIT_INDEX_FILE", &tmp_index_s),
        ("GIT_AUTHOR_NAME", "glade-board"),
        ("GIT_AUTHOR_EMAIL", "glade-board@local"),
        ("GIT_COMMITTER_NAME", "glade-board"),
        ("GIT_COMMITTER_EMAIL", "glade-board@local"),
    ];

    let result = (|| -> Result<LocalSnapshotMeta, String> {
        run_hardened_git(
            &["--git-dir", &git_dir_s, "read-tree", &head_oid],
            None,
            &git_env,
        )?;
        // Respect the caller's configured core.autocrlf / .gitattributes when
        // staging their own working tree so Windows checkouts with CRLF line
        // endings do not mark every untouched tracked file as modified.
        let add_flag = if input.tracked_only { "-u" } else { "-A" };
        run_hardened_git_with_options(
            &[
                "--git-dir",
                &git_dir_s,
                "--work-tree",
                &work_tree_s,
                "add",
                add_flag,
            ],
            None,
            &git_env,
            false,
        )?;
        let tree_oid = run_hardened_git(&["--git-dir", &git_dir_s, "write-tree"], None, &git_env)?;
        let head_tree_ref = format!("{head_oid}^{{tree}}");
        let head_tree_oid = run_hardened_git(
            &["--git-dir", &git_dir_s, "rev-parse", &head_tree_ref],
            None,
            &git_env,
        )?;

        let has_dirty_tree = tree_oid != head_tree_oid;
        let has_unpushed_commits = head_oid != base_oid;
        if !has_dirty_tree && !has_unpushed_commits {
            return Ok(LocalSnapshotMeta {
                changed: false,
                base_oid,
                head_oid,
                commit_oid: None,
                tree_oid: None,
                sha256: None,
                bundle_bytes: None,
                bundle_path: None,
                files: Vec::new(),
                diffstat: String::new(),
            });
        }

        let changed_raw = run_hardened_git(
            &[
                "--git-dir",
                &git_dir_s,
                "diff-tree",
                "--no-commit-id",
                "--name-only",
                "-r",
                "-z",
                &base_oid,
                &tree_oid,
            ],
            None,
            &git_env,
        )?;
        let files: Vec<String> = changed_raw
            .split('\0')
            .map(|f| f.trim().replace('\\', "/"))
            .filter(|f| !f.is_empty())
            .collect();

        let blocked: Vec<&str> = files
            .iter()
            .map(String::as_str)
            .filter(|p| is_blocked_secret_path(p))
            .collect();
        if !blocked.is_empty() {
            return Err(format!(
                "Refusing to snapshot checkpoint containing potential secret file(s): {}",
                blocked.join(", ")
            ));
        }

        let commit_oid = if has_dirty_tree {
            run_hardened_git(
                &[
                    "--git-dir",
                    &git_dir_s,
                    "commit-tree",
                    &tree_oid,
                    "-p",
                    &head_oid,
                    "-m",
                    input.message,
                ],
                None,
                &git_env,
            )?
        } else {
            head_oid.clone()
        };

        let tmp_ref = format!("refs/glade/tmp/{tmp_id}");
        run_hardened_git(
            &["--git-dir", &git_dir_s, "update-ref", &tmp_ref, &commit_oid],
            None,
            &git_env,
        )?;

        let bundle_res = (|| -> Result<LocalSnapshotMeta, String> {
            let diffstat = run_hardened_git(
                &[
                    "--git-dir",
                    &git_dir_s,
                    "diff",
                    "--stat",
                    &base_oid,
                    &commit_oid,
                ],
                None,
                &git_env,
            )?;
            let range = format!("{base_oid}..{tmp_ref}");
            run_hardened_git(
                &[
                    "--git-dir",
                    &git_dir_s,
                    "bundle",
                    "create",
                    &tmp_bundle_s,
                    &range,
                ],
                None,
                &git_env,
            )?;
            let bytes = fs::read(&tmp_bundle).map_err(|e| {
                format!(
                    "cannot read snapshot checkpoint bundle {}: {e}",
                    tmp_bundle.display()
                )
            })?;
            if bytes.len() > input.max_bytes {
                return Err(format!(
                    "Inbound checkpoint bundle ({} bytes) exceeds v1 4 MB attachment limit (max {} bytes).",
                    bytes.len(),
                    input.max_bytes
                ));
            }
            let sha256 = sha256_hex(&bytes);
            if let Some(parent) = input.bundle_out.parent()
                && !parent.as_os_str().is_empty()
            {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
            }
            fs::write(input.bundle_out, &bytes).map_err(|e| {
                format!(
                    "cannot write snapshot checkpoint bundle to {}: {e}",
                    input.bundle_out.display()
                )
            })?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(input.bundle_out, fs::Permissions::from_mode(0o600));
            }

            Ok(LocalSnapshotMeta {
                changed: true,
                base_oid: base_oid.clone(),
                head_oid: head_oid.clone(),
                commit_oid: Some(commit_oid),
                tree_oid: Some(tree_oid),
                sha256: Some(sha256),
                bundle_bytes: Some(bytes.len()),
                bundle_path: Some(input.bundle_out.display().to_string()),
                files,
                diffstat,
            })
        })();

        let _ = run_hardened_git(
            &["--git-dir", &git_dir_s, "update-ref", "-d", &tmp_ref],
            None,
            &git_env,
        );
        bundle_res
    })();

    let _ = fs::remove_file(&tmp_index);
    let _ = fs::remove_file(&tmp_bundle);
    result
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedCheckpoint {
    pub commit_oid: String,
    pub ref_name: String,
    pub sha256: String,
}

pub struct ImportInput<'a> {
    pub repo: &'a Path,
    pub bundle_path: &'a Path,
    pub bundle_sha256: Option<&'a str>,
    pub snapshot_commit: &'a str,
    pub ref_name: &'a str,
    pub force: bool,
}

/// Verify SHA-256 (when supplied), unbundle a thin Git bundle into `repo`, and
/// update `ref_name` (or `refs/heads/<branch>`) without touching the active working tree.
pub fn import_checkpoint_bundle(input: &ImportInput<'_>) -> Result<ImportedCheckpoint, String> {
    let bytes = fs::read(input.bundle_path).map_err(|e| {
        format!(
            "cannot read checkpoint bundle {}: {e}",
            input.bundle_path.display()
        )
    })?;
    let actual_sha = sha256_hex(&bytes);
    if let Some(expected_sha) = input.bundle_sha256
        && actual_sha != expected_sha
    {
        return Err(format!(
            "Checkpoint SHA-256 mismatch: expected {expected_sha}, got {actual_sha}."
        ));
    }

    let repo_s = path_str(input.repo)?;
    let bundle_s = path_str(input.bundle_path)?;

    if !input.force {
        let existing = run_hardened_git(
            &[
                "-C",
                repo_s,
                "rev-parse",
                "--verify",
                "--quiet",
                input.ref_name,
            ],
            None,
            &[],
        );
        if let Ok(existing_oid) = existing
            && !existing_oid.is_empty()
            && existing_oid != input.snapshot_commit
        {
            return Err(format!(
                "Ref \"{}\" already exists at {}; pass --force to overwrite.",
                input.ref_name, existing_oid
            ));
        }
    }

    run_hardened_git(&["-C", repo_s, "bundle", "unbundle", bundle_s], None, &[])?;
    let obj_type = run_hardened_git(
        &["-C", repo_s, "cat-file", "-t", input.snapshot_commit],
        None,
        &[],
    )?;
    if obj_type != "commit" {
        return Err(format!(
            "Expected commit \"{}\" not found after unbundling.",
            input.snapshot_commit
        ));
    }
    run_hardened_git(
        &[
            "-C",
            repo_s,
            "update-ref",
            input.ref_name,
            input.snapshot_commit,
        ],
        None,
        &[],
    )?;

    Ok(ImportedCheckpoint {
        commit_oid: input.snapshot_commit.to_owned(),
        ref_name: input.ref_name.to_owned(),
        sha256: actual_sha,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HeadInspection {
    pub repo_root: String,
    pub head_oid: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    pub dirty: bool,
}

/// Inspect a local Git checkout (`HEAD` OID, branch, root, origin, dirty flag).
pub fn inspect_head(repo: &Path) -> Result<HeadInspection, String> {
    let repo_s = path_str(repo)?;
    let repo_root = run_hardened_git(&["-C", repo_s, "rev-parse", "--show-toplevel"], None, &[])?;
    let head_oid = run_hardened_git(&["-C", repo_s, "rev-parse", "HEAD"], None, &[])?;
    let branch = run_hardened_git(
        &["-C", repo_s, "symbolic-ref", "--short", "HEAD"],
        None,
        &[],
    )
    .ok()
    .filter(|s| !s.is_empty());
    let origin_url = run_hardened_git(&["-C", repo_s, "remote", "get-url", "origin"], None, &[])
        .ok()
        .filter(|s| !s.is_empty());
    let project = origin_url
        .as_deref()
        .and_then(crate::config::parse_git_remote_project);
    let porcelain = run_hardened_git(&["-C", repo_s, "status", "--porcelain"], None, &[])?;
    let dirty = !porcelain.is_empty();

    Ok(HeadInspection {
        repo_root,
        head_oid,
        branch,
        origin_url,
        project,
        dirty,
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnpinnedCheckpoint {
    pub unpinned: bool,
    pub ref_name: String,
}

/// Remove a pinned checkpoint ref (`refs/glade/checkpoints/...`) from `bare_dir`
/// under the bare-cache lock. Idempotent if the ref is already absent.
pub fn unpin_checkpoint_ref(bare_dir: &Path, ref_name: &str) -> Result<UnpinnedCheckpoint, String> {
    validate_checkpoint_pin_ref(ref_name)?;
    let _cache_guard = lock_bare_cache(bare_dir)?;
    let bare_s = path_str(bare_dir)?;
    let existing = run_hardened_git(
        &["--git-dir", bare_s, "rev-parse", "--verify", "--quiet", ref_name],
        None,
        &[],
    );
    if existing.is_err() {
        return Ok(UnpinnedCheckpoint {
            unpinned: false,
            ref_name: ref_name.to_owned(),
        });
    }
    run_hardened_git(
        &["--git-dir", bare_s, "update-ref", "-d", ref_name],
        None,
        &[],
    )?;
    Ok(UnpinnedCheckpoint {
        unpinned: true,
        ref_name: ref_name.to_owned(),
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeVerification {
    pub matches: bool,
    pub actual_tree_oid: String,
    pub expected_tree_oid: String,
}

/// Compute the exact Git tree OID of `attempt_dir` using an isolated temporary
/// `GIT_INDEX_FILE` and compare it against `expected_tree` (or `base_commit^{tree}`).
/// Leaves `attempt_dir` and `bare_dir` refs untouched.
pub fn verify_worktree_tree(
    bare_dir: &Path,
    attempt_dir: &Path,
    expected_tree: Option<&str>,
    base_commit: Option<&str>,
) -> Result<TreeVerification, String> {
    if !attempt_dir.is_dir() {
        return Err(format!(
            "worktree directory does not exist: {}",
            attempt_dir.display()
        ));
    }
    let bare_s = path_str(bare_dir)?;
    let wt_s = path_str(attempt_dir)?;

    let expected_tree_oid = if let Some(tree) = expected_tree.map(str::trim).filter(|s| !s.is_empty()) {
        tree.to_owned()
    } else if let Some(commit) = base_commit.map(str::trim).filter(|s| !s.is_empty()) {
        let tree_ref = format!("{commit}^{{tree}}");
        run_hardened_git(&["--git-dir", bare_s, "rev-parse", &tree_ref], None, &[])?
    } else {
        return Err("supply --expected-tree <oid> or --base-commit <sha>".into());
    };

    let tmp_id = next_tmp_id();
    let tmp_index = env::temp_dir().join(format!("glade-verify-idx-{tmp_id}"));
    let tmp_index_s = path_str(&tmp_index)?.to_owned();
    let git_env: [(&str, &str); 1] = [("GIT_INDEX_FILE", &tmp_index_s)];

    let actual_res = (|| -> Result<String, String> {
        // Match export's starting index: tracked files remain tracked even if
        // the turn added a matching .gitignore rule.
        if let Some(commit) = base_commit.map(str::trim).filter(|s| !s.is_empty()) {
            run_hardened_git(&["--git-dir", bare_s, "read-tree", commit], None, &git_env)?;
        }
        run_hardened_git(
            &["--git-dir", bare_s, "--work-tree", wt_s, "add", "-A"],
            None,
            &git_env,
        )?;
        run_hardened_git(&["--git-dir", bare_s, "write-tree"], None, &git_env)
    })();

    let _ = fs::remove_file(&tmp_index);
    let mut tmp_index_lock = tmp_index.into_os_string();
    tmp_index_lock.push(".lock");
    let _ = fs::remove_file(PathBuf::from(tmp_index_lock));

    let actual_tree_oid = actual_res?;
    Ok(TreeVerification {
        matches: actual_tree_oid == expected_tree_oid,
        actual_tree_oid,
        expected_tree_oid,
    })
}

/// CLI entrypoint for `glade-worker worktree <subcommand> ...`.
pub fn run(args: &[String]) -> Result<String, String> {
    let Some((sub, rest)) = args.split_first() else {
        return Err(
            "Usage: glade-worker worktree <ensure-cache|materialize|export|snapshot|import|inspect-head|unpin|verify-tree> [options]"
                .into(),
        );
    };

    match sub.as_str() {
        "ensure-cache" => cmd_ensure_cache(rest),
        "materialize" => cmd_materialize(rest),
        "export" => cmd_export(rest),
        "snapshot" => cmd_snapshot(rest),
        "import" => cmd_import(rest),
        "inspect-head" => cmd_inspect_head(rest),
        "unpin" => cmd_unpin(rest),
        "verify-tree" => cmd_verify_tree(rest),
        "--help" | "-h" | "help" => Ok(
            "Usage:\n\
             glade-worker worktree ensure-cache --project <p> --repo <path> (--cache-dir <dir> | --glade-root <dir>) [--json]\n\
             glade-worker worktree materialize --project <p> --repo <path> [--base-commit <sha>] (--attempt-dir <dir> | --glade-root <dir> --attempt-key <k>) [--cache-dir <dir>] [--bundle-path <path> [--bundle-sha256 <hex>] [--snapshot-commit <sha>] | --bundle-chain <json>] [--pin-ref <ref>] [--json]\n\
             glade-worker worktree export --attempt-dir <dir> --base-commit <sha> --bundle-out <path> (--bare-dir <dir> | --project <p> (--cache-dir <dir> | --glade-root <dir>) [--repo <path>]) [--pin-ref <ref>] [--message <msg>] [--max-bytes <n>] [--json]\n\
             glade-worker worktree snapshot --repo <path> --bundle-out <path> [--base-commit <sha>] [--tracked-only] [--message <msg>] [--max-bytes <n>] [--json]\n\
             glade-worker worktree import --repo <path> --bundle-path <path> --snapshot-commit <sha> (--ref <name> | --branch <name>) [--bundle-sha256 <hex>] [--force] [--json]\n\
             glade-worker worktree inspect-head --repo <path> [--json]\n\
             glade-worker worktree unpin --bare-dir <dir> --ref <refs/glade/checkpoints/...> [--json]\n\
             glade-worker worktree verify-tree --bare-dir <dir> --attempt-dir <dir> (--expected-tree <oid> | --base-commit <sha>) [--json]"
                .into(),
        ),
        other => Err(format!("unknown worktree subcommand: {other}")),
    }
}

fn cmd_ensure_cache(args: &[String]) -> Result<String, String> {
    let mut project: Option<String> = None;
    let mut repo: Option<PathBuf> = None;
    let mut cache_dir: Option<PathBuf> = None;
    let mut glade_root: Option<PathBuf> = None;
    let mut json_output = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--project" => {
                let val = args.get(i + 1).ok_or("--project requires a value")?;
                project = Some(val.clone());
                i += 2;
            }
            "--repo" => {
                let val = args.get(i + 1).ok_or("--repo requires a value")?;
                repo = Some(PathBuf::from(val));
                i += 2;
            }
            "--cache-dir" => {
                let val = args.get(i + 1).ok_or("--cache-dir requires a value")?;
                cache_dir = Some(PathBuf::from(val));
                i += 2;
            }
            "--glade-root" => {
                let val = args.get(i + 1).ok_or("--glade-root requires a value")?;
                glade_root = Some(PathBuf::from(val));
                i += 2;
            }
            other => return Err(format!("unknown worktree ensure-cache argument: {other}")),
        }
    }

    let project = project.ok_or("--project is required")?;
    let repo = repo.ok_or("--repo is required")?;
    let bare_dir = resolve_bare_dir(&project, cache_dir.as_deref(), glade_root.as_deref())?;
    let result = ensure_bare_cache_clone(&bare_dir, &repo)?;
    if json_output {
        serde_json::to_string_pretty(&serde_json::json!({
            "bareDir": result.display().to_string(),
        }))
        .map_err(|e| format!("failed to serialize ensure-cache result: {e}"))
    } else {
        Ok(result.display().to_string())
    }
}

fn cmd_materialize(args: &[String]) -> Result<String, String> {
    let mut project: Option<String> = None;
    let mut repo: Option<PathBuf> = None;
    let mut base_commit: Option<String> = None;
    let mut attempt_dir: Option<PathBuf> = None;
    let mut glade_root: Option<PathBuf> = None;
    let mut attempt_key: Option<String> = None;
    let mut cache_dir: Option<PathBuf> = None;
    let mut bundle_path: Option<PathBuf> = None;
    let mut bundle_sha256: Option<String> = None;
    let mut snapshot_commit: Option<String> = None;
    let mut bundle_chain_path: Option<PathBuf> = None;
    let mut pin_ref: Option<String> = None;
    let mut json_output = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--project" => {
                let val = args.get(i + 1).ok_or("--project requires a value")?;
                project = Some(val.clone());
                i += 2;
            }
            "--repo" => {
                let val = args.get(i + 1).ok_or("--repo requires a value")?;
                repo = Some(PathBuf::from(val));
                i += 2;
            }
            "--base-commit" | "--revision" => {
                let val = args.get(i + 1).ok_or("--base-commit requires a value")?;
                base_commit = Some(val.clone());
                i += 2;
            }
            "--attempt-dir" => {
                let val = args.get(i + 1).ok_or("--attempt-dir requires a value")?;
                attempt_dir = Some(PathBuf::from(val));
                i += 2;
            }
            "--glade-root" => {
                let val = args.get(i + 1).ok_or("--glade-root requires a value")?;
                glade_root = Some(PathBuf::from(val));
                i += 2;
            }
            "--attempt-key" => {
                let val = args.get(i + 1).ok_or("--attempt-key requires a value")?;
                attempt_key = Some(val.clone());
                i += 2;
            }
            "--cache-dir" => {
                let val = args.get(i + 1).ok_or("--cache-dir requires a value")?;
                cache_dir = Some(PathBuf::from(val));
                i += 2;
            }
            "--bundle-path" => {
                let val = args.get(i + 1).ok_or("--bundle-path requires a value")?;
                bundle_path = Some(PathBuf::from(val));
                i += 2;
            }
            "--bundle-sha256" => {
                let val = args.get(i + 1).ok_or("--bundle-sha256 requires a value")?;
                bundle_sha256 = Some(val.clone());
                i += 2;
            }
            "--snapshot-commit" => {
                let val = args
                    .get(i + 1)
                    .ok_or("--snapshot-commit requires a value")?;
                snapshot_commit = Some(val.clone());
                i += 2;
            }
            "--bundle-chain" => {
                let val = args.get(i + 1).ok_or("--bundle-chain requires a value")?;
                bundle_chain_path = Some(PathBuf::from(val));
                i += 2;
            }
            "--pin-ref" => {
                let val = args.get(i + 1).ok_or("--pin-ref requires a value")?;
                pin_ref = Some(val.clone());
                i += 2;
            }
            other => return Err(format!("unknown worktree materialize argument: {other}")),
        }
    }

    let project = project.ok_or("--project is required")?;
    let repo = repo.ok_or("--repo is required")?;
    let bundle_chain: Option<Vec<BundleChainEntry>> = if let Some(path) = bundle_chain_path {
        let raw = fs::read_to_string(&path).map_err(|e| {
            format!("cannot read bundle chain manifest {}: {e}", path.display())
        })?;
        Some(
            serde_json::from_str(&raw)
                .map_err(|e| format!("invalid bundle chain manifest {}: {e}", path.display()))?,
        )
    } else {
        None
    };
    let result = materialize_worktree(&MaterializeInput {
        project: &project,
        repo: &repo,
        base_commit: base_commit.as_deref(),
        attempt_dir: attempt_dir.as_deref(),
        glade_root: glade_root.as_deref(),
        attempt_key: attempt_key.as_deref(),
        cache_dir: cache_dir.as_deref(),
        bundle_path: bundle_path.as_deref(),
        bundle_sha256: bundle_sha256.as_deref(),
        snapshot_commit: snapshot_commit.as_deref(),
        bundle_chain: bundle_chain.as_deref(),
        pin_ref: pin_ref.as_deref(),
    })?;

    if json_output {
        serde_json::to_string_pretty(&result)
            .map_err(|e| format!("failed to serialize materialize result: {e}"))
    } else {
        Ok(result.worktree_dir)
    }
}

fn cmd_export(args: &[String]) -> Result<String, String> {
    let mut project: Option<String> = None;
    let mut repo: Option<PathBuf> = None;
    let mut bare_dir: Option<PathBuf> = None;
    let mut cache_dir: Option<PathBuf> = None;
    let mut glade_root: Option<PathBuf> = None;
    let mut base_commit: Option<String> = None;
    let mut attempt_dir: Option<PathBuf> = None;
    let mut bundle_out: Option<PathBuf> = None;
    let mut message: Option<String> = None;
    let mut pin_ref: Option<String> = None;
    let mut max_bytes: usize = MAX_CHECKPOINT_BUNDLE_BYTES;
    let mut json_output = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--project" => {
                let val = args.get(i + 1).ok_or("--project requires a value")?;
                project = Some(val.clone());
                i += 2;
            }
            "--repo" => {
                let val = args.get(i + 1).ok_or("--repo requires a value")?;
                repo = Some(PathBuf::from(val));
                i += 2;
            }
            "--bare-dir" => {
                let val = args.get(i + 1).ok_or("--bare-dir requires a value")?;
                bare_dir = Some(PathBuf::from(val));
                i += 2;
            }
            "--cache-dir" => {
                let val = args.get(i + 1).ok_or("--cache-dir requires a value")?;
                cache_dir = Some(PathBuf::from(val));
                i += 2;
            }
            "--glade-root" => {
                let val = args.get(i + 1).ok_or("--glade-root requires a value")?;
                glade_root = Some(PathBuf::from(val));
                i += 2;
            }
            "--base-commit" => {
                let val = args.get(i + 1).ok_or("--base-commit requires a value")?;
                base_commit = Some(val.clone());
                i += 2;
            }
            "--attempt-dir" => {
                let val = args.get(i + 1).ok_or("--attempt-dir requires a value")?;
                attempt_dir = Some(PathBuf::from(val));
                i += 2;
            }
            "--bundle-out" => {
                let val = args.get(i + 1).ok_or("--bundle-out requires a value")?;
                bundle_out = Some(PathBuf::from(val));
                i += 2;
            }
            "--message" => {
                let val = args.get(i + 1).ok_or("--message requires a value")?;
                message = Some(val.clone());
                i += 2;
            }
            "--pin-ref" => {
                let val = args.get(i + 1).ok_or("--pin-ref requires a value")?;
                pin_ref = Some(val.clone());
                i += 2;
            }
            "--max-bytes" => {
                let val = args.get(i + 1).ok_or("--max-bytes requires a value")?;
                max_bytes = val.parse::<usize>().map_err(|_| {
                    format!("invalid --max-bytes \"{val}\": expected non-negative integer")
                })?;
                i += 2;
            }
            other => return Err(format!("unknown worktree export argument: {other}")),
        }
    }

    let base_commit = base_commit.ok_or("--base-commit is required")?;
    let attempt_dir = attempt_dir.ok_or("--attempt-dir is required")?;
    let bundle_out = bundle_out.ok_or("--bundle-out is required")?;

    let resolved_bare = if let Some(bare) = bare_dir {
        bare
    } else if let Some(proj) = project.as_deref() {
        let dir = resolve_bare_dir(proj, cache_dir.as_deref(), glade_root.as_deref())?;
        if !dir.is_dir()
            && let Some(repo_path) = repo.as_deref()
        {
            ensure_bare_cache_clone(&dir, repo_path)?;
        }
        dir
    } else {
        return Err(
            "supply --bare-dir <dir> or --project <p> with --cache-dir/--glade-root".into(),
        );
    };

    let msg = message.as_deref().unwrap_or("glade-board checkpoint");
    let result = export_worktree_checkpoint(&ExportInput {
        bare_dir: &resolved_bare,
        attempt_dir: &attempt_dir,
        base_commit: &base_commit,
        bundle_out: &bundle_out,
        message: msg,
        max_bytes,
        pin_ref: pin_ref.as_deref(),
    })
    .map_err(|failure| {
        if json_output {
            serde_json::to_string(&failure).unwrap_or(failure.error)
        } else {
            failure.error
        }
    })?;

    if json_output {
        serde_json::to_string_pretty(&result)
            .map_err(|e| format!("failed to serialize export result: {e}"))
    } else {
        Ok(result.commit_oid.unwrap_or_default())
    }
}

fn cmd_snapshot(args: &[String]) -> Result<String, String> {
    let mut repo: Option<PathBuf> = None;
    let mut base_commit: Option<String> = None;
    let mut tracked_only = false;
    let mut bundle_out: Option<PathBuf> = None;
    let mut message: Option<String> = None;
    let mut max_bytes = MAX_CHECKPOINT_BUNDLE_BYTES;
    let mut json_output = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--tracked-only" => {
                tracked_only = true;
                i += 1;
            }
            "--repo" => {
                let val = args.get(i + 1).ok_or("--repo requires a value")?;
                repo = Some(PathBuf::from(val));
                i += 2;
            }
            "--base-commit" => {
                let val = args.get(i + 1).ok_or("--base-commit requires a value")?;
                base_commit = Some(val.clone());
                i += 2;
            }
            "--bundle-out" => {
                let val = args.get(i + 1).ok_or("--bundle-out requires a value")?;
                bundle_out = Some(PathBuf::from(val));
                i += 2;
            }
            "--message" => {
                let val = args.get(i + 1).ok_or("--message requires a value")?;
                message = Some(val.clone());
                i += 2;
            }
            "--max-bytes" => {
                let val = args.get(i + 1).ok_or("--max-bytes requires a value")?;
                max_bytes = val.parse::<usize>().map_err(|_| {
                    format!("invalid --max-bytes \"{val}\": expected non-negative integer")
                })?;
                i += 2;
            }
            other => return Err(format!("unknown worktree snapshot argument: {other}")),
        }
    }

    let repo = repo.ok_or("--repo is required")?;
    let bundle_out = bundle_out.ok_or("--bundle-out is required")?;
    let msg = message
        .as_deref()
        .unwrap_or("glade-board inbound dirty checkpoint");

    let result = snapshot_local_worktree(&SnapshotInput {
        repo: &repo,
        base_commit: base_commit.as_deref(),
        tracked_only,
        bundle_out: &bundle_out,
        message: msg,
        max_bytes,
    })?;

    if json_output {
        serde_json::to_string_pretty(&result)
            .map_err(|e| format!("failed to serialize snapshot result: {e}"))
    } else {
        Ok(result.commit_oid.unwrap_or_default())
    }
}

fn cmd_import(args: &[String]) -> Result<String, String> {
    let mut repo: Option<PathBuf> = None;
    let mut bundle_path: Option<PathBuf> = None;
    let mut bundle_sha256: Option<String> = None;
    let mut snapshot_commit: Option<String> = None;
    let mut ref_name: Option<String> = None;
    let mut branch: Option<String> = None;
    let mut force = false;
    let mut json_output = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--force" => {
                force = true;
                i += 1;
            }
            "--repo" => {
                let val = args.get(i + 1).ok_or("--repo requires a value")?;
                repo = Some(PathBuf::from(val));
                i += 2;
            }
            "--bundle-path" => {
                let val = args.get(i + 1).ok_or("--bundle-path requires a value")?;
                bundle_path = Some(PathBuf::from(val));
                i += 2;
            }
            "--bundle-sha256" => {
                let val = args.get(i + 1).ok_or("--bundle-sha256 requires a value")?;
                bundle_sha256 = Some(val.clone());
                i += 2;
            }
            "--snapshot-commit" => {
                let val = args
                    .get(i + 1)
                    .ok_or("--snapshot-commit requires a value")?;
                snapshot_commit = Some(val.clone());
                i += 2;
            }
            "--ref" => {
                let val = args.get(i + 1).ok_or("--ref requires a value")?;
                ref_name = Some(val.clone());
                i += 2;
            }
            "--branch" => {
                let val = args.get(i + 1).ok_or("--branch requires a value")?;
                branch = Some(val.clone());
                i += 2;
            }
            other => return Err(format!("unknown worktree import argument: {other}")),
        }
    }

    let repo = repo.ok_or("--repo is required")?;
    let bundle_path = bundle_path.ok_or("--bundle-path is required")?;
    let snapshot_commit = snapshot_commit.ok_or("--snapshot-commit is required")?;
    let resolved_ref = match (ref_name, branch) {
        (Some(_), Some(_)) => return Err("pass either --ref or --branch, not both".into()),
        (Some(r), None) => r,
        (None, Some(b)) => {
            if b.starts_with("refs/") {
                b
            } else {
                format!("refs/heads/{b}")
            }
        }
        (None, None) => return Err("supply --ref <refName> or --branch <name>".into()),
    };

    let result = import_checkpoint_bundle(&ImportInput {
        repo: &repo,
        bundle_path: &bundle_path,
        bundle_sha256: bundle_sha256.as_deref(),
        snapshot_commit: &snapshot_commit,
        ref_name: &resolved_ref,
        force,
    })?;

    if json_output {
        serde_json::to_string_pretty(&result)
            .map_err(|e| format!("failed to serialize import result: {e}"))
    } else {
        Ok(result.commit_oid)
    }
}

fn cmd_inspect_head(args: &[String]) -> Result<String, String> {
    let mut repo: Option<PathBuf> = None;
    let mut json_output = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--repo" => {
                let val = args.get(i + 1).ok_or("--repo requires a value")?;
                repo = Some(PathBuf::from(val));
                i += 2;
            }
            other => return Err(format!("unknown worktree inspect-head argument: {other}")),
        }
    }

    let repo = repo.ok_or("--repo is required")?;
    let result = inspect_head(&repo)?;
    if json_output {
        serde_json::to_string_pretty(&result)
            .map_err(|e| format!("failed to serialize inspect-head result: {e}"))
    } else {
        Ok(result.head_oid)
    }
}

fn cmd_unpin(args: &[String]) -> Result<String, String> {
    let mut bare_dir: Option<PathBuf> = None;
    let mut ref_name: Option<String> = None;
    let mut json_output = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--bare-dir" => {
                let val = args.get(i + 1).ok_or("--bare-dir requires a value")?;
                bare_dir = Some(PathBuf::from(val));
                i += 2;
            }
            "--ref" => {
                let val = args.get(i + 1).ok_or("--ref requires a value")?;
                ref_name = Some(val.clone());
                i += 2;
            }
            other => return Err(format!("unknown worktree unpin argument: {other}")),
        }
    }

    let bare_dir = bare_dir.ok_or("--bare-dir is required")?;
    let ref_name = ref_name.ok_or("--ref is required")?;
    let result = unpin_checkpoint_ref(&bare_dir, &ref_name)?;
    if json_output {
        serde_json::to_string_pretty(&result)
            .map_err(|e| format!("failed to serialize unpin result: {e}"))
    } else {
        Ok(result.ref_name)
    }
}

fn cmd_verify_tree(args: &[String]) -> Result<String, String> {
    let mut bare_dir: Option<PathBuf> = None;
    let mut attempt_dir: Option<PathBuf> = None;
    let mut expected_tree: Option<String> = None;
    let mut base_commit: Option<String> = None;
    let mut json_output = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => {
                json_output = true;
                i += 1;
            }
            "--bare-dir" => {
                let val = args.get(i + 1).ok_or("--bare-dir requires a value")?;
                bare_dir = Some(PathBuf::from(val));
                i += 2;
            }
            "--attempt-dir" => {
                let val = args.get(i + 1).ok_or("--attempt-dir requires a value")?;
                attempt_dir = Some(PathBuf::from(val));
                i += 2;
            }
            "--expected-tree" => {
                let val = args.get(i + 1).ok_or("--expected-tree requires a value")?;
                expected_tree = Some(val.clone());
                i += 2;
            }
            "--base-commit" => {
                let val = args.get(i + 1).ok_or("--base-commit requires a value")?;
                base_commit = Some(val.clone());
                i += 2;
            }
            other => return Err(format!("unknown worktree verify-tree argument: {other}")),
        }
    }

    let bare_dir = bare_dir.ok_or("--bare-dir is required")?;
    let attempt_dir = attempt_dir.ok_or("--attempt-dir is required")?;
    let result = verify_worktree_tree(
        &bare_dir,
        &attempt_dir,
        expected_tree.as_deref(),
        base_commit.as_deref(),
    )?;
    if json_output {
        serde_json::to_string_pretty(&result)
            .map_err(|e| format!("failed to serialize verify-tree result: {e}"))
    } else {
        Ok(result.actual_tree_oid)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocked_secret_path_matches_worktree_rules() {
        for blocked in [
            ".env",
            ".ENV",
            ".env.local",
            ".env.example.local",
            "apps/web/.env.production",
            "apps\\web\\.env.local",
            ".ssh/id_rsa",
            ".ssh/id_ed25519",
            "keys/ID_ECDSA",
            "certs/server.pem",
            "certs/keystore.p12",
            "certs/cert.pfx",
            "certs/private.key",
            "certs\\private.KEY",
        ] {
            assert!(
                is_blocked_secret_path(blocked),
                "expected {blocked} to be blocked"
            );
        }

        for allowed in [
            "src/index.ts",
            "README.md",
            "docs/environment.md",
            ".env.example",
            "apps/web/.env.example",
            "apps\\web\\.env.sample",
            ".env.template",
            ".env.dist",
            ".env.schema",
            ".env.local.example",
            "src/env.ts",
            "src/id_ed25519.pub",
            "certs/key.txt",
            "src/myenv",
        ] {
            assert!(
                !is_blocked_secret_path(allowed),
                "expected {allowed} to be allowed"
            );
        }
    }

    #[test]
    fn slugify_project_normalizes_case_and_separators() {
        assert_eq!(
            slugify_project("Example-Org/Sample.Repo"),
            "example-org-sample-repo"
        );
        assert_eq!(slugify_project("glade_ai/board-1"), "glade_ai-board-1");
    }
}

#[cfg(test)]
mod materialize_tests {
    use super::*;

    fn fixture_git(dir: &Path, args: &[&str]) -> String {
        let mut git_args = vec![
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.com",
            "-C",
            path_str(dir).unwrap(),
        ];
        git_args.extend(args);
        run_attempt_setup_git(&git_args).unwrap()
    }

    fn fixture_source(source: &Path, object_format: &str) -> String {
        fs::create_dir(source).unwrap();
        fixture_git(
            source,
            &[
                "init",
                "--quiet",
                "--initial-branch=main",
                "--template=",
                &format!("--object-format={object_format}"),
            ],
        );
        fs::write(source.join("README.md"), "Fixture\n").unwrap();
        fixture_git(source, &["add", "README.md"]);
        fixture_git(source, &["commit", "--quiet", "-m", "Initial"]);
        fixture_git(source, &["rev-parse", "HEAD"])
    }

    fn fixture_checkpoint(repo: &Path, parent: &str) -> String {
        fixture_git(
            repo,
            &[
                "commit-tree",
                "HEAD^{tree}",
                "-p",
                parent,
                "-m",
                "Checkpoint",
            ],
        )
    }

    fn materialize_fixture(
        source: &Path,
        bare: &Path,
        attempt: &Path,
        base: &str,
    ) -> MaterializedWorktree {
        materialize_worktree(&MaterializeInput {
            project: "example/project",
            repo: source,
            base_commit: Some(base),
            attempt_dir: Some(attempt),
            glade_root: None,
            attempt_key: None,
            cache_dir: Some(bare),
            bundle_path: None,
            bundle_sha256: None,
            snapshot_commit: None,
            bundle_chain: None,
            pin_ref: None,
        })
        .unwrap()
    }

    fn assert_detached_and_independent(attempt: &Path, bare: &Path, base: &str) {
        let git_dir = attempt.join(".git");
        assert!(fs::symlink_metadata(&git_dir).unwrap().is_dir());
        assert_eq!(
            fs::read_to_string(git_dir.join("HEAD")).unwrap().trim(),
            base
        );
        assert!(!git_dir.join("objects/info/alternates").exists());
        assert!(!git_dir.join("objects/info/http-alternates").exists());
        assert!(!git_dir.join("commondir").exists());
        assert!(!git_dir.join("FETCH_HEAD").exists());
        assert_eq!(fixture_git(attempt, &["remote"]), "");
        assert_eq!(fixture_git(attempt, &["status", "--porcelain"]), "");
        assert!(
            !fs::read_to_string(git_dir.join("config"))
                .unwrap()
                .contains(bare.to_str().unwrap())
        );
        assert!(!fixture_git(attempt, &["reflog", "--all"]).contains(bare.to_str().unwrap()));
    }

    #[test]
    fn full_clone_budget_includes_exactly_64_mib() {
        let dir = tempfile::tempdir().unwrap();
        fs::File::create(dir.path().join("reserved"))
            .unwrap()
            .set_len(MAX_FULL_ATTEMPT_CLONE_BYTES)
            .unwrap();
        assert!(cache_fits_full_attempt_clone(dir.path()).unwrap());
        fs::write(dir.path().join("extra"), b"x").unwrap();
        assert!(!cache_fits_full_attempt_clone(dir.path()).unwrap());
    }

    #[test]
    fn shallow_attempt_checks_out_an_unadvertised_sha256_commit() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let bare = dir.path().join("cache.git");
        let attempt = dir.path().join("attempt");
        let parent = fixture_source(&source, "sha256");
        ensure_bare_cache_clone(&bare, &source).unwrap();
        let checkpoint = fixture_checkpoint(&bare, &parent);
        fs::File::create(bare.join("reserved"))
            .unwrap()
            .set_len(MAX_FULL_ATTEMPT_CLONE_BYTES + 1)
            .unwrap();

        let materialized = materialize_fixture(&source, &bare, &attempt, &checkpoint);
        assert_eq!(materialized.base_oid, checkpoint);
        fs::rename(&bare, dir.path().join("former-cache.git")).unwrap();
        assert_detached_and_independent(&attempt, &bare, &checkpoint);
        assert_eq!(
            fixture_git(&attempt, &["rev-parse", "--show-object-format"]),
            "sha256"
        );
        assert_eq!(
            fixture_git(&attempt, &["rev-parse", "--is-shallow-repository"]),
            "true"
        );
        assert_eq!(
            fs::read_to_string(attempt.join(".git/shallow"))
                .unwrap()
                .trim(),
            checkpoint
        );
        assert_eq!(fixture_git(&attempt, &["rev-list", "HEAD"]), checkpoint);
    }

    #[test]
    fn full_attempt_copies_checkpoint_objects_from_a_cache_alternate() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let bare = dir.path().join("cache.git");
        let attempt = dir.path().join("attempt");
        let parent = fixture_source(&source, "sha1");
        run_attempt_setup_git(&[
            "clone",
            "--bare",
            "--shared",
            "--template=",
            path_str(&source).unwrap(),
            path_str(&bare).unwrap(),
        ])
        .unwrap();
        fs::write(
            bare.join("objects/info/http-alternates"),
            "https://example.com/objects\n",
        )
        .unwrap();
        let checkpoint = fixture_checkpoint(&source, &parent);

        let materialized = materialize_fixture(&source, &bare, &attempt, &checkpoint);
        assert_eq!(materialized.base_oid, checkpoint);
        fs::rename(&source, dir.path().join("former-source")).unwrap();
        fs::rename(&bare, dir.path().join("former-cache.git")).unwrap();
        assert_detached_and_independent(&attempt, &bare, &checkpoint);
        assert_eq!(fixture_git(&attempt, &["rev-parse", "HEAD^"]), parent);
    }
}
