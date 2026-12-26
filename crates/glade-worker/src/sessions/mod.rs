pub mod antigravity;
pub mod claude_code;
pub mod codex;
pub mod copilot;
pub mod engine;
pub mod jsonl;
pub mod paths;
pub mod scrub;
pub mod sqlite_watermark;
pub mod types;

use engine::{SessionEngine, SessionsConfig};
use std::{
    io::{self, Write},
    path::PathBuf,
};
use types::{ListSessionsOptions, ReadTranscriptOptions};

const DEFAULT_DEBOUNCE_MS: u64 = 150;
const DEFAULT_RESCAN_MS: u64 = 15_000;

fn sessions_usage() -> &'static str {
    "Usage:\n  glade-worker sessions list [--json] [--machine-id ID] [--max-age-ms N] [--now-ms N] [--limit N] [--provider antigravity|claude-code|codex|copilot|vscode-copilot] [--exclude-claude ID] [--exclude-codex ID] [--exclude-copilot ID] [--antigravity-db PATH] [--antigravity-brain-dir PATH] [--claude-dir PATH] [--codex-dir PATH] [--copilot-dir PATH] [--glade-board-home PATH] [--glade-board-runs-dir PATH]\n  glade-worker sessions read [--json] <provider> <nativeId> [--machine-id ID] [--cursor CUR] [--before CUR] [--after CUR] [--limit N] [--include-activity] [root overrides...]\n  glade-worker sessions watch [--json] [--since CURSOR] [--debounce-ms N] [--rescan-ms N] [--machine-id ID] [--max-age-ms N] [--limit N] [--provider ...] [root overrides...]"
}

fn take_val(args: &[String], index: &mut usize, flag: &str) -> Result<String, String> {
    let val = args
        .get(*index + 1)
        .ok_or_else(|| format!("{flag} requires a value"))?;
    if val.starts_with("--") {
        return Err(format!("{flag} requires a value (got flag {val:?})"));
    }
    *index += 2;
    Ok(val.clone())
}

fn parse_common_flag(
    args: &[String],
    index: &mut usize,
    cfg: &mut SessionsConfig,
) -> Result<bool, String> {
    match args[*index].as_str() {
        "--machine-id" => {
            cfg.machine_id = Some(take_val(args, index, "--machine-id")?);
            Ok(true)
        }
        "--provider" => {
            let raw = take_val(args, index, "--provider")?;
            for item in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                match item {
                    "antigravity" | "claude-code" | "codex" | "copilot" | "vscode-copilot" => {
                        cfg.enabled_providers.insert(item.to_string());
                    }
                    other => {
                        return Err(format!(
                            "unknown --provider {other:?} (expected antigravity, claude-code, codex, copilot, or vscode-copilot)"
                        ));
                    }
                }
            }
            Ok(true)
        }
        "--antigravity-db" => {
            cfg.antigravity_db = Some(PathBuf::from(take_val(args, index, "--antigravity-db")?));
            Ok(true)
        }
        "--antigravity-brain-dir" => {
            cfg.antigravity_brain_dir = Some(PathBuf::from(take_val(
                args,
                index,
                "--antigravity-brain-dir",
            )?));
            Ok(true)
        }
        "--claude-dir" => {
            cfg.claude_dir = Some(PathBuf::from(take_val(args, index, "--claude-dir")?));
            Ok(true)
        }
        "--codex-dir" => {
            cfg.codex_dir = Some(PathBuf::from(take_val(args, index, "--codex-dir")?));
            Ok(true)
        }
        "--copilot-dir" => {
            cfg.copilot_dir = Some(PathBuf::from(take_val(args, index, "--copilot-dir")?));
            Ok(true)
        }
        "--glade-board-home" => {
            cfg.glade_board_home =
                Some(PathBuf::from(take_val(args, index, "--glade-board-home")?));
            Ok(true)
        }
        "--glade-board-runs-dir" => {
            cfg.glade_board_runs_dir = Some(PathBuf::from(take_val(
                args,
                index,
                "--glade-board-runs-dir",
            )?));
            Ok(true)
        }
        "--exclude-claude" => {
            let raw = take_val(args, index, "--exclude-claude")?;
            for id in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                cfg.exclude_claude_ids.insert(id.to_string());
            }
            Ok(true)
        }
        "--exclude-codex" => {
            let raw = take_val(args, index, "--exclude-codex")?;
            for id in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                cfg.exclude_codex_ids.insert(id.to_string());
            }
            Ok(true)
        }
        "--exclude-copilot" => {
            let raw = take_val(args, index, "--exclude-copilot")?;
            for id in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
                cfg.exclude_copilot_ids.insert(id.to_string());
            }
            Ok(true)
        }
        _ => Ok(false),
    }
}

