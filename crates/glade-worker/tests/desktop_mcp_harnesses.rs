//! Layer A zero-token real-harness contract tests for `glade-desktop` MCP
//! injection across Codex, Claude Code, and VS Code AHP.
//!
//! Each check invokes the real locally installed harness (zero LLM tokens,
//! zero prompts sent) so upstream CLI/schema/protocol drift fails loudly on
//! developer workstations instead of hiding behind mocks. When a harness is not
//! installed or not running (e.g. headless CI), the check reports `skipped` and
//! passes unless `GLADE_REQUIRE_REAL_HARNESSES=1` is set.

fn require_real_harnesses() -> bool {
    std::env::var("GLADE_REQUIRE_REAL_HARNESSES")
        .is_ok_and(|v| matches!(v.trim(), "1" | "true" | "yes"))
}

fn assert_verification(v: &glade_worker::desktop_mcp::HarnessVerification) {
    eprintln!("[desktop-harness-check] {} => {}: {}", v.harness, v.status, v.detail);
    assert_ne!(
        v.status, "failed",
        "real harness verification failed for {}: {}",
        v.harness, v.detail
    );
    if require_real_harnesses() {
        assert_eq!(
            v.status, "passed",
            "GLADE_REQUIRE_REAL_HARNESSES=1 requires {} to pass (got {}: {})",
            v.harness, v.status, v.detail
        );
    }
}

#[test]
fn codex_strict_config_accepts_desktop_mcp_overrides() {
    let result = glade_worker::desktop_mcp::verify_codex_desktop_mcp_config();
    assert_verification(&result);
}

#[test]
fn claude_cli_supports_desktop_mcp_isolation_flags_without_safe_mode() {
    let result = glade_worker::desktop_mcp::verify_claude_desktop_mcp_flags();
    assert_verification(&result);
}

#[tokio::test]
async fn vscode_ahp_loads_ephemeral_desktop_mcp_plugin_customization_with_zero_tokens() {
    let results = glade_worker::verify_desktop_harnesses_zero_token().await;
    let ahp = results
        .iter()
        .find(|r| r.harness == "ahp")
        .expect("expected ahp verification result");
    assert_verification(ahp);
}
