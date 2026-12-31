use crate::{
    desktop_mcp::DesktopMcpServerConfig,
    provider_io::{now_iso, write_json_atomic},
};
use serde_json::{Value, json};
use std::{
    fs::{self, OpenOptions},
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use uuid::Uuid;

pub fn run(
    args: &[String],
    bound_model: Option<&str>,
    bound_codex_home: Option<&str>,
) -> Result<i32, String> {
    if args.first().map(String::as_str) == Some("dispose") {
        return cmd_dispose(&args[1..], bound_codex_home);
    }

    let mut subcmd = None;
    let mut task_path: Option<PathBuf> = None;
    let mut run_dir: Option<PathBuf> = None;
    let mut cwd: Option<PathBuf> = None;
    let mut model: Option<String> = bound_model.map(str::to_owned);
    let mut codex_home: Option<PathBuf> = bound_codex_home.map(PathBuf::from);
    let mut resume_from = None;
    let mut reviewed_failure = false;
    let mut fresh_scratch = false;
    let mut sandbox = "workspace-write".to_string();
    let mut desktop_mcp_path: Option<PathBuf> = None;

    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if i == 0 && !arg.starts_with("--") {
            subcmd = Some(arg.as_str());
            i += 1;
            continue;
        }
        match arg.as_str() {
            "--help" | "-h" => {
                println!(
                    "Usage: glade-worker codex run --task FILE --run-dir DIR [--cwd DIR] [--model ID] [--codex-home DIR] [--sandbox MODE] [--desktop-mcp FILE] [--resume-from PREVIOUS_RUN [--fresh-scratch] [--reviewed-tool-failure]]"
                );
                return Ok(0);
            }
            "--reviewed-tool-failure" => {
                reviewed_failure = true;
                i += 1;
            }
            "--fresh-scratch" => {
                fresh_scratch = true;
                i += 1;
            }
            "--resume-from" | "--task" | "--run-dir" | "--cwd" | "--model" | "--codex-home"
            | "--sandbox" | "--desktop-mcp" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| format!("{arg} requires a value"))?;
                match arg.as_str() {
                    "--resume-from" => resume_from = Some(PathBuf::from(val)),
                    "--task" => task_path = Some(PathBuf::from(val)),
                    "--run-dir" => run_dir = Some(PathBuf::from(val)),
                    "--cwd" => cwd = Some(PathBuf::from(val)),
                    "--model" => {
                        if let Some(bound) = bound_model
                            && bound != val
                        {
                            return Err(format!(
                                "target model is bound to {bound:?}; refusing conflicting --model {val:?}"
                            ));
                        }
                        model = Some(val.clone());
                    }
                    "--codex-home" => {
                        if bound_codex_home.is_some_and(|bound| Path::new(bound) != Path::new(val))
                        {
                            return Err("refusing to override bound Codex home".into());
                        }
                        codex_home = Some(PathBuf::from(val));
                    }
                    "--sandbox" => sandbox = val.clone(),
                    "--desktop-mcp" => desktop_mcp_path = Some(PathBuf::from(val)),
                    _ => unreachable!(),
                }
                i += 2;
            }
            other => return Err(format!("unknown codex argument: {other}")),
        }
    }

    if subcmd != Some("run") {
        return Err(
            "use `glade-worker codex run --task FILE --run-dir DIR [--cwd DIR] [--model ID]`"
                .into(),
        );
    }

    let task_path = task_path.ok_or("--task is required")?;
    let run_dir = run_dir.ok_or("--run-dir is required")?;
    if (fresh_scratch || reviewed_failure) && resume_from.is_none() {
        return Err("Codex continuation options require --resume-from".into());
    }

    let prompt = fs::read_to_string(&task_path)
        .map_err(|e| format!("failed to read {}: {e}", task_path.display()))?;
    let desktop_mcp = desktop_mcp_path
        .as_deref()
        .map(DesktopMcpServerConfig::load_from_path)
        .transpose()?;

    let effective_home = codex_home
        .or_else(|| std::env::var_os("CODEX_HOME").map(PathBuf::from))
        .or_else(default_codex_home)
        .unwrap_or_else(|| PathBuf::from(".codex"));
    // Persist the caller's interpretation of relative paths before Codex changes workspace.
    let absolute = |path: PathBuf| {
        std::path::absolute(&path)
            .map_err(|error| format!("cannot resolve {}: {error}", path.display()))
    };
    let cwd = cwd.map(absolute).transpose()?;
    let effective_home = absolute(effective_home)?;

    // Fail-closed preflight check before launching codex exec
    let health =
        crate::doctor::check_codex_target_paths("codex", None, model.as_deref(), &effective_home);
    if !health.ready {
        return Err(format!(
            "codex preflight failed ({}): {}",
            health.reason.as_deref().unwrap_or("unready"),
            health.remediation.as_deref().unwrap_or("check CODEX_HOME")
        ));
    }

    if !matches!(
        sandbox.as_str(),
        "read-only" | "workspace-write" | "danger-full-access"
    ) {
        return Err(format!(
            "invalid --sandbox {sandbox:?}; expected read-only, workspace-write, or danger-full-access"
        ));
    }

    let resume_id = if let Some(prior) = &resume_from {
        let id = predecessor_thread(
            prior,
            model.as_deref(),
            &effective_home,
            cwd.as_deref(),
            &sandbox,
            fresh_scratch.then_some(run_dir.as_path()),
            reviewed_failure,
        )?;
        if let Some(parent) = run_dir.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent).map_err(|e| format!("cannot create attempt parent: {e}"))?;
        }
        fs::create_dir(&run_dir)
            .map_err(|e| format!("Codex resume requires a fresh run directory: {e}"))?;
        Some(id)
    } else {
        fs::create_dir_all(&run_dir)
            .map_err(|e| format!("failed to create {}: {e}", run_dir.display()))?;
        None
    };

    let final_path = run_dir.join("final.txt");
    let events_path = run_dir.join("events.jsonl");
    let stderr_path = run_dir.join("stderr.txt");
    let intent_path = run_dir.join("intent.json");
    write_json_atomic(
        &intent_path,
        &serde_json::json!({
            "provider": "codex",
            "model": model,
            "codexHome": effective_home,
            "cwd": cwd,
            "sandbox": sandbox,
            "desktopMcp": desktop_mcp.is_some(),
            "resumedThreadId": resume_id,
            "requestedAt": now_iso(),
        }),
    )?;

    let stdout_file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&events_path)
        .map_err(|e| format!("failed to open {}: {e}", events_path.display()))?;
    let stderr_file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&stderr_path)
        .map_err(|e| format!("failed to open {}: {e}", stderr_path.display()))?;

    let mut cmd = Command::new("codex");
    let _ = crate::env::scrub_command(&mut cmd);
    cmd.env("CODEX_HOME", &effective_home);
    // `-a never` and `-c` are top-level codex flags (preceding `exec`), and passing the
    // prompt over stdin (`-`) avoids Windows `.cmd` newline mangling and non-TTY hangs.
    cmd.args(["-a", "never"]);
    for override_kv in codex_delegated_mcp_env_overrides(
        &effective_home,
        desktop_mcp.as_ref().map(|m| m.server_name.as_str()),
    ) {
        cmd.arg("-c").arg(override_kv);
    }
    for override_kv in codex_delegated_desktop_isolation_overrides(&effective_home) {
        cmd.arg("-c").arg(override_kv);
    }
    if let Some(mcp) = &desktop_mcp {
        for override_kv in mcp.codex_config_overrides() {
            cmd.arg("-c").arg(override_kv);
        }
        for (k, v) in &mcp.env {
            cmd.env(k, v);
        }
    }
    cmd.args([
        "exec",
        "--json",
        "--skip-git-repo-check",
        "--sandbox",
        &sandbox,
        "-o",
    ]);
    cmd.arg(&final_path);
    if let Some(m) = &model {
        cmd.args(["-m", m]);
    }
    if let Some(dir) = &cwd {
        cmd.arg("-C").arg(dir);
    }
    if let Some(id) = &resume_id {
        cmd.arg("resume").arg(id);
    }
    cmd.arg("-");
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::from(stdout_file))
        .stderr(Stdio::from(stderr_file));

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to launch `codex exec`: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(prompt.as_bytes())
            .map_err(|e| format!("failed to write prompt to `codex exec` stdin: {e}"))?;
    }
    let status = child
        .wait()
        .map_err(|e| format!("failed waiting for `codex exec`: {e}"))?;
    let exit_code = status.code().unwrap_or(1);
    let has_written_reply = fs::read_to_string(&final_path)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false);

    // Inspect JSONL events to detect rejected tool calls / error turns and capture thread ID.
    let events = parse_codex_events(&events_path).unwrap_or_else(|error| Events {
        turn_failed: true,
        failures: vec![EventFailure {
            detail: error,
            kind: FailureKind::Turn,
            diagnostic: Value::Null,
        }],
        ..Events::default()
    });
    let thread_id = &events.thread_id;
    let successful_process_and_reply = exit_code == 0 && has_written_reply;
    let mut tool_errors = events.tool_errors(successful_process_and_reply);
    let recovered_tool_errors = events.recovered_tool_errors(successful_process_and_reply);
    if let Some(expected) = &resume_id {
        if thread_id.as_ref() != Some(expected) || !events.completed {
            tool_errors
                .push("resumed turn did not confirm the original Codex thread and completion");
        }
    } else if !events.completed && !events.turn_failed {
        tool_errors.push("codex turn did not emit turn.completed");
    }
    let ok = exit_code == 0 && has_written_reply && events.completed && tool_errors.is_empty();
    let completion = serde_json::json!({
        "provider": "codex",
        "model": model,
        "codexHome": effective_home,
        "cwd": cwd,
        "ok": ok,
        "resumable": ok && thread_id.is_some() && events.completed && model.is_some() && cwd.is_some(),
        "threadId": thread_id,
        "hasWrittenReply": has_written_reply,
        "toolErrors": tool_errors,
        "recoveredToolErrors": recovered_tool_errors,
        "exitCode": exit_code,
        "final": "final.txt",
        "events": "events.jsonl",
        "stderr": "stderr.txt",
        "completedAt": now_iso(),
    });
    write_json_atomic(&run_dir.join("completion.json"), &completion)?;
    if !ok {
        let reason = if !tool_errors.is_empty() {
            tool_errors.join("; ")
        } else if !has_written_reply {
            "codex did not write a final reply".to_string()
        } else if !events.completed {
            "codex turn did not emit turn.completed".to_string()
        } else {
            format!("codex exited with code {exit_code}")
        };
        if resume_id.is_some() {
            eprintln!(
                "Codex resume failed ({reason}); see completion.json for thread identity and tool errors"
            );
        } else {
            eprintln!("Codex turn failed ({reason}); see completion.json for details");
        }
    }
    Ok(if ok {
        0
    } else if exit_code != 0 {
        exit_code
    } else {
        1
    })
}