pub fn run(args: &[String]) -> Result<(), String> {
    let Some((sub, rest)) = args.split_first() else {
        return Err(sessions_usage().to_string());
    };
    match sub.as_str() {
        "--help" | "-h" | "help" => {
            println!("{}", sessions_usage());
            Ok(())
        }
        "list" => run_list(rest),
        "read" => run_read(rest),
        "watch" => run_watch(rest),
        other => Err(format!(
            "unknown sessions subcommand: {other}\n{}",
            sessions_usage()
        )),
    }
}

fn run_list(args: &[String]) -> Result<(), String> {
    let mut cfg = SessionsConfig::default();
    let mut opts = ListSessionsOptions::default();
    let mut json = false;
    let mut i = 0;

    while i < args.len() {
        if parse_common_flag(args, &mut i, &mut cfg)? {
            continue;
        }
        match args[i].as_str() {
            "--json" => {
                json = true;
                i += 1;
            }
            "--max-age-ms" => {
                let raw = take_val(args, &mut i, "--max-age-ms")?;
                opts.max_age_ms = Some(
                    raw.parse::<i64>()
                        .map_err(|_| format!("invalid --max-age-ms value: {raw}"))?,
                );
            }
            "--now-ms" => {
                let raw = take_val(args, &mut i, "--now-ms")?;
                opts.now_ms = Some(
                    raw.parse::<i64>()
                        .map_err(|_| format!("invalid --now-ms value: {raw}"))?,
                );
            }
            "--limit" => {
                let raw = take_val(args, &mut i, "--limit")?;
                opts.limit = Some(
                    raw.parse::<usize>()
                        .map_err(|_| format!("invalid --limit value: {raw}"))?,
                );
            }
            other => return Err(format!("unknown sessions list flag: {other}")),
        }
    }

    let mut engine = SessionEngine::new(cfg);
    let response = engine.list_sessions(&opts);
    if json {
        let out = serde_json::to_string(&response)
            .map_err(|e| format!("failed to serialize sessions list: {e}"))?;
        println!("{out}");
    } else {
        for s in &response.sessions {
            println!(
                "{}\t{}\t{}\t{}",
                s.r#ref.host, s.r#ref.native_id, s.updated_at, s.title
            );
        }
    }
    Ok(())
}

struct ParsedReadArgs {
    cfg: SessionsConfig,
    opts: ReadTranscriptOptions,
    json: bool,
    provider: String,
    native_id: String,
}

fn parse_read_args(args: &[String]) -> Result<ParsedReadArgs, String> {
    let mut cfg = SessionsConfig::default();
    let mut opts = ReadTranscriptOptions::default();
    let mut json = false;
    let mut positional: Vec<String> = Vec::new();
    let mut end_of_flags = false;
    let mut i = 0;

    while i < args.len() {
        if !end_of_flags {
            if args[i] == "--" {
                end_of_flags = true;
                i += 1;
                continue;
            }
            if parse_common_flag(args, &mut i, &mut cfg)? {
                continue;
            }
            match args[i].as_str() {
                "--json" => {
                    json = true;
                    i += 1;
                    continue;
                }
                "--cursor" | "--before" => {
                    let flag = args[i].clone();
                    opts.before = Some(take_val(args, &mut i, &flag)?);
                    continue;
                }
                "--after" => {
                    opts.after = Some(take_val(args, &mut i, "--after")?);
                    continue;
                }
                "--limit" => {
                    let raw = take_val(args, &mut i, "--limit")?;
                    opts.limit = Some(
                        raw.parse::<usize>()
                            .map_err(|_| format!("invalid --limit value: {raw}"))?,
                    );
                    continue;
                }
                "--include-activity" => {
                    opts.include_activity = true;
                    opts.omit_work = false;
                    i += 1;
                    continue;
                }
                "--omit-work" | "--no-include-activity" => {
                    opts.omit_work = true;
                    opts.include_activity = false;
                    i += 1;
                    continue;
                }
                other if other.starts_with('-') => {
                    return Err(format!("unknown sessions read flag: {other}"));
                }
                _ => {}
            }
        }

        let token = &args[i];
        if token.starts_with('-') {
            return Err(format!(
                "invalid positional argument starting with '-': {token}"
            ));
        }
        positional.push(token.clone());
        i += 1;
    }

    let [provider, native_id] = positional.as_slice() else {
        return Err(
            "use glade-worker sessions read [--json] [options] -- <provider> <nativeId>"
                .to_string(),
        );
    };

    Ok(ParsedReadArgs {
        cfg,
        opts,
        json,
        provider: provider.clone(),
        native_id: native_id.clone(),
    })
}

