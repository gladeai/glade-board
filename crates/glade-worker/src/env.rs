//! Unified environment scrubbing for provider billing / route overrides.
//!
//! All provider hosts (`claude`, `codex`, `google`, `doctor`) share this single
//! authority so API-key, enterprise gateway, Bedrock/Vertex/Foundry, and ADC
//! overrides cannot drift between preflight checks and execution.

use std::{
    collections::HashMap,
    env,
    ffi::OsString,
    process::Command,
};

/// Exact environment variable names (matched ASCII case-insensitively) that can
/// hijack provider billing or routing away from the operator's signed-in profile.
pub(crate) const SCRUBBED_EXACT: &[&str] = &[
    // Anthropic / Claude
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    // OpenAI / Codex
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "OPENAI_ORG_ID",
    "OPENAI_ORGANIZATION",
    "OPENAI_PROJECT",
    // Google / Gemini / Antigravity
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_GEMINI_BASE_URL",
    "AGY_ADC_AUTH",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_GENAI_USE_VERTEXAI",
];

/// Environment variable prefixes (matched ASCII case-insensitively) stripped
/// across all provider invocations.
pub(crate) const SCRUBBED_PREFIXES: &[&str] = &[
    "AGY_LLM_GATEWAY_",
    "ANTHROPIC_",
    "OPENAI_",
    "GEMINI_",
];

/// Internal launcher-dispatch hints that must never leak into delegated
/// provider child processes (unlike explicit user `GLADE_WORKER_BIN`),
/// kept separate from billing/route `SCRUBBED_EXACT` audit receipts.
const INTERNAL_LAUNCHER_VARS: &[&str] = &["GLADE_LAUNCHER_WORKER_BIN", "GLADE_BOARD_DISPATCHED"];

fn is_internal_launcher_var(key: &str) -> bool {
    INTERNAL_LAUNCHER_VARS
        .iter()
        .any(|var| key.eq_ignore_ascii_case(var))
}

/// Returns `true` if `key` matches any scrubbed exact variable or prefix.
pub(crate) fn is_scrubbed_env_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    SCRUBBED_EXACT.contains(&upper.as_str())
        || SCRUBBED_PREFIXES
            .iter()
            .any(|prefix| upper.starts_with(prefix))
}

/// Collect all currently-set OS environment variable names that must be
/// stripped. Uses `env::vars_os()` so unrelated non-UTF-8 values never panic.
pub(crate) fn collect_scrubbed_os_keys() -> Vec<OsString> {
    env::vars_os()
        .filter_map(|(k, _)| {
            let key_str = k.to_str()?;
            is_scrubbed_env_key(key_str).then_some(k)
        })
        .collect()
}

/// Remove every scrubbed variable from `cmd` (preserving non-UTF-8 unrelated
/// variables and returning the UTF-8 names of variables that were present and
/// removed for intent/audit receipts), and stamp `GLADE_ORIGIN_KIND=agent` so
/// any nested `glade-board delegate` CLI calls from a worker cannot default to
/// human-commissioned review.
pub(crate) fn scrub_command(cmd: &mut Command) -> Vec<String> {
    let keys = collect_scrubbed_os_keys();
    let mut stripped = Vec::with_capacity(keys.len());
    for key in &keys {
        cmd.env_remove(key);
        if let Some(s) = key.to_str() {
            stripped.push(s.to_owned());
        }
    }
    for key in INTERNAL_LAUNCHER_VARS {
        cmd.env_remove(key);
    }
    cmd.env("GLADE_ORIGIN_KIND", "agent");
    cmd.env("GLADE_DELEGATED_WORKER", "1");
    stripped.sort();
    stripped
}

/// Build a sanitized copy of the current process environment alongside the
/// sorted list of stripped variable names (used by runners that construct an
/// explicit `env_clear().envs(&map)` map).
pub(crate) fn sanitized_env_map() -> (HashMap<String, String>, Vec<String>) {
    sanitize_pairs(env::vars())
}