fn evidence_file(dir: &Path, name: &str) -> Result<PathBuf, String> {
    let path = dir.join(name);
    if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_file()) {
        return Err(format!(
            "missing or unsafe Codex evidence: {}",
            path.display()
        ));
    }
    Ok(path)
}

fn receipt(dir: &Path, name: &str) -> Result<Value, String> {
    let file = fs::File::open(evidence_file(dir, name)?).map_err(|e| e.to_string())?;
    serde_json::from_reader(file).map_err(|e| format!("invalid {name}: {e}"))
}

fn predecessor_thread(
    prior: &Path,
    model: Option<&str>,
    home: &Path,
    cwd: Option<&Path>,
    sandbox: &str,
    scratch_run: Option<&Path>,
    reviewed_failure: bool,
) -> Result<String, String> {
    let cwd = cwd
        .filter(|p| p.is_absolute() && p.is_dir())
        .ok_or("Codex resume requires an explicit absolute workspace")?;
    let model = model
        .filter(|m| !m.trim().is_empty())
        .ok_or("Codex resume requires a pinned model")?;
    if !home.is_absolute() || !home.is_dir() {
        return Err("Codex resume requires an absolute Codex home".into());
    }
    if !fs::symlink_metadata(prior).is_ok_and(|m| m.is_dir()) {
        return Err("missing or unsafe Codex predecessor directory".into());
    }
    let intent = receipt(prior, "intent.json")?;
    let completion = receipt(prior, "completion.json")?;
    let expected_cwd = if let Some(run) = scratch_run {
        let scratch = |dir: &Path| -> Result<PathBuf, String> {
            let parent = dir.parent().ok_or("missing scratch attempt parent")?;
            let expected = fs::canonicalize(parent)
                .map_err(|e| e.to_string())?
                .join("scratch");
            if !fs::symlink_metadata(&expected).is_ok_and(|m| m.is_dir()) {
                return Err("missing or unsafe attempt scratch workspace".into());
            }
            Ok(expected)
        };
        if fs::canonicalize(cwd).map_err(|e| e.to_string())? != scratch(run)? {
            return Err("Codex scratch workspace is outside new attempt".into());
        }
        scratch(prior)?
    } else {
        cwd.to_owned()
    };

    let expected_cwd = fs::canonicalize(&expected_cwd)
        .map_err(|e| format!("cannot resolve expected workspace: {e}"))?;
    for record in [&intent, &completion] {
        if record["provider"] != "codex"
            || record["model"] != model
            || record["codexHome"] != json!(home)
        {
            return Err("predecessor provider, model or Codex home mismatch".into());
        }
        let recorded = record["cwd"]
            .as_str()
            .map(Path::new)
            .filter(|p| p.is_absolute())
            .ok_or("missing predecessor workspace")?;
        if fs::canonicalize(recorded)
            .map_err(|e| format!("cannot resolve predecessor workspace: {e}"))?
            != expected_cwd
        {
            return Err("predecessor workspace mismatch".into());
        }
    }
    let reply =
        fs::read_to_string(evidence_file(prior, "final.txt")?).map_err(|e| e.to_string())?;
    if intent["sandbox"] != sandbox
        || completion["ok"] != !reviewed_failure
        || completion["exitCode"] != 0
        || completion["hasWrittenReply"] != true
        || completion["events"] != "events.jsonl"
        || completion["final"] != "final.txt"
        || reply.trim().is_empty()
    {
        return Err("unsuccessful or incompatible Codex predecessor receipts".into());
    }
    // v0.4.3 always wrote resumable=false. Independently verify its native evidence.
    let events = parse_codex_events(&evidence_file(prior, "events.jsonl")?)?;
    let id = events
        .thread_id
        .as_deref()
        .ok_or("missing predecessor thread.started UUID")?;
    let current_errors = events.tool_errors(true);
    let legacy_declined_errors = events.legacy_declined_tool_errors();
    let all_item_errors = events.tool_errors(false);
    let recorded_recovered = completion.get("recoveredToolErrors");
    // Receipts written before recovered failed/declined tool errors were
    // forgiven listed failed or declined items in `toolErrors`. Board may
    // explicitly review those legacy receipts too; require the entire list in
    // order against the event evidence.
    let matches_receipt = |errors: &[&str]| completion["toolErrors"] == json!(errors);
    let is_legacy_declined_receipt = reviewed_failure
        && !legacy_declined_errors.is_empty()
        && matches_receipt(&legacy_declined_errors)
        && recorded_recovered
            .is_some_and(|recorded| *recorded == json!(events.legacy_failed_recovered_errors()));
    let receipt_agrees = if reviewed_failure {
        (!current_errors.is_empty() && matches_receipt(&current_errors))
            || is_legacy_declined_receipt
            || (recorded_recovered.is_none()
                && !all_item_errors.is_empty()
                && matches_receipt(&all_item_errors))
    } else {
        current_errors.is_empty() && matches_receipt(&current_errors)
    };
    let recovered_agrees = is_legacy_declined_receipt
        || recorded_recovered
            .is_none_or(|recorded| *recorded == json!(events.recovered_tool_errors(true)));
    if completion["threadId"] != id
        || !events.completed
        || events.turn_failed
        || !receipt_agrees
        || !recovered_agrees
        || (!intent["resumedThreadId"].is_null() && intent["resumedThreadId"] != id)
    {
        return Err("predecessor completion and event evidence disagree".into());
    }
    verify_rollout(home, id, reply.trim())?;
    Ok(id.to_owned())
}

