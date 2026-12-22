use serde_json::{Value, json};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
};
use tempfile::tempdir;

fn worker_bin() -> &'static str {
    env!("CARGO_BIN_EXE_glade-worker")
}

#[test]
fn service_cli_covers_mac_home_drift_and_windows_native_supervisor_and_stale_path() {
    let dir = tempdir().unwrap();

    // 1. macOS dry-run install with explicit --dir writes GLADE_BOARD_HOME into plist.
    let mac_home = dir.path().join("custom-board-home");
    let plist_path = dir.path().join("com.gladeai.glade-board.plist");
    let out = Command::new(worker_bin())
        .args([
            "service",
            "install",
            "--platform",
            "darwin",
            "--dry-run",
            "--dir",
            mac_home.to_str().unwrap(),
            "--plist-path",
            plist_path.to_str().unwrap(),
            "--launcher",
            "/usr/local/bin/glade-board",
            "--remote",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(out.status.success(), "stderr: {}", String::from_utf8_lossy(&out.stderr));
    let parsed: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(parsed["installed"], true);
    let plist = fs::read_to_string(&plist_path).unwrap();
    assert!(plist.contains("<key>GLADE_BOARD_HOME</key>"));
    assert!(plist.contains(mac_home.to_str().unwrap()));

    let status_out = Command::new(worker_bin())
        .args([
            "service",
            "status",
            "--platform",
            "darwin",
            "--plist-path",
            plist_path.to_str().unwrap(),
            "--json",
        ])
        .output()
        .unwrap();
    assert!(status_out.status.success());
    let status_json: Value = serde_json::from_slice(&status_out.stdout).unwrap();
    assert_eq!(status_json["installed"], true);

    let uninst_out = Command::new(worker_bin())
        .args([
            "service",
            "uninstall",
            "--platform",
            "darwin",
            "--dry-run",
            "--plist-path",
            plist_path.to_str().unwrap(),
            "--json",
        ])
        .output()
        .unwrap();
    assert!(uninst_out.status.success());
    assert!(!plist_path.exists());

    // 2. Windows emit-scripts install writes native service.json and warns on stale process PATH.
    let win_root = dir.path().join("win-board");
    let win_startup = dir.path().join("win-startup");
    let launcher_dir = dir.path().join("win-bin");
    let launcher = launcher_dir.join("glade-board.cmd");
    let win_out = Command::new(worker_bin())
        .args([
            "service",
            "install",
            "--platform",
            "win32",
            "--emit-scripts",
            "--dir",
            win_root.to_str().unwrap(),
            "--startup-dir",
            win_startup.to_str().unwrap(),
            "--launcher",
            launcher.to_str().unwrap(),
            "--process-path",
            r"C:\Windows\System32",
            "--user-path",
            &format!(r"C:\Tools;{}", launcher_dir.display()),
            "--remote",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(win_out.status.success(), "stderr: {}", String::from_utf8_lossy(&win_out.stderr));
    let win_json: Value = serde_json::from_slice(&win_out.stdout).unwrap();
    assert!(win_json["registerScript"].as_str().unwrap().contains("service run-supervisor"));
    assert!(!win_json["registerScript"].as_str().unwrap().contains("wscript.exe"));
    assert!(win_json["warning"].as_str().unwrap().contains("persisted user PATH"));
}

#[test]
fn sessions_cli_lists_reads_and_streams_incremental_watch_events() {
    let dir = tempdir().unwrap();
    let claude_dir = dir.path().join("claude");
    let proj_dir = claude_dir.join("projects").join("demo");
    fs::create_dir_all(&proj_dir).unwrap();

    let sess_file = proj_dir.join("cli-sess-1.jsonl");
    let now_iso = "2026-12-21T20:00:00.000Z";
    fs::write(
        &sess_file,
        format!(
            "{}\n{}\n",
            json!({
                "type": "user",
                "uuid": "u1",
                "cwd": "/srv/demo",
                "timestamp": now_iso,
                "message": { "role": "user", "content": "Check CLI engine" }
            }),
            json!({
                "type": "assistant",
                "uuid": "a1",
                "cwd": "/srv/demo",
                "timestamp": "2026-12-21T20:00:02.000Z",
                "message": {
                    "role": "assistant",
                    "model": "claude-opus-5-5",
                    "stop_reason": "end_turn",
                    "content": [{ "type": "text", "text": "Initial answer" }]
                }
            })
        ),
    )
    .unwrap();

    // 1. list --json returns the session + opaque cursor.
    let list_out = Command::new(worker_bin())
        .args([
            "sessions",
            "list",
            "--json",
            "--machine-id",
            "mac:CliTest",
            "--provider",
            "claude-code",
            "--claude-dir",
            claude_dir.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(list_out.status.success(), "stderr: {}", String::from_utf8_lossy(&list_out.stderr));
    let list_json: Value = serde_json::from_slice(&list_out.stdout).unwrap();
    assert_eq!(list_json["sessions"].as_array().unwrap().len(), 1);
    let cursor = list_json["cursor"].as_str().unwrap().to_string();

    // 2. read --json returns both turns.
    let read_out = Command::new(worker_bin())
        .args([
            "sessions",
            "read",
            "--json",
            "claude-code",
            "cli-sess-1",
            "--machine-id",
            "mac:CliTest",
            "--claude-dir",
            claude_dir.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(read_out.status.success());
    let read_json: Value = serde_json::from_slice(&read_out.stdout).unwrap();
    assert_eq!(read_json["status"], "ok");
    assert_eq!(read_json["page"]["turns"].as_array().unwrap().len(), 2);

    // 3. watch --json --since <cursor> catches up cleanly and streams a live notify append.
    let mut child = Command::new(worker_bin())
        .args([
            "sessions",
            "watch",
            "--json",
            "--machine-id",
            "mac:CliTest",
            "--provider",
            "claude-code",
            "--claude-dir",
            claude_dir.to_str().unwrap(),
            "--since",
            &cursor,
            "--debounce-ms",
            "40",
            "--rescan-ms",
            "500",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let stdout = child.stdout.take().unwrap();
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    // Initial catch-up emits cursor (no duplicate turns since nothing changed yet).
    reader.read_line(&mut line).unwrap();
    let first: Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(first["type"], "cursor");

    // Append one turn live and expect transcript_appended with ONLY that turn.
    {
        let mut f = fs::OpenOptions::new().append(true).open(&sess_file).unwrap();
        writeln!(
            f,
            "{}",
            json!({
                "type": "assistant",
                "uuid": "a2",
                "cwd": "/srv/demo",
                "timestamp": "2026-12-21T20:00:10.000Z",
                "message": {
                    "role": "assistant",
                    "model": "claude-opus-5-5",
                    "stop_reason": "end_turn",
                    "content": [{ "type": "text", "text": "Live notify delta" }]
                }
            })
        )
        .unwrap();
    }

    let mut found_delta = false;
    for _ in 0..5 {
        line.clear();
        reader.read_line(&mut line).unwrap();
        let ev: Value = serde_json::from_str(line.trim()).unwrap();
        if ev["type"] == "transcript_appended" {
            let turns = ev["turns"].as_array().unwrap();
            assert_eq!(turns.len(), 1);
            assert_eq!(turns[0]["text"], "Live notify delta");
            assert!(ev.get("truncated").is_none());
            found_delta = true;
            break;
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    assert!(found_delta, "expected transcript_appended event from live notify watch");
}
