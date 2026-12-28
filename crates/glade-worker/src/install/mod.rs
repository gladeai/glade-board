use crate::lease::FileLease;
use crate::service::{self, ServicePlatform};
use chrono::Utc;
use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    cmp::Ordering,
    env,
    fs::{self, File, OpenOptions, TryLockError},
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    process::Command,
    time::Duration,
};
use url::Url;
use uuid::Uuid;

pub const DEFAULT_GITHUB_REPO: &str = "gladeai/glade-board";
pub const DEFAULT_RELEASE_BASE_URL: &str =
    "https://github.com/gladeai/glade-board/releases/download";
pub const MANAGED_STATE_SCHEMA_VERSION: u32 = 2;
pub const MANAGED_VERSIONS_TO_KEEP: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReleasePlatform {
    DarwinArm64,
    DarwinX64,
    LinuxX64,
    Win32X64,
    Win32Arm64,
}

impl ReleasePlatform {
    pub fn current() -> Result<Self, String> {
        match (env::consts::OS, env::consts::ARCH) {
            ("macos", "aarch64") => Ok(Self::DarwinArm64),
            ("macos", "x86_64") => Ok(Self::DarwinX64),
            ("linux", "x86_64") => Ok(Self::LinuxX64),
            ("windows", "x86_64") => Ok(Self::Win32X64),
            ("windows", "aarch64") => Ok(Self::Win32Arm64),
            (os, arch) => Err(format!(
                "no prebuilt glade-board release archive is published for {os}/{arch}"
            )),
        }
    }

    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw {
            "darwin-arm64" => Ok(Self::DarwinArm64),
            "darwin-x64" => Ok(Self::DarwinX64),
            "linux-x64" => Ok(Self::LinuxX64),
            "win32-x64" => Ok(Self::Win32X64),
            "win32-arm64" => Ok(Self::Win32Arm64),
            other => Err(format!(
                "unsupported platform {other:?} (expected darwin-arm64, darwin-x64, linux-x64, win32-x64, or win32-arm64)"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::DarwinArm64 => "darwin-arm64",
            Self::DarwinX64 => "darwin-x64",
            Self::LinuxX64 => "linux-x64",
            Self::Win32X64 => "win32-x64",
            Self::Win32Arm64 => "win32-arm64",
        }
    }

    pub fn is_windows(self) -> bool {
        matches!(self, Self::Win32X64 | Self::Win32Arm64)
    }

    pub fn service_platform(self) -> ServicePlatform {
        match self {
            Self::DarwinArm64 | Self::DarwinX64 => ServicePlatform::Darwin,
            Self::LinuxX64 => ServicePlatform::Linux,
            Self::Win32X64 | Self::Win32Arm64 => ServicePlatform::Win32,
        }
    }

    pub fn binary_filename(self) -> &'static str {
        if self.is_windows() {
            "glade-board.exe"
        } else {
            "glade-board"
        }
    }