// Match Codex's active sessions/YYYY/MM/DD/rollout-...-UUID.jsonl layout.
fn verify_rollout(home: &Path, id: &str, reply: &str) -> Result<(), String> {
    let root = home.join("sessions");
    if !fs::symlink_metadata(&root).is_ok_and(|m| m.is_dir()) {
        return Err("missing or unsafe Codex sessions directory".into());
    }
    let mut dirs = vec![root];
    for width in [4, 2, 2] {
        let mut next = Vec::new();
        for dir in dirs {
            for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
                let entry = entry.map_err(|e| e.to_string())?;
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if name.len() == width
                    && name.bytes().all(|b| b.is_ascii_digit())
                    && entry.file_type().map_err(|e| e.to_string())?.is_dir()
                {
                    next.push(entry.path());
                }
            }
        }
        dirs = next;
    }
    let suffix = format!("-{id}.jsonl");
    let mut found = false;
    for day in dirs {
        for entry in fs::read_dir(day).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.starts_with("rollout-") || !name.ends_with(&suffix) {
                continue;
            }
            if found || !entry.file_type().map_err(|e| e.to_string())?.is_file() {
                return Err("ambiguous or unsafe Codex rollout".into());
            }
            let file = fs::File::open(entry.path()).map_err(|e| e.to_string())?;
            verify_rollout_history(BufReader::new(file), id, reply)?;
            found = true;
        }
    }
    if !found {
        return Err("missing persisted Codex rollout".into());
    }
    Ok(())
}

