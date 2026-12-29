use crate::{
    desktop_mcp::DesktopMcpServerConfig,
    provider_io::{create_exclusive, create_json_exclusive, process_alive, wait_with_timeout},
};
use serde_json::{Value, json};
use std::{
    env,
    fs,
    fs::OpenOptions,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};

const HELP: &str = "glade-worker google run --cwd DIR --model GEMINI_SLUG --task FILE --run-dir NEW_DIR\n\
glade-worker google run --resume-from PREVIOUS_DIR --task FILE --run-dir NEW_DIR\n\
glade-worker google review --run-dir DIR --note TEXT\n\
glade-worker google reconcile --run-dir DIR --note TEXT\n\
Optional: --expect FILE (repeatable), --timeout-seconds N (default 600), --desktop-mcp FILE, --tool-permission request-review|strict|always-proceed\n\n\
Uses the signed-in Antigravity CLI (agy). Run agy models to see available slugs.\n\
Review final.txt, stderr.txt and any requested files before accepting the work.";

pub(crate) fn validate_tool_permission(raw: &str) -> Result<&'static str, String> {
    match raw {
        "request-review" => Ok("request-review"),
        "strict" => Ok("strict"),
        "always-proceed" => Ok("always-proceed"),
        other => Err(format!(
            "unsupported --tool-permission {other:?}; expected request-review, strict, or always-proceed"
        )),
    }
}

pub(crate) struct AgyUsageProbeOutput {
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
}

/// Run the dedicated non-inference `agy usage --json` subcommand with all
/// API-key / Vertex / ADC / Enterprise Gateway route overrides stripped.
/// Never uses `-p /usage`, which would send "/usage" to the model as a prompt.
pub(crate) fn run_agy_usage_probe(
    cwd: Option<&Path>,
    timeout: Duration,
) -> Result<AgyUsageProbeOutput, String> {
    let mut cmd = Command::new("agy");
    let _ = crate::env::scrub_command(&mut cmd);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    cmd.args(["usage", "--json"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("failed to spawn agy usage --json: {e}"))?;
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let (stdout_tx, stdout_rx) = std::sync::mpsc::channel();
    let (stderr_tx, stderr_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut buf = String::new();
        if let Some(mut pipe) = stdout_pipe {
            let _ = std::io::Read::read_to_string(&mut pipe, &mut buf);
        }
        let _ = stdout_tx.send(buf);
    });
    std::thread::spawn(move || {
        let mut buf = String::new();
        if let Some(mut pipe) = stderr_pipe {
            let _ = std::io::Read::read_to_string(&mut pipe, &mut buf);
        }
        let _ = stderr_tx.send(buf);
    });
    let status = wait_with_timeout(&mut child, timeout)?;
    // Bound pipe collection so a descendant inheriting stdout/stderr can never
    // stall doctor or preflight indefinitely after the child exits.
    let collect_timeout = timeout.min(Duration::from_secs(2));
    let stdout = stdout_rx.recv_timeout(collect_timeout).unwrap_or_default();
    let stderr = stderr_rx.recv_timeout(collect_timeout).unwrap_or_default();
    Ok(AgyUsageProbeOutput {
        success: status.success(),
        stdout,
        stderr,
    })
}

fn is_uuid(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (i, b) in bytes.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if *b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

pub(crate) fn is_valid_gemini_model(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("gemini-") else {
        return false;
    };
    let mut chars = rest.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return false;
    }
    chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '-')
}

fn write_json_exclusive(dir: &Path, name: &str, value: &Value) -> Result<(), String> {
    create_json_exclusive(&dir.join(name), value)
}