    pub fn node_filename(self) -> &'static str {
        if self.is_windows() {
            "node.exe"
        } else {
            "node"
        }
    }

    pub fn archive_filename(self, version: &str) -> String {
        let ext = if self.is_windows() { "zip" } else { "tar.gz" };
        format!("glade-board-v{version}-{}.{ext}", self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum InstallOrigin {
    Managed,
    PackageManager,
    LocalDev,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstallOriginMetadata {
    pub origin: InstallOrigin,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_manager: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upgrade_hint: Option<String>,
}

impl Default for InstallOriginMetadata {
    fn default() -> Self {
        Self {
            origin: InstallOrigin::Managed,
            package_manager: None,
            upgrade_hint: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedInstallState {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    pub version: String,
    #[serde(default = "default_managed_origin")]
    pub origin: InstallOrigin,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_manager: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upgrade_hint: Option<String>,
    #[serde(default)]
    pub binary_path: String,
    pub node_path: String,
    pub cli_path: String,
    #[serde(default)]
    pub installed_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_dirty: Option<bool>,
}

fn default_schema_version() -> u32 {
    MANAGED_STATE_SCHEMA_VERSION
}

fn default_managed_origin() -> InstallOrigin {
    InstallOrigin::Managed
}

#[derive(Debug, Clone)]
pub struct ManagedInstallPaths {
    pub root_dir: PathBuf,
    pub versions_dir: PathBuf,
    pub state_file: PathBuf,
    pub launcher_dir: PathBuf,
    pub launcher_path: PathBuf,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallStatusOutput {
    pub root_dir: String,
    pub launcher_dir: String,
    pub launcher_path: String,
    pub launcher_exists: bool,
    pub launcher_on_path: bool,
    pub origin: InstallOrigin,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_manager: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upgrade_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active: Option<ManagedInstallState>,
    pub installed_versions: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub in_use_versions: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallUpgradeOutput {
    pub changed: bool,
    pub skipped: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub origin: InstallOrigin,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_manager: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upgrade_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_version: Option<String>,
    pub reused_existing: bool,
    pub root_dir: String,
    pub launcher_dir: String,
    pub launcher_path: String,
    pub launcher_on_path: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path_change_reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cli_path: Option<String>,
    pub pruned: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub retained_in_use: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InstallPruneOutput {
    pub pruned: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub retained_in_use: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallEnsureOutput {
    pub ensured: bool,
    pub installed_now: bool,
    pub skipped: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub origin: InstallOrigin,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_manager: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upgrade_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub root_dir: String,
    pub launcher_dir: String,
    pub launcher_path: String,
    pub launcher_on_path: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LatestVersionOutput {
    pub version: String,
    pub source: String,
}

pub fn is_strict_semver(value: &str) -> bool {
    let parts: Vec<&str> = value.split('.').collect();
    if parts.len() != 3 {
        return false;
    }
    parts.iter().all(|part| {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        part == &"0" || !part.starts_with('0')
    })
}

pub fn compare_versions(a: &str, b: &str) -> Ordering {
    let parse = |v: &str| -> [u64; 3] {
        let trimmed = v.trim().strip_prefix('v').unwrap_or(v.trim());
        let mut nums = [0u64; 3];
        for (idx, part) in trimmed.split('.').take(3).enumerate() {
            nums[idx] = part.parse::<u64>().unwrap_or(0);
        }
        nums
    };
    parse(a).cmp(&parse(b))
}

pub fn resolve_launcher_dir(
    explicit_root: Option<&Path>,
    platform: ReleasePlatform,
    home_dir: &Path,
) -> PathBuf {
    if platform.is_windows() || explicit_root.is_some() {
        let (root, _) =
            service::resolve_glade_board_home(explicit_root, platform.service_platform(), home_dir);
        return root.join("bin");
    }
    if let Some(xdg_bin) = env::var_os("XDG_BIN_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(xdg_bin);
    }
    home_dir.join(".local").join("bin")
}

pub fn resolve_managed_install_paths(
    explicit_root: Option<&Path>,
    explicit_launcher_dir: Option<&Path>,
    platform: ReleasePlatform,
) -> ManagedInstallPaths {
    let home_dir = service::user_home_dir();
    let (root_dir, _) =
        service::resolve_glade_board_home(explicit_root, platform.service_platform(), &home_dir);
    let launcher_dir = explicit_launcher_dir
        .map(absolutize)
        .unwrap_or_else(|| resolve_launcher_dir(explicit_root, platform, &home_dir));
    let launcher_path = launcher_dir.join(platform.binary_filename());
    ManagedInstallPaths {
        versions_dir: root_dir.join("versions"),
        state_file: root_dir.join("current.json"),
        root_dir,
        launcher_dir,
        launcher_path,
    }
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

pub fn read_managed_install_state(state_file: &Path) -> Option<ManagedInstallState> {
    let raw = fs::read_to_string(state_file).ok()?;
    let state: ManagedInstallState = serde_json::from_str(&raw).ok()?;
    if state.version.trim().is_empty() {
        return None;
    }
    Some(state)
}

fn read_origin_metadata_file(path: &Path) -> Option<InstallOriginMetadata> {
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<InstallOriginMetadata>(&raw).ok()
}

fn infer_package_manager_from_path(path: &Path) -> Option<InstallOriginMetadata> {
    let normalized = path.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    if normalized.contains("/homebrew/cellar/")
        || normalized.contains("/linuxbrew/.linuxbrew/cellar/")
        || normalized.contains("/usr/local/cellar/")
    {
        return Some(InstallOriginMetadata {
            origin: InstallOrigin::PackageManager,
            package_manager: Some("homebrew".to_string()),
            upgrade_hint: Some("brew upgrade glade-board".to_string()),
        });
    }
    if normalized.contains("/scoop/apps/glade-board/") {
        return Some(InstallOriginMetadata {
            origin: InstallOrigin::PackageManager,
            package_manager: Some("scoop".to_string()),
            upgrade_hint: Some("scoop update glade-board".to_string()),
        });
    }
    if normalized.contains("/mise/installs/") {
        return Some(InstallOriginMetadata {
            origin: InstallOrigin::PackageManager,
            package_manager: Some("mise".to_string()),
            upgrade_hint: Some("mise upgrade glade-board".to_string()),
        });
    }
    None
}

fn default_upgrade_hint_for(pm: Option<&str>) -> String {
    match pm {
        Some("homebrew") | Some("brew") => "brew upgrade glade-board".to_string(),
        Some("scoop") => "scoop update glade-board".to_string(),
        Some("winget") => "winget upgrade glade-board".to_string(),
        Some("mise") => "mise upgrade glade-board".to_string(),
        Some(other) => format!("upgrade glade-board with {other}"),
        None => "upgrade glade-board with your package manager".to_string(),
    }
}

pub fn detect_install_origin(
    paths: &ManagedInstallPaths,
    state: Option<&ManagedInstallState>,
    override_origin: Option<InstallOrigin>,
    override_pm: Option<&str>,
    override_hint: Option<&str>,
) -> InstallOriginMetadata {
    if let Some(origin) = override_origin {
        let pm = override_pm.map(str::to_string);
        let hint = override_hint.map(str::to_string).or_else(|| {
            if origin == InstallOrigin::PackageManager {
                Some(default_upgrade_hint_for(pm.as_deref()))
            } else {
                None
            }
        });
        return InstallOriginMetadata {
            origin,
            package_manager: pm,
            upgrade_hint: hint,
        };
    }

    if let Ok(raw_env) = env::var("GLADE_BOARD_INSTALL_ORIGIN") {
        let trimmed = raw_env.trim().to_ascii_lowercase();
        if trimmed == "package-manager" || trimmed == "external" {
            let pm = env::var("GLADE_BOARD_PACKAGE_MANAGER")
                .ok()
                .filter(|v| !v.trim().is_empty());
            let hint = env::var("GLADE_BOARD_UPGRADE_HINT")
                .ok()
                .filter(|v| !v.trim().is_empty())
                .or_else(|| Some(default_upgrade_hint_for(pm.as_deref())));
            return InstallOriginMetadata {
                origin: InstallOrigin::PackageManager,
                package_manager: pm,
                upgrade_hint: hint,
            };
        }
        if trimmed == "managed" {
            return InstallOriginMetadata::default();
        }
        if trimmed == "local-dev" {
            return InstallOriginMetadata {
                origin: InstallOrigin::LocalDev,
                package_manager: None,
                upgrade_hint: Some(
                    "run `glade-board update` to return to the release channel".to_string(),
                ),
            };
        }
    }

    if let Some(s) = state
        && s.origin == InstallOrigin::PackageManager
    {
        return InstallOriginMetadata {
            origin: InstallOrigin::PackageManager,
            package_manager: s.package_manager.clone(),
            upgrade_hint: s
                .upgrade_hint
                .clone()
                .or_else(|| Some(default_upgrade_hint_for(s.package_manager.as_deref()))),
        };
    }

    if let Some(s) = state
        && s.origin == InstallOrigin::LocalDev
    {
        return InstallOriginMetadata {
            origin: InstallOrigin::LocalDev,
            package_manager: None,
            upgrade_hint: s.upgrade_hint.clone().or_else(|| {
                Some("run `glade-board update` to return to the release channel".to_string())
            }),
        };
    }

    // Check explicit `install-meta.json` inside root_dir or adjacent to current_exe.
    if let Some(meta) = read_origin_metadata_file(&paths.root_dir.join("install-meta.json")) {
        return normalize_origin_meta(meta);
    }
    if let Ok(exe) = env::current_exe() {
        let canonical = fs::canonicalize(&exe).unwrap_or(exe);
        if let Some(bin_dir) = canonical.parent() {
            if let Some(parent_root) = bin_dir.parent()
                && let Some(meta) =
                    read_origin_metadata_file(&parent_root.join("install-meta.json"))
            {
                return normalize_origin_meta(meta);
            }
            if state.is_none()
                && let Some(inferred) = infer_package_manager_from_path(&canonical)
            {
                return inferred;
            }
        }
    }

    InstallOriginMetadata::default()
}

fn normalize_origin_meta(mut meta: InstallOriginMetadata) -> InstallOriginMetadata {
    if meta.origin == InstallOrigin::PackageManager && meta.upgrade_hint.is_none() {
        meta.upgrade_hint = Some(default_upgrade_hint_for(meta.package_manager.as_deref()));
    }
    meta
}

fn list_installed_versions(versions_dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(versions_dir) else {
        return Vec::new();
    };
    let mut versions: Vec<String> = entries
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .filter_map(|e| e.file_name().into_string().ok())
        .filter(|name| is_strict_semver(name))
        .collect();
    versions.sort_by(|a, b| compare_versions(b, a));
    versions
}

fn current_path_env() -> String {
    for (k, v) in env::vars() {
        if k.eq_ignore_ascii_case("path") {
            return v;
        }
    }
    String::new()
}

fn write_file_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
    }
    let tmp = path.with_file_name(format!(
        ".{}.tmp-{}-{}",
        path.file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "file".to_string()),
        std::process::id(),
        Uuid::new_v4().simple()
    ));
    fs::write(&tmp, bytes).map_err(|e| format!("failed to write {}: {e}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("failed to rename {} -> {}: {e}", tmp.display(), path.display())
    })
}

fn parse_sha256sums(text: &str, filename: &str) -> Option<String> {
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.splitn(2, |c: char| c.is_ascii_whitespace());
        let hash = parts.next()?.trim();
        let rest = parts.next()?.trim();
        let entry_name = rest
            .strip_prefix('*')
            .unwrap_or(rest)
            .trim()
            .strip_prefix("./")
            .unwrap_or(rest.strip_prefix('*').unwrap_or(rest).trim());
        if entry_name == filename
            && hash.len() == 64
            && hash.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let mut file =
        File::open(path).map_err(|e| format!("failed to open {}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65_536];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("failed to read {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

fn http_agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(120))
        .user_agent(&format!("glade-board/{}", env!("CARGO_PKG_VERSION")))
        .build()
}

fn fetch_url_to_bytes(raw_url: &str) -> Result<Vec<u8>, String> {
    let parsed = Url::parse(raw_url).map_err(|e| format!("invalid URL {raw_url:?}: {e}"))?;
    match parsed.scheme() {
        "file" => {
            let path = parsed
                .to_file_path()
                .map_err(|_| format!("invalid file:// URL {raw_url:?}"))?;
            fs::read(&path).map_err(|e| format!("failed to read {}: {e}", path.display()))
        }
        "http" | "https" => {
            let resp = http_agent()
                .get(raw_url)
                .set("Accept", "application/octet-stream, application/json, */*")
                .call()
                .map_err(|e| format!("failed to download {raw_url}: {e}"))?;
            let mut out = Vec::new();
            resp.into_reader()
                .read_to_end(&mut out)
                .map_err(|e| format!("failed reading response body from {raw_url}: {e}"))?;
            Ok(out)
        }
        scheme => Err(format!("unsupported URL scheme {scheme:?} in {raw_url:?}")),
    }
}

fn fetch_url_to_file(raw_url: &str, dest: &Path) -> Result<(), String> {
    let parsed = Url::parse(raw_url).map_err(|e| format!("invalid URL {raw_url:?}: {e}"))?;
    match parsed.scheme() {
        "file" => {
            let src = parsed
                .to_file_path()
                .map_err(|_| format!("invalid file:// URL {raw_url:?}"))?;
            fs::copy(&src, dest)
                .map_err(|e| format!("failed to copy {} -> {}: {e}", src.display(), dest.display()))?;
            Ok(())
        }
        "http" | "https" => {
            let resp = http_agent()
                .get(raw_url)
                .call()
                .map_err(|e| format!("failed to download {raw_url}: {e}"))?;
            let mut reader = resp.into_reader();
            let mut out = File::create(dest)
                .map_err(|e| format!("failed to create {}: {e}", dest.display()))?;
            io::copy(&mut reader, &mut out)
                .map_err(|e| format!("failed downloading {raw_url} to {}: {e}", dest.display()))?;
            out.flush()
                .map_err(|e| format!("failed flushing {}: {e}", dest.display()))?;
            Ok(())
        }
        scheme => Err(format!("unsupported URL scheme {scheme:?} in {raw_url:?}")),
    }
}

fn join_release_url(base_url: &str, segments: &[&str]) -> String {
    let mut url = base_url.trim_end_matches('/').to_string();
    for seg in segments {
        url.push('/');
        url.push_str(seg.trim_start_matches('/'));
    }
    url
}

fn extract_version_from_json_or_text(raw: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(raw);
    let trimmed = text.trim();
    if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
        for key in ["version", "tag_name", "tagName"] {
            if let Some(s) = val.get(key).and_then(|v| v.as_str()) {
                let candidate = s.trim().strip_prefix('v').unwrap_or(s.trim());
                if is_strict_semver(candidate) {
                    return Some(candidate.to_string());
                }
            }
        }
    }
    let candidate = trimmed.strip_prefix('v').unwrap_or(trimmed);
    if is_strict_semver(candidate) {
        return Some(candidate.to_string());
    }
    None
}

pub fn resolve_latest_version(release_base_url: Option<&str>) -> Result<LatestVersionOutput, String> {
    let env_base = env::var("GLADE_BOARD_RELEASE_BASE_URL")
        .ok()
        .filter(|v| !v.trim().is_empty());
    let base = release_base_url
        .map(str::to_string)
        .or(env_base)
        .unwrap_or_else(|| DEFAULT_RELEASE_BASE_URL.to_string());

    if base.trim_end_matches('/') == DEFAULT_RELEASE_BASE_URL {
        let api_url = format!("https://api.github.com/repos/{DEFAULT_GITHUB_REPO}/releases/latest");
        if let Ok(bytes) = fetch_url_to_bytes(&api_url)
            && let Some(version) = extract_version_from_json_or_text(&bytes)
        {
            return Ok(LatestVersionOutput {
                version,
                source: api_url,
            });
        }
        // Fallback: follow GitHub's `/releases/latest` redirect (no API rate limit).
        let latest_web = format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/latest");
        let resp = http_agent()
            .get(&latest_web)
            .call()
            .map_err(|e| format!("failed to resolve latest GitHub release from {latest_web}: {e}"))?;
        let final_url = resp.get_url().to_string();
        if let Some(tag) = final_url.rsplit('/').next() {
            let candidate = tag.trim().strip_prefix('v').unwrap_or(tag.trim());
            if is_strict_semver(candidate) {
                return Ok(LatestVersionOutput {
                    version: candidate.to_string(),
                    source: final_url,
                });
            }
        }
        return Err(format!(
            "could not determine latest strict semver release from GitHub ({final_url})"
        ));
    }

    for candidate_name in ["latest.json", "LATEST"] {
        let candidate_url = join_release_url(&base, &[candidate_name]);
        if let Ok(bytes) = fetch_url_to_bytes(&candidate_url)
            && let Some(version) = extract_version_from_json_or_text(&bytes)
        {
            return Ok(LatestVersionOutput {
                version,
                source: candidate_url,
            });
        }
    }

    Err(format!(
        "could not resolve latest release version from {base} (expected latest.json or LATEST)"
    ))
}

fn sanitize_relative_path(path: &Path) -> Result<PathBuf, String> {
    let mut clean = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => clean.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!(
                    "refusing archive entry with unsafe path {:?}",
                    path.display()
                ));
            }
        }
    }
    if clean.as_os_str().is_empty() {
        return Err("refusing empty archive entry path".to_string());
    }
    Ok(clean)
}

fn extract_tar_gz(archive_path: &Path, dest_dir: &Path) -> Result<(), String> {
    let file = File::open(archive_path)
        .map_err(|e| format!("failed to open {}: {e}", archive_path.display()))?;
    let gz = GzDecoder::new(file);
    let mut archive = tar::Archive::new(gz);
    archive.set_preserve_permissions(true);

    let entries = archive
        .entries()
        .map_err(|e| format!("failed to read tar entries from {}: {e}", archive_path.display()))?;

    for entry in entries {
        let mut entry =
            entry.map_err(|e| format!("corrupt tar entry in {}: {e}", archive_path.display()))?;
        let entry_type = entry.header().entry_type();
        if entry_type.is_symlink() || entry_type.is_hard_link() {
            return Err("refusing archive containing symlinks or hard links".to_string());
        }
        let raw_path = entry
            .path()
            .map_err(|e| format!("invalid path in tar archive: {e}"))?
            .into_owned();
        if raw_path == Path::new(".") || raw_path == Path::new("./") {
            continue;
        }
        let rel = sanitize_relative_path(&raw_path)?;
        let out_path = dest_dir.join(&rel);
        if entry_type.is_dir() {
            fs::create_dir_all(&out_path)
                .map_err(|e| format!("failed to create {}: {e}", out_path.display()))?;
        } else if entry_type.is_file() {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
            }
            let mut out = File::create(&out_path)
                .map_err(|e| format!("failed to create {}: {e}", out_path.display()))?;
            io::copy(&mut entry, &mut out)
                .map_err(|e| format!("failed to extract {}: {e}", out_path.display()))?;
            #[cfg(unix)]
            if let Ok(mode) = entry.header().mode() {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&out_path, fs::Permissions::from_mode(mode & 0o777));
            }
        }
    }
    Ok(())
}

fn extract_zip(archive_path: &Path, dest_dir: &Path) -> Result<(), String> {
    let file = File::open(archive_path)
        .map_err(|e| format!("failed to open {}: {e}", archive_path.display()))?;
    let mut zip = zip::ZipArchive::new(file)
        .map_err(|e| format!("failed to open zip archive {}: {e}", archive_path.display()))?;

    for idx in 0..zip.len() {
        let mut entry = zip
            .by_index(idx)
            .map_err(|e| format!("corrupt zip entry #{idx}: {e}"))?;
        let raw_name = entry.name().to_string();
        if raw_name.is_empty() || raw_name == "." || raw_name == "./" {
            continue;
        }
        if entry.is_symlink() {
            return Err("refusing zip archive containing symlinks".to_string());
        }
        let rel = sanitize_relative_path(Path::new(&raw_name))?;
        let out_path = dest_dir.join(&rel);
        if entry.is_dir() || raw_name.ends_with('/') {
            fs::create_dir_all(&out_path)
                .map_err(|e| format!("failed to create {}: {e}", out_path.display()))?;
        } else {
            if let Some(parent) = out_path.parent() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("failed to create {}: {e}", parent.display()))?;
            }
            let mut out = File::create(&out_path)
                .map_err(|e| format!("failed to create {}: {e}", out_path.display()))?;
            io::copy(&mut entry, &mut out)
                .map_err(|e| format!("failed to extract {}: {e}", out_path.display()))?;
            #[cfg(unix)]
            if let Some(mode) = entry.unix_mode() {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&out_path, fs::Permissions::from_mode(mode & 0o777));
            }
        }
    }
    Ok(())
}

/// If an archive wraps everything inside a single top-level directory, unwrap it;
/// otherwise return `extracted_root` directly.
fn resolve_extracted_tree(extracted_root: &Path, platform: ReleasePlatform) -> PathBuf {
    if extracted_root
        .join("bin")
        .join(platform.binary_filename())
        .exists()
    {
        return extracted_root.to_path_buf();
    }
    let Ok(mut entries) = fs::read_dir(extracted_root) else {
        return extracted_root.to_path_buf();
    };
    let first = entries.next().and_then(|e| e.ok());
    let second = entries.next();
    if second.is_none()
        && let Some(entry) = first
        && entry.file_type().map(|t| t.is_dir()).unwrap_or(false)
        && entry
            .path()
            .join("bin")
            .join(platform.binary_filename())
            .exists()
    {
        return entry.path();
    }
    extracted_root.to_path_buf()
}

struct VerifiedInstallTree {
    binary_path: PathBuf,
    node_path: PathBuf,
    cli_path: PathBuf,
}

fn verify_regular_non_symlink(path: &Path, label: &str) -> Result<(), String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|_| format!("extracted release is missing {label} at {}", path.display()))?;
    if meta.file_type().is_symlink() {
        return Err(format!(
            "refusing symlink for {label} at {}",
            path.display()
        ));
    }
    if !meta.is_file() {
        return Err(format!(
            "expected regular file for {label} at {}",
            path.display()
        ));
    }
    Ok(())
}