fn run_read(args: &[String]) -> Result<(), String> {
    let parsed = parse_read_args(args)?;
    let mut engine = SessionEngine::new(parsed.cfg);
    let result = engine.read_transcript(&parsed.provider, &parsed.native_id, &parsed.opts);
    if parsed.json {
        let out = serde_json::to_string(&result)
            .map_err(|e| format!("failed to serialize transcript result: {e}"))?;
        println!("{out}");
    } else {
        match result {
            types::TranscriptResult::Ok { page } => {
                for turn in page.turns {
                    println!("[{}] {}: {}", turn.at, turn.author, turn.text);
                }
            }
            other => {
                let out = serde_json::to_string(&other).unwrap_or_default();
                println!("{out}");
            }
        }
    }
    Ok(())
}

fn run_watch(args: &[String]) -> Result<(), String> {
    let mut cfg = SessionsConfig::default();
    let mut opts = ListSessionsOptions::default();
    let mut since: Option<String> = None;
    let mut debounce_ms = DEFAULT_DEBOUNCE_MS;
    let mut rescan_ms = DEFAULT_RESCAN_MS;
    let mut i = 0;

    while i < args.len() {
        if parse_common_flag(args, &mut i, &mut cfg)? {
            continue;
        }
        match args[i].as_str() {
            "--json" => {
                i += 1;
            }
            "--since" => {
                since = Some(take_val(args, &mut i, "--since")?);
            }
            "--debounce-ms" => {
                let raw = take_val(args, &mut i, "--debounce-ms")?;
                debounce_ms = raw
                    .parse::<u64>()
                    .map_err(|_| format!("invalid --debounce-ms value: {raw}"))?;
            }
            "--rescan-ms" => {
                let raw = take_val(args, &mut i, "--rescan-ms")?;
                rescan_ms = raw
                    .parse::<u64>()
                    .map_err(|_| format!("invalid --rescan-ms value: {raw}"))?;
            }
            "--max-age-ms" => {
                let raw = take_val(args, &mut i, "--max-age-ms")?;
                opts.max_age_ms = Some(
                    raw.parse::<i64>()
                        .map_err(|_| format!("invalid --max-age-ms value: {raw}"))?,
                );
            }
            "--now-ms" => {
                let raw = take_val(args, &mut i, "--now-ms")?;
                opts.now_ms = Some(
                    raw.parse::<i64>()
                        .map_err(|_| format!("invalid --now-ms value: {raw}"))?,
                );
            }
            "--limit" => {
                let raw = take_val(args, &mut i, "--limit")?;
                opts.limit = Some(
                    raw.parse::<usize>()
                        .map_err(|_| format!("invalid --limit value: {raw}"))?,
                );
            }
            other => return Err(format!("unknown sessions watch flag: {other}")),
        }
    }

    let mut engine = SessionEngine::new(cfg);
    let stdout = io::stdout();
    let mut handle = stdout.lock();
    let res = engine.watch_stream(&opts, since.as_deref(), debounce_ms, rescan_ms, &mut handle);
    let _ = handle.flush();
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(items: &[&str]) -> Vec<String> {
        items.iter().map(|v| (*v).to_string()).collect()
    }

    #[test]
    fn parse_read_args_honors_double_dash_and_rejects_flag_confusion() {
        let ok = parse_read_args(&s(&[
            "--json",
            "--machine-id",
            "mac:workstation",
            "--",
            "codex",
            "thr-123",
        ]))
        .expect("should parse valid args after --");
        assert!(ok.json);
        assert_eq!(ok.cfg.machine_id.as_deref(), Some("mac:workstation"));
        assert_eq!(ok.provider, "codex");
        assert_eq!(ok.native_id, "thr-123");

        // Positional starting with '-' after '--' is rejected (A8)
        let err_after_dd = parse_read_args(&s(&["--json", "--", "codex", "--codex-dir"]))
            .err()
            .expect("must reject leading-dash positional");
        assert!(err_after_dd.contains("starting with '-'"));

        // Without '--', a flag-shaped nativeId cannot smuggle root overrides into positionals
        let err_smuggle =
            parse_read_args(&s(&["--json", "codex", "--codex-dir", "--machine-id", "m1"]))
                .err()
                .expect("must reject flag-shaped nativeId swallowing next flag");
        assert!(err_smuggle.contains("requires a value"));

        // Verify --omit-work flag parses cleanly
        let omit = parse_read_args(&s(&["--json", "--omit-work", "--", "codex", "thr-123"]))
            .expect("should parse --omit-work");
        assert!(omit.opts.omit_work);
        assert!(!omit.opts.include_activity);
    }
}