fn read_json(dir: &Path, name: &str) -> Result<Value, String> {
    let path = dir.join(name);
    let raw = fs::read_to_string(&path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    serde_json::from_str(&raw).map_err(|e| format!("invalid {}: {e}", path.display()))
}

struct TurnSummary {
    id: String,
    response: String,
    tool_failed: bool,
    recovered_tool_errors: Vec<Value>,
}

fn read_turn(
    events_path: &Path,
    model: &str,
    previous_id: Option<&str>,
    expected_permission: &str,
) -> Result<TurnSummary, String> {
    let file = fs::File::open(events_path)
        .map_err(|e| format!("cannot open {}: {e}", events_path.display()))?;
    let reader = BufReader::new(file);
    let mut id: Option<String> = None;
    let mut result_response: Option<String> = None;
    let mut observed_input = false;
    let mut tool_failed = false;
    let mut recovered_tool_errors = Vec::new();

    for line in reader.lines() {
        let line = line.map_err(|e| format!("failed reading events.jsonl: {e}"))?;
        if line.trim().is_empty() {
            continue;
        }
        let event: Value =
            serde_json::from_str(&line).map_err(|e| format!("invalid event JSON: {e}"))?;
        if result_response.is_some() {
            return Err("Unexpected output after the terminal result".into());
        }
        match event["event"].as_str() {
            Some("init") => {
                let conv = event["conversation_id"].as_str().unwrap_or("");
                let init_model = event["init"]["model"].as_str();
                let perm = event["init"]["permission_mode"].as_str();
                if id.is_some()
                    || !is_uuid(conv)
                    || init_model != Some(model)
                    || perm != Some(expected_permission)
                    || previous_id.is_some_and(|prev| prev != conv)
                {
                    return Err(
                        "Antigravity initialization did not match the requested conversation, model or permission mode"
                            .into(),
                    );
                }
                id = Some(conv.to_string());
            }
            Some("step_update") => {
                let step = &event["step_update"];
                if id.as_deref() != step["conversation_id"].as_str() {
                    return Err("Unexpected conversation in step update".into());
                }
                let state = step["state"].as_str().unwrap_or("");
                if step["step_type"].as_str() == Some("user_input") && state == "DONE" {
                    if observed_input {
                        return Err("Multiple completed user inputs for one assignment".into());
                    }
                    observed_input = true;
                }
                let error = &step["tool_info"]["error"];
                if !matches!(state, "ACTIVE" | "DONE") {
                    tool_failed = true;
                } else if !error.is_null() {
                    // The agent observed this tool error; only the terminal
                    // result below decides whether the turn completed.
                    let diagnostic = json!({ "stepType": step["step_type"], "error": error });
                    if recovered_tool_errors.last() != Some(&diagnostic) {
                        recovered_tool_errors.push(diagnostic);
                    }
                }
            }
            Some("result") => {
                let res = &event["result"];
                let res_conv = res["conversation_id"].as_str();
                let status = res["status"].as_str();
                let response = res["response"].as_str();
                if id.is_none()
                    || res_conv != id.as_deref()
                    || status != Some("SUCCESS")
                    || response.is_none()
                {
                    return Err(
                        "Antigravity did not return a successful result for the selected conversation"
                            .into(),
                    );
                }
                result_response = response.map(str::to_owned);
            }
            _ => {}
        }
    }

    let (Some(id), Some(response)) = (id, result_response) else {
        return Err("Missing completed user-input step or terminal result".into());
    };
    if !observed_input {
        return Err("Missing completed user-input step or terminal result".into());
    }
    Ok(TurnSummary {
        id,
        response,
        tool_failed,
        recovered_tool_errors,
    })
}

pub fn run(args: &[String], bound_model: Option<&str>) -> Result<i32, String> {
    let Some((cmd, rest)) = args.split_first() else {
        println!("{HELP}");
        return Ok(0);
    };
    if matches!(cmd.as_str(), "--help" | "-h" | "help") {
        println!("{HELP}");
        return Ok(0);
    }

    if cmd == "dispose" {
        return cmd_dispose(rest, bound_model);
    }

    if matches!(cmd.as_str(), "review" | "reconcile") {
        let mut run_dir: Option<PathBuf> = None;
        let mut note: Option<String> = None;
        let mut i = 0;
        while i < rest.len() {
            match rest[i].as_str() {
                "--run-dir" => {
                    run_dir = Some(PathBuf::from(
                        rest.get(i + 1).ok_or("--run-dir requires a value")?,
                    ));
                    i += 2;
                }
                "--note" => {
                    note = Some(rest.get(i + 1).ok_or("--note requires a value")?.clone());
                    i += 2;
                }
                other => return Err(format!("unknown argument {other}")),
            }
        }
        let dir = run_dir.ok_or(HELP)?;
        let note = note.filter(|n| !n.trim().is_empty()).ok_or(HELP)?;
        let abs_dir = fs::canonicalize(&dir).unwrap_or(dir);
        if let Some(target_model) = bound_model {
            let intent = read_json(&abs_dir, "intent.json")?;
            if intent["provider"].as_str() != Some("antigravity")
                || intent["model"].as_str() != Some(target_model)
            {
                return Err("Run does not belong to the selected Google target model".into());
            }
        }
        if cmd == "review" {
            let receipt = read_json(&abs_dir, "completion.json")?;
            write_json_exclusive(
                &abs_dir,
                "review.json",
                &json!({
                    "reviewedAt": chrono::Utc::now().to_rfc3339(),
                    "ok": receipt["ok"],
                    "note": note,
                }),
            )?;
        } else {
            let intent = read_json(&abs_dir, "intent.json")?;
            let lineage = PathBuf::from(
                intent["lineage"]
                    .as_str()
                    .ok_or("missing lineage in intent.json")?,
            );
            let owner = read_json(&lineage, "owner.json")?;
            let owner_dir = owner["dir"]
                .as_str()
                .map(PathBuf::from)
                .map(|p| fs::canonicalize(&p).unwrap_or(p));
            if owner_dir.as_ref() != Some(&abs_dir) {
                return Err("Lock belongs to a different run".into());
            }
            if let Some(pid) = owner["pid"].as_u64()
                && process_alive(pid as u32)
            {
                return Err("Owner process is still present".into());
            }
            write_json_exclusive(
                &abs_dir,
                "reconciliation.json",
                &json!({
                    "at": chrono::Utc::now().to_rfc3339(),
                    "note": note,
                }),
            )?;
            let _ = fs::remove_file(lineage.join("owner.json"));
        }
        println!("{}", json!({ "runDir": abs_dir, "action": cmd }));
        return Ok(0);
    }

    if cmd != "run" {
        return Err(HELP.into());
    }

    let mut cwd_arg: Option<PathBuf> = None;
    let mut model_arg: Option<String> = None;
    let mut task_arg: Option<PathBuf> = None;
    let mut run_dir_arg: Option<PathBuf> = None;
    let mut resume_from_arg: Option<PathBuf> = None;
    let mut desktop_mcp_arg: Option<PathBuf> = None;
    let mut tool_permission: &'static str = "request-review";
    let mut timeout_seconds: u64 = 600;
    let mut expect_args: Vec<String> = Vec::new();

    let mut i = 0;
    while i < rest.len() {
        let flag = rest[i].as_str();
        let val = rest
            .get(i + 1)
            .ok_or_else(|| format!("{flag} requires a value"))?;
        match flag {
            "--cwd" => cwd_arg = Some(PathBuf::from(val)),
            "--model" => model_arg = Some(val.clone()),
            "--task" => task_arg = Some(PathBuf::from(val)),
            "--run-dir" => run_dir_arg = Some(PathBuf::from(val)),
            "--resume-from" => resume_from_arg = Some(PathBuf::from(val)),
            "--desktop-mcp" => desktop_mcp_arg = Some(PathBuf::from(val)),
            "--tool-permission" => tool_permission = validate_tool_permission(val)?,
            "--timeout-seconds" => {
                timeout_seconds = val
                    .parse::<u64>()
                    .map_err(|_| "Invalid timeout (1..86400 seconds)")?;
            }
            "--expect" => expect_args.push(val.clone()),
            other => return Err(format!("unknown google argument: {other}")),
        }
        i += 2;
    }

    if let Some(target_model) = bound_model {
        if let Some(ref m) = model_arg
            && m != target_model
        {
            return Err("Model differs from selected target".into());
        }
        model_arg = Some(target_model.to_string());
    }

    let task_path = task_arg.ok_or("--task and --run-dir are required")?;
    let run_dir_raw = run_dir_arg.ok_or("--task and --run-dir are required")?;

    let previous = match &resume_from_arg {
        Some(prev_dir) => {
            let receipt = read_json(prev_dir, "completion.json")?;
            let prev_conv = receipt["conversationId"].as_str().unwrap_or("");
            if receipt["provider"].as_str() != Some("antigravity")
                || receipt["resumable"].as_bool() != Some(true)
                || !is_uuid(prev_conv)
            {
                return Err(
                    "Exact resume requires a terminal Antigravity conversation receipt".into(),
                );
            }
            Some(receipt)
        }
        None => None,
    };

    let model = model_arg
        .or_else(|| {
            previous
                .as_ref()
                .and_then(|p| p["model"].as_str().map(str::to_owned))
        })
        .unwrap_or_default();
    if !is_valid_gemini_model(&model) {
        return Err("Select an explicit Gemini slug from agy models".into());
    }

    let cwd_raw = cwd_arg
        .or_else(|| {
            previous
                .as_ref()
                .and_then(|p| p["cwd"].as_str().map(PathBuf::from))
        })
        .ok_or("Select a workspace with --cwd")?;
    let cwd = fs::canonicalize(&cwd_raw).map_err(|_| "Select a workspace with --cwd")?;
    if !cwd.is_dir() {
        return Err("Select a workspace with --cwd".into());
    }
    if let Some(prev) = &previous
        && (prev["cwd"].as_str() != cwd.to_str() || prev["model"].as_str() != Some(model.as_str()))
    {
        return Err("Resume inherits cwd and model".into());
    }
    if !(1..=86400).contains(&timeout_seconds) {
        return Err("Invalid timeout (1..86400 seconds)".into());
    }

    let prompt = fs::read_to_string(&task_path)
        .map_err(|e| format!("cannot read {}: {e}", task_path.display()))?;
    if prompt.trim().is_empty() {
        return Err("Empty task".into());
    }
    let desktop_mcp = desktop_mcp_arg
        .as_deref()
        .map(DesktopMcpServerConfig::load_from_path)
        .transpose()?;

    let expected: Vec<PathBuf> = expect_args.iter().map(|p| cwd.join(p)).collect();
    let dir_raw = if run_dir_raw.is_absolute() {
        run_dir_raw
    } else {
        env::current_dir()
            .map_err(|e| format!("cannot resolve cwd: {e}"))?
            .join(run_dir_raw)
    };
    fs::create_dir(&dir_raw).map_err(|e| format!("cannot create {}: {e}", dir_raw.display()))?;
    let dir = fs::canonicalize(&dir_raw).unwrap_or(dir_raw);

    let lineage = previous
        .as_ref()
        .and_then(|p| p["lineage"].as_str().map(PathBuf::from))
        .unwrap_or_else(|| dir.clone());
    let lock_path = lineage.join("owner.json");
    write_json_exclusive(
        &lineage,
        "owner.json",
        &json!({ "dir": dir, "pid": std::process::id() }),
    )?;

    let mut attempted = false;
    let mut completed = false;
    let base = json!({
        "provider": "antigravity",
        "model": model,
        "cwd": cwd,
        "lineage": lineage,
        "previous": resume_from_arg,
    });

    let outcome = (|| -> Result<Value, String> {
        let stripped_os = crate::env::collect_scrubbed_os_keys();
        let mut stripped: Vec<String> = stripped_os
            .iter()
            .filter_map(|k| k.to_str().map(str::to_owned))
            .collect();
        stripped.sort();

        let mut intent = base.clone();
        intent["expected"] = json!(expected);
        intent["stripped"] = json!(stripped);
        intent["desktopMcp"] = json!(desktop_mcp.is_some());
        intent["requestedAt"] = json!(chrono::Utc::now().to_rfc3339());
        write_json_exclusive(&dir, "intent.json", &intent)?;

        let probe = run_agy_usage_probe(Some(&cwd), Duration::from_secs(15)).map_err(|_| {
            "Google account preflight failed; sign in with personal Google in agy and verify `agy usage`"
        })?;
        let combined = format!("{}\n{}", probe.stdout, probe.stderr);
        let lower = combined.to_ascii_lowercase();
        if lower.contains("gemini api key")
            || lower.contains("gemini enterprise")
            || lower.contains("application default credentials")
        {
            return Err("Antigravity usage report indicates a different account route".into());
        }
        // Accounts without a consumer quota summary return exit 1 with
        // "no quota summary is available for this account" — treat that as
        // authenticated rather than failing preflight, while still failing on
        // auth/login errors.
        if !probe.success && !lower.contains("no quota summary is available") {
            return Err(
                "Google account preflight failed; sign in with personal Google in agy and verify `agy usage`"
                    .into(),
            );
        }

        create_exclusive(&dir.join("prompt.txt"), prompt.as_bytes())?;

        let settings_json = if let Some(mcp) = &desktop_mcp {
            mcp.agy_settings_json_with_permission(tool_permission)
        } else {
            json!({ "toolPermission": tool_permission })
        };
        write_json_exclusive(&dir, "agy-settings.json", &settings_json)?;
        let settings = dir.join("agy-settings.json").display().to_string();
        let timeout_arg = format!("{timeout_seconds}s");
        let mut agy_args = vec![
            "--input-format".to_string(),
            "stream-json".to_string(),
            "--output-format".to_string(),
            "stream-json".to_string(),
            "--model".to_string(),
            model.clone(),
            "--disable-slash-commands".to_string(),
            "--sandbox".to_string(),
            "--settings".to_string(),
            settings,
            "--print-timeout".to_string(),
            timeout_arg,
        ];
        if let Some(prev) = &previous
            && let Some(conv) = prev["conversationId"].as_str()
        {
            agy_args.push("--conversation".to_string());
            agy_args.push(conv.to_string());
        }

        let events_path = dir.join("events.jsonl");
        let stderr_path = dir.join("stderr.txt");
        let mut stdout_opts = OpenOptions::new();
        stdout_opts.write(true).create_new(true);
        let mut stderr_opts = OpenOptions::new();
        stderr_opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            stdout_opts.mode(0o600);
            stderr_opts.mode(0o600);
        }
        let stdout_file = stdout_opts
            .open(&events_path)
            .map_err(|e| format!("cannot create events.jsonl: {e}"))?;
        let stderr_file = stderr_opts
            .open(&stderr_path)
            .map_err(|e| format!("cannot create stderr.txt: {e}"))?;

        let mut run_cmd = Command::new("agy");
        for k in &stripped_os {
            run_cmd.env_remove(k);
        }
        if let Some(mcp) = &desktop_mcp {
            for (k, v) in &mcp.env {
                run_cmd.env(k, v);
            }
        }
        attempted = true;
        let mut child = run_cmd
            .args(&agy_args)
            .current_dir(&cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::from(stdout_file))
            .stderr(Stdio::from(stderr_file))
            .spawn()
            .map_err(|e| format!("Cannot complete agy process: {e}"))?;

        if let Some(mut stdin) = child.stdin.take() {
            let line = format!(
                "{}\n",
                json!({ "event": "user", "message": { "content": prompt } })
            );
            stdin
                .write_all(line.as_bytes())
                .map_err(|e| format!("failed writing prompt to agy stdin: {e}"))?;
        }
        let status = wait_with_timeout(
            &mut child,
            Duration::from_secs(timeout_seconds.saturating_add(5)),
        )
        .map_err(|e| format!("Cannot complete agy process: {e}"))?;
        if !status.success() {
            return Err(
                "Antigravity exited unsuccessfully; inspect private run diagnostics".into(),
            );
        }

        let prev_id = previous
            .as_ref()
            .and_then(|p| p["conversationId"].as_str());
        let turn = read_turn(&events_path, &model, prev_id, tool_permission)?;
        create_exclusive(&dir.join("final.txt"), turn.response.as_bytes())?;

        let missing: Vec<PathBuf> = expected
            .iter()
            .filter(|f| {
                fs::symlink_metadata(f)
                    .map(|m| !m.is_file() || m.len() == 0)
                    .unwrap_or(true)
            })
            .cloned()
            .collect();
        let has_diagnostics = fs::metadata(&stderr_path).map(|m| m.len() > 0).unwrap_or(false);
        // read_turn only returns a SUCCESS terminal result, so tool errors the
        // agent recovered from are diagnostics, not failures.
        let ok = missing.is_empty() && !has_diagnostics && !turn.tool_failed;

        let mut receipt = base.clone();
        receipt["ok"] = json!(ok);
        receipt["resumable"] = json!(true);
        receipt["conversationId"] = json!(turn.id);
        receipt["modelEvidence"] = json!("host-selected");
        receipt["authEvidence"] = json!("operator-configured profile; CLI usage check passed");
        receipt["inputEvidence"] = json!("one completed user input step");
        receipt["reviewStatus"] = json!("pending");
        receipt["hasDiagnostics"] = json!(has_diagnostics);
        receipt["toolFailed"] = json!(turn.tool_failed);
        receipt["recoveredToolErrors"] = json!(turn.recovered_tool_errors);
        receipt["missing"] = json!(missing);
        receipt["final"] = json!("final.txt");
        write_json_exclusive(&dir, "completion.json", &receipt)?;
        completed = true;
        Ok(receipt)
    })();

    if completed || !attempted {
        let _ = fs::remove_file(&lock_path);
    }

    match outcome {
        Ok(receipt) => {
            println!("{receipt}");
            Ok(if receipt["ok"].as_bool() == Some(true) {
                0
            } else {
                1
            })
        }
        Err(err) => {
            let mut failed = base;
            failed["ok"] = json!(false);
            failed["delivery"] = json!(if attempted { "unconfirmed" } else { "not-started" });
            failed["error"] = json!(err);
            let _ = write_json_exclusive(&dir, "completion.json", &failed);
            Err(err)
        }
    }
}