/// Pure helper for deterministic testing without mutating global process env.
pub(crate) fn sanitize_pairs<I>(pairs: I) -> (HashMap<String, String>, Vec<String>)
where
    I: IntoIterator<Item = (String, String)>,
{
    let mut kept = HashMap::new();
    let mut stripped = Vec::new();
    for (k, v) in pairs {
        if is_scrubbed_env_key(&k) {
            stripped.push(k);
        } else if !is_internal_launcher_var(&k) {
            kept.insert(k, v);
        }
    }
    kept.insert("GLADE_ORIGIN_KIND".to_string(), "agent".to_string());
    kept.insert("GLADE_DELEGATED_WORKER".to_string(), "1".to_string());
    stripped.sort();
    (kept, stripped)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrubs_all_provider_billing_and_gateway_vars_case_insensitively() {
        for key in [
            "ANTHROPIC_API_KEY",
            "anthropic_auth_token",
            "ANTHROPIC_BASE_URL",
            "ANTHROPIC_CUSTOM_HEADERS",
            "CLAUDE_CODE_USE_BEDROCK",
            "CLAUDE_CODE_USE_VERTEX",
            "CLAUDE_CODE_USE_FOUNDRY",
            "OPENAI_API_KEY",
            "openai_base_url",
            "OPENAI_PROJECT",
            "GEMINI_API_KEY",
            "gemini_model_override",
            "GOOGLE_API_KEY",
            "google_api_key",
            "GOOGLE_GEMINI_BASE_URL",
            "GOOGLE_APPLICATION_CREDENTIALS",
            "GOOGLE_CLOUD_PROJECT",
            "GOOGLE_GENAI_USE_VERTEXAI",
            "AGY_ADC_AUTH",
            "AGY_LLM_GATEWAY_URL",
            "AGY_LLM_GATEWAY_API_KEY",
            "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
            "agy_llm_gateway_models",
            "AGY_LLM_GATEWAY_TIER_PRO",
        ] {
            assert!(is_scrubbed_env_key(key), "expected scrub for {key}");
        }
    }

    #[test]
    fn preserves_unrelated_environment_variables() {
        for key in [
            "PATH",
            "HOME",
            "USER",
            "CODEX_HOME",
            "AGY_ACCOUNT",
            "AGY_LLM_GATEWAY",
            "AGENT_DELEGATION_CONFIG",
            "GLADE_WORKER_BIN",
        ] {
            assert!(!is_scrubbed_env_key(key), "unexpected scrub for {key}");
        }
    }

    #[test]
    fn sanitize_pairs_partitions_kept_and_stripped_deterministically() {
        let input = vec![
            ("PATH".to_string(), "/usr/bin".to_string()),
            ("OPENAI_API_KEY".to_string(), "sk-test".to_string()),
            ("AGY_LLM_GATEWAY_URL".to_string(), "https://gw".to_string()),
            ("ANTHROPIC_API_KEY".to_string(), "sk-ant".to_string()),
            ("CODEX_HOME".to_string(), "/tmp/codex".to_string()),
            ("GLADE_ORIGIN_KIND".to_string(), "human".to_string()),
        ];
        let (kept, stripped) = sanitize_pairs(input);
        assert_eq!(kept.get("PATH").map(String::as_str), Some("/usr/bin"));
        assert_eq!(kept.get("CODEX_HOME").map(String::as_str), Some("/tmp/codex"));
        assert_eq!(
            kept.get("GLADE_ORIGIN_KIND").map(String::as_str),
            Some("agent")
        );
        assert_eq!(
            kept.get("GLADE_DELEGATED_WORKER").map(String::as_str),
            Some("1")
        );
        assert_eq!(kept.len(), 4);
        assert_eq!(
            stripped,
            vec!["AGY_LLM_GATEWAY_URL", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]
        );
    }

    #[test]
    fn sanitize_pairs_drops_internal_launcher_vars_without_affecting_user_override_or_receipts() {
        let input = vec![
            ("PATH".to_string(), "/usr/bin".to_string()),
            (
                "GLADE_WORKER_BIN".to_string(),
                "/custom/glade-board".to_string(),
            ),
            (
                "GLADE_LAUNCHER_WORKER_BIN".to_string(),
                "/managed/versions/0.7.0/bin/glade-board".to_string(),
            ),
            ("GLADE_BOARD_DISPATCHED".to_string(), "1".to_string()),
        ];
        let (kept, stripped) = sanitize_pairs(input);
        assert_eq!(
            kept.get("GLADE_WORKER_BIN").map(String::as_str),
            Some("/custom/glade-board")
        );
        assert!(!kept.contains_key("GLADE_LAUNCHER_WORKER_BIN"));
        assert!(!kept.contains_key("GLADE_BOARD_DISPATCHED"));
        assert!(stripped.is_empty());
    }
}
