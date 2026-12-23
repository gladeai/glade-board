pub mod antigravity;
pub mod claude_code;
pub mod codex;
pub mod copilot;
pub mod engine;
pub mod jsonl;
pub mod paths;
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

fn run_read(args: &[String]) -> Result<(), String> {
    let mut cfg = SessionsConfig::default();
    let mut opts = ReadTranscriptOptions::default();
    let mut json = false;
    let mut positional: Vec<String> = Vec::new();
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
            "--cursor" | "--before" => {
                let flag = args[i].clone();
                opts.before = Some(take_val(args, &mut i, &flag)?);
            }
            "--after" => {
                opts.after = Some(take_val(args, &mut i, "--after")?);
            }
            "--limit" => {
                let raw = take_val(args, &mut i, "--limit")?;
                opts.limit = Some(
                    raw.parse::<usize>()
                        .map_err(|_| format!("invalid --limit value: {raw}"))?,
                );
            }
            "--include-activity" => {
                opts.include_activity = true;
                i += 1;
            }
            other if other.starts_with("--") => {
                return Err(format!("unknown sessions read flag: {other}"));
            }
            other => {
                positional.push(other.to_string());
                i += 1;
            }
        }
    }

    let [provider, native_id] = positional.as_slice() else {
        return Err("use glade-worker sessions read [--json] <provider> <nativeId>".to_string());
    };

    let mut engine = SessionEngine::new(cfg);
    let result = engine.read_transcript(provider, native_id, &opts);
    if json {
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