fn verify_rollout_history(reader: impl BufRead, id: &str, reply: &str) -> Result<(), String> {
    let mut numbered = false;
    let mut turn_id = None;
    let mut saw_input = false;
    let mut saw_answer = false;
    let mut completed = false;
    for (index, line) in reader.lines().enumerate() {
        let line = line.map_err(|e| e.to_string())?;
        let record: Value =
            serde_json::from_str(&line).map_err(|e| format!("invalid Codex rollout: {e}"))?;
        let payload = &record["payload"];
        if !record["timestamp"].is_string() || !record["type"].is_string() || !payload.is_object() {
            return Err("invalid Codex rollout record".into());
        }
        // Recent Mac rollouts number every persisted record, including tool history.
        if index == 0 {
            numbered = record.get("ordinal").is_some();
        }
        if numbered && record["ordinal"].as_u64() != Some(index as u64) {
            return Err("missing or out-of-order Codex rollout record".into());
        }
        if index == 0 {
            if record["type"] != "session_meta" || payload["id"] != id {
                return Err("Codex rollout identity mismatch".into());
            }
            continue;
        }
        match (record["type"].as_str(), payload["type"].as_str()) {
            (Some("event_msg"), Some("turn_started" | "task_started")) => {
                turn_id = payload["turn_id"].as_str().map(str::to_owned);
                saw_input = false;
                saw_answer = false;
                completed = false;
            }
            (Some("compacted"), _)
            | (Some("event_msg"), Some("thread_rolled_back" | "turn_aborted")) => {
                // The preceding messages may no longer be in the replayed history.
                saw_input = false;
                saw_answer = false;
                completed = false;
            }
            (Some("response_item"), Some("message")) => {
                // Only response items supply replayable messages. Display events alone cannot.
                match payload["role"].as_str() {
                    Some("user") => {
                        saw_input = message_text(payload, "input_text")
                            .is_some_and(|s| !s.trim().is_empty());
                        saw_answer = false;
                        completed = false;
                    }
                    Some("assistant") => {
                        saw_answer = saw_input
                            && (payload["phase"].is_null() || payload["phase"] == "final_answer")
                            && message_text(payload, "output_text")
                                .is_some_and(|s| s.trim() == reply);
                        completed = false;
                    }
                    _ => {}
                }
            }
            (Some("event_msg"), Some("turn_complete" | "task_complete")) => {
                completed = saw_answer
                    && turn_id.is_some()
                    && turn_id.as_deref() == payload["turn_id"].as_str()
                    && payload["last_agent_message"].as_str().map(str::trim) == Some(reply);
            }
            _ => {}
        }
    }
    if !completed {
        return Err("Codex rollout lacks the completed predecessor conversation".into());
    }
    Ok(())
}

fn message_text(message: &Value, kind: &str) -> Option<String> {
    message["content"]
        .as_array()?
        .iter()
        .map(|part| {
            if part["type"] == kind {
                part["text"].as_str()
            } else {
                None
            }
        })
        .collect()
}

#[derive(PartialEq)]
enum FailureKind {
    /// Top-level `error` / `turn.failed`, or unreadable event evidence.
    Turn,
    /// Policy or approval rejection of a tool call.
    Declined,
    /// A tool call that failed (non-zero shell exit, MCP or patch error) and
    /// that the agent observed and may have recovered from.
    Failed,
}

struct EventFailure {
    detail: String,
    kind: FailureKind,
    diagnostic: Value,
}

#[derive(Default)]
struct Events {
    thread_id: Option<String>,
    completed: bool,
    turn_failed: bool,
    failures: Vec<EventFailure>,
}

impl Events {
    // A turn that exits 0, writes its reply and completes without turn.failed
    // recovered from its failed or declined tool items (e.g. non-fatal sandbox
    // or temp-cleanup rejections that the model worked around before completing).
    fn recovered(&self, successful_process_and_reply: bool) -> bool {
        successful_process_and_reply && self.completed && !self.turn_failed
    }

    fn tool_errors(&self, successful_process_and_reply: bool) -> Vec<&str> {
        let recovered = self.recovered(successful_process_and_reply);
        self.failures
            .iter()
            .filter(|failure| {
                !(recovered
                    && matches!(failure.kind, FailureKind::Failed | FailureKind::Declined))
            })
            .map(|failure| failure.detail.as_str())
            .collect()
    }

    fn recovered_tool_errors(&self, successful_process_and_reply: bool) -> Vec<&Value> {
        if !self.recovered(successful_process_and_reply) {
            return Vec::new();
        }
        self.failures
            .iter()
            .filter(|failure| matches!(failure.kind, FailureKind::Failed | FailureKind::Declined))
            .map(|failure| &failure.diagnostic)
            .collect()
    }

    // Legacy v0.9.2 compatibility for `--reviewed-tool-failure` on receipts
    // written before declined items were treated as recovered on completed turns.
    fn legacy_declined_tool_errors(&self) -> Vec<&str> {
        self.failures
            .iter()
            .filter(|failure| matches!(failure.kind, FailureKind::Declined | FailureKind::Turn))
            .map(|failure| failure.detail.as_str())
            .collect()
    }

    fn legacy_failed_recovered_errors(&self) -> Vec<&Value> {
        self.failures
            .iter()
            .filter(|failure| failure.kind == FailureKind::Failed)
            .map(|failure| &failure.diagnostic)
            .collect()
    }
}

// Factual summary of a failed item for reviewers; omits command output.
fn item_diagnostic(item: &Value, detail: &str) -> Value {
    let mut diagnostic = json!({ "detail": detail, "type": item["type"] });
    for (from, to) in [
        ("id", "id"),
        ("command", "command"),
        ("exit_code", "exitCode"),
        ("server", "server"),
        ("tool", "tool"),
        ("error", "error"),
    ] {
        if !item[from].is_null() {
            diagnostic[to] = item[from].clone();
        }
    }
    diagnostic
}

