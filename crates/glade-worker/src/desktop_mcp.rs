//! Per-attempt desktop MCP server descriptor loading and harness config
//! projection for `claude`, `codex`, `google` (`agy`), and `ahp` runners.
//!
//! Secret environment values (notably `GLADE_DESKTOP_ATTEMPT_TOKEN`) are read
//! from a mode-`0600` per-run JSON file and are never serialized onto process
//! `argv` or into public run receipts (`intent.json`, `completion.json`).

use crate::provider_io::write_json_atomic;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::{
    collections::BTreeMap,
    fs,
    io::ErrorKind,
    path::Path,
    process::{Command, Stdio},
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessVerification {
    pub harness: String,
    pub status: String,
    pub detail: String,
}

impl HarnessVerification {
    pub fn passed(harness: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            harness: harness.into(),
            status: "passed".into(),
            detail: detail.into(),
        }
    }

    pub fn skipped(harness: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            harness: harness.into(),
            status: "skipped".into(),
            detail: detail.into(),
        }
    }

    pub fn failed(harness: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            harness: harness.into(),
            status: "failed".into(),
            detail: detail.into(),
        }
    }
}

pub fn probe_desktop_mcp_config() -> DesktopMcpServerConfig {
    let mut env = BTreeMap::new();
    env.insert(
        "GLADE_DESKTOP_ATTEMPT_TOKEN".into(),
        "glade-doctor-probe-token".into(),
    );
    env.insert(
        "GLADE_DESKTOP_SHIM_SOCKET".into(),
        "/tmp/glade-doctor-probe.sock".into(),
    );
    DesktopMcpServerConfig {
        server_name: "glade-desktop".into(),
        #[cfg(windows)]
        command: "cmd.exe".into(),
        #[cfg(not(windows))]
        command: "/usr/bin/true".into(),
        #[cfg(windows)]
        args: vec!["/C".into(), "exit".into(), "0".into()],
        #[cfg(not(windows))]
        args: vec![],
        env,
    }
}

/// Zero-token real-harness check: feed our exact `codex_config_overrides()`
/// into `codex --strict-config exec --help` so Codex's own TOML schema rejects
/// unknown or renamed MCP approval/config keys before a real delegation fails.
pub fn verify_codex_desktop_mcp_config() -> HarnessVerification {
    let cfg = probe_desktop_mcp_config();
    let mut cmd = Command::new("codex");
    cmd.args(["-a", "never"]);
    for kv in cfg.codex_config_overrides() {
        cmd.arg("-c").arg(kv);
    }
    for kv in crate::codex::codex_delegated_desktop_isolation_overrides(Path::new("")) {
        cmd.arg("-c").arg(kv);
    }
    cmd.args(["--strict-config", "exec", "--help"]);
    cmd.stdin(Stdio::null());
    match cmd.output() {
        Err(err) if err.kind() == ErrorKind::NotFound => {
            HarnessVerification::skipped("codex", "codex binary not found on PATH")
        }
        Err(err) => HarnessVerification::failed("codex", format!("failed to run codex: {err}")),
        Ok(out) if out.status.success() => HarnessVerification::passed(
            "codex",
            "codex --strict-config accepted desktop MCP overrides (including default_tools_approval_mode=\"approve\")",
        ),
        Ok(out) => {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let detail = if !stderr.is_empty() { stderr } else { stdout };
            HarnessVerification::failed(
                "codex",
                format!(
                    "codex --strict-config rejected desktop MCP overrides (exit {:?}): {detail}",
                    out.status.code()
                ),
            )
        }
    }
}