fn verify_extracted_version_tree(
    tree_dir: &Path,
    expected_version: &str,
    platform: ReleasePlatform,
    run_binary_check: bool,
) -> Result<VerifiedInstallTree, String> {
    let binary_path = tree_dir.join("bin").join(platform.binary_filename());
    let node_path = tree_dir.join("runtime").join(platform.node_filename());
    let cli_path = tree_dir.join("runtime").join("cli.mjs");

    verify_regular_non_symlink(&binary_path, "glade-board binary")?;
    verify_regular_non_symlink(&node_path, "bundled node runtime")?;
    verify_regular_non_symlink(&cli_path, "bundled runtime/cli.mjs")?;

    #[cfg(unix)]
    if !platform.is_windows() {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&binary_path, fs::Permissions::from_mode(0o755));
        let _ = fs::set_permissions(&node_path, fs::Permissions::from_mode(0o755));
    }

    if run_binary_check {
        let output = Command::new(&binary_path)
            .arg("--version")
            .env("GLADE_BOARD_DISPATCHED", "1")
            .output()
            .map_err(|e| {
                format!(
                    "failed to execute staged binary {} --version: {e}",
                    binary_path.display()
                )
            })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(format!(
                "staged binary {} --version failed ({}): {stderr}",
                binary_path.display(),
                output.status
            ));
        }
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let reported = stdout
            .split_whitespace()
            .last()
            .unwrap_or("")
            .strip_prefix('v')
            .unwrap_or(stdout.split_whitespace().last().unwrap_or(""));
        if reported != expected_version {
            return Err(format!(
                "staged binary reported version {stdout:?}, expected {expected_version:?}"
            ));
        }
    }

    Ok(VerifiedInstallTree {
        binary_path,
        node_path,
        cli_path,
    })
}

pub(crate) fn replace_windows_outer_exe(
    launcher_dir: &Path,
    src_binary: &Path,
    dest_name: &str,
) -> Result<(), String> {
    let dest_path = launcher_dir.join(dest_name);
    let stem = dest_name.strip_suffix(".exe").unwrap_or(dest_name);
    let tmp = launcher_dir.join(format!(
        ".{stem}.tmp-{}-{}.exe",
        std::process::id(),
        Uuid::new_v4().simple()
    ));
    fs::copy(src_binary, &tmp).map_err(|e| {
        format!(
            "failed to copy {} -> {}: {e}",
            src_binary.display(),
            tmp.display()
        )
    })?;

    if dest_path.exists() {
        let old = launcher_dir.join(format!("{dest_name}.old.{}", Uuid::new_v4().simple()));
        match fs::rename(&dest_path, &old) {
            Ok(()) => {
                if let Err(err) = fs::rename(&tmp, &dest_path) {
                    let _ = fs::rename(&old, &dest_path);
                    let _ = fs::remove_file(&tmp);
                    return Err(format!(
                        "failed to promote {}: {err}",
                        dest_path.display()
                    ));
                }
                let _ = fs::remove_file(&old);
            }
            Err(_) => {
                // Existing outer launcher is locked; it already dispatches via current.json.
                let _ = fs::remove_file(&tmp);
            }
        }
    } else {
        fs::rename(&tmp, &dest_path).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!(
                "failed to promote {} -> {}: {e}",
                tmp.display(),
                dest_path.display()
            )
        })?;
    }
    Ok(())
}

fn install_outer_launcher(
    paths: &ManagedInstallPaths,
    target_binary: &Path,
    platform: ReleasePlatform,
) -> Result<(), String> {
    fs::create_dir_all(&paths.launcher_dir)
        .map_err(|e| format!("failed to create {}: {e}", paths.launcher_dir.display()))?;

    // Clean up legacy 0.4.0 .cmd launcher whenever installing on Windows (or if present).
    let legacy_cmd = paths.launcher_dir.join("glade-board.cmd");
    if legacy_cmd.exists() && legacy_cmd != paths.launcher_path {
        let _ = fs::remove_file(&legacy_cmd);
    }

    // Best-effort cleanup of stale Windows rename-aside `.old.*` binaries.
    if let Ok(entries) = fs::read_dir(&paths.launcher_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("glade-board.exe.old.")
                || name.starts_with("glade-boardw.exe.old.")
                || name.starts_with(".glade-board.tmp-")
                || name.starts_with(".glade-boardw.tmp-")
            {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    if platform.is_windows() {
        let dest_name = paths
            .launcher_path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| "glade-board.exe".to_string());
        replace_windows_outer_exe(&paths.launcher_dir, target_binary, &dest_name)?;
        if let Some(target_dir) = target_binary.parent() {
            let headless_src = target_dir.join("glade-boardw.exe");
            if headless_src.is_file() {
                replace_windows_outer_exe(
                    &paths.launcher_dir,
                    &headless_src,
                    "glade-boardw.exe",
                )?;
            }
        }
        return Ok(());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let tmp = paths.launcher_dir.join(format!(
            ".glade-board.tmp-{}-{}",
            std::process::id(),
            Uuid::new_v4().simple()
        ));
        symlink(target_binary, &tmp).map_err(|e| {
            format!(
                "failed to create symlink {} -> {}: {e}",
                tmp.display(),
                target_binary.display()
            )
        })?;
        fs::rename(&tmp, &paths.launcher_path).map_err(|e| {
            let _ = fs::remove_file(&tmp);
            format!(
                "failed to replace launcher {}: {e}",
                paths.launcher_path.display()
            )
        })?;
        Ok(())
    }

    #[cfg(not(unix))]
    {
        fs::copy(target_binary, &paths.launcher_path).map_err(|e| {
            format!(
                "failed to copy {} -> {}: {e}",
                target_binary.display(),
                paths.launcher_path.display()
            )
        })?;
        Ok(())
    }
}

fn ensure_windows_user_path(
    launcher_dir: &Path,
    platform: ReleasePlatform,
    update_windows_path: bool,
) -> (bool, Option<String>) {
    let dir_str = launcher_dir.to_string_lossy().to_string();
    let current = current_path_env();
    let on_process_path = service::is_dir_on_path(&dir_str, &current, platform.service_platform());
    if on_process_path || !platform.is_windows() || !update_windows_path {
        return (on_process_path, None);
    }

    #[cfg(windows)]
    {
        let script = format!(
            "$dir = '{dir}'; \
             $cur = [Environment]::GetEnvironmentVariable('Path', 'User'); \
             $parts = @(); if ($cur) {{ $parts = $cur -split ';' | Where-Object {{ $_ -ne '' }} }}; \
             $exists = $parts | Where-Object {{ $_.TrimEnd('\\').ToLowerInvariant() -eq $dir.TrimEnd('\\').ToLowerInvariant() }}; \
             if (-not $exists) {{ \
               $next = (@($dir) + $parts) -join ';'; \
               [Environment]::SetEnvironmentVariable('Path', $next, 'User'); \
               'added' \
             }} else {{ 'present' }}",
            dir = service::windows::ps_single_quote(&dir_str),
        );
        match service::windows::run_windows_powershell(&script) {
            Ok(_) => (true, None),
            Err(err) => (false, Some(err)),
        }
    }

    #[cfg(not(windows))]
    {
        (on_process_path, Some("not-windows".to_string()))
    }
}

const VERSION_LOCKS_DIR_NAME: &str = "version-locks";

fn is_valid_version_dir_name(version: &str) -> bool {
    !version.is_empty()
        && !version.starts_with('.')
        && !version.contains('/')
        && !version.contains('\\')
        && version != ".."
}

/// Store version lease lock files as a sibling `<root>/version-locks/` dir
/// (outside both `versions/<ver>/` and `versions/`) so `versions/` contains
/// only version directories and Windows `remove_dir_all` never collides with
/// the pruner's own lock handle.
fn version_locks_dir(versions_dir: &Path) -> PathBuf {
    if versions_dir.file_name().is_some_and(|n| n == "versions")
        && let Some(root) = versions_dir.parent()
    {
        return root.join(VERSION_LOCKS_DIR_NAME);
    }
    versions_dir.join(".locks")
}

fn version_lock_path(versions_dir: &Path, version: &str) -> Result<PathBuf, String> {
    if !is_valid_version_dir_name(version) {
        return Err(format!("invalid version directory name: {version:?}"));
    }
    Ok(version_locks_dir(versions_dir).join(format!("{version}.lock")))
}

/// Acquire a process-local shared OS lease on `<versions_dir>/.locks/<version>.lock`
/// protecting `<versions_dir>/<version>` from pruning while this process runs.
///
/// Storing lock files outside `<versions_dir>/<version>` avoids Windows
/// `ERROR_DIR_NOT_EMPTY` when the pruner deletes `<version>` while holding its
/// exclusive lock and closes the Unix `open()`-before-`unlink()` race.
pub(crate) fn acquire_version_lease(
    versions_dir: &Path,
    version: &str,
) -> Result<Option<FileLease>, String> {
    let version_dir = versions_dir.join(version);
    if !version_dir.is_dir() {
        return Ok(None);
    }
    let lock_path = version_lock_path(versions_dir, version)?;
    let locks_dir = version_locks_dir(versions_dir);
    fs::create_dir_all(&locks_dir)
        .map_err(|e| format!("failed to create {}: {e}", locks_dir.display()))?;
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(&lock_path)
        .map_err(|e| format!("failed to open {}: {e}", lock_path.display()))?;
    match file.try_lock_shared() {
        Ok(()) => {}
        Err(TryLockError::WouldBlock) => return Ok(None),
        Err(TryLockError::Error(err)) => {
            return Err(format!(
                "failed to acquire shared lease on {}: {err}",
                lock_path.display()
            ));
        }
    }
    // Re-check after lock acquisition in case a pruner deleted the version dir
    // before we acquired the shared lease.
    if !version_dir.is_dir() {
        let _ = file.unlock();
        return Ok(None);
    }
    Ok(Some(FileLease::acquired(file)))
}

/// If `current_exe` lives inside `<root>/versions/<ver>/bin/<exe>`, acquire a
/// shared OS lease on `<ver>` for the lifetime of this process.
pub(crate) fn acquire_current_version_lease() -> Option<FileLease> {
    let exe = env::current_exe().ok()?;
    let canonical = fs::canonicalize(&exe).unwrap_or(exe);
    let bin_dir = canonical.parent()?;
    if !bin_dir.file_name().is_some_and(|n| n == "bin") {
        return None;
    }
    let version_dir = bin_dir.parent()?;
    let version = version_dir.file_name()?.to_str()?;
    let versions_dir = version_dir.parent()?;
    if !versions_dir.file_name().is_some_and(|n| n == "versions") {
        return None;
    }
    acquire_version_lease(versions_dir, version).ok().flatten()
}

fn try_lock_version_exclusive(
    versions_dir: &Path,
    version: &str,
) -> Result<Option<FileLease>, String> {
    let lock_path = version_lock_path(versions_dir, version)?;
    let locks_dir = version_locks_dir(versions_dir);
    fs::create_dir_all(&locks_dir)
        .map_err(|e| format!("failed to create {}: {e}", locks_dir.display()))?;
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .open(&lock_path)
        .map_err(|e| format!("failed to open {}: {e}", lock_path.display()))?;
    match file.try_lock() {
        Ok(()) => Ok(Some(FileLease::acquired(file))),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(err)) => Err(format!(
            "failed to acquire exclusive lock on {}: {err}",
            lock_path.display()
        )),
    }
}