fn cmd_dispose(args: &[String], bound_model: Option<&str>) -> Result<i32, String> {
    let mut run_dir: Option<PathBuf> = None;
    let mut conversation_id: Option<String> = None;
    let mut agy_bin = "agy".to_string();
    let mut apply = false;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--help" | "-h" => {
                println!(
                    "Usage: glade-worker google dispose --run-dir ABS --conversation-id UUID [--agy-bin PATH] [--dry-run|--apply]"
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
            "--run-dir" | "--conversation-id" | "--agy-bin" => {
                let flag = args[i].as_str();
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| format!("{flag} requires a value"))?;
                match flag {
                    "--run-dir" => run_dir = Some(PathBuf::from(val)),
                    "--conversation-id" => conversation_id = Some(val.clone()),
                    "--agy-bin" => agy_bin = val.clone(),
                    _ => unreachable!(),
                }
                i += 2;
            }
            other => return Err(format!("unknown google dispose argument: {other}")),
        }
    }

    let run_dir = run_dir.ok_or("--run-dir is required")?;
    let conversation_id = conversation_id.ok_or("--conversation-id is required")?;
    let res = dispose_google_session(&run_dir, &conversation_id, bound_model, &agy_bin, !apply)?;
    println!("{res}");
    Ok(0)
}

