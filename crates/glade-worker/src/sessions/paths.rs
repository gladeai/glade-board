use crate::service::{ServicePlatform, os_default_glade_board_home, user_home_dir};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    env, fs,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant, UNIX_EPOCH},
};

const NEGATIVE_REPO_SLUG_CACHE_TTL: Duration = Duration::from_secs(60);

#[derive(Debug, Clone)]
struct RepoSlugCacheEntry {
    slug: Option<String>,
    cached_at: Instant,
}

fn repo_slug_cache() -> &'static Mutex<HashMap<String, RepoSlugCacheEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<String, RepoSlugCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Debug, Clone)]
struct WorkspacesTomlCache {
    path: PathBuf,
    mtime_ms: u128,
    len: u64,
    entries: Vec<(PathBuf, String)>,
}

fn workspaces_toml_cache() -> &'static Mutex<Option<WorkspacesTomlCache>> {
    static CACHE: OnceLock<Mutex<Option<WorkspacesTomlCache>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

/// True when `value` is a canonical `owner/repo` slug with safe ASCII characters
/// (rejecting `.` and `..` path traversal segments).
pub fn is_canonical_repo_slug(value: &str) -> bool {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return false;
    }
    let Some((owner, repo)) = trimmed.split_once('/') else {
        return false;
    };
    if owner.is_empty()
        || repo.is_empty()
        || repo.contains('/')
        || matches!(owner, "." | "..")
        || matches!(repo, "." | "..")
    {
        return false;
    }
    let is_seg = |s: &str| {
        s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
    };
    is_seg(owner) && is_seg(repo)
}

/// Compare two normalized workspace paths for deduplication (case-insensitive and
/// `/` vs `\` insensitive on Windows, exact on POSIX).
pub fn workspace_paths_equal(a: &str, b: &str) -> bool {
    #[cfg(windows)]
    {
        a.replace('/', "\\").eq_ignore_ascii_case(&b.replace('/', "\\"))
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

/// Decode a `file://` URI (case-insensitive) or pass through a non-empty local filesystem path,
/// rejecting remote/virtual URI schemes (e.g. `vscode-remote://`, `vscode-vfs://`).
pub fn file_uri_to_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path_str = if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("file://") {
        let normalized_scheme = format!("file://{}", &trimmed[7..]);
        url::Url::parse(&normalized_scheme)
            .ok()
            .and_then(|u| u.to_file_path().ok())
            .map(|p| p.to_string_lossy().to_string())?
    } else if trimmed.contains("://") {
        // Reject remote or virtual URI schemes instead of treating them as local paths.
        return None;
    } else {
        trimmed.to_string()
    };
    if path_str.is_empty() {
        return None;
    }
    Some(normalize_workspace_path(&path_str))
}

pub fn normalize_workspace_path(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.len() <= 1 {
        return trimmed.to_string();
    }
    // Preserve Windows drive roots like `C:\` or `C:/`.
    if trimmed.len() == 3
        && trimmed.as_bytes()[0].is_ascii_alphabetic()
        && trimmed.as_bytes()[1] == b':'
        && matches!(trimmed.as_bytes()[2], b'/' | b'\\')
    {
        return trimmed.to_string();
    }
    let stripped = trimmed.trim_end_matches(['/', '\\']);
    if stripped.is_empty() {
        trimmed[..1].to_string()
    } else if stripped.len() == 2
        && stripped.as_bytes()[0].is_ascii_alphabetic()
        && stripped.as_bytes()[1] == b':'
    {
        trimmed[..3].to_string()
    } else {
        stripped.to_string()
    }
}

fn expand_tilde_path(raw: &str) -> PathBuf {
    if raw == "~" {
        return user_home_dir();
    }
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        return user_home_dir().join(rest);
    }
    PathBuf::from(raw)
}