/// Zero-token real-harness check: verify our Claude Code CLI arg builder omits
/// `--safe-mode` when `desktop_mcp` is enabled and verify the installed
/// `claude --help` advertises every isolation/MCP flag we emit.
pub fn verify_claude_desktop_mcp_flags() -> HarnessVerification {
    let args = crate::claude::build_cli_args(
        "claude-opus-5-5",
        1,
        1.0,
        false,
        "00000000-0000-0000-0000-000000000000",
        true,
        Path::new("/tmp/desktop-mcp-config.json"),
        "Read,Write",
        "Read,Write,mcp__glade-desktop__*",
    );
    if args.iter().any(|a| a == "--safe-mode") {
        return HarnessVerification::failed(
            "claude",
            "build_cli_args emitted --safe-mode alongside --desktop-mcp, which disables MCP servers in Claude Code",
        );
    }
    let required_flags = [
        "--setting-sources",
        "--disable-slash-commands",
        "--strict-mcp-config",
        "--mcp-config",
        "--allowedTools",
    ];
    for flag in required_flags {
        if !args.iter().any(|a| a == flag) {
            return HarnessVerification::failed(
                "claude",
                format!("build_cli_args is missing required desktop MCP flag {flag}"),
            );
        }
    }

    let mut cmd = Command::new("claude");
    cmd.arg("--help").stdin(Stdio::null());
    match cmd.output() {
        Err(err) if err.kind() == ErrorKind::NotFound => {
            HarnessVerification::skipped("claude", "claude binary not found on PATH")
        }
        Err(err) => HarnessVerification::failed("claude", format!("failed to run claude: {err}")),
        Ok(out) if !out.status.success() => HarnessVerification::failed(
            "claude",
            format!("claude --help exited with {:?}", out.status.code()),
        ),
        Ok(out) => {
            let help = format!(
                "{}\n{}",
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            let missing: Vec<&str> = required_flags
                .into_iter()
                .filter(|flag| !help.contains(flag))
                .collect();
            if missing.is_empty() {
                HarnessVerification::passed(
                    "claude",
                    "claude --help supports all desktop MCP isolation flags and --safe-mode is omitted when desktop MCP is injected",
                )
            } else {
                HarnessVerification::failed(
                    "claude",
                    format!(
                        "installed claude CLI is missing expected desktop MCP flags: {}",
                        missing.join(", ")
                    ),
                )
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopMcpServerConfig {
    pub server_name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

fn is_valid_server_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric()
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn is_valid_env_key(key: &str) -> bool {
    let mut chars = key.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    (first.is_ascii_alphabetic() || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Encode a Rust string as a valid TOML basic string literal (`"..."`).
pub(crate) fn toml_basic_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 || c == '\x7f' => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

pub(crate) fn toml_string_array<I, S>(items: I) -> String
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let encoded: Vec<String> = items
        .into_iter()
        .map(|s| toml_basic_string(s.as_ref()))
        .collect();
    format!("[{}]", encoded.join(","))
}

impl DesktopMcpServerConfig {
    pub fn load_from_path(path: &Path) -> Result<Self, String> {
        let raw = fs::read_to_string(path)
            .map_err(|e| format!("cannot read desktop MCP config {}: {e}", path.display()))?;
        let parsed: Self = serde_json::from_str(&raw)
            .map_err(|e| format!("invalid desktop MCP config {}: {e}", path.display()))?;
        parsed.validate()?;
        Ok(parsed)
    }

    pub fn validate(&self) -> Result<(), String> {
        if !is_valid_server_name(&self.server_name) {
            return Err(format!(
                "invalid desktop MCP serverName {:?}: expected [A-Za-z0-9][A-Za-z0-9_-]*",
                self.server_name
            ));
        }
        if self.command.trim().is_empty() || self.command.contains(['\0', '\r', '\n']) {
            return Err("invalid desktop MCP command".into());
        }
        if self.args.iter().any(|arg| arg.contains('\0')) {
            return Err("desktop MCP args must not contain NUL bytes".into());
        }
        for (key, value) in &self.env {
            if !is_valid_env_key(key) {
                return Err(format!("invalid desktop MCP env key {key:?}"));
            }
            if value.contains('\0') {
                return Err(format!("desktop MCP env {key:?} contains NUL byte"));
            }
        }
        Ok(())
    }

    /// Wildcard permission entry for Claude Code `--allowedTools`.
    pub fn claude_allowed_tool_pattern(&self) -> String {
        format!("mcp__{}__*", self.server_name)
    }

    /// JSON object for Claude Code `--mcp-config <file>` (written mode `0600`).
    pub fn claude_mcp_config_json(&self) -> Value {
        json!({
            "mcpServers": self.mcp_servers_map_json(),
        })
    }

    /// JSON object for Antigravity CLI (`agy --settings <file>`, written mode `0600`).
    pub fn agy_settings_json(&self) -> Value {
        self.agy_settings_json_with_permission("request-review")
    }

    /// JSON object for Antigravity CLI (`agy --settings <file>`, written mode `0600`)
    /// with an explicit validated `toolPermission` mode.
    pub fn agy_settings_json_with_permission(&self, tool_permission: &str) -> Value {
        json!({
            "toolPermission": tool_permission,
            "mcpServers": self.mcp_servers_map_json(),
        })
    }

    /// JSON object for `.mcp.json` inside an ephemeral AHP client plugin directory.
    pub fn ahp_mcp_json(&self) -> Value {
        json!({
            "mcpServers": self.mcp_servers_map_json(),
        })
    }

    /// Materialize an ephemeral mode-`0700` AHP plugin directory (`plugin.json`
    /// + mode-`0600` `.mcp.json`) so VS Code's Agent Host loads `glade-desktop`
    /// through `activeClient.customizations` (`type: "plugin"`) rather than an
    /// ignored top-level `createSession.mcpServers` field.
    pub fn materialize_ahp_plugin(&self, plugin_dir: &Path) -> Result<(), String> {
        fs::create_dir_all(plugin_dir)
            .map_err(|e| format!("cannot create AHP plugin dir {}: {e}", plugin_dir.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(plugin_dir, fs::Permissions::from_mode(0o700)).map_err(|e| {
                format!(
                    "cannot set 0700 permissions on AHP plugin dir {}: {e}",
                    plugin_dir.display()
                )
            })?;
        }
        write_json_atomic(
            &plugin_dir.join("plugin.json"),
            &json!({
                "name": self.server_name,
                "version": "1.0.0",
            }),
        )?;
        write_json_atomic(&plugin_dir.join(".mcp.json"), &self.ahp_mcp_json())?;
        Ok(())
    }

    fn mcp_servers_map_json(&self) -> Value {
        let mut servers = Map::new();
        servers.insert(
            self.server_name.clone(),
            json!({
                "type": "stdio",
                "command": self.command,
                "args": self.args,
                "env": self.env,
            }),
        );
        Value::Object(servers)
    }

    /// `-c <key=value>` TOML override pairs for `codex exec`.
    ///
    /// Uses `env_vars = [...]` rather than inline `env = { ... }` so bearer
    /// tokens are inherited exclusively from the child process environment and
    /// never appear on `codex` command-line arguments. Sets
    /// `default_tools_approval_mode = "approve"` because `codex exec` runs
    /// with `-a never` while `glade-desktop` itself enforces local human
    /// confirmation on every `expand` and `handoff`.
    pub fn codex_config_overrides(&self) -> Vec<String> {
        let prefix = format!("mcp_servers.{}", self.server_name);
        let mut overrides = vec![
            format!("{prefix}.command={}", toml_basic_string(&self.command)),
            format!("{prefix}.args={}", toml_string_array(&self.args)),
            format!("{prefix}.default_tools_approval_mode=\"approve\""),
        ];
        if !self.env.is_empty() {
            overrides.push(format!(
                "{prefix}.env_vars={}",
                toml_string_array(self.env.keys())
            ));
        }
        overrides
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider_io::create_json_exclusive;
    use tempfile::tempdir;

    fn sample_config() -> DesktopMcpServerConfig {
        let mut env = BTreeMap::new();
        env.insert(
            "GLADE_DESKTOP_ATTEMPT_TOKEN".into(),
            "secret-attempt-token-123".into(),
        );
        env.insert(
            "GLADE_DESKTOP_SHIM_SOCKET".into(),
            r"C:\Users\dev\.glade\desktop\shim.sock".into(),
        );
        DesktopMcpServerConfig {
            server_name: "glade-desktop".into(),
            command: r"C:\Program Files\Glade\glade-board.exe".into(),
            args: vec!["desktop-shim".into(), "--attempt".into(), "att-1".into()],
            env,
        }
    }

    #[test]
    fn codex_overrides_escape_windows_paths_and_keep_secret_tokens_off_argv() {
        let cfg = sample_config();
        let overrides = cfg.codex_config_overrides();
        assert_eq!(overrides.len(), 4);
        assert_eq!(
            overrides[0],
            r#"mcp_servers.glade-desktop.command="C:\\Program Files\\Glade\\glade-board.exe""#
        );
        assert_eq!(
            overrides[1],
            r#"mcp_servers.glade-desktop.args=["desktop-shim","--attempt","att-1"]"#
        );
        assert_eq!(
            overrides[2],
            r#"mcp_servers.glade-desktop.default_tools_approval_mode="approve""#
        );
        assert_eq!(
            overrides[3],
            r#"mcp_servers.glade-desktop.env_vars=["GLADE_DESKTOP_ATTEMPT_TOKEN","GLADE_DESKTOP_SHIM_SOCKET"]"#
        );
        for kv in &overrides {
            assert!(
                !kv.contains("secret-attempt-token-123"),
                "bearer token must never appear on codex argv: {kv}"
            );
        }
    }

    #[test]
    fn claude_and_agy_and_ahp_projections_preserve_stdio_descriptor() {
        let cfg = sample_config();
        assert_eq!(cfg.claude_allowed_tool_pattern(), "mcp__glade-desktop__*");

        let claude = cfg.claude_mcp_config_json();
        assert_eq!(claude["mcpServers"]["glade-desktop"]["type"], "stdio");
        assert_eq!(
            claude["mcpServers"]["glade-desktop"]["command"],
            cfg.command
        );
        assert_eq!(
            claude["mcpServers"]["glade-desktop"]["env"]["GLADE_DESKTOP_ATTEMPT_TOKEN"],
            "secret-attempt-token-123"
        );

        let agy = cfg.agy_settings_json();
        assert_eq!(agy["toolPermission"], "request-review");
        assert_eq!(agy["mcpServers"]["glade-desktop"]["command"], cfg.command);

        let dir = tempdir().unwrap();
        let plugin_dir = dir.path().join("desktop-mcp-plugin");
        cfg.materialize_ahp_plugin(&plugin_dir).unwrap();
        let manifest: Value =
            serde_json::from_str(&fs::read_to_string(plugin_dir.join("plugin.json")).unwrap())
                .unwrap();
        assert_eq!(manifest["name"], "glade-desktop");
        let mcp_json: Value =
            serde_json::from_str(&fs::read_to_string(plugin_dir.join(".mcp.json")).unwrap())
                .unwrap();
        assert_eq!(mcp_json["mcpServers"]["glade-desktop"]["type"], "stdio");
        assert_eq!(
            mcp_json["mcpServers"]["glade-desktop"]["args"][0],
            "desktop-shim"
        );
    }

    #[test]
    fn load_from_path_validates_fields_and_rejects_bad_server_name() {
        let dir = tempdir().unwrap();
        let good = dir.path().join("desktop-mcp.json");
        create_json_exclusive(
            &good,
            &json!({
                "serverName": "glade-desktop",
                "command": "node",
                "args": ["cli.js", "desktop-shim"],
                "env": {
                    "GLADE_DESKTOP_ATTEMPT_TOKEN": "tok-1",
                    "GLADE_DESKTOP_SHIM_SOCKET": "/tmp/shim.sock"
                }
            }),
        )
        .unwrap();
        let loaded = DesktopMcpServerConfig::load_from_path(&good).unwrap();
        assert_eq!(loaded.server_name, "glade-desktop");
        assert_eq!(loaded.args, vec!["cli.js", "desktop-shim"]);

        let bad = dir.path().join("bad-mcp.json");
        create_json_exclusive(
            &bad,
            &json!({
                "serverName": "glade.desktop",
                "command": "node",
                "args": []
            }),
        )
        .unwrap();
        assert!(DesktopMcpServerConfig::load_from_path(&bad).is_err());
    }
}