fn parse_codex_events(events_path: &Path) -> Result<Events, String> {
    let file = fs::File::open(events_path).map_err(|e| e.to_string())?;
    let mut thread_id = None;
    let mut failures = Vec::new();
    let mut completed = false;
    let mut turn_failed = false;
    for line in BufReader::new(file).lines() {
        let line = line.map_err(|e| e.to_string())?;
        if line.trim().is_empty() {
            continue;
        }
        let ev: Value =
            serde_json::from_str(&line).map_err(|e| format!("invalid Codex event log: {e}"))?;
        match ev["type"].as_str() {
            Some("thread.started") => {
                let id = ev["thread_id"]
                    .as_str()
                    .ok_or("missing thread.started ID")?;
                let uuid = Uuid::parse_str(id).map_err(|_| "invalid thread.started UUID")?;
                if id != uuid.to_string() || thread_id.is_some() {
                    return Err("invalid or ambiguous thread.started UUID".into());
                }
                thread_id = Some(id.to_owned());
            }
            Some("turn.started") => completed = false,
            Some("turn.completed") => completed = true,
            Some("error") | Some("turn.failed") => {
                turn_failed = true;
                let msg = ev["message"]
                    .as_str()
                    .or_else(|| ev["error"]["message"].as_str())
                    .unwrap_or("codex turn error");
                failures.push(EventFailure {
                    detail: msg.to_owned(),
                    kind: FailureKind::Turn,
                    diagnostic: Value::Null,
                });
            }
            Some("item.completed") => {
                let item = &ev["item"];
                let kind = match item["status"].as_str() {
                    Some("failed") => FailureKind::Failed,
                    Some("declined") => FailureKind::Declined,
                    _ => continue,
                };
                let detail = item["error"]
                    .as_str()
                    .or_else(|| item["type"].as_str())
                    .unwrap_or("tool execution rejected");
                let detail = format!(
                    "item {}: {detail}",
                    item["status"].as_str().unwrap_or("failed")
                );
                failures.push(EventFailure {
                    diagnostic: item_diagnostic(item, &detail),
                    detail,
                    kind,
                });
            }
            _ => {}
        }
    }
    Ok(Events {
        thread_id,
        completed,
        turn_failed,
        failures,
    })
}

pub(crate) fn default_codex_home() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE")
            .or_else(|| std::env::var_os("HOME"))
            .map(|h| PathBuf::from(h).join(".codex"))
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".codex"))
    }
}

fn cmd_dispose(args: &[String], bound_codex_home: Option<&str>) -> Result<i32, String> {
    let mut run_dir: Option<PathBuf> = None;
    let mut thread_id: Option<String> = None;
    let mut codex_home: Option<PathBuf> = bound_codex_home.map(PathBuf::from);
    let mut codex_bin = "codex".to_string();
    let mut apply = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--help" | "-h" => {
                println!(
                    "Usage: glade-worker codex dispose --run-dir ABS --thread-id UUID [--codex-home ABS] [--codex-bin PATH] [--dry-run|--apply]"
                );
                return Ok(0);
            }
            "--dry-run" => {
                apply = false;
                i += 1;
            }
            "--apply" => {
                apply = true;
                i += 1;
            }
            "--run-dir" | "--thread-id" | "--codex-home" | "--codex-bin" => {
                let flag = args[i].as_str();
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| format!("{flag} requires a value"))?;
                match flag {
                    "--run-dir" => run_dir = Some(PathBuf::from(val)),
                    "--thread-id" => thread_id = Some(val.clone()),
                    "--codex-home" => {
                        if bound_codex_home.is_some_and(|bound| Path::new(bound) != Path::new(val))
                        {
                            return Err("refusing to override bound Codex home".into());
                        }
                        codex_home = Some(PathBuf::from(val));
                    }
                    "--codex-bin" => codex_bin = val.clone(),
                    _ => unreachable!(),
                }
                i += 2;
            }
            other => return Err(format!("unknown codex dispose argument: {other}")),
        }
    }

    let run_dir = run_dir.ok_or("--run-dir is required")?;
    let thread_id = thread_id.ok_or("--thread-id is required")?;
    let res = dispose_codex_session(
        &run_dir,
        &thread_id,
        codex_home.as_deref(),
        &codex_bin,
        !apply,
    )?;
    println!("{res}");
    Ok(0)
}

