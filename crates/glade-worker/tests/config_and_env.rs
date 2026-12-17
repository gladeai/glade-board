use serde_json::Value;
use std::{fs, process::Command};
use tempfile::tempdir;

fn cli() -> Command {
    Command::new(env!("CARGO_BIN_EXE_glade-worker"))
}

#[test]
fn config_init_load_resolve_set_board_and_project_add_end_to_end() {
    let dir = tempdir().unwrap();
    let cfg = dir.path().join("targets.toml");

    // 1. config init
    let init_out = cli()
        .args(["config", "init", "--config"])
        .arg(&cfg)
        .arg("--json")
        .output()
        .unwrap();
    assert!(
        init_out.status.success(),
        "{}",
        String::from_utf8_lossy(&init_out.stderr)
    );
    let init_json: Value = serde_json::from_slice(&init_out.stdout).unwrap();
    assert_eq!(init_json["created"], true);

    // Second init without --force is a no-op
    let init_again = cli()
        .args(["config", "init", "--config"])
        .arg(&cfg)
        .arg("--json")
        .output()
        .unwrap();
    assert!(init_again.status.success());
    let init_again_json: Value = serde_json::from_slice(&init_again.stdout).unwrap();
    assert_eq!(init_again_json["created"], false);

    // 2. config set-board
    let set_board_out = cli()
        .args(["config", "set-board", "--config"])
        .arg(&cfg)
        .args(["--name", "Studio", "--team", "demo-team", "--json"])
        .output()
        .unwrap();
    assert!(
        set_board_out.status.success(),
        "{}",
        String::from_utf8_lossy(&set_board_out.stderr)
    );

    // 3. config load --json
    let load_out = cli()
        .args(["config", "load", "--config"])
        .arg(&cfg)
        .arg("--json")
        .output()
        .unwrap();
    assert!(
        load_out.status.success(),
        "{}",
        String::from_utf8_lossy(&load_out.stderr)
    );
    let loaded: Value = serde_json::from_slice(&load_out.stdout).unwrap();
    assert_eq!(loaded["board"]["name"], "Studio");
    assert_eq!(loaded["board"]["team"], "demo-team");
    assert!(loaded["targets"].as_array().unwrap().len() >= 4);

    // 4. config project-add with auto Git remote detection + publish preservation
    let repo = dir.path().join("sample-repo");
    fs::create_dir(&repo).unwrap();
    assert!(
        Command::new("git")
            .args(["init", "-q"])
            .current_dir(&repo)
            .status()
            .unwrap()
            .success()
    );
    assert!(
        Command::new("git")
            .args(["remote", "add", "origin", "https://github.com/acme/demo.git"])
            .current_dir(&repo)
            .status()
            .unwrap()
            .success()
    );

    // First write with --publish never
    let add1 = cli()
        .args(["config", "project-add", "--config"])
        .arg(&cfg)
        .arg("--cwd")
        .arg(&repo)
        .args(["--personal", "--publish", "never", "--json"])
        .output()
        .unwrap();
    assert!(
        add1.status.success(),
        "{}",
        String::from_utf8_lossy(&add1.stderr)
    );
    let add1_json: Value = serde_json::from_slice(&add1.stdout).unwrap();
    assert_eq!(add1_json["pattern"], "acme/demo");
    assert_eq!(add1_json["publish"], "never");

    // Second update without --publish preserves publish = "never" and adds colleague rules
    let add2 = cli()
        .args(["config", "project-add", "--config"])
        .arg(&cfg)
        .args([
            "--name",
            "acme/demo",
            "--allowed",
            "personal,work",
            "--prefer",
            "personal",
            "--default-colleague",
            "personal-claude",
            "--allowed-colleague",
            "personal-claude",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        add2.status.success(),
        "{}",
        String::from_utf8_lossy(&add2.stderr)
    );
    let add2_json: Value = serde_json::from_slice(&add2.stdout).unwrap();
    assert_eq!(add2_json["publish"], "never");
    assert_eq!(add2_json["defaultColleague"], "personal-claude");

    // 5. config resolve --json
    let resolved_ok = cli()
        .args(["config", "resolve", "--config"])
        .arg(&cfg)
        .args(["--project", "acme/demo", "--colleague", "reviewer", "--json"])
        .output()
        .unwrap();
    assert!(
        resolved_ok.status.success(),
        "{}",
        String::from_utf8_lossy(&resolved_ok.stderr)
    );
    let ok_json: Value = serde_json::from_slice(&resolved_ok.stdout).unwrap();
    assert_eq!(ok_json["ok"], true);
    assert_eq!(ok_json["targetName"], "personal-claude");
    assert_eq!(ok_json["resolvedViaAlias"], true);
    assert_eq!(ok_json["domain"], "personal");
    assert_eq!(ok_json["policy"]["publish"], "never");

    let resolved_unlisted = cli()
        .args(["config", "resolve", "--config"])
        .arg(&cfg)
        .args(["--project", "unknown/secret", "--colleague", "reviewer", "--json"])
        .output()
        .unwrap();
    assert!(resolved_unlisted.status.success());
    let unlisted_json: Value = serde_json::from_slice(&resolved_unlisted.stdout).unwrap();
    assert_eq!(unlisted_json["ok"], false);
    assert_eq!(unlisted_json["code"], "unlisted_project");
}

#[cfg(unix)]
#[test]
fn codex_runner_scrubs_openai_and_gateway_env_vars() {
    use std::os::unix::fs::PermissionsExt;

    let dir = tempdir().unwrap();
    let root = dir.path();
    let codex_home = root.join("codex-home");
    fs::create_dir(&codex_home).unwrap();
    fs::write(
        codex_home.join("models_cache.json"),
        r#"{"models":[{"slug":"gpt-5.3-codex","context_window":10000}]}"#,
    )
    .unwrap();
    fs::write(root.join("task.txt"), "hello\n").unwrap();

    let env_dump = root.join("env.txt");
    let fake_codex = root.join("codex");
    fs::write(
        &fake_codex,
        r#"#!/bin/sh
set -eu
env > "$ENV_DUMP"
while [ "$1" != "-o" ]; do shift; done
printf 'ok\n' > "$2"
printf '{"type":"thread.started","thread_id":"52cad445-e754-41ed-b947-2dbe768072a3"}\n'
printf '{"type":"turn.completed"}\n'
"#,
    )
    .unwrap();
    fs::set_permissions(&fake_codex, fs::Permissions::from_mode(0o755)).unwrap();

    let out = cli()
        .env("PATH", format!("{}:/usr/bin:/bin", root.display()))
        .env("ENV_DUMP", &env_dump)
        .env("OPENAI_API_KEY", "sk-must-be-scrubbed")
        .env("OPENAI_BASE_URL", "https://override.invalid")
        .env("ANTHROPIC_API_KEY", "sk-ant-must-be-scrubbed")
        .env("AGY_LLM_GATEWAY_URL", "https://gw.invalid")
        .env("GOOGLE_API_KEY", "g-must-be-scrubbed")
        .env("KEEP_ME_SENTINEL", "present")
        .args(["codex", "run", "--model", "gpt-5.3-codex", "--codex-home"])
        .arg(&codex_home)
        .arg("--task")
        .arg(root.join("task.txt"))
        .arg("--run-dir")
        .arg(root.join("run"))
        .arg("--cwd")
        .arg(root)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let dumped = fs::read_to_string(&env_dump).unwrap();
    for forbidden in [
        "OPENAI_API_KEY=",
        "OPENAI_BASE_URL=",
        "ANTHROPIC_API_KEY=",
        "AGY_LLM_GATEWAY_URL=",
        "GOOGLE_API_KEY=",
    ] {
        assert!(!dumped.contains(forbidden), "expected {forbidden} to be scrubbed:\n{dumped}");
    }
    assert!(dumped.contains("KEEP_ME_SENTINEL=present"));
}
