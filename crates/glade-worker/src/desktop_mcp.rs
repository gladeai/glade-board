//! Per-attempt desktop MCP server descriptor loading and harness config
//! projection for `claude`, `codex`, `google` (`agy`), and `ahp` runners.
//!
//! Secret environment values (notably `GLADE_DESKTOP_ATTEMPT_TOKEN`) are read
//! from a mode-`0600` per-run JSON file and are never serialized onto process
//! `argv` or into public run receipts (`intent.json`, `completion.json`).

use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::{collections::BTreeMap, fs, path::Path};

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
fn toml_basic_string(s: &str) -> String {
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

fn toml_string_array<I, S>(items: I) -> String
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
        json!({
            "toolPermission": "request-review",
            "mcpServers": self.mcp_servers_map_json(),
        })
    }

    /// JSON map for AHP `createSession` `mcpServers` parameter.
    pub fn ahp_mcp_servers_json(&self) -> Value {
        self.mcp_servers_map_json()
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
    /// never appear on `codex` command-line arguments.
    pub fn codex_config_overrides(&self) -> Vec<String> {
        let prefix = format!("mcp_servers.{}", self.server_name);
        let mut overrides = vec![
            format!("{prefix}.command={}", toml_basic_string(&self.command)),
            format!("{prefix}.args={}", toml_string_array(&self.args)),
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
        assert_eq!(overrides.len(), 3);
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

        let ahp = cfg.ahp_mcp_servers_json();
        assert_eq!(ahp["glade-desktop"]["type"], "stdio");
        assert_eq!(ahp["glade-desktop"]["args"][0], "desktop-shim");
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