/// Dispose a verified, terminal Codex thread via `codex delete --force <UUID>`,
/// strictly bound to the original `CODEX_HOME` recorded in local evidence.
fn dispose_codex_session(
    run_dir: &Path,
    thread_id: &str,
    codex_home_override: Option<&Path>,
    codex_bin: &str,
    dry_run: bool,
) -> Result<Value, String> {
    let parsed_uuid = Uuid::parse_str(thread_id)
        .map_err(|_| format!("invalid Codex thread UUID: {thread_id}"))?;
    let canonical_id = parsed_uuid.to_string();

    let receipt_path = run_dir.join(".disposed.json");
    if let Ok(raw) = fs::read_to_string(&receipt_path)
        && let Ok(existing) = serde_json::from_str::<Value>(&raw)
        && existing["threadId"].as_str() == Some(canonical_id.as_str())
    {
        return Ok(json!({
            "outcome": "disposed",
            "code": "already_disposed",
            "sessionId": canonical_id,
            "detail": "Codex thread was already disposed locally.",
        }));
    }

    let Ok(intent) = receipt(run_dir, "intent.json") else {
        return Ok(json!({
            "outcome": "unverified",
            "code": "missing_intent",
            "sessionId": canonical_id,
            "detail": "Missing local intent.json; cannot verify Codex provenance.",
        }));
    };
    let Ok(completion) = receipt(run_dir, "completion.json") else {
        return Ok(json!({
            "outcome": "unverified",
            "code": "non_terminal_run",
            "sessionId": canonical_id,
            "detail": "Codex run has no completion.json; refusing to dispose active or uncertain run.",
        }));
    };
    if completion["threadId"].as_str() != Some(canonical_id.as_str()) {
        return Ok(json!({
            "outcome": "unverified",
            "code": "provenance_mismatch",
            "sessionId": canonical_id,
            "detail": "Requested threadId does not match completion.json.",
        }));
    }
    let events_path = run_dir.join("events.jsonl");
    match parse_codex_events(&events_path) {
        Ok(events) if events.thread_id.as_deref() == Some(canonical_id.as_str()) => {}
        _ => {
            return Ok(json!({
                "outcome": "unverified",
                "code": "events_mismatch",
                "sessionId": canonical_id,
                "detail": "Local events.jsonl does not corroborate threadId.",
            }));
        }
    }

    let recorded_home = completion["codexHome"]
        .as_str()
        .or_else(|| intent["codexHome"].as_str())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    let effective_home = match (codex_home_override, recorded_home) {
        (Some(explicit), Some(recorded)) if explicit != recorded => {
            return Ok(json!({
                "outcome": "unverified",
                "code": "codex_home_mismatch",
                "sessionId": canonical_id,
                "detail": "Supplied CODEX_HOME differs from the recorded run CODEX_HOME.",
            }));
        }
        (Some(explicit), _) => explicit.to_path_buf(),
        (None, Some(recorded)) => recorded,
        (None, None) => {
            return Ok(json!({
                "outcome": "unverified",
                "code": "missing_codex_home",
                "sessionId": canonical_id,
                "detail": "No recorded CODEX_HOME found for Codex disposal.",
            }));
        }
    };
    if !effective_home.is_absolute() {
        return Ok(json!({
            "outcome": "unverified",
            "code": "invalid_codex_home",
            "sessionId": canonical_id,
            "detail": "CODEX_HOME must be an absolute path.",
        }));
    }

    if dry_run {
        return Ok(json!({
            "outcome": "eligible",
            "sessionId": canonical_id,
            "codexHome": effective_home,
        }));
    }

    let mut cmd = Command::new(codex_bin);
    let _ = crate::env::scrub_command(&mut cmd);
    cmd.env("CODEX_HOME", &effective_home)
        .args(["delete", "--force", &canonical_id])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let output = match cmd.output() {
        Ok(out) => out,
        Err(e) => {
            return Ok(json!({
                "outcome": "partial_failure",
                "code": "codex_spawn_failed",
                "sessionId": canonical_id,
                "detail": format!("Failed to spawn {codex_bin} delete: {e}"),
            }));
        }
    };

    if output.status.success() {
        let disposed = json!({
            "version": 1,
            "provider": "codex",
            "threadId": canonical_id,
            "codexHome": effective_home,
            "disposedAt": now_iso(),
            "outcome": "disposed",
        });
        write_json_atomic(&receipt_path, &disposed)?;
        return Ok(json!({
            "outcome": "disposed",
            "sessionId": canonical_id,
            "codexHome": effective_home,
        }));
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let combined = format!("{stderr} {stdout}").to_ascii_lowercase();
    if combined.contains("not found")
        || combined.contains("no thread")
        || combined.contains("does not exist")
    {
        let disposed = json!({
            "version": 1,
            "provider": "codex",
            "threadId": canonical_id,
            "codexHome": effective_home,
            "disposedAt": now_iso(),
            "outcome": "not_found",
        });
        write_json_atomic(&receipt_path, &disposed)?;
        return Ok(json!({
            "outcome": "not_found",
            "code": "thread_not_found",
            "sessionId": canonical_id,
            "detail": if !stderr.is_empty() { stderr } else { stdout },
        }));
    }
    if combined.contains("unrecognized subcommand")
        || combined.contains("unknown command")
        || combined.contains("unexpected argument")
    {
        return Ok(json!({
            "outcome": "unsupported",
            "code": "codex_cli_unsupported",
            "sessionId": canonical_id,
            "detail": if !stderr.is_empty() { stderr } else { stdout },
        }));
    }

    Ok(json!({
        "outcome": "partial_failure",
        "code": "codex_delete_failed",
        "sessionId": canonical_id,
        "detail": if !stderr.is_empty() { stderr } else { stdout },
    }))
}

const CODEX_COMPETING_DESKTOP_FEATURES: &[&str] = &[
    "computer_use",
    "browser_use",
    "browser_use_external",
    "browser_use_full_cdp_access",
    "in_app_browser",
];

const CODEX_COMPETING_DESKTOP_PLUGINS: &[&str] = &[
    "unified-computer-use@openai-bundled",
    "computer-use@openai-bundled",
    "browser@openai-bundled",
    "chrome@openai-bundled",
];

const CODEX_COMPETING_DESKTOP_MCP_SERVERS: &[&str] = &["node_repl", "cua_repl", "computer-use"];

fn codex_config_key_segment(name: &str) -> String {
    if !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        name.to_owned()
    } else {
        crate::desktop_mcp::toml_basic_string(name)
    }
}

/// Emit `-c` overrides that disable Codex's built-in OS-level Computer Use and
/// native browser plugins/servers on delegated background worker turns so
/// workers never hijack desktop focus or bypass `glade-desktop`'s origin fence.
///
/// Plugin keys are emitted unquoted because `codex -c` splits dotted key paths
/// literally without TOML-unquoting quoted segments. Competing `[mcp_servers]`
/// entries (`node_repl`, `cua_repl`, `computer-use`) are only disabled when
/// present in `codex_home/config.toml`, because defining a partial
/// `[mcp_servers.<name>]` table without `command`/`url` fails Codex bootstrap
/// config validation.
pub(crate) fn codex_delegated_desktop_isolation_overrides(codex_home: &Path) -> Vec<String> {
    let mut overrides = Vec::new();
    for feature in CODEX_COMPETING_DESKTOP_FEATURES {
        overrides.push(format!("features.{feature}=false"));
    }
    for plugin in CODEX_COMPETING_DESKTOP_PLUGINS {
        overrides.push(format!("plugins.{plugin}.enabled=false"));
    }

    let config_path = codex_home.join("config.toml");
    let raw = match fs::read_to_string(&config_path) {
        Ok(text) => text,
        Err(_) => return overrides,
    };
    let parsed: toml::Value = match toml::from_str(&raw) {
        Ok(val) => val,
        Err(_) => return overrides,
    };

    if let Some(plugins) = parsed.get("plugins").and_then(|v| v.as_table()) {
        for (name, val) in plugins {
            if CODEX_COMPETING_DESKTOP_PLUGINS.contains(&name.as_str()) {
                continue;
            }
            let lower = name.to_ascii_lowercase();
            if !(lower.contains("computer-use") || lower.contains("visible-browser")) {
                continue;
            }
            if name.contains('.') || name.chars().any(char::is_whitespace) {
                continue;
            }
            let explicitly_disabled = val
                .as_table()
                .and_then(|t| t.get("enabled"))
                .and_then(|v| v.as_bool())
                == Some(false);
            if !explicitly_disabled {
                overrides.push(format!("plugins.{name}.enabled=false"));
            }
        }
    }

    if let Some(servers) = parsed.get("mcp_servers").and_then(|v| v.as_table()) {
        for name in CODEX_COMPETING_DESKTOP_MCP_SERVERS {
            if servers.contains_key(*name) {
                overrides.push(format!(
                    "mcp_servers.{}.enabled=false",
                    codex_config_key_segment(name)
                ));
            }
        }
    }

    overrides
}