fn canonical_compare_path(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let raw = resolved.to_string_lossy();
    #[cfg(windows)]
    {
        let without_verbatim = raw
            .strip_prefix(r"\\?\UNC\")
            .map(|rest| format!(r"\\{rest}"))
            .or_else(|| raw.strip_prefix(r"\\?\").map(str::to_string))
            .unwrap_or_else(|| raw.into_owned());
        normalize_workspace_path(&without_verbatim.replace('/', "\\")).to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        normalize_workspace_path(&raw)
    }
}

fn default_workspaces_toml_path() -> PathBuf {
    if let Ok(explicit) = env::var("EXO3_WORKSPACES_TOML")
        && !explicit.trim().is_empty()
    {
        return PathBuf::from(explicit.trim());
    }
    if let Ok(xdg) = env::var("XDG_CONFIG_HOME")
        && !xdg.trim().is_empty()
    {
        return PathBuf::from(xdg.trim()).join("workspaces.toml");
    }
    user_home_dir().join(".config").join("workspaces.toml")
}

fn parse_workspaces_toml_entries(content: &str) -> Vec<(PathBuf, String)> {
    let Ok(doc) = toml::from_str::<toml::Value>(content) else {
        return Vec::new();
    };
    let Some(table) = doc.get("workspaces").and_then(toml::Value::as_table) else {
        return Vec::new();
    };
    let mut entries = Vec::new();
    for (key, val) in table {
        if !is_canonical_repo_slug(key) {
            continue;
        }
        let Some(root_str) = val
            .get("root")
            .and_then(toml::Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        entries.push((expand_tilde_path(root_str), key.trim().to_string()));
    }
    // Prefer longest (most specific) root when workspaces are nested.
    entries.sort_by(|a, b| b.0.as_os_str().len().cmp(&a.0.as_os_str().len()));
    entries
}

fn load_workspaces_toml_entries_from(path: &Path) -> Vec<(PathBuf, String)> {
    let Ok(meta) = fs::metadata(path) else {
        return Vec::new();
    };
    if !meta.is_file() {
        return Vec::new();
    }
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let len = meta.len();

    if let Ok(guard) = workspaces_toml_cache().lock()
        && let Some(cached) = guard.as_ref()
        && cached.path == path
        && cached.mtime_ms == mtime_ms
        && cached.len == len
    {
        return cached.entries.clone();
    }

    let entries = fs::read_to_string(path)
        .map(|raw| parse_workspaces_toml_entries(&raw))
        .unwrap_or_default();

    if let Ok(mut guard) = workspaces_toml_cache().lock() {
        *guard = Some(WorkspacesTomlCache {
            path: path.to_path_buf(),
            mtime_ms,
            len,
            entries: entries.clone(),
        });
    }
    entries
}

/// Resolve a canonical `owner/repo` slug by matching `dir` against registered roots
/// in `~/.config/workspaces.toml` (honoring `EXO3_WORKSPACES_TOML` / `XDG_CONFIG_HOME`).
pub fn resolve_workspace_slug_from_dir(dir: &str) -> Option<String> {
    let path = default_workspaces_toml_path();
    let entries = load_workspaces_toml_entries_from(&path);
    resolve_workspace_slug_from_entries(dir, &entries)
}

fn resolve_workspace_slug_from_entries(
    dir: &str,
    entries: &[(PathBuf, String)],
) -> Option<String> {
    if entries.is_empty() {
        return None;
    }
    let cand_s = canonical_compare_path(Path::new(dir));
    let sep = if cfg!(windows) { '\\' } else { '/' };
    let mut best: Option<(usize, String)> = None;
    for (root, slug) in entries {
        let root_s = canonical_compare_path(root);
        if root_s.is_empty() {
            continue;
        }
        let matches = cand_s == root_s
            || cand_s
                .strip_prefix(&root_s)
                .is_some_and(|rest| rest.starts_with(sep));
        if matches && best.as_ref().is_none_or(|(len, _)| root_s.len() > *len) {
            best = Some((root_s.len(), slug.clone()));
        }
    }
    best.map(|(_, slug)| slug)
}

/// If `dir` is inside a pruned worktree path (`.../<repo>.worktrees/<branch>[/...]`),
/// walk up to 6 ancestor levels to locate `<repo>.worktrees` and return the sibling
/// main checkout path (`.../<repo>`) when that directory exists.
fn worktree_sibling_checkout(dir: &str) -> Option<String> {
    let mut cur = Path::new(dir);
    for _ in 0..6 {
        let parent = cur.parent()?;
        if let Some(parent_name) = parent.file_name().and_then(|s| s.to_str())
            && let Some(repo_name) = parent_name.strip_suffix(".worktrees")
            && !repo_name.is_empty()
            && let Some(grand) = parent.parent()
        {
            let sibling = grand.join(repo_name);
            if sibling.is_dir() {
                return Some(sibling.to_string_lossy().to_string());
            }
        }
        cur = parent;
    }
    None
}

/// Resolve canonical `owner/repo` project slugs across an optional explicit repository
/// and one or more workspace root paths (Git `origin` remote first, then `~/.config/workspaces.toml`,
/// including sibling main-checkout resolution for pruned `<repo>.worktrees/<branch>` paths).
///
/// Returns `(primary_project, multi_projects)` where `multi_projects` is `Some(...)`
/// only when 2+ distinct canonical `owner/repo` slugs are present (capped at 32).
pub fn resolve_projects_for_workspace_paths(
    explicit_repo: Option<&str>,
    workspace_paths: &[String],
) -> (Option<String>, Option<Vec<String>>) {
    let mut seen = HashSet::new();
    let mut slugs = Vec::new();
    let mut push_slug = |slug: String| {
        let trimmed = slug.trim();
        if !is_canonical_repo_slug(trimmed) {
            return;
        }
        let key = trimmed.to_ascii_lowercase();
        if slugs.len() < 32 && seen.insert(key) {
            slugs.push(trimmed.to_string());
        }
    };

    if let Some(repo) = explicit_repo {
        push_slug(repo.to_string());
    }
    for dir in workspace_paths {
        let slug = resolve_git_repo_slug_from_dir(dir)
            .or_else(|| resolve_workspace_slug_from_dir(dir))
            .or_else(|| {
                worktree_sibling_checkout(dir).and_then(|sibling| {
                    resolve_git_repo_slug_from_dir(&sibling)
                        .or_else(|| resolve_workspace_slug_from_dir(&sibling))
                })
            });
        if let Some(slug) = slug {
            push_slug(slug);
        }
    }

    let primary = slugs.first().cloned();
    let multi = (slugs.len() >= 2).then_some(slugs);
    (primary, multi)
}

pub fn parse_github_slug_from_origin_url(raw_url: &str) -> Option<String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    let tail = if let Some(idx) = lower.find("github.com") {
        let after = &trimmed[idx + "github.com".len()..];
        after
            .strip_prefix(':')
            .or_else(|| after.strip_prefix('/'))?
    } else if let Some(after_at) = trimmed.strip_prefix("git@") {
        let colon = after_at.find(':')?;
        &after_at[colon + 1..]
    } else {
        return None;
    };

    let without_git = if tail.len() >= 4 && tail[tail.len() - 4..].eq_ignore_ascii_case(".git") {
        &tail[..tail.len() - 4]
    } else {
        tail
    };
    let parts: Vec<&str> = without_git.split('/').collect();
    if parts.len() != 2 || parts[0].is_empty() || parts[1].is_empty() {
        return None;
    }
    if parts[0].chars().any(char::is_whitespace) || parts[1].chars().any(char::is_whitespace) {
        return None;
    }
    Some(format!("{}/{}", parts[0], parts[1]))
}

/// Resolve canonical `org/repo` slug from a local directory's `.git/config`
/// (handles normal clones and `.git` worktree pointer files), cached per dir
/// (with a bounded TTL for negative lookups so newly initialized repos recover).
pub fn resolve_git_repo_slug_from_dir(dir: &str) -> Option<String> {
    let now = Instant::now();
    if let Ok(guard) = repo_slug_cache().lock()
        && let Some(cached) = guard.get(dir)
        && (cached.slug.is_some()
            || now.saturating_duration_since(cached.cached_at) < NEGATIVE_REPO_SLUG_CACHE_TTL)
    {
        return cached.slug.clone();
    }

    let found = lookup_git_repo_slug_uncached(Path::new(dir));
    if let Ok(mut guard) = repo_slug_cache().lock() {
        guard.insert(
            dir.to_string(),
            RepoSlugCacheEntry {
                slug: found.clone(),
                cached_at: now,
            },
        );
    }
    found
}

fn lookup_git_repo_slug_uncached(dir: &Path) -> Option<String> {
    // Do not walk up into unrelated ancestor `.git` directories (e.g. a dotfiles repo)
    // when `dir` no longer exists (such as a pruned worktree).
    if !dir.exists() {
        return None;
    }
    let mut cur = dir.to_path_buf();
    for _ in 0..6 {
        let dot_git = cur.join(".git");
        if dot_git.exists() {
            let config_path = if dot_git.is_dir() {
                Some(dot_git.join("config"))
            } else if dot_git.is_file() {
                fs::read_to_string(&dot_git).ok().and_then(|content| {
                    let ptr = content
                        .lines()
                        .find_map(|line| line.strip_prefix("gitdir:").map(|rest| rest.trim()))?;
                    let git_dir = if Path::new(ptr).is_absolute() {
                        PathBuf::from(ptr)
                    } else {
                        cur.join(ptr)
                    };
                    let common_dir_file = git_dir.join("commondir");
                    if common_dir_file.is_file() {
                        let rel = fs::read_to_string(&common_dir_file).ok()?;
                        Some(git_dir.join(rel.trim()).join("config"))
                    } else {
                        Some(git_dir.join("config"))
                    }
                })
            } else {
                None
            };

            if let Some(cfg_path) = config_path
                && let Ok(cfg) = fs::read_to_string(&cfg_path)
                && let Some(url) = extract_origin_url_from_git_config(&cfg)
            {
                return parse_github_slug_from_origin_url(&url);
            }
            break;
        }
        let Some(parent) = cur.parent() else {
            break;
        };
        if parent == cur {
            break;
        }
        cur = parent.to_path_buf();
    }
    None
}

fn extract_origin_url_from_git_config(cfg: &str) -> Option<String> {
    let mut in_origin = false;
    for raw_line in cfg.lines() {
        let line = raw_line.trim();
        if line.starts_with('[') && line.ends_with(']') {
            in_origin = line == "[remote \"origin\"]";
            continue;
        }
        if in_origin
            && let Some(rest) = line.strip_prefix("url")
            && let Some(after_eq) = rest.trim_start().strip_prefix('=')
        {
            let val = after_eq.trim();
            if !val.is_empty() {
                return Some(val.to_string());
            }
        }
    }
    None
}

pub fn is_inside_root(root_dir: &Path, candidate_path: &Path) -> Option<PathBuf> {
    let canon_root = fs::canonicalize(root_dir).ok()?;
    let canon_path = fs::canonicalize(candidate_path).ok()?;

    #[cfg(windows)]
    {
        let root_str = canon_root.to_string_lossy().to_ascii_lowercase();
        let path_str = canon_path.to_string_lossy().to_ascii_lowercase();
        let root_norm = root_str.trim_end_matches('\\');
        if path_str == root_norm || path_str.starts_with(&format!("{root_norm}\\")) {
            return Some(canon_path);
        }
        None
    }
    #[cfg(not(windows))]
    {
        let mut root_comps = canon_root.components();
        let mut path_comps = canon_path.components();
        loop {
            match (root_comps.next(), path_comps.next()) {
                (None, _) => return Some(canon_path),
                (Some(a), Some(b)) if a == b => continue,
                _ => return None,
            }
        }
    }
}

/// Resolve the Glade Board runs directory used for Copilot AHP worker prompt
/// deduplication. Fixes the legacy TS bug that hardcoded `~/.local/share/glade-board/runs`
/// regardless of `GLADE_BOARD_HOME`, `XDG_DATA_HOME`, or Windows (`%LOCALAPPDATA%`).
pub fn resolve_copilot_runs_dir(
    explicit_runs_dir: Option<&Path>,
    explicit_board_home: Option<&Path>,
    platform: ServicePlatform,
    home_dir: &Path,
) -> PathBuf {
    if let Some(runs) = explicit_runs_dir {
        return runs.to_path_buf();
    }
    if let Some(board_home) = explicit_board_home {
        return board_home.join("runs");
    }
    if let Some(env_home) = env::var_os("GLADE_BOARD_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(env_home).join("runs");
    }
    os_default_glade_board_home(platform, home_dir).join("runs")
}

pub fn default_copilot_runs_dir(
    explicit_runs_dir: Option<&Path>,
    explicit_board_home: Option<&Path>,
) -> PathBuf {
    let home = user_home_dir();
    resolve_copilot_runs_dir(
        explicit_runs_dir,
        explicit_board_home,
        ServicePlatform::current(),
        &home,
    )
}

pub fn path_basename(path_str: &str) -> String {
    let trimmed = path_str.trim_end_matches(['/', '\\']);
    trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(trimmed)
        .to_string()
}

/// Normalize a structured file path emitted in inspection outlines, tool rollups,
/// search hits, or full activity so raw user home/machine paths never leak:
/// 1. Inside `repo_root` -> forward-slash repo-relative path (`src/build/linker.ts`).
/// 2. Otherwise -> strip drive/root/home prefixes and retain at most the last 3
///    safe segments prefixed with `.../` (`.../build/config/linker.toml`).
pub fn sanitize_structured_path(raw: &str, repo_root: Option<&str>) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"').trim_matches('\'');
    if trimmed.is_empty() {
        return None;
    }
    let norm = trimmed.replace('\\', "/");

    if let Some(root) = repo_root.map(str::trim).filter(|r| !r.is_empty()) {
        let root_norm = root.replace('\\', "/");
        let root_clean = root_norm.trim_end_matches('/');
        if !root_clean.is_empty() {
            let matches_prefix = if cfg!(windows) {
                norm.to_ascii_lowercase()
                    .starts_with(&format!("{}/", root_clean.to_ascii_lowercase()))
            } else {
                norm.starts_with(&format!("{root_clean}/"))
            };
            if matches_prefix {
                let rel = norm[root_clean.len() + 1..].trim_start_matches('/');
                let segs: Vec<&str> = rel
                    .split('/')
                    .filter(|s| !s.is_empty() && *s != "." && *s != "..")
                    .collect();
                if !segs.is_empty() {
                    return Some(segs.join("/"));
                }
            }
        }
    }

    // Strip Windows drive letter (`C:/`) or leading slashes.
    let without_drive = if norm.len() >= 2
        && norm.as_bytes()[0].is_ascii_alphabetic()
        && norm.as_bytes()[1] == b':'
    {
        norm[2..].trim_start_matches('/')
    } else {
        norm.trim_start_matches('/')
    };

    // If the input was already a clean relative path without `..`, keep it bounded.
    let is_absolute = norm.starts_with('/')
        || norm.starts_with("~/")
        || (norm.len() >= 2
            && norm.as_bytes()[0].is_ascii_alphabetic()
            && norm.as_bytes()[1] == b':');

    let mut segs: Vec<&str> = without_drive
        .split('/')
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .collect();

    if segs.is_empty() {
        return None;
    }

    if !is_absolute && !norm.starts_with("~/") {
        let keep = segs.len().min(6);
        let tail = &segs[segs.len() - keep..];
        return Some(if segs.len() > keep {
            format!(".../{}", tail.join("/"))
        } else {
            tail.join("/")
        });
    }

    // Strip `~`, `Users/<name>`, `home/<name>`, `private/var/...` prefixes.
    if segs.first() == Some(&"~") {
        segs.remove(0);
    } else if segs.len() >= 2
        && (segs[0].eq_ignore_ascii_case("users") || segs[0].eq_ignore_ascii_case("home"))
    {
        segs.drain(0..2);
    }

    if segs.is_empty() {
        return None;
    }

    let keep = segs.len().min(3);
    let tail = &segs[segs.len() - keep..];
    Some(format!(".../{}", tail.join("/")))
}

/// Validate an opaque RFC 0012 inspection handle against the wire grammar:
/// `^h:(?:turn|tool|step|sidecar):[A-Za-z0-9._:-]{1,96}$` (total length <= 128).
pub fn is_valid_handle(handle: &str) -> bool {
    if handle.is_empty() || handle.len() > 128 {
        return false;
    }
    let Some(rest) = handle.strip_prefix("h:") else {
        return false;
    };
    let Some((kind, suffix)) = rest.split_once(':') else {
        return false;
    };
    if !matches!(kind, "turn" | "tool" | "step" | "sidecar") {
        return false;
    }
    if suffix.is_empty() || suffix.len() > 96 {
        return false;
    }
    suffix
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

/// Compute a deterministic, file-stable opaque handle for an allowlisted
/// Markdown sidecar (`h:sidecar:<safe-stem>-<4-hex>`), never a positional index.
pub fn sidecar_stable_handle(file_name: &str) -> String {
    let stem = file_name
        .strip_suffix(".md")
        .or_else(|| file_name.strip_suffix(".MD"))
        .unwrap_or(file_name);
    let mut safe = String::new();
    for ch in stem.chars() {
        if safe.len() >= 32 {
            break;
        }
        if ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-') {
            safe.push(ch.to_ascii_lowercase());
        } else if !safe.ends_with('-') && !safe.is_empty() {
            safe.push('-');
        }
    }
    let safe = safe.trim_matches('-');
    let label = if safe.is_empty() { "doc" } else { safe };
    let mut hasher = Sha256::new();
    hasher.update(file_name.as_bytes());
    let digest = hasher.finalize();
    format!("h:sidecar:{label}-{:02x}{:02x}", digest[0], digest[1])
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SidecarFile {
    pub handle: String,
    pub name: String,
    pub path: PathBuf,
    pub bytes: u64,
}

/// Discover non-recursive, regular `.md` files directly inside `dir` whose
/// canonicalized targets remain strictly inside `root_dir` (`is_inside_root`).
pub fn discover_allowlisted_sidecars(root_dir: &Path, dir: &Path) -> Vec<SidecarFile> {
    if is_inside_root(root_dir, dir).is_none() {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name_os = entry.file_name();
        let Some(name) = name_os.to_str() else {
            continue;
        };
        if !name.to_ascii_lowercase().ends_with(".md")
            || name.contains('/')
            || name.contains('\\')
            || name.starts_with('.')
        {
            continue;
        }
        let candidate = entry.path();
        let Ok(sym_meta) = fs::symlink_metadata(&candidate) else {
            continue;
        };
        if sym_meta.file_type().is_dir() {
            continue;
        }
        let Some(canon) = is_inside_root(root_dir, &candidate) else {
            continue;
        };
        let Ok(meta) = fs::metadata(&canon) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        out.push(SidecarFile {
            handle: sidecar_stable_handle(name),
            name: name.to_string(),
            path: canon,
            bytes: meta.len(),
        });
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

pub fn is_noise_cwd(cwd: Option<&str>) -> bool {
    let Some(raw) = cwd else {
        return false;
    };
    let lower = raw.to_ascii_lowercase();
    lower.contains("/glade-board/runs/")
        || lower.contains("\\glade-board\\runs\\")
        || lower.contains("/glade-board/worktrees/")
        || lower.contains("\\glade-board\\worktrees\\")
        || lower.contains("\\gbw\\")
        || lower.contains("/gbw/")
        || lower.contains("/.copilot/session-state/")
        || lower.contains("\\.copilot\\session-state\\")
        || lower.contains("/.local/demo-rehearsal/")
        || lower.contains("/wb-smoke-repo-")
        || lower.contains("/var/folders/")
}

/// Load delegated native session IDs for `backend` from the independent
/// `<glade_board_home>/resources/*.json` manifests and
/// `<glade_board_home>/tombstones/index.jsonl` so pruning `runs/` archives
/// never resurfaces historical delegated worker sessions.
pub(crate) fn load_delegated_ids_from_manifests_and_tombstones(
    glade_root: &Path,
    backend: &str,
) -> HashSet<String> {
    let mut ids = HashSet::new();
    let normalize = |raw: &str| -> Option<String> {
        let trimmed = raw.trim();
        let stripped = trimmed
            .strip_prefix("ahp-session:/")
            .or_else(|| trimmed.strip_prefix("copilotcli:/"))
            .unwrap_or(trimmed)
            .trim_start_matches('/');
        (!stripped.is_empty()).then(|| stripped.to_string())
    };

    let resources_dir = glade_root.join("resources");
    if let Ok(entries) = fs::read_dir(&resources_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() || path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            if let Ok(bytes) = fs::read(&path)
                && let Ok(val) = serde_json::from_slice::<Value>(&bytes)
                && val.get("backend").and_then(Value::as_str) == Some(backend)
                && let Some(raw_id) = val
                    .pointer("/hostHandle/nativeSessionId")
                    .and_then(Value::as_str)
                && let Some(id) = normalize(raw_id)
            {
                ids.insert(id);
            }
        }
    }

    let tombstones_file = glade_root.join("tombstones").join("index.jsonl");
    if let Ok(raw) = fs::read_to_string(&tombstones_file) {
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(trimmed)
                && val.get("backend").and_then(Value::as_str) == Some(backend)
                && let Some(raw_id) = val.get("nativeSessionId").and_then(Value::as_str)
                && let Some(id) = normalize(raw_id)
            {
                ids.insert(id);
            }
        }
    }

    ids
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn extracts_github_slug_from_ssh_and_https_urls() {
        assert_eq!(
            parse_github_slug_from_origin_url("git@github.com:gladeai/agent-plugins.git").as_deref(),
            Some("gladeai/agent-plugins")
        );
        assert_eq!(
            parse_github_slug_from_origin_url("https://github.com/vercel/ai-gateway.git").as_deref(),
            Some("vercel/ai-gateway")
        );
        assert_eq!(
            parse_github_slug_from_origin_url("https://github.com/gladeai/glade-board").as_deref(),
            Some("gladeai/glade-board")
        );
        assert_eq!(parse_github_slug_from_origin_url("not-a-url"), None);
    }

    #[test]
    fn resolves_copilot_runs_dir_across_windows_unix_and_board_home() {
        let home = PathBuf::from("/tmp/fake-home");
        let explicit_runs = PathBuf::from("/tmp/custom-runs");
        assert_eq!(
            resolve_copilot_runs_dir(Some(&explicit_runs), None, ServicePlatform::Win32, &home),
            explicit_runs
        );

        let board_home = PathBuf::from("/tmp/my-board-home");
        assert_eq!(
            resolve_copilot_runs_dir(None, Some(&board_home), ServicePlatform::Darwin, &home),
            board_home.join("runs")
        );

        // Windows default without LOCALAPPDATA override or GLADE_BOARD_HOME
        let win_default = os_default_glade_board_home(ServicePlatform::Win32, &home).join("runs");
        assert!(
            win_default
                .to_string_lossy()
                .contains("glade-board")
                && win_default.ends_with("runs")
        );
    }

    #[test]
    fn resolves_git_repo_slug_from_worktree_git_file() {
        let tmp = tempdir().unwrap();
        let main_git = tmp.path().join("main-git");
        let wt_git = main_git.join("worktrees").join("wt1");
        let wt_dir = tmp.path().join("wt1");
        fs::create_dir_all(&wt_git).unwrap();
        fs::create_dir_all(&wt_dir).unwrap();
        fs::write(
            main_git.join("config"),
            "[core]\n\trepositoryformatversion = 0\n[remote \"origin\"]\n\turl = git@github.com:gladeai/glade-board.git\n",
        )
        .unwrap();
        fs::write(wt_git.join("commondir"), "../..\n").unwrap();
        fs::write(wt_dir.join(".git"), format!("gitdir: {}\n", wt_git.display())).unwrap();

        assert_eq!(
            lookup_git_repo_slug_uncached(&wt_dir).as_deref(),
            Some("gladeai/glade-board")
        );
    }

    #[test]
    fn filters_worktree_and_gbw_noise_cwds() {
        assert!(is_noise_cwd(Some(
            "/srv/demo/.local/share/glade-board/worktrees/assign-1234-abcd"
        )));
        assert!(is_noise_cwd(Some(
            "C:\\AppData\\Local\\glade-board\\worktrees\\assign-1234"
        )));
        assert!(is_noise_cwd(Some("C:\\AppData\\Local\\gbw\\assign-1234")));
        assert!(is_noise_cwd(Some("/mnt/c/AppData/Local/gbw/assign-1234")));
        assert!(!is_noise_cwd(Some("/srv/demo/Code/glade-board")));
        assert!(!is_noise_cwd(None));
    }

    #[test]
    fn loads_delegated_ids_from_resources_and_tombstones_independently_of_runs() {
        let tmp = tempdir().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("resources")).unwrap();
        fs::create_dir_all(root.join("tombstones")).unwrap();

        fs::write(
            root.join("resources").join("res-1.json"),
            r#"{"version":1,"backend":"ahp","hostHandle":{"nativeSessionId":"ahp-session:/11111111-2222-3333-4444-555555555555"}}"#,
        )
        .unwrap();
        fs::write(
            root.join("resources").join("res-2.json"),
            r#"{"version":1,"backend":"claude","hostHandle":{"nativeSessionId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}}"#,
        )
        .unwrap();
        fs::write(
            root.join("tombstones").join("index.jsonl"),
            "{\"version\":1,\"backend\":\"ahp\",\"nativeSessionId\":\"ahp-session:/99999999-8888-7777-6666-555555555555\",\"resourceId\":\"res-old\",\"threadId\":\"t0\",\"disposedAt\":\"2026-12-24T00:00:00Z\",\"hostDisposed\":true}\n\
             {\"version\":1,\"backend\":\"claude\",\"nativeSessionId\":\"ffffffff-eeee-dddd-cccc-bbbbbbbbbbbb\",\"resourceId\":\"res-old-c\",\"threadId\":\"t1\",\"disposedAt\":\"2026-12-24T00:00:00Z\",\"hostDisposed\":true}\n",
        )
        .unwrap();

        let ahp_ids = load_delegated_ids_from_manifests_and_tombstones(root, "ahp");
        assert!(ahp_ids.contains("11111111-2222-3333-4444-555555555555"));
        assert!(ahp_ids.contains("99999999-8888-7777-6666-555555555555"));
        assert!(!ahp_ids.contains("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"));

        let claude_ids = load_delegated_ids_from_manifests_and_tombstones(root, "claude");
        assert!(claude_ids.contains("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"));
        assert!(claude_ids.contains("ffffffff-eeee-dddd-cccc-bbbbbbbbbbbb"));
        assert!(!claude_ids.contains("11111111-2222-3333-4444-555555555555"));
    }

    #[test]
    fn resolves_workspace_toml_and_multiroot_project_slugs() {
        let tmp = tempdir().unwrap();
        let nested_root = tmp.path().join("Axiomatic").join("site");
        let child_dir = nested_root.join("app");
        let outer_root = tmp.path().join("Axiomatic");
        fs::create_dir_all(&child_dir).unwrap();

        let toml_content = format!(
            "version = 1\n\
             [workspaces.\"design-axioms/outer\"]\n\
             root = {:?}\n\
             [workspaces.\"design-axioms/axioms-site\"]\n\
             root = {:?}\n\
             [workspaces.\"not-a-canonical-slug\"]\n\
             root = {:?}\n",
            outer_root.to_string_lossy(),
            nested_root.to_string_lossy(),
            tmp.path().to_string_lossy()
        );
        let entries = parse_workspaces_toml_entries(&toml_content);
        // Longest root wins for nested workspaces, non-canonical keys are ignored.
        assert_eq!(
            resolve_workspace_slug_from_entries(&child_dir.to_string_lossy(), &entries).as_deref(),
            Some("design-axioms/axioms-site")
        );
        assert_eq!(
            resolve_workspace_slug_from_entries(&outer_root.to_string_lossy(), &entries).as_deref(),
            Some("design-axioms/outer")
        );

        // Multi-root resolution deduplicates and emits `projects` only when 2+ repos exist.
        let repo_a = tmp.path().join("repo-a");
        let repo_b = tmp.path().join("repo-b");
        fs::create_dir_all(repo_a.join(".git")).unwrap();
        fs::create_dir_all(repo_b.join(".git")).unwrap();
        fs::write(
            repo_a.join(".git").join("config"),
            "[remote \"origin\"]\n\turl = git@github.com:org/alpha.git\n",
        )
        .unwrap();
        fs::write(
            repo_b.join(".git").join("config"),
            "[remote \"origin\"]\n\turl = https://github.com/org/beta.git\n",
        )
        .unwrap();

        let (primary_single, multi_single) = resolve_projects_for_workspace_paths(
            None,
            &[repo_a.to_string_lossy().to_string()],
        );
        assert_eq!(primary_single.as_deref(), Some("org/alpha"));
        assert_eq!(multi_single, None);

        let (primary_multi, multi_both) = resolve_projects_for_workspace_paths(
            Some("org/alpha"),
            &[
                repo_a.to_string_lossy().to_string(),
                repo_b.to_string_lossy().to_string(),
            ],
        );
        assert_eq!(primary_multi.as_deref(), Some("org/alpha"));
        assert_eq!(
            multi_both.as_deref(),
            Some(&["org/alpha".to_string(), "org/beta".to_string()][..])
        );

        // Pruned `<repo>.worktrees/<branch>[/...]` resolves via sibling `<repo>` checkout,
        // even when an ancestor directory contains an unrelated `.git` (e.g. dotfiles repo).
        fs::create_dir_all(tmp.path().join(".git")).unwrap();
        fs::write(
            tmp.path().join(".git").join("config"),
            "[remote \"origin\"]\n\turl = git@github.com:org/ancestor-dotfiles.git\n",
        )
        .unwrap();
        let pruned_wt = tmp
            .path()
            .join("repo-b.worktrees")
            .join("feat")
            .join("merged-branch")
            .join("packages")
            .join("app");
        let (primary_pruned, multi_pruned) = resolve_projects_for_workspace_paths(
            None,
            &[pruned_wt.to_string_lossy().to_string()],
        );
        assert_eq!(primary_pruned.as_deref(), Some("org/beta"));
        assert_eq!(multi_pruned, None);

        // Remote/virtual URI schemes are ignored and traversal slugs are rejected.
        assert_eq!(
            file_uri_to_path("vscode-remote://ssh-remote+box/srv/demo/repo"),
            None
        );
        assert_eq!(file_uri_to_path("vscode-vfs://github/org/repo"), None);
        assert!(!is_canonical_repo_slug("../secret"));
        assert!(!is_canonical_repo_slug("org/.."));
        assert!(!is_canonical_repo_slug("./repo"));
    }

    #[test]
    fn sanitizes_structured_paths_repo_relative_and_bounded_tail() {
        assert_eq!(
            sanitize_structured_path(
                "/srv/demo/repo/src/build/linker.ts",
                Some("/srv/demo/repo")
            )
            .as_deref(),
            Some("src/build/linker.ts")
        );
        assert_eq!(
            sanitize_structured_path("/var/workspace/other/build/config/linker.toml", None)
                .as_deref(),
            Some(".../build/config/linker.toml")
        );
        assert_eq!(
            sanitize_structured_path("C:\\Users\\alice\\AppData\\Local\\tool\\cfg.toml", None)
                .as_deref(),
            Some(".../Local/tool/cfg.toml")
        );
        assert_eq!(
            sanitize_structured_path("src/lib.rs", None).as_deref(),
            Some("src/lib.rs")
        );
        assert_eq!(sanitize_structured_path("   ", None), None);
    }

    #[test]
    fn validates_rfc0012_handle_grammar_strictly() {
        assert!(is_valid_handle("h:turn:42"));
        assert!(is_valid_handle("h:tool:12:3"));
        assert!(is_valid_handle("h:step:108"));
        assert!(is_valid_handle("h:sidecar:plan-a4f9"));
        assert!(!is_valid_handle(""));
        assert!(!is_valid_handle("h:other:1"));
        assert!(!is_valid_handle("h:sidecar:../secret.md"));
        assert!(!is_valid_handle("h:sidecar:sub/plan.md"));
        assert!(!is_valid_handle(&format!("h:turn:{}", "1".repeat(97))));
    }

    #[test]
    fn discovers_only_non_recursive_regular_md_sidecars_inside_root() {
        let tmp = tempdir().unwrap();
        let root = tmp.path().join("brain");
        let sess = root.join("sess-1");
        let scratch = sess.join("scratch");
        fs::create_dir_all(&scratch).unwrap();
        fs::write(sess.join("plan.md"), "# Plan\n").unwrap();
        fs::write(sess.join("notes.txt"), "ignored").unwrap();
        fs::write(scratch.join("draft.md"), "excluded subdir").unwrap();
        let outside = tmp.path().join("outside.md");
        fs::write(&outside, "secret").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, sess.join("escape.md")).unwrap();

        let found = discover_allowlisted_sidecars(&root, &sess);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "plan.md");
        assert!(is_valid_handle(&found[0].handle));
        assert!(found[0].handle.starts_with("h:sidecar:plan-"));
    }
}