/// Dispose a verified, terminal Antigravity conversation via
/// `agy conversations clean --yes <UUID>`. Requires exactly one validated
/// 36-char UUID matching local `completion.json` and verifies no active
/// lineage `owner.json` process exists.
fn dispose_google_session(
    run_dir: &Path,
    conversation_id: &str,
    bound_model: Option<&str>,
    agy_bin: &str,
    dry_run: bool,
) -> Result<Value, String> {
    if !is_uuid(conversation_id) {
        return Err(format!(
            "invalid Google conversation UUID (refusing to invoke agy conversations clean without an exact UUID): {conversation_id}"
        ));
    }

    let receipt_path = run_dir.join(".disposed.json");
    if let Ok(raw) = fs::read_to_string(&receipt_path)
        && let Ok(existing) = serde_json::from_str::<Value>(&raw)
        && existing["conversationId"].as_str() == Some(conversation_id)
    {
        return Ok(json!({
            "outcome": "disposed",
            "code": "already_disposed",
            "sessionId": conversation_id,
            "detail": "Google conversation was already disposed locally.",
        }));
    }

    let Ok(intent) = read_json(run_dir, "intent.json") else {
        return Ok(json!({
            "outcome": "unverified",
            "code": "missing_intent",
            "sessionId": conversation_id,
            "detail": "Missing local intent.json; cannot verify Google provenance.",
        }));
    };
    if let Some(target_model) = bound_model
        && (intent["provider"].as_str() != Some("antigravity")
            || intent["model"].as_str() != Some(target_model))
    {
        return Ok(json!({
            "outcome": "unverified",
            "code": "model_mismatch",
            "sessionId": conversation_id,
            "detail": "Run does not belong to the selected Google target model.",
        }));
    }
    let Ok(completion) = read_json(run_dir, "completion.json") else {
        return Ok(json!({
            "outcome": "unverified",
            "code": "non_terminal_run",
            "sessionId": conversation_id,
            "detail": "Google run has no completion.json; refusing to dispose.",
        }));
    };
    if completion["conversationId"].as_str() != Some(conversation_id) {
        return Ok(json!({
            "outcome": "unverified",
            "code": "provenance_mismatch",
            "sessionId": conversation_id,
            "detail": "Requested conversationId does not match completion.json.",
        }));
    }

    if let Some(lineage_str) = intent["lineage"].as_str() {
        let lineage = PathBuf::from(lineage_str);
        if let Ok(owner) = read_json(&lineage, "owner.json")
            && let Some(pid) = owner["pid"].as_u64()
            && process_alive(pid as u32)
        {
            return Ok(json!({
                "outcome": "still_active",
                "code": "owner_running",
                "sessionId": conversation_id,
                "detail": "Lineage owner process is still running.",
            }));
        }
    }

    if dry_run {
        return Ok(json!({
            "outcome": "eligible",
            "sessionId": conversation_id,
        }));
    }

    let mut cmd = Command::new(agy_bin);
    let _ = crate::env::scrub_command(&mut cmd);
    cmd.args(["conversations", "clean", "--yes", conversation_id])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let output = match cmd.output() {
        Ok(out) => out,
        Err(e) => {
            return Ok(json!({
                "outcome": "partial_failure",
                "code": "agy_spawn_failed",
                "sessionId": conversation_id,
                "detail": format!("Failed to spawn {agy_bin} conversations clean: {e}"),
            }));
        }
    };

    if output.status.success() {
        let disposed = json!({
            "version": 1,
            "provider": "google",
            "conversationId": conversation_id,
            "disposedAt": chrono::Utc::now().to_rfc3339(),
            "outcome": "disposed",
        });
        crate::provider_io::write_json_atomic(&receipt_path, &disposed)?;
        return Ok(json!({
            "outcome": "disposed",
            "sessionId": conversation_id,
        }));
    }

    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    let combined = format!("{stderr} {stdout}").to_ascii_lowercase();
    if combined.contains("not found")
        || combined.contains("no conversation")
        || combined.contains("does not exist")
    {
        let disposed = json!({
            "version": 1,
            "provider": "google",
            "conversationId": conversation_id,
            "disposedAt": chrono::Utc::now().to_rfc3339(),
            "outcome": "not_found",
        });
        crate::provider_io::write_json_atomic(&receipt_path, &disposed)?;
        return Ok(json!({
            "outcome": "not_found",
            "code": "conversation_not_found",
            "sessionId": conversation_id,
            "detail": if !stderr.is_empty() { stderr } else { stdout },
        }));
    }
    if combined.contains("unknown command") || combined.contains("unrecognized") {
        return Ok(json!({
            "outcome": "unsupported",
            "code": "agy_cli_unsupported",
            "sessionId": conversation_id,
            "detail": if !stderr.is_empty() { stderr } else { stdout },
        }));
    }

    Ok(json!({
        "outcome": "partial_failure",
        "code": "agy_clean_failed",
        "sessionId": conversation_id,
        "detail": if !stderr.is_empty() { stderr } else { stdout },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn validates_gemini_slug_and_parses_stream_json_turn() {
        assert!(is_valid_gemini_model("gemini-4-neon"));
        assert!(is_valid_gemini_model("gemini-2.5-pro"));
        assert!(!is_valid_gemini_model("gpt-6.3-astra"));
        assert!(!is_valid_gemini_model("gemini-"));

        let dir = tempdir().unwrap();
        let events = dir.path().join("events.jsonl");
        let conv = "12345678-1234-1234-1234-123456789abc";
        fs::write(
            &events,
            format!(
                "{}\n{}\n{}\n",
                json!({"event":"init","conversation_id":conv,"init":{"model":"gemini-4-neon","permission_mode":"request-review"}}),
                json!({"event":"step_update","step_update":{"conversation_id":conv,"step_type":"user_input","state":"DONE"}}),
                json!({"event":"result","result":{"conversation_id":conv,"status":"SUCCESS","response":"Reviewed cleanly."}}),
            ),
        )
        .unwrap();

        let summary = read_turn(&events, "gemini-4-neon", None, "request-review").unwrap();
        assert_eq!(summary.id, conv);
        assert_eq!(summary.response, "Reviewed cleanly.");
        assert!(!summary.tool_failed);
        assert!(summary.recovered_tool_errors.is_empty());

        // Non-interactive envelopes match strictly and fail closed on mismatch.
        fs::write(
            &events,
            format!(
                "{}\n{}\n{}\n",
                json!({"event":"init","conversation_id":conv,"init":{"model":"gemini-4-neon","permission_mode":"strict"}}),
                json!({"event":"step_update","step_update":{"conversation_id":conv,"step_type":"user_input","state":"DONE"}}),
                json!({"event":"result","result":{"conversation_id":conv,"status":"SUCCESS","response":"Strict read-only."}}),
            ),
        )
        .unwrap();
        assert_eq!(
            read_turn(&events, "gemini-4-neon", None, "strict")
                .unwrap()
                .response,
            "Strict read-only."
        );
        assert!(read_turn(&events, "gemini-4-neon", None, "request-review").is_err());
        assert_eq!(validate_tool_permission("always-proceed").unwrap(), "always-proceed");
        assert!(validate_tool_permission("yolo").is_err());
    }

    #[test]
    fn recovered_tool_errors_do_not_fail_a_completed_turn() {
        let dir = tempdir().unwrap();
        let events = dir.path().join("events.jsonl");
        let conv = "12345678-1234-1234-1234-123456789abc";
        let tool_step = |state: &str| {
            json!({"event":"step_update","step_update":{"conversation_id":conv,
                "step_type":"run_command","state":state,
                "tool_info":{"error":"exit status 1"}}})
        };
        let write = |steps: &[Value], result: &str| {
            let mut lines = vec![
                json!({"event":"init","conversation_id":conv,"init":{"model":"gemini-4-neon","permission_mode":"request-review"}}),
                json!({"event":"step_update","step_update":{"conversation_id":conv,"step_type":"user_input","state":"DONE"}}),
            ];
            lines.extend_from_slice(steps);
            lines.push(json!({"event":"result","result":{"conversation_id":conv,"status":result,"response":"Done."}}));
            let body: Vec<_> = lines.iter().map(Value::to_string).collect();
            fs::write(&events, body.join("\n")).unwrap();
        };

        // ACTIVE then DONE updates for one failed tool step yield one diagnostic.
        write(&[tool_step("ACTIVE"), tool_step("DONE")], "SUCCESS");
        let summary = read_turn(&events, "gemini-4-neon", None, "request-review").unwrap();
        assert!(!summary.tool_failed);
        assert_eq!(
            summary.recovered_tool_errors,
            [json!({"stepType": "run_command", "error": "exit status 1"})]
        );

        // Abnormal step states still fail the turn.
        write(&[tool_step("CANCELED")], "SUCCESS");
        assert!(
            read_turn(&events, "gemini-4-neon", None, "request-review")
                .unwrap()
                .tool_failed
        );

        // Without a successful terminal result nothing is forgiven.
        write(&[tool_step("DONE")], "ERROR");
        assert!(read_turn(&events, "gemini-4-neon", None, "request-review").is_err());
    }

    #[test]
    fn route_override_matcher_covers_direct_and_gateway_vars() {
        for key in [
            "GEMINI_API_KEY",
            "google_api_key",
            "AGY_ADC_AUTH",
            "AGY_LLM_GATEWAY_URL",
            "AGY_LLM_GATEWAY_API_KEY",
            "AGY_LLM_GATEWAY_WIRE_PROTOCOL",
            "agy_llm_gateway_models",
            "AGY_LLM_GATEWAY_TIER_PRO",
        ] {
            assert!(crate::env::is_scrubbed_env_key(key), "expected override match for {key}");
        }
        for key in ["PATH", "HOME", "AGY_ACCOUNT", "AGY_LLM_GATEWAY"] {
            assert!(!crate::env::is_scrubbed_env_key(key), "unexpected override match for {key}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn google_dispose_enforces_uuid_lineage_lock_and_idempotent_receipt() {
        use std::os::unix::fs::PermissionsExt;

        let tmp = tempdir().unwrap();
        let run_dir = tmp.path().join("runner");
        let lineage = tmp.path().join("lineage");
        fs::create_dir_all(&run_dir).unwrap();
        fs::create_dir_all(&lineage).unwrap();

        let conv = "12345678-1234-1234-1234-123456789abc";
        let log_file = tmp.path().join("agy-calls.log");
        let fake_agy = tmp.path().join("fake-agy");
        fs::write(
            &fake_agy,
            format!("#!/bin/sh\necho \"$*\" >> \"{}\"\nexit 0\n", log_file.display()),
        )
        .unwrap();
        fs::set_permissions(&fake_agy, fs::Permissions::from_mode(0o755)).unwrap();

        // Empty or non-UUID id MUST be rejected before touching agy.
        assert!(dispose_google_session(&run_dir, "", None, fake_agy.to_str().unwrap(), false).is_err());
        assert!(dispose_google_session(&run_dir, "not-a-uuid", None, fake_agy.to_str().unwrap(), false).is_err());

        crate::provider_io::write_json_atomic(
            &run_dir.join("intent.json"),
            &json!({"provider": "antigravity", "model": "gemini-4-neon", "lineage": lineage}),
        )
        .unwrap();
        crate::provider_io::write_json_atomic(
            &run_dir.join("completion.json"),
            &json!({"provider": "antigravity", "conversationId": conv, "ok": true}),
        )
        .unwrap();

        // Live lineage owner.json PID must return still_active.
        crate::provider_io::write_json_atomic(
            &lineage.join("owner.json"),
            &json!({"pid": std::process::id(), "dir": run_dir}),
        )
        .unwrap();
        let active =
            dispose_google_session(&run_dir, conv, None, fake_agy.to_str().unwrap(), false)
                .unwrap();
        assert_eq!(active["outcome"], "still_active");
        assert_eq!(active["code"], "owner_running");
        fs::remove_file(lineage.join("owner.json")).unwrap();

        // Dry-run returns eligible without calling agy.
        let dry =
            dispose_google_session(&run_dir, conv, None, fake_agy.to_str().unwrap(), true).unwrap();
        assert_eq!(dry["outcome"], "eligible");
        assert!(!log_file.exists());

        // Apply passes exact single UUID to `agy conversations clean --yes <id>`.
        let applied =
            dispose_google_session(&run_dir, conv, None, fake_agy.to_str().unwrap(), false)
                .unwrap();
        assert_eq!(applied["outcome"], "disposed");
        assert_eq!(
            fs::read_to_string(&log_file).unwrap().trim(),
            format!("conversations clean --yes {conv}")
        );

        // Repeat call is idempotent via .disposed.json.
        let repeat =
            dispose_google_session(&run_dir, conv, None, fake_agy.to_str().unwrap(), false)
                .unwrap();
        assert_eq!(repeat["outcome"], "disposed");
        assert_eq!(repeat["code"], "already_disposed");
        assert_eq!(fs::read_to_string(&log_file).unwrap().lines().count(), 1);
    }
}