/// Emit `-c mcp_servers.<name>.env_vars=[..., "GLADE_DELEGATED_WORKER"]`
/// overrides for every existing stdio MCP server in `codex_home/config.toml`
/// (skipping any server managed by `desktop_mcp` or disabled by desktop
/// isolation). Because Codex only forwards env vars explicitly listed in
/// `env_vars` to stdio MCP servers, this ensures `GLADE_DELEGATED_WORKER=1`
/// reaches user-configured `glade-board mcp` servers during delegated worker
/// turns without defining nonexistent tables.
pub(crate) fn codex_delegated_mcp_env_overrides(
    codex_home: &Path,
    skip_server: Option<&str>,
) -> Vec<String> {
    let config_path = codex_home.join("config.toml");
    let raw = match fs::read_to_string(&config_path) {
        Ok(text) => text,
        Err(_) => return Vec::new(),
    };
    let parsed: toml::Value = match toml::from_str(&raw) {
        Ok(val) => val,
        Err(_) => return Vec::new(),
    };
    let Some(servers) = parsed.get("mcp_servers").and_then(|v| v.as_table()) else {
        return Vec::new();
    };
    let mut overrides = Vec::new();
    for (name, val) in servers {
        if skip_server.is_some_and(|s| s == name)
            || CODEX_COMPETING_DESKTOP_MCP_SERVERS.contains(&name.as_str())
        {
            continue;
        }
        let Some(table) = val.as_table() else {
            continue;
        };
        // Only stdio MCP servers (those with `command`) accept `env_vars`.
        if table.get("command").is_none() {
            continue;
        }
        let mut vars: Vec<String> = table
            .get("env_vars")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| item.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        if !vars.iter().any(|v| v == "GLADE_DELEGATED_WORKER") {
            vars.push("GLADE_DELEGATED_WORKER".into());
        }
        let key_segment = codex_config_key_segment(name);
        overrides.push(format!(
            "mcp_servers.{key_segment}.env_vars={}",
            crate::desktop_mcp::toml_string_array(&vars)
        ));
    }
    overrides
}

#[cfg(test)]
mod classifier_tests {
    use super::*;
    use tempfile::tempdir;

    fn events(lines: &[Value]) -> Events {
        let tmp = tempdir().unwrap();
        let path = tmp.path().join("events.jsonl");
        let body: Vec<_> = lines.iter().map(Value::to_string).collect();
        fs::write(&path, body.join("\n")).unwrap();
        parse_codex_events(&path).unwrap()
    }

    #[test]
    fn completed_turns_forgive_recovered_failed_and_declined_items_but_not_turn_failures() {
        let failed = json!({"type":"item.completed","item":{"type":"command_execution",
            "command":"diff -u a b","exit_code":1,"status":"failed","aggregated_output":"-a\n+b"}});
        let mcp = json!({"type":"item.completed","item":{"type":"mcp_tool_call",
            "server":"desktop","tool":"browser_click","status":"failed","error":{"message":"stale ref"}}});
        let declined = json!({"type":"item.completed","item":{"type":"command_execution",
            "command":"del %TEMP%\\probe.tmp","status":"declined"}});
        let done = json!({"type":"turn.completed"});

        let clean = events(&[failed.clone(), mcp.clone(), done.clone()]);
        assert!(clean.tool_errors(true).is_empty());
        let recovered = clean.recovered_tool_errors(true);
        assert_eq!(recovered.len(), 2);
        assert_eq!(recovered[0]["exitCode"], 1);
        assert_eq!(recovered[0]["command"], "diff -u a b");
        assert!(recovered[0].get("aggregated_output").is_none());
        assert_eq!(recovered[1]["tool"], "browser_click");
        // An unsuccessful process or missing reply forgives nothing.
        assert_eq!(clean.tool_errors(false).len(), 2);
        assert!(clean.recovered_tool_errors(false).is_empty());

        // A completed exit-0 turn with a non-fatal declined item succeeds and records it in recoveredToolErrors.
        let policy = events(&[failed.clone(), declined.clone(), done]);
        assert!(policy.tool_errors(true).is_empty());
        let policy_recovered = policy.recovered_tool_errors(true);
        assert_eq!(policy_recovered.len(), 2);
        assert_eq!(
            policy_recovered[1]["detail"],
            "item declined: command_execution"
        );
        // Unsuccessful turns still keep declined items as errors.
        assert_eq!(
            policy.tool_errors(false),
            [
                "item failed: command_execution",
                "item declined: command_execution"
            ]
        );

        let provider = events(&[
            failed,
            declined,
            json!({"type":"turn.failed","message":"boom"}),
        ]);
        assert_eq!(
            provider.tool_errors(true),
            [
                "item failed: command_execution",
                "item declined: command_execution",
                "boom"
            ]
        );
        assert!(provider.recovered_tool_errors(true).is_empty());
    }
}

#[cfg(test)]
mod dispose_tests {
    use super::*;
    use tempfile::tempdir;