fn list_in_use_versions(versions_dir: &Path) -> Vec<String> {
    let locks_dir = version_locks_dir(versions_dir);
    let Ok(entries) = fs::read_dir(&locks_dir) else {
        return Vec::new();
    };
    let mut in_use = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(version) = name.strip_suffix(".lock") else {
            continue;
        };
        if !is_valid_version_dir_name(version) || !versions_dir.join(version).is_dir() {
            continue;
        }
        let Ok(file) = OpenOptions::new().read(true).write(true).open(entry.path()) else {
            continue;
        };
        match file.try_lock() {
            Ok(()) => {
                let _ = file.unlock();
            }
            Err(TryLockError::WouldBlock) => {
                in_use.push(version.to_string());
            }
            Err(TryLockError::Error(_)) => {}
        }
    }
    in_use.sort();
    in_use
}

fn reap_orphan_version_locks(versions_dir: &Path) {
    let locks_dir = version_locks_dir(versions_dir);
    let Ok(entries) = fs::read_dir(&locks_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(version) = name.strip_suffix(".lock") else {
            continue;
        };
        if versions_dir.join(version).exists() {
            continue;
        }
        if let Ok(file) = OpenOptions::new().read(true).write(true).open(entry.path())
            && file.try_lock().is_ok()
        {
            let _ = file.unlock();
            drop(file);
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Defense-in-depth: if `service.json` still pins `workerBin` inside
/// `<root>/versions/<ver>/...`, never prune `<ver>` out from under the
/// Scheduled Task before registration has migrated onto `<root>/bin/glade-boardw.exe`.
fn version_pinned_by_service_manifest(versions_dir: &Path) -> Option<String> {
    let root_dir = versions_dir.parent()?;
    let raw = fs::read_to_string(service::windows::manifest_path(root_dir)).ok()?;
    let manifest: service::windows::WindowsServiceManifest = serde_json::from_str(&raw).ok()?;
    let worker_norm = manifest.worker_bin.replace('\\', "/").to_ascii_lowercase();
    let versions_norm = versions_dir
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    let prefix = format!("{versions_norm}/");
    let rest = worker_norm.strip_prefix(&prefix)?;
    let ver = rest.split('/').next()?;
    if is_valid_version_dir_name(ver) {
        Some(ver.to_string())
    } else {
        None
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PruneDirOutcome {
    Pruned,
    InUse,
    Skipped,
}

fn try_prune_version_dir(versions_dir: &Path, version: &str) -> PruneDirOutcome {
    let dir = versions_dir.join(version);
    if !dir.is_dir() {
        return PruneDirOutcome::Skipped;
    }
    let lease = match try_lock_version_exclusive(versions_dir, version) {
        Ok(Some(lease)) => lease,
        Ok(None) => return PruneDirOutcome::InUse,
        Err(_) => return PruneDirOutcome::Skipped,
    };
    let outcome = match fs::remove_dir_all(&dir) {
        Ok(()) => PruneDirOutcome::Pruned,
        Err(_) => PruneDirOutcome::Skipped,
    };
    drop(lease);
    outcome
}

pub fn prune_old_versions_report(
    versions_dir: &Path,
    active_version: &str,
    keep: usize,
) -> InstallPruneOutput {
    let mut installed = list_installed_versions(versions_dir);
    let pinned = version_pinned_by_service_manifest(versions_dir);
    let mut retained = Vec::new();
    if installed.iter().any(|v| v == active_version) {
        retained.push(active_version.to_string());
    }
    if let Some(pinned_ver) = pinned.as_ref()
        && installed.iter().any(|v| v == pinned_ver)
        && !retained.iter().any(|r| r == pinned_ver)
    {
        retained.push(pinned_ver.clone());
    }
    for v in &installed {
        if retained.len() >= keep {
            break;
        }
        if !retained.iter().any(|r| r == v) {
            retained.push(v.clone());
        }
    }
    let mut pruned = Vec::new();
    let mut retained_in_use = Vec::new();
    for v in installed.drain(..) {
        if retained.iter().any(|r| r == &v) {
            continue;
        }
        match try_prune_version_dir(versions_dir, &v) {
            PruneDirOutcome::Pruned => pruned.push(v),
            PruneDirOutcome::InUse => retained_in_use.push(v),
            PruneDirOutcome::Skipped => {}
        }
    }
    // Clean up temporary `*-dev.*` local-dev directories once a newer version is active,
    // skipping any version still held by a live long-lived process or service manifest.
    if let Ok(entries) = fs::read_dir(versions_dir) {
        let mut dev_names: Vec<String> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().to_string_lossy().to_string();
                if name != active_version
                    && pinned.as_deref() != Some(name.as_str())
                    && name.contains("-dev.")
                    && entry.path().is_dir()
                {
                    Some(name)
                } else {
                    None
                }
            })
            .collect();
        dev_names.sort();
        for name in dev_names {
            match try_prune_version_dir(versions_dir, &name) {
                PruneDirOutcome::Pruned => pruned.push(name),
                PruneDirOutcome::InUse => retained_in_use.push(name),
                PruneDirOutcome::Skipped => {}
            }
        }
    }
    reap_orphan_version_locks(versions_dir);
    InstallPruneOutput {
        pruned,
        retained_in_use,
    }
}

#[cfg(test)]
fn prune_old_versions(versions_dir: &Path, active_version: &str, keep: usize) -> Vec<String> {
    prune_old_versions_report(versions_dir, active_version, keep).pruned
}

pub struct UpgradeRequest {
    pub requested_version: Option<String>,
    pub allow_downgrade: bool,
    pub root_dir: Option<PathBuf>,
    pub launcher_dir: Option<PathBuf>,
    pub release_base_url: Option<String>,
    pub platform: ReleasePlatform,
    pub override_origin: Option<InstallOrigin>,
    pub override_package_manager: Option<String>,
    pub override_upgrade_hint: Option<String>,
    pub update_windows_path: bool,
}

pub fn run_status(
    root_dir: Option<&Path>,
    launcher_dir: Option<&Path>,
    platform: ReleasePlatform,
    override_origin: Option<InstallOrigin>,
    override_pm: Option<&str>,
    override_hint: Option<&str>,
) -> InstallStatusOutput {
    let paths = resolve_managed_install_paths(root_dir, launcher_dir, platform);
    let active = read_managed_install_state(&paths.state_file);
    let origin_meta = detect_install_origin(
        &paths,
        active.as_ref(),
        override_origin,
        override_pm,
        override_hint,
    );
    let launcher_dir_str = paths.launcher_dir.to_string_lossy().to_string();
    let launcher_on_path = service::is_dir_on_path(
        &launcher_dir_str,
        &current_path_env(),
        platform.service_platform(),
    );
    InstallStatusOutput {
        root_dir: paths.root_dir.to_string_lossy().to_string(),
        launcher_dir: launcher_dir_str,
        launcher_path: paths.launcher_path.to_string_lossy().to_string(),
        launcher_exists: paths.launcher_path.exists(),
        launcher_on_path,
        origin: origin_meta.origin,
        package_manager: origin_meta.package_manager,
        upgrade_hint: origin_meta.upgrade_hint,
        active,
        installed_versions: list_installed_versions(&paths.versions_dir),
        in_use_versions: list_in_use_versions(&paths.versions_dir),
    }
}

pub fn run_upgrade(req: &UpgradeRequest) -> Result<InstallUpgradeOutput, String> {
    let paths = resolve_managed_install_paths(
        req.root_dir.as_deref(),
        req.launcher_dir.as_deref(),
        req.platform,
    );
    let existing = read_managed_install_state(&paths.state_file);
    let origin_meta = detect_install_origin(
        &paths,
        existing.as_ref(),
        req.override_origin,
        req.override_package_manager.as_deref(),
        req.override_upgrade_hint.as_deref(),
    );
    let previous_version = existing.as_ref().map(|s| s.version.clone());

    if origin_meta.origin == InstallOrigin::PackageManager {
        let pm = origin_meta
            .package_manager
            .clone()
            .unwrap_or_else(|| "package manager".to_string());
        let hint = origin_meta
            .upgrade_hint
            .clone()
            .unwrap_or_else(|| default_upgrade_hint_for(origin_meta.package_manager.as_deref()));
        let launcher_dir_str = paths.launcher_dir.to_string_lossy().to_string();
        let launcher_on_path = service::is_dir_on_path(
            &launcher_dir_str,
            &current_path_env(),
            req.platform.service_platform(),
        );
        return Ok(InstallUpgradeOutput {
            changed: false,
            skipped: true,
            code: Some("package_manager_managed".to_string()),
            origin: InstallOrigin::PackageManager,
            package_manager: origin_meta.package_manager,
            upgrade_hint: Some(hint.clone()),
            message: Some(format!(
                "Installed via {pm}; run `{hint}` to upgrade."
            )),
            version: req
                .requested_version
                .clone()
                .or_else(|| previous_version.clone())
                .unwrap_or_else(|| env!("CARGO_PKG_VERSION").to_string()),
            previous_version,
            reused_existing: false,
            root_dir: paths.root_dir.to_string_lossy().to_string(),
            launcher_dir: launcher_dir_str,
            launcher_path: paths.launcher_path.to_string_lossy().to_string(),
            launcher_on_path,
            path_change_reason: None,
            binary_path: existing.as_ref().map(|s| s.binary_path.clone()),
            node_path: existing.as_ref().map(|s| s.node_path.clone()),
            cli_path: existing.as_ref().map(|s| s.cli_path.clone()),
            pruned: Vec::new(),
            retained_in_use: Vec::new(),
        });
    }

    let target_version = match req.requested_version.as_deref() {
        Some(v) => {
            if !is_strict_semver(v) {
                return Err(format!(
                    "invalid --version {v:?}: expected strict major.minor.patch (e.g. 0.5.0)"
                ));
            }
            v.to_string()
        }
        None => resolve_latest_version(req.release_base_url.as_deref())?.version,
    };

    if let Some(prev) = previous_version.as_deref()
        && is_strict_semver(prev)
        && compare_versions(&target_version, prev) == Ordering::Less
        && !req.allow_downgrade
    {
        return Err(format!(
            "refusing to downgrade from {prev} to {target_version}; pass --allow-downgrade to force"
        ));
    }

    fs::create_dir_all(&paths.versions_dir)
        .map_err(|e| format!("failed to create {}: {e}", paths.versions_dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&paths.root_dir, fs::Permissions::from_mode(0o700));
    }

    let target_dir = paths.versions_dir.join(&target_version);
    let can_execute_native = ReleasePlatform::current()
        .map(|cur| cur == req.platform)
        .unwrap_or(false);

    let mut reused_existing = false;
    let verified = if target_dir.is_dir()
        && verify_extracted_version_tree(&target_dir, &target_version, req.platform, can_execute_native).is_ok()
    {
        reused_existing = true;
        verify_extracted_version_tree(&target_dir, &target_version, req.platform, false)?
    } else {
        let env_base = env::var("GLADE_BOARD_RELEASE_BASE_URL")
            .ok()
            .filter(|v| !v.trim().is_empty());
        let base_url = req
            .release_base_url
            .clone()
            .or(env_base)
            .unwrap_or_else(|| DEFAULT_RELEASE_BASE_URL.to_string());
        let archive_name = req.platform.archive_filename(&target_version);
        let sums_url = join_release_url(&base_url, &[&format!("v{target_version}"), "SHA256SUMS"]);
        let archive_url =
            join_release_url(&base_url, &[&format!("v{target_version}"), &archive_name]);

        let staging_dir = paths.versions_dir.join(format!(
            ".staging-{}-{}",
            target_version,
            Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&staging_dir)
            .map_err(|e| format!("failed to create staging dir {}: {e}", staging_dir.display()))?;

        let result = (|| -> Result<VerifiedInstallTree, String> {
            let sums_bytes = fetch_url_to_bytes(&sums_url)?;
            let sums_text = String::from_utf8_lossy(&sums_bytes);
            let expected_sha = parse_sha256sums(&sums_text, &archive_name).ok_or_else(|| {
                format!("SHA256SUMS at {sums_url} does not contain a checksum for {archive_name}")
            })?;

            let archive_path = staging_dir.join(&archive_name);
            fetch_url_to_file(&archive_url, &archive_path)?;

            let actual_sha = compute_file_sha256(&archive_path)?;
            if actual_sha != expected_sha {
                return Err(format!(
                    "SHA-256 mismatch for {archive_name}: expected {expected_sha}, got {actual_sha}"
                ));
            }

            let extract_dir = staging_dir.join("extracted");
            fs::create_dir_all(&extract_dir)
                .map_err(|e| format!("failed to create {}: {e}", extract_dir.display()))?;

            if req.platform.is_windows() {
                extract_zip(&archive_path, &extract_dir)?;
            } else {
                extract_tar_gz(&archive_path, &extract_dir)?;
            }

            let tree_root = resolve_extracted_tree(&extract_dir, req.platform);
            verify_extracted_version_tree(
                &tree_root,
                &target_version,
                req.platform,
                can_execute_native,
            )?;

            if target_dir.exists() {
                let Some(_replace_lock) =
                    try_lock_version_exclusive(&paths.versions_dir, &target_version)?
                else {
                    return Err(format!(
                        "refusing to replace {} because a running glade-board process still holds a lease on version {}",
                        target_dir.display(),
                        target_version
                    ));
                };
                let backup = paths.versions_dir.join(format!(
                    ".replacing-{}-{}",
                    target_version,
                    Uuid::new_v4().simple()
                ));
                fs::rename(&target_dir, &backup).map_err(|e| {
                    format!(
                        "failed to move existing {} aside: {e}",
                        target_dir.display()
                    )
                })?;
                if let Err(err) = fs::rename(&tree_root, &target_dir) {
                    let _ = fs::rename(&backup, &target_dir);
                    return Err(format!(
                        "failed to promote {} -> {}: {err}",
                        tree_root.display(),
                        target_dir.display()
                    ));
                }
                let _ = fs::remove_dir_all(&backup);
            } else {
                fs::rename(&tree_root, &target_dir).map_err(|e| {
                    format!(
                        "failed to promote {} -> {}: {e}",
                        tree_root.display(),
                        target_dir.display()
                    )
                })?;
            }

            verify_extracted_version_tree(&target_dir, &target_version, req.platform, false)
        })();

        let _ = fs::remove_dir_all(&staging_dir);
        result?
    };

    let state = ManagedInstallState {
        schema_version: MANAGED_STATE_SCHEMA_VERSION,
        version: target_version.clone(),
        origin: InstallOrigin::Managed,
        package_manager: None,
        upgrade_hint: None,
        binary_path: verified.binary_path.to_string_lossy().to_string(),
        node_path: verified.node_path.to_string_lossy().to_string(),
        cli_path: verified.cli_path.to_string_lossy().to_string(),
        installed_at: Utc::now().to_rfc3339(),
        source_sha: None,
        source_dirty: None,
    };
    let state_json = serde_json::to_string_pretty(&state)
        .map_err(|e| format!("failed to serialize current.json: {e}"))?;
    write_file_atomic(&paths.state_file, format!("{state_json}\n").as_bytes())?;

    install_outer_launcher(&paths, &verified.binary_path, req.platform)?;
    let (launcher_on_path, path_change_reason) =
        ensure_windows_user_path(&paths.launcher_dir, req.platform, req.update_windows_path);
    let prune_report =
        prune_old_versions_report(&paths.versions_dir, &target_version, MANAGED_VERSIONS_TO_KEEP);

    let changed = previous_version.as_deref() != Some(target_version.as_str());
    Ok(InstallUpgradeOutput {
        changed,
        skipped: false,
        code: None,
        origin: InstallOrigin::Managed,
        package_manager: None,
        upgrade_hint: None,
        message: None,
        version: target_version,
        previous_version,
        reused_existing,
        root_dir: paths.root_dir.to_string_lossy().to_string(),
        launcher_dir: paths.launcher_dir.to_string_lossy().to_string(),
        launcher_path: paths.launcher_path.to_string_lossy().to_string(),
        launcher_on_path,
        path_change_reason,
        binary_path: Some(state.binary_path),
        node_path: Some(state.node_path),
        cli_path: Some(state.cli_path),
        pruned: prune_report.pruned,
        retained_in_use: prune_report.retained_in_use,
    })
}

pub fn run_ensure(
    min_version: Option<&str>,
    root_dir: Option<&Path>,
    launcher_dir: Option<&Path>,
    release_base_url: Option<&str>,
    platform: ReleasePlatform,
    override_origin: Option<InstallOrigin>,
    override_pm: Option<&str>,
    override_hint: Option<&str>,
) -> Result<InstallEnsureOutput, String> {
    let status = run_status(
        root_dir,
        launcher_dir,
        platform,
        override_origin,
        override_pm,
        override_hint,
    );

    if status.origin == InstallOrigin::PackageManager {
        return Ok(InstallEnsureOutput {
            ensured: true,
            installed_now: false,
            skipped: true,
            code: Some("package_manager_managed".to_string()),
            origin: InstallOrigin::PackageManager,
            package_manager: status.package_manager,
            upgrade_hint: status.upgrade_hint,
            version: status.active.map(|s| s.version),
            root_dir: status.root_dir,
            launcher_dir: status.launcher_dir,
            launcher_path: status.launcher_path,
            launcher_on_path: status.launcher_on_path,
            warning: None,
        });
    }

    if let Some(active) = status.active {
        let meets_min = min_version
            .filter(|v| is_strict_semver(v))
            .map(|min| compare_versions(&active.version, min) != Ordering::Less)
            .unwrap_or(true);
        if meets_min && status.launcher_exists {
            return Ok(InstallEnsureOutput {
                ensured: true,
                installed_now: false,
                skipped: false,
                code: None,
                origin: InstallOrigin::Managed,
                package_manager: None,
                upgrade_hint: None,
                version: Some(active.version),
                root_dir: status.root_dir,
                launcher_dir: status.launcher_dir,
                launcher_path: status.launcher_path,
                launcher_on_path: status.launcher_on_path,
                warning: None,
            });
        }
    }

    let upgrade = run_upgrade(&UpgradeRequest {
        requested_version: min_version.filter(|v| is_strict_semver(v)).map(str::to_string),
        allow_downgrade: false,
        root_dir: root_dir.map(PathBuf::from),
        launcher_dir: launcher_dir.map(PathBuf::from),
        release_base_url: release_base_url.map(str::to_string),
        platform,
        override_origin,
        override_package_manager: override_pm.map(str::to_string),
        override_upgrade_hint: override_hint.map(str::to_string),
        update_windows_path: launcher_dir.is_none(),
    })?;

    Ok(InstallEnsureOutput {
        ensured: !upgrade.skipped,
        installed_now: upgrade.changed,
        skipped: upgrade.skipped,
        code: upgrade.code,
        origin: upgrade.origin,
        package_manager: upgrade.package_manager,
        upgrade_hint: upgrade.upgrade_hint,
        version: Some(upgrade.version),
        root_dir: upgrade.root_dir,
        launcher_dir: upgrade.launcher_dir,
        launcher_path: upgrade.launcher_path,
        launcher_on_path: upgrade.launcher_on_path,
        warning: None,
    })
}

fn take_flag_value(args: &[String], index: &mut usize, flag: &str) -> Result<String, String> {
    let val = args
        .get(*index + 1)
        .ok_or_else(|| format!("{flag} requires a value"))?;
    *index += 2;
    Ok(val.clone())
}

fn parse_origin_flag(raw: &str) -> Result<InstallOrigin, String> {
    match raw {
        "managed" => Ok(InstallOrigin::Managed),
        "package-manager" => Ok(InstallOrigin::PackageManager),
        "local-dev" => Ok(InstallOrigin::LocalDev),
        other => Err(format!(
            "unsupported --origin {other:?} (expected managed, package-manager, or local-dev)"
        )),
    }
}

fn install_usage() -> &'static str {
    "Usage:\n  glade-worker install status [--dir PATH] [--launcher-dir PATH] [--platform KEY] [--json]\n  glade-worker install upgrade [--version X.Y.Z] [--allow-downgrade] [--dir PATH] [--launcher-dir PATH] [--release-base-url URL] [--platform KEY] [--no-service] [--json]\n  glade-worker install ensure [--min-version X.Y.Z] [--dir PATH] [--launcher-dir PATH] [--release-base-url URL] [--platform KEY] [--json]\n  glade-worker install latest [--release-base-url URL] [--json]\n  glade-worker install prune [--dir PATH] [--versions-dir PATH] [--active-version VER] [--keep N] [--json]\n  glade-worker install hold-lease --version VER [--dir PATH | --versions-dir PATH]"
}

pub fn run(args: &[String]) -> Result<String, String> {
    let Some((sub, rest)) = args.split_first() else {
        return Err(install_usage().to_string());
    };
    match sub.as_str() {
        "--help" | "-h" | "help" => Ok(install_usage().to_string()),
        "status" => cli_status(rest),
        "upgrade" => cli_upgrade(rest, false),
        "ensure" => cli_ensure(rest),
        "latest" => cli_latest(rest),
        "prune" => cli_prune(rest),
        "hold-lease" => cli_hold_lease(rest),
        other => Err(format!("unknown install subcommand: {other}\n{}", install_usage())),
    }
}

pub fn run_update(args: &[String]) -> Result<String, String> {
    if args.iter().any(|a| matches!(a.as_str(), "--help" | "-h")) {
        return Ok("Usage: glade-board update [--version <x.y.z>] [--allow-downgrade] [--no-service] [--dir <home>] [--launcher-dir <dir>] [--release-base-url <url>] [--config <path>] [--json] [--verbose]".to_string());
    }
    cli_upgrade(args, true)
}

fn cli_status(args: &[String]) -> Result<String, String> {
    let mut dir: Option<PathBuf> = None;
    let mut launcher_dir: Option<PathBuf> = None;
    let mut platform: Option<ReleasePlatform> = None;
    let mut origin: Option<InstallOrigin> = None;
    let mut package_manager: Option<String> = None;
    let mut upgrade_hint: Option<String> = None;
    let mut json = false;
    let mut i = 0;

    while i < args.len() {
        match args[i].as_str() {
            "--dir" => dir = Some(PathBuf::from(take_flag_value(args, &mut i, "--dir")?)),
            "--launcher-dir" => {
                launcher_dir = Some(PathBuf::from(take_flag_value(
                    args,
                    &mut i,
                    "--launcher-dir",
                )?))
            }
            "--platform" => {
                platform = Some(ReleasePlatform::parse(&take_flag_value(
                    args,
                    &mut i,
                    "--platform",
                )?)?)
            }
            "--origin" => {
                origin = Some(parse_origin_flag(&take_flag_value(
                    args, &mut i, "--origin",
                )?)?)
            }
            "--package-manager" => {
                package_manager = Some(take_flag_value(args, &mut i, "--package-manager")?)
            }
            "--upgrade-hint" => {
                upgrade_hint = Some(take_flag_value(args, &mut i, "--upgrade-hint")?)
            }
            "--json" => {
                json = true;
                i += 1;
            }
            other => return Err(format!("unknown install status argument: {other}")),
        }
    }

    let resolved_platform = match platform {
        Some(p) => p,
        None => ReleasePlatform::current()?,
    };
    let out = run_status(
        dir.as_deref(),
        launcher_dir.as_deref(),
        resolved_platform,
        origin,
        package_manager.as_deref(),
        upgrade_hint.as_deref(),
    );
    if json {
        serde_json::to_string(&out).map_err(|e| format!("failed to serialize status: {e}"))
    } else {
        let ver = out
            .active
            .as_ref()
            .map(|a| a.version.as_str())
            .unwrap_or("none");
        let origin_label = match out.origin {
            InstallOrigin::Managed => "managed".to_string(),
            InstallOrigin::LocalDev => "local-dev".to_string(),
            InstallOrigin::PackageManager => out
                .package_manager
                .clone()
                .unwrap_or_else(|| "package-manager".to_string()),
        };
        let mut out_lines = vec![
            format!("root: {}", out.root_dir),
            format!("version: {ver} ({origin_label})"),
            format!(
                "launcher: {}{}",
                out.launcher_path,
                if out.launcher_on_path {
                    ""
                } else {
                    " (not on PATH)"
                }
            ),
        ];
        if !out.in_use_versions.is_empty() {
            out_lines.push(format!("in-use: {}", out.in_use_versions.join(", ")));
        }
        Ok(out_lines.join("\n"))
    }
}

fn cli_upgrade(args: &[String], restart_service_by_default: bool) -> Result<String, String> {
    let mut version: Option<String> = None;
    let mut allow_downgrade = false;
    let mut dir: Option<PathBuf> = None;
    let mut launcher_dir: Option<PathBuf> = None;
    let mut release_base_url: Option<String> = None;
    let mut platform: Option<ReleasePlatform> = None;
    let mut no_service = !restart_service_by_default;
    let mut config_path: Option<String> = None;
    let mut origin: Option<InstallOrigin> = None;
    let mut package_manager: Option<String> = None;
    let mut upgrade_hint: Option<String> = None;
    let mut json = false;
    let mut verbose = false;
    let mut i = 0;

    while i < args.len() {
        match args[i].as_str() {
            "--version" => version = Some(take_flag_value(args, &mut i, "--version")?),
            "--allow-downgrade" => {
                allow_downgrade = true;
                i += 1;
            }
            "--dir" => dir = Some(PathBuf::from(take_flag_value(args, &mut i, "--dir")?)),
            "--launcher-dir" => {
                launcher_dir = Some(PathBuf::from(take_flag_value(
                    args,
                    &mut i,
                    "--launcher-dir",
                )?))
            }
            "--release-base-url" => {
                release_base_url = Some(take_flag_value(args, &mut i, "--release-base-url")?)
            }
            "--platform" => {
                platform = Some(ReleasePlatform::parse(&take_flag_value(
                    args,
                    &mut i,
                    "--platform",
                )?)?)
            }
            "--no-service" => {
                no_service = true;
                i += 1;
            }
            "--config" => config_path = Some(take_flag_value(args, &mut i, "--config")?),
            "--origin" => {
                origin = Some(parse_origin_flag(&take_flag_value(
                    args, &mut i, "--origin",
                )?)?)
            }
            "--package-manager" => {
                package_manager = Some(take_flag_value(args, &mut i, "--package-manager")?)
            }
            "--upgrade-hint" => {
                upgrade_hint = Some(take_flag_value(args, &mut i, "--upgrade-hint")?)
            }
            "--json" => {
                json = true;
                i += 1;
            }
            "--verbose" => {
                verbose = true;
                i += 1;
            }
            other => return Err(format!("unknown install upgrade argument: {other}")),
        }
    }

    let resolved_platform = match platform {
        Some(p) => p,
        None => ReleasePlatform::current()?,
    };
    let out = run_upgrade(&UpgradeRequest {
        requested_version: version,
        allow_downgrade,
        root_dir: dir.clone(),
        launcher_dir: launcher_dir.clone(),
        release_base_url,
        platform: resolved_platform,
        override_origin: origin,
        override_package_manager: package_manager,
        override_upgrade_hint: upgrade_hint,
        update_windows_path: launcher_dir.is_none(),
    })?;

    let mut service_note: Option<String> = None;
    if !no_service && !out.skipped {
        let home_dir = service::user_home_dir();
        let (default_root, _) =
            service::resolve_glade_board_home(None, resolved_platform.service_platform(), &home_dir);
        if Path::new(&out.root_dir) == default_root {
            let mut svc_args = vec![
                "restart".to_string(),
                "--dir".to_string(),
                out.root_dir.clone(),
                "--launcher".to_string(),
                out.launcher_path.clone(),
                "--json".to_string(),
            ];
            if let Some(cfg) = config_path {
                svc_args.push("--config".to_string());
                svc_args.push(cfg);
            }
            if let Ok(service::ServiceRunOutcome::Output(raw)) = service::run(&svc_args)
                && let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw)
            {
                let restarted = parsed
                    .get("restarted")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                let detail = parsed
                    .get("detail")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if restarted {
                    service_note = Some(format!("[glade-board] login service restarted ({detail})"));
                } else if verbose && !detail.is_empty() {
                    service_note =
                        Some(format!("[glade-board] login service not restarted: {detail}"));
                }
            }
        } else {
            service_note = Some(format!(
                "[glade-board] login service left alone: it runs from {}, not {}",
                default_root.display(),
                out.root_dir
            ));
        }
    }

    if json {
        return serde_json::to_string(&out)
            .map_err(|e| format!("failed to serialize upgrade output: {e}"));
    }

    let mut lines = Vec::new();
    if out.skipped {
        lines.push(format!(
            "[glade-board] {}",
            out.message
                .as_deref()
                .unwrap_or("install is managed by an external package manager")
        ));
        return Ok(lines.join("\n"));
    }

    lines.push(format!("[glade-board] managed install: {}", out.root_dir));
    if out.changed {
        lines.push(format!(
            "[glade-board] installed {}{}",
            out.version,
            if out.reused_existing {
                " (already on disk)"
            } else {
                ""
            }
        ));
    } else {
        lines.push(format!("[glade-board] already on {}", out.version));
    }
    lines.push(format!("[glade-board] launcher: {}", out.launcher_path));
    if !out.launcher_on_path {
        lines.push(format!(
            "[glade-board] warning: {} is not on PATH; add it to use \"glade-board\" directly.",
            out.launcher_dir
        ));
    }
    if !out.pruned.is_empty() {
        lines.push(format!(
            "[glade-board] removed old versions: {}",
            out.pruned.join(", ")
        ));
    }
    if !out.retained_in_use.is_empty() {
        lines.push(format!(
            "[glade-board] retained in-use versions (still held by running processes): {}",
            out.retained_in_use.join(", ")
        ));
    }
    if let Some(note) = service_note {
        lines.push(note);
    } else if no_service && restart_service_by_default {
        lines.push("[glade-board] login service restart skipped (--no-service)".to_string());
    }
    Ok(lines.join("\n"))
}

fn cli_ensure(args: &[String]) -> Result<String, String> {
    let mut min_version: Option<String> = None;
    let mut dir: Option<PathBuf> = None;
    let mut launcher_dir: Option<PathBuf> = None;
    let mut release_base_url: Option<String> = None;
    let mut platform: Option<ReleasePlatform> = None;
    let mut origin: Option<InstallOrigin> = None;
    let mut package_manager: Option<String> = None;
    let mut upgrade_hint: Option<String> = None;
    let mut json = false;
    let mut i = 0;

    while i < args.len() {
        match args[i].as_str() {
            "--min-version" => min_version = Some(take_flag_value(args, &mut i, "--min-version")?),
            "--dir" => dir = Some(PathBuf::from(take_flag_value(args, &mut i, "--dir")?)),
            "--launcher-dir" => {
                launcher_dir = Some(PathBuf::from(take_flag_value(
                    args,
                    &mut i,
                    "--launcher-dir",
                )?))
            }
            "--release-base-url" => {
                release_base_url = Some(take_flag_value(args, &mut i, "--release-base-url")?)
            }
            "--platform" => {
                platform = Some(ReleasePlatform::parse(&take_flag_value(
                    args,
                    &mut i,
                    "--platform",
                )?)?)
            }
            "--origin" => {
                origin = Some(parse_origin_flag(&take_flag_value(
                    args, &mut i, "--origin",
                )?)?)
            }
            "--package-manager" => {
                package_manager = Some(take_flag_value(args, &mut i, "--package-manager")?)
            }
            "--upgrade-hint" => {
                upgrade_hint = Some(take_flag_value(args, &mut i, "--upgrade-hint")?)
            }
            "--json" => {
                json = true;
                i += 1;
            }
            other => return Err(format!("unknown install ensure argument: {other}")),
        }
    }

    let resolved_platform = match platform {
        Some(p) => p,
        None => ReleasePlatform::current()?,
    };
    let out = run_ensure(
        min_version.as_deref(),
        dir.as_deref(),
        launcher_dir.as_deref(),
        release_base_url.as_deref(),
        resolved_platform,
        origin,
        package_manager.as_deref(),
        upgrade_hint.as_deref(),
    )?;
    if json {
        serde_json::to_string(&out).map_err(|e| format!("failed to serialize ensure output: {e}"))
    } else {
        Ok(format!(
            "ensured={} version={} launcher={}",
            out.ensured,
            out.version.as_deref().unwrap_or("none"),
            out.launcher_path
        ))
    }
}

fn cli_latest(args: &[String]) -> Result<String, String> {
    let mut release_base_url: Option<String> = None;
    let mut json = false;
    let mut i = 0;

    while i < args.len() {
        match args[i].as_str() {
            "--release-base-url" => {
                release_base_url = Some(take_flag_value(args, &mut i, "--release-base-url")?)
            }
            "--json" => {
                json = true;
                i += 1;
            }
            other => return Err(format!("unknown install latest argument: {other}")),
        }
    }

    let out = resolve_latest_version(release_base_url.as_deref())?;
    if json {
        serde_json::to_string(&out).map_err(|e| format!("failed to serialize latest output: {e}"))
    } else {
        Ok(out.version)
    }
}

fn cli_prune(args: &[String]) -> Result<String, String> {
    let mut dir: Option<PathBuf> = None;
    let mut versions_dir: Option<PathBuf> = None;
    let mut active_version: Option<String> = None;
    let mut keep: usize = MANAGED_VERSIONS_TO_KEEP;
    let mut json = false;
    let mut i = 0;

    while i < args.len() {
        match args[i].as_str() {
            "--dir" => dir = Some(PathBuf::from(take_flag_value(args, &mut i, "--dir")?)),
            "--versions-dir" => {
                versions_dir = Some(PathBuf::from(take_flag_value(
                    args,
                    &mut i,
                    "--versions-dir",
                )?))
            }
            "--active-version" => {
                active_version = Some(take_flag_value(args, &mut i, "--active-version")?)
            }
            "--keep" => {
                let raw = take_flag_value(args, &mut i, "--keep")?;
                keep = raw
                    .parse::<usize>()
                    .map_err(|_| format!("invalid --keep value {raw:?}: expected non-negative integer"))?;
            }
            "--json" => {
                json = true;
                i += 1;
            }
            other => return Err(format!("unknown install prune argument: {other}")),
        }
    }

    let resolved_platform = ReleasePlatform::current()?;
    let paths = resolve_managed_install_paths(dir.as_deref(), None, resolved_platform);
    let target_versions_dir = versions_dir.unwrap_or(paths.versions_dir);
    let active = active_version
        .or_else(|| read_managed_install_state(&paths.state_file).map(|s| s.version))
        .unwrap_or_default();

    let report = prune_old_versions_report(&target_versions_dir, &active, keep);
    if json {
        serde_json::to_string(&report)
            .map_err(|e| format!("failed to serialize prune output: {e}"))
    } else {
        let mut lines = Vec::new();
        if !report.pruned.is_empty() {
            lines.push(format!("pruned: {}", report.pruned.join(", ")));
        }
        if !report.retained_in_use.is_empty() {
            lines.push(format!(
                "retained in-use: {}",
                report.retained_in_use.join(", ")
            ));
        }
        if lines.is_empty() {
            Ok("nothing to prune".to_string())
        } else {
            Ok(lines.join("\n"))
        }
    }
}

fn cli_hold_lease(args: &[String]) -> Result<String, String> {
    let mut dir: Option<PathBuf> = None;
    let mut versions_dir: Option<PathBuf> = None;
    let mut version: Option<String> = None;
    let mut i = 0;

    while i < args.len() {
        match args[i].as_str() {
            "--dir" => dir = Some(PathBuf::from(take_flag_value(args, &mut i, "--dir")?)),
            "--versions-dir" => {
                versions_dir = Some(PathBuf::from(take_flag_value(
                    args,
                    &mut i,
                    "--versions-dir",
                )?))
            }
            "--version" => version = Some(take_flag_value(args, &mut i, "--version")?),
            other => return Err(format!("unknown install hold-lease argument: {other}")),
        }
    }

    let version = version
        .filter(|v| !v.is_empty())
        .ok_or_else(|| "install hold-lease requires --version <VER>".to_string())?;
    let target_versions_dir = match versions_dir {
        Some(v) => v,
        None => {
            let platform = ReleasePlatform::current()?;
            resolve_managed_install_paths(dir.as_deref(), None, platform).versions_dir
        }
    };

    let lease = acquire_version_lease(&target_versions_dir, &version)?;
    let mut stdout = io::stdout().lock();
    let Some(_lease) = lease else {
        let _ = writeln!(stdout, "missing");
        let _ = stdout.flush();
        return Ok(String::new());
    };
    let _ = writeln!(stdout, "ok");
    let _ = stdout.flush();
    drop(stdout);

    // Block until parent closes stdin (normal exit, crash, or SIGKILL).
    let mut buf = [0u8; 64];
    let mut stdin = io::stdin().lock();
    loop {
        match stdin.read(&mut buf) {
            Ok(0) => break,
            Ok(_) => continue,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    Ok(String::new())
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::GzEncoder};
    use tempfile::tempdir;
    use zip::write::SimpleFileOptions;

    fn write_test_tar_gz_release(
        releases_root: &Path,
        version: &str,
        platform: ReleasePlatform,
        corrupt_checksum: bool,
    ) {
        let ver_dir = releases_root.join(format!("v{version}"));
        fs::create_dir_all(&ver_dir).unwrap();
        let archive_name = platform.archive_filename(version);
        let archive_path = ver_dir.join(&archive_name);

        let file = File::create(&archive_path).unwrap();
        let gz = GzEncoder::new(file, Compression::default());
        let mut builder = tar::Builder::new(gz);

        let bin_script = format!("#!/bin/sh\necho \"glade-board {version}\"\n");
        let node_script = "#!/bin/sh\necho node-stub\n";
        let cli_mjs = "console.log('cli')\n";

        for (name, bytes, mode) in [
            (
                format!("bin/{}", platform.binary_filename()),
                bin_script.as_bytes(),
                0o755u32,
            ),
            (
                format!("runtime/{}", platform.node_filename()),
                node_script.as_bytes(),
                0o755u32,
            ),
            ("runtime/cli.mjs".to_string(), cli_mjs.as_bytes(), 0o644u32),
        ] {
            let mut header = tar::Header::new_gnu();
            header.set_size(bytes.len() as u64);
            header.set_mode(mode);
            header.set_cksum();
            builder.append_data(&mut header, name, bytes).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap();

        let sha = if corrupt_checksum {
            "0".repeat(64)
        } else {
            compute_file_sha256(&archive_path).unwrap()
        };
        fs::write(ver_dir.join("SHA256SUMS"), format!("{sha}  {archive_name}\n")).unwrap();
    }

    fn write_test_zip_release_with_binary(
        releases_root: &Path,
        version: &str,
        platform: ReleasePlatform,
        binary_bytes: &[u8],
    ) {
        let ver_dir = releases_root.join(format!("v{version}"));
        fs::create_dir_all(&ver_dir).unwrap();
        let archive_name = platform.archive_filename(version);
        let archive_path = ver_dir.join(&archive_name);

        let file = File::create(&archive_path).unwrap();
        let mut zip = zip::ZipWriter::new(file);
        let opts = SimpleFileOptions::default();

        zip.start_file(format!("bin/{}", platform.binary_filename()), opts)
            .unwrap();
        zip.write_all(binary_bytes).unwrap();
        if platform.is_windows() {
            zip.start_file("bin/glade-boardw.exe", opts).unwrap();
            zip.write_all(b"fake-win-headless-exe").unwrap();
        }
        zip.start_file(format!("runtime/{}", platform.node_filename()), opts)
            .unwrap();
        zip.write_all(b"fake-node-exe").unwrap();
        zip.start_file("runtime/cli.mjs", opts).unwrap();
        zip.write_all(b"console.log('cli')\n").unwrap();
        zip.finish().unwrap();

        let sha = compute_file_sha256(&archive_path).unwrap();
        fs::write(ver_dir.join("SHA256SUMS"), format!("{sha}  {archive_name}\n")).unwrap();
    }

    #[test]
    fn strict_semver_and_version_comparison() {
        assert!(is_strict_semver("0.4.0"));
        assert!(is_strict_semver("1.23.456"));
        assert!(!is_strict_semver("v0.4.0"));
        assert!(!is_strict_semver("0.4.0-rc.1"));
        assert!(!is_strict_semver(" 0.4.0"));
        assert!(!is_strict_semver("01.2.3"));
        assert_eq!(compare_versions("0.4.0", "0.5.0"), Ordering::Less);
        assert_eq!(compare_versions("0.5.0", "0.5.0"), Ordering::Equal);
        assert_eq!(compare_versions("0.10.0", "0.5.9"), Ordering::Greater);
    }

    #[test]
    fn sha256sums_parser_matches_standard_and_binary_mode_lines() {
        let hash = "a".repeat(64);
        let sums = format!(
            "# comment\n{hash}  glade-board-v0.5.0-darwin-arm64.tar.gz\n{hash} *glade-board-v0.5.0-win32-x64.zip\n"
        );
        assert_eq!(
            parse_sha256sums(&sums, "glade-board-v0.5.0-darwin-arm64.tar.gz").as_deref(),
            Some(hash.as_str())
        );
        assert_eq!(
            parse_sha256sums(&sums, "glade-board-v0.5.0-win32-x64.zip").as_deref(),
            Some(hash.as_str())
        );
        assert_eq!(parse_sha256sums(&sums, "other.tar.gz"), None);
    }

    #[test]
    fn tar_gz_upgrade_verifies_sha256_stages_atomically_and_prunes_old_versions() {
        let tmp = tempdir().unwrap();
        let releases = tmp.path().join("releases");
        let root_dir = tmp.path().join("home");
        let launcher_dir = tmp.path().join("bin");
        let platform = if cfg!(windows) {
            ReleasePlatform::LinuxX64
        } else {
            ReleasePlatform::current().unwrap_or(ReleasePlatform::LinuxX64)
        };
        let base_url = Url::from_directory_path(&releases).unwrap().to_string();

        for ver in ["0.5.0", "0.5.1", "0.5.2", "0.5.3"] {
            write_test_tar_gz_release(&releases, ver, platform, false);
        }
        fs::write(releases.join("latest.json"), r#"{"version":"0.5.3"}"#).unwrap();

        for ver in ["0.5.0", "0.5.1", "0.5.2", "0.5.3"] {
            let out = run_upgrade(&UpgradeRequest {
                requested_version: Some(ver.to_string()),
                allow_downgrade: false,
                root_dir: Some(root_dir.clone()),
                launcher_dir: Some(launcher_dir.clone()),
                release_base_url: Some(base_url.clone()),
                platform,
                override_origin: None,
                override_package_manager: None,
                override_upgrade_hint: None,
                update_windows_path: false,
            })
            .unwrap();
            assert!(!out.skipped);
            assert!(out.changed);
            assert_eq!(out.version, ver);
        }

        let status = run_status(
            Some(&root_dir),
            Some(&launcher_dir),
            platform,
            None,
            None,
            None,
        );
        assert_eq!(status.active.as_ref().unwrap().version, "0.5.3");
        assert_eq!(status.installed_versions, vec!["0.5.3", "0.5.2", "0.5.1"]);
        assert!(status.launcher_exists);

        // Downgrade refused without --allow-downgrade.
        let err = run_upgrade(&UpgradeRequest {
            requested_version: Some("0.5.1".to_string()),
            allow_downgrade: false,
            root_dir: Some(root_dir.clone()),
            launcher_dir: Some(launcher_dir.clone()),
            release_base_url: Some(base_url.clone()),
            platform,
            override_origin: None,
            override_package_manager: None,
            override_upgrade_hint: None,
            update_windows_path: false,
        })
        .unwrap_err();
        assert!(err.contains("downgrade"));

        // Downgrade succeeds with --allow-downgrade and reuses already-installed 0.5.1.
        let rolled = run_upgrade(&UpgradeRequest {
            requested_version: Some("0.5.1".to_string()),
            allow_downgrade: true,
            root_dir: Some(root_dir.clone()),
            launcher_dir: Some(launcher_dir.clone()),
            release_base_url: Some(base_url),
            platform,
            override_origin: None,
            override_package_manager: None,
            override_upgrade_hint: None,
            update_windows_path: false,
        })
        .unwrap();
        assert!(rolled.reused_existing);
        assert_eq!(rolled.version, "0.5.1");
    }

    #[test]
    fn corrupt_sha256_fails_closed_before_extraction() {
        let tmp = tempdir().unwrap();
        let releases = tmp.path().join("releases");
        let root_dir = tmp.path().join("home");
        let launcher_dir = tmp.path().join("bin");
        let platform = ReleasePlatform::LinuxX64;
        write_test_tar_gz_release(&releases, "0.6.0", platform, true);
        let base_url = Url::from_directory_path(&releases).unwrap().to_string();

        let err = run_upgrade(&UpgradeRequest {
            requested_version: Some("0.6.0".to_string()),
            allow_downgrade: false,
            root_dir: Some(root_dir.clone()),
            launcher_dir: Some(launcher_dir),
            release_base_url: Some(base_url),
            platform,
            override_origin: None,
            override_package_manager: None,
            override_upgrade_hint: None,
            update_windows_path: false,
        })
        .unwrap_err();
        assert!(err.contains("SHA-256 mismatch"));
        assert!(!root_dir.join("versions").join("0.6.0").exists());
    }

    #[test]
    fn zip_upgrade_extracts_windows_layout_and_cleans_legacy_cmd() {
        let tmp = tempdir().unwrap();
        let releases = tmp.path().join("releases");
        let root_dir = tmp.path().join("home");
        let launcher_dir = tmp.path().join("bin");
        fs::create_dir_all(&launcher_dir).unwrap();
        fs::write(launcher_dir.join("glade-board.cmd"), "@echo off\r\n").unwrap();

        // On Windows hosts, pack the real compiled `glade-board.exe` when available so
        // `verify_staged_binary` executes a genuine PE `--version` check end-to-end.
        let built_win_exe = if cfg!(windows) {
            std::env::current_exe()
                .ok()
                .and_then(|p| p.parent()?.parent().map(|d| d.join("glade-board.exe")))
                .filter(|p| p.is_file())
        } else {
            None
        };
        let (platform, version, binary_bytes) = if let Some(exe_path) = built_win_exe {
            (
                ReleasePlatform::current().unwrap_or(ReleasePlatform::Win32X64),
                env!("CARGO_PKG_VERSION"),
                fs::read(&exe_path).unwrap(),
            )
        } else {
            let cross_win = match ReleasePlatform::current() {
                Ok(ReleasePlatform::Win32X64) => ReleasePlatform::Win32Arm64,
                _ => ReleasePlatform::Win32X64,
            };
            (cross_win, "0.5.0", b"fake-win-exe".to_vec())
        };

        write_test_zip_release_with_binary(&releases, version, platform, &binary_bytes);
        let base_url = Url::from_directory_path(&releases).unwrap().to_string();

        let out = run_upgrade(&UpgradeRequest {
            requested_version: Some(version.to_string()),
            allow_downgrade: false,
            root_dir: Some(root_dir.clone()),
            launcher_dir: Some(launcher_dir.clone()),
            release_base_url: Some(base_url),
            platform,
            override_origin: None,
            override_package_manager: None,
            override_upgrade_hint: None,
            update_windows_path: false,
        })
        .unwrap();
        assert!(out.changed);
        assert!(launcher_dir.join("glade-board.exe").exists());
        assert!(launcher_dir.join("glade-boardw.exe").exists());
        assert!(!launcher_dir.join("glade-board.cmd").exists());
    }

    #[test]
    fn package_manager_origin_refuses_mutation_and_returns_structured_skipped() {
        let tmp = tempdir().unwrap();
        let root_dir = tmp.path().join("home");
        let launcher_dir = tmp.path().join("bin");
        fs::create_dir_all(&root_dir).unwrap();
        fs::write(
            root_dir.join("install-meta.json"),
            r#"{"origin":"package-manager","packageManager":"homebrew","upgradeHint":"brew upgrade glade-board"}"#,
        )
        .unwrap();

        let out = run_upgrade(&UpgradeRequest {
            requested_version: Some("0.5.0".to_string()),
            allow_downgrade: false,
            root_dir: Some(root_dir.clone()),
            launcher_dir: Some(launcher_dir),
            release_base_url: None,
            platform: ReleasePlatform::DarwinArm64,
            override_origin: None,
            override_package_manager: None,
            override_upgrade_hint: None,
            update_windows_path: false,
        })
        .unwrap();

        assert!(out.skipped);
        assert!(!out.changed);
        assert_eq!(out.code.as_deref(), Some("package_manager_managed"));
        assert_eq!(out.origin, InstallOrigin::PackageManager);
        assert_eq!(out.package_manager.as_deref(), Some("homebrew"));
        assert_eq!(
            out.upgrade_hint.as_deref(),
            Some("brew upgrade glade-board")
        );
        assert!(!root_dir.join("versions").exists());
    }

    #[test]
    fn prune_old_versions_retains_version_pinned_by_windows_service_manifest() {
        let tmp = tempdir().unwrap();
        let root_dir = tmp.path().join("glade-board");
        let versions_dir = root_dir.join("versions");
        for v in ["0.5.1", "0.5.2", "0.5.3", "0.5.4", "0.5.5"] {
            fs::create_dir_all(versions_dir.join(v).join("bin")).unwrap();
        }
        let pinned_bin = versions_dir.join("0.5.1").join("bin").join("glade-boardw.exe");
        let manifest = service::windows::WindowsServiceManifest {
            version: 2,
            kind: "native-supervisor".to_string(),
            worker_bin: pinned_bin.to_string_lossy().to_string(),
            root_dir: root_dir.to_string_lossy().to_string(),
            launcher_path: None,
            config_path: None,
            remote: true,
            log_file: root_dir.join("supervisor.log").to_string_lossy().to_string(),
        };
        fs::write(
            service::windows::manifest_path(&root_dir),
            serde_json::to_string_pretty(&manifest).unwrap(),
        )
        .unwrap();

        let pruned = prune_old_versions(&versions_dir, "0.5.5", 3);
        assert!(versions_dir.join("0.5.1").is_dir(), "pinned version must not be pruned");
        assert!(versions_dir.join("0.5.5").is_dir(), "active version must remain");
        assert!(!pruned.contains(&"0.5.1".to_string()));
        assert!(pruned.contains(&"0.5.2".to_string()));
    }

    #[test]
    fn local_dev_origin_is_detected_and_pruned_when_returning_to_release() {
        let tmp = tempdir().unwrap();
        let root_dir = tmp.path().join("glade-board");
        let launcher_dir = tmp.path().join("bin");
        let versions_dir = root_dir.join("versions");
        fs::create_dir_all(versions_dir.join("0.5.3-dev.abc1234").join("bin")).unwrap();
        fs::create_dir_all(versions_dir.join("0.5.3").join("bin")).unwrap();

        let state = ManagedInstallState {
            schema_version: MANAGED_STATE_SCHEMA_VERSION,
            version: "0.5.3-dev.abc1234".to_string(),
            origin: InstallOrigin::LocalDev,
            package_manager: None,
            upgrade_hint: Some("run `glade-board update` to return to the release channel".to_string()),
            binary_path: versions_dir
                .join("0.5.3-dev.abc1234/bin/glade-board")
                .to_string_lossy()
                .to_string(),
            node_path: versions_dir
                .join("0.5.3-dev.abc1234/runtime/node")
                .to_string_lossy()
                .to_string(),
            cli_path: versions_dir
                .join("0.5.3-dev.abc1234/runtime/cli.mjs")
                .to_string_lossy()
                .to_string(),
            installed_at: "2026-12-23T22:00:00Z".to_string(),
            source_sha: Some("abc1234".to_string()),
            source_dirty: Some(false),
        };
        fs::write(
            root_dir.join("current.json"),
            serde_json::to_string_pretty(&state).unwrap(),
        )
        .unwrap();

        let status = run_status(
            Some(&root_dir),
            Some(&launcher_dir),
            ReleasePlatform::DarwinArm64,
            None,
            None,
            None,
        );
        assert_eq!(status.origin, InstallOrigin::LocalDev);
        assert_eq!(
            status.active.as_ref().map(|a| a.version.as_str()),
            Some("0.5.3-dev.abc1234")
        );

        let pruned = prune_old_versions(&versions_dir, "0.5.3", 3);
        assert!(pruned.contains(&"0.5.3-dev.abc1234".to_string()));
        assert!(!versions_dir.join("0.5.3-dev.abc1234").exists());
        assert!(versions_dir.join("0.5.3").is_dir());
    }

    #[test]
    fn prune_retains_version_held_by_shared_lease_and_prunes_after_release() {
        let tmp = tempdir().unwrap();
        let versions_dir = tmp.path().join("versions");
        for ver in [
            "0.5.1",
            "0.5.2",
            "0.5.3",
            "0.5.4",
            "0.5.5",
            "0.5.5-dev.old111.100",
            "0.5.5-dev.new222.200",
        ] {
            fs::create_dir_all(versions_dir.join(ver).join("bin")).unwrap();
        }

        let semver_lease = acquire_version_lease(&versions_dir, "0.5.1")
            .unwrap()
            .expect("lease on 0.5.1");
        let dev_lease = acquire_version_lease(&versions_dir, "0.5.5-dev.old111.100")
            .unwrap()
            .expect("lease on old dev version");

        // Lock files must live outside the version directories (and outside `versions/`).
        assert!(!versions_dir.join("0.5.1").join(".in-use.lock").exists());
        assert!(!versions_dir.join(".locks").exists());
        assert!(
            tmp.path()
                .join("version-locks")
                .join("0.5.1.lock")
                .is_file()
        );
        assert_eq!(
            list_in_use_versions(&versions_dir),
            vec!["0.5.1", "0.5.5-dev.old111.100"]
        );

        let first = prune_old_versions_report(&versions_dir, "0.5.5-dev.new222.200", 3);
        assert!(versions_dir.join("0.5.1").is_dir());
        assert!(versions_dir.join("0.5.5-dev.old111.100").is_dir());
        assert!(!versions_dir.join("0.5.2").exists());
        assert!(first.pruned.contains(&"0.5.2".to_string()));
        assert!(first.retained_in_use.contains(&"0.5.1".to_string()));
        assert!(
            first
                .retained_in_use
                .contains(&"0.5.5-dev.old111.100".to_string())
        );

        drop(semver_lease);
        drop(dev_lease);

        let second = prune_old_versions_report(&versions_dir, "0.5.5-dev.new222.200", 3);
        assert!(second.pruned.contains(&"0.5.1".to_string()));
        assert!(
            second
                .pruned
                .contains(&"0.5.5-dev.old111.100".to_string())
        );
        assert!(second.retained_in_use.is_empty());
        assert!(!versions_dir.join("0.5.1").exists());
        assert!(!versions_dir.join("0.5.5-dev.old111.100").exists());
        // Orphan lock files should be reaped once the directories are removed.
        assert!(
            !tmp.path()
                .join("version-locks")
                .join("0.5.1.lock")
                .exists()
        );
        assert!(
            !tmp.path()
                .join("version-locks")
                .join("0.5.5-dev.old111.100.lock")
                .exists()
        );
    }

    #[test]
    fn cli_prune_json_reports_pruned_and_retained_in_use() {
        let tmp = tempdir().unwrap();
        let root_dir = tmp.path().join("home");
        let versions_dir = root_dir.join("versions");
        fs::create_dir_all(versions_dir.join("0.7.0-dev.aaa.1")).unwrap();
        fs::create_dir_all(versions_dir.join("0.7.0-dev.bbb.2")).unwrap();
        fs::create_dir_all(versions_dir.join("0.7.0-dev.ccc.3")).unwrap();

        let _lease = acquire_version_lease(&versions_dir, "0.7.0-dev.aaa.1")
            .unwrap()
            .unwrap();

        let raw = run(&[
            "prune".to_string(),
            "--dir".to_string(),
            root_dir.to_string_lossy().to_string(),
            "--active-version".to_string(),
            "0.7.0-dev.ccc.3".to_string(),
            "--json".to_string(),
        ])
        .unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(parsed["pruned"], serde_json::json!(["0.7.0-dev.bbb.2"]));
        assert_eq!(
            parsed["retainedInUse"],
            serde_json::json!(["0.7.0-dev.aaa.1"])
        );
    }

    #[test]
    fn acquire_version_lease_handles_missing_and_invalid_version_names() {
        let tmp = tempdir().unwrap();
        let versions_dir = tmp.path().join("versions");
        fs::create_dir_all(&versions_dir).unwrap();
        assert!(
            acquire_version_lease(&versions_dir, "0.9.9")
                .unwrap()
                .is_none()
        );
        assert!(acquire_version_lease(&versions_dir, "../escape").is_ok());
        // If someone passes an invalid traversal name that resolves to an existing dir, reject it.
        assert!(version_lock_path(&versions_dir, "../escape").is_err());
        assert!(version_lock_path(&versions_dir, ".locks").is_err());
    }
}