    #[cfg(unix)]
    #[test]
    fn codex_dispose_verifies_provenance_binds_codex_home_and_is_idempotent() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempdir().unwrap();
        let run_dir = tmp.path().join("runner");
        let codex_home = tmp.path().join("codex-home");
        let other_home = tmp.path().join("other-home");
        fs::create_dir_all(&run_dir).unwrap();
        fs::create_dir_all(&codex_home).unwrap();
        fs::create_dir_all(&other_home).unwrap();

        let tid = "11111111-2222-3333-4444-555555555555";
        let log_file = tmp.path().join("codex-calls.log");
        let fake_codex = tmp.path().join("fake-codex");
        fs::write(
            &fake_codex,
            format!(
                "#!/bin/sh\necho \"$CODEX_HOME|$*\" >> \"{}\"\nexit 0\n",
                log_file.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&fake_codex, fs::Permissions::from_mode(0o755)).unwrap();

        write_json_atomic(
            &run_dir.join("intent.json"),
            &json!({"provider": "codex", "codexHome": codex_home}),
        )
        .unwrap();
        // Non-terminal run (missing completion.json) must refuse.
        let non_term =
            dispose_codex_session(&run_dir, tid, None, fake_codex.to_str().unwrap(), false)
                .unwrap();
        assert_eq!(non_term["outcome"], "unverified");
        assert_eq!(non_term["code"], "non_terminal_run");

        write_json_atomic(
            &run_dir.join("completion.json"),
            &json!({"provider": "codex", "codexHome": codex_home, "threadId": tid, "ok": true}),
        )
        .unwrap();
        fs::write(
            run_dir.join("events.jsonl"),
            format!(
                "{{\"type\":\"thread.started\",\"thread_id\":\"{tid}\"}}\n\
                 {{\"type\":\"turn.completed\"}}\n"
            ),
        )
        .unwrap();

        // Mismatched CODEX_HOME must refuse.
        let bad_home = dispose_codex_session(
            &run_dir,
            tid,
            Some(&other_home),
            fake_codex.to_str().unwrap(),
            false,
        )
        .unwrap();
        assert_eq!(bad_home["outcome"], "unverified");
        assert_eq!(bad_home["code"], "codex_home_mismatch");

        // Dry-run returns eligible without calling codex.
        let dry =
            dispose_codex_session(&run_dir, tid, None, fake_codex.to_str().unwrap(), true).unwrap();
        assert_eq!(dry["outcome"], "eligible");
        assert!(!log_file.exists());

        // Apply calls `codex delete --force <UUID>` with original CODEX_HOME.
        let applied =
            dispose_codex_session(&run_dir, tid, None, fake_codex.to_str().unwrap(), false)
                .unwrap();
        assert_eq!(applied["outcome"], "disposed");
        let calls = fs::read_to_string(&log_file).unwrap();
        assert_eq!(
            calls.trim(),
            format!("{}|delete --force {tid}", codex_home.display())
        );

        // Repeat call is idempotent via .disposed.json without re-invoking codex.
        let repeat =
            dispose_codex_session(&run_dir, tid, None, fake_codex.to_str().unwrap(), false)
                .unwrap();
        assert_eq!(repeat["outcome"], "disposed");
        assert_eq!(repeat["code"], "already_disposed");
        assert_eq!(fs::read_to_string(&log_file).unwrap().lines().count(), 1);
    }

    #[test]
    fn codex_delegated_mcp_env_overrides_forwards_marker_to_stdio_servers_only() {
        let tmp = tempdir().unwrap();
        fs::write(
            tmp.path().join("config.toml"),
            r#"
[mcp_servers.glade-board]
command = "glade-board"
args = ["mcp"]
env_vars = ["EXISTING_VAR"]

[mcp_servers.remote-http]
url = "https://example.invalid/mcp"

[mcp_servers.glade-desktop]
command = "glade-board"
args = ["desktop-shim"]
"#,
        )
        .unwrap();

        let overrides = codex_delegated_mcp_env_overrides(tmp.path(), Some("glade-desktop"));
        assert_eq!(
            overrides,
            vec![
                r#"mcp_servers.glade-board.env_vars=["EXISTING_VAR","GLADE_DELEGATED_WORKER"]"#
                    .to_string()
            ]
        );
    }

    #[test]
    fn codex_delegated_desktop_isolation_disables_cua_without_inventing_missing_mcp_tables() {
        let empty = tempdir().unwrap();
        let empty_overrides = codex_delegated_desktop_isolation_overrides(empty.path());
        assert!(empty_overrides.contains(&"features.computer_use=false".to_string()));
        assert!(empty_overrides.contains(&"features.browser_use=false".to_string()));
        assert!(
            empty_overrides
                .contains(&"plugins.unified-computer-use@openai-bundled.enabled=false".to_string())
        );
        assert!(
            !empty_overrides
                .iter()
                .any(|kv| kv.starts_with("mcp_servers.")),
            "must not emit partial mcp_servers tables when absent from config.toml"
        );

        let configured = tempdir().unwrap();
        fs::write(
            configured.path().join("config.toml"),
            r#"
[plugins."unified-computer-use@openai-bundled"]
enabled = true

[plugins."visible-browser-lab@visible-browser-lab-release"]
enabled = true

[plugins."wycats@wycats"]
enabled = true

[mcp_servers.node_repl]
command = "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl"

[mcp_servers.glade-board]
command = "glade-board"
args = ["mcp"]
"#,
        )
        .unwrap();

        let overrides = codex_delegated_desktop_isolation_overrides(configured.path());
        assert!(
            overrides.contains(
                &"plugins.visible-browser-lab@visible-browser-lab-release.enabled=false".to_string()
            )
        );
        assert!(!overrides.iter().any(|kv| kv.contains("wycats@wycats")));
        assert!(overrides.contains(&"mcp_servers.node_repl.enabled=false".to_string()));
        assert!(!overrides.iter().any(|kv| kv.contains("mcp_servers.cua_repl")));

        let env_overrides =
            codex_delegated_mcp_env_overrides(configured.path(), Some("glade-desktop"));
        assert!(!env_overrides.iter().any(|kv| kv.contains("node_repl")));
        assert!(env_overrides.iter().any(|kv| kv.contains("glade-board")));
    }
}
