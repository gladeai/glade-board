use super::{
    AgentHostChatMeta, CopilotProvider, RUNNING_FRESHNESS_MS, TAIL_SCAN_MAX_BYTES,
    extract_owner_session_id, is_inside_root, open_readonly, read_byte_range,
};
use crate::sessions::types::{
    BlockerKind, EndingSource, PendingPromptProjection, PromptKind, SessionActivity,
    SessionBlocker, SessionEndingProjection, SessionStatus, TurnOutcome, epoch_ms_to_iso,
    parse_iso_to_ms, system_time_to_ms,
};
use serde_json::Value;
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CopilotTailInspection {
    pub status: SessionStatus,
    pub status_detail: Option<String>,
    pub ending: SessionEndingProjection,
    pub last_turn_duration_ms: Option<u64>,
    pub error_retry_count: Option<u32>,
}

pub(super) struct LocalTurn {
    id: String,
    event_id: Option<String>,
    matched: bool,
    end_ms: i64,
    duration: Option<u64>,
    ending: SessionEndingProjection,
}

impl CopilotProvider {
    pub(super) fn agent_data_dir(&self) -> Option<PathBuf> {
        let parent = self.agent_host_db_path.parent()?;
        let root = if parent.ends_with("User/globalStorage") {
            parent.parent()?.parent()?
        } else {
            parent
        };
        Some(root.join("agentSessionData"))
    }

    pub(super) fn local_turn_db(&self, meta: &AgentHostChatMeta) -> Option<PathBuf> {
        let owner = extract_owner_session_id(meta.native_href.as_deref()?)?;
        let root = self.agent_data_dir()?;
        let path = root.join(owner).join("session.db");
        is_inside_root(&root, &path).or_else(|| {
            self.host_has_local_turns
                .then(|| self.agent_host_db_path.clone())
        })
    }

    pub(super) fn read_local_turn(&self, meta: &AgentHostChatMeta) -> Option<LocalTurn> {
        let conn = open_readonly(&self.local_turn_db(meta)?).ok()?;
        // local_turns is a sparse overlay, not the entire conversation. Never search
        // backwards for an error, or apply a sibling chat's overlay to this chat.
        let (id, state, start, duration, message) = conn.query_row(
            "SELECT turn_id, json_extract(payload, '$.state'), json_extract(payload, '$.startedAt'),
                    json_extract(payload, '$.duration'),
                    substr(coalesce(json_extract(payload, '$.responseParts[#-1].error.message'),
                                    json_extract(payload, '$.error.message')), 1, 4096)
             FROM local_turns WHERE chat_uri = ?1 ORDER BY seq DESC LIMIT 1",
            [&meta.chat_uri],
            |r| Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<i64>>(3)?,
                r.get::<_, Option<String>>(4)?,
            )),
        ).ok()?;
        let end_ms = parse_iso_to_ms(&start)?.checked_add(duration.unwrap_or(0).max(0))?;
        let outcome = match state.as_str() {
            "error" | "failed" => TurnOutcome::Failed,
            "cancelled" | "canceled" | "aborted" => TurnOutcome::Aborted,
            "completed" | "complete" => TurnOutcome::Completed,
            "timed_out" => TurnOutcome::TimedOut,
            _ => TurnOutcome::Unknown,
        };
        let event_id = conn
            .query_row("SELECT event_id FROM turns WHERE id = ?1", [&id], |row| {
                row.get(0)
            })
            .ok();
        let mut ending = SessionEndingProjection::new(
            EndingSource::AhpLocalTurns,
            epoch_ms_to_iso(end_ms),
            Some(id.clone()),
            if outcome == TurnOutcome::Unknown {
                SessionActivity::Idle
            } else {
                SessionActivity::Ended
            },
            outcome,
        );
        if matches!(outcome, TurnOutcome::Failed | TurnOutcome::TimedOut) {
            ending = ending.with_error(message.as_deref().unwrap_or("Turn failed"));
        }
        Some(LocalTurn {
            id,
            event_id,
            matched: false,
            end_ms,
            duration: duration.and_then(|n| n.try_into().ok()),
            ending,
        })
    }
}

fn text<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn tool_prompt(data: &Value, at: i64) -> Option<PendingPromptProjection> {
    let args = &data["arguments"];
    let kind = match text(data, "toolName")? {
        "ask_user" => PromptKind::AskUser,
        "desktop_handoff" => PromptKind::DesktopHandoff,
        "desktop_request" | "glade-desktop-desktop_request" if args["kind"] == "handoff" => {
            PromptKind::DesktopHandoff
        }
        _ => return None,
    };
    let field = args["requestedSchema"]["properties"]
        .as_object()
        .and_then(|p| p.values().next())
        .unwrap_or(args);
    let title = text(field, "title")
        .or_else(|| text(args, "message"))
        .or_else(|| text(args, "question"))
        .or_else(|| text(args, "reason"))
        .unwrap_or("Waiting for your answer");
    let multi = field["type"] == "array" || args["multiSelect"] == true;
    let choices = if field["items"].is_object() {
        &field["items"]
    } else {
        field
    };
    let options = ["oneOf", "anyOf", "enumNames", "enum", "options", "choices"]
        .iter()
        .find_map(|key| choices[key].as_array())
        .map(|items| {
            items
                .iter()
                .take(32)
                .filter_map(|v| {
                    v.as_str()
                        .or_else(|| text(v, "title"))
                        .or_else(|| text(v, "label"))
                        .or_else(|| text(v, "const"))
                        .map(str::to_owned)
                })
                .collect()
        });
    Some(PendingPromptProjection {
        kind,
        tool_call_id: text(data, "toolCallId").map(str::to_owned),
        title: title.into(),
        options,
        multi_select: (kind == PromptKind::AskUser).then_some(multi),
        raised_at: epoch_ms_to_iso(at),
    })
}

#[derive(Default)]
struct SdkTail {
    turn_id: Option<String>,
    started: Option<i64>,
    duration: Option<u64>,
    at: Option<i64>,
    terminal: Option<TurnOutcome>,
    shutdown: bool,
    error: Option<String>,
    error_count: u32,
    consecutive_errors: u32,
    prompts: Vec<(String, PendingPromptProjection)>,
}

impl SdkTail {
    fn progress(&mut self) {
        self.terminal = None;
        self.shutdown = false;
        self.error = None;
        self.consecutive_errors = 0;
    }

    fn apply(&mut self, event: &Value, at: i64, overlay: &mut Option<LocalTurn>) {
        if event["agentId"].is_string() {
            return;
        }
        let data = &event["data"];
        let call_id = text(data, "toolCallId");
        let request_id = text(data, "requestId");
        let ty = event["type"].as_str().unwrap_or_default();
        let mut progress = false;
        match ty {
            "user.message" => {
                let client = text(data, "clientTurnId");
                let id = text(event, "id");
                if let Some(local) = overlay {
                    // AHP starts before SDK delivery, and the abort/turn_end cleanup
                    // may arrive after failure. Prefer correlated IDs over timestamps.
                    let same = client
                        .map(|c| c == local.id)
                        .or_else(|| id.zip(local.event_id.as_deref()).map(|(a, b)| a == b));
                    if local.matched || (same != Some(true) && at > local.end_ms) {
                        *overlay = None;
                    } else {
                        local.matched = same == Some(true);
                    }
                }
                *self = Self {
                    turn_id: client
                        .or(id)
                        .or_else(|| text(data, "turnId"))
                        .map(str::to_owned),
                    started: Some(at),
                    duration: self.duration,
                    ..Self::default()
                };
            }
            "assistant.turn_start" => {
                if self.shutdown {
                    return;
                }
                self.started.get_or_insert(at);
                self.prompts.clear();
                self.terminal = None;
                self.error = None;
                if self.turn_id.is_none() {
                    self.turn_id = text(data, "turnId").map(str::to_owned);
                }
                progress = true;
            }
            "session.resume" | "session.start" => {
                self.shutdown = false;
                return;
            }
            "assistant.message" => {
                self.progress();
                progress = true;
            }
            "permission.requested" => {
                let request = &data["permissionRequest"];
                let title = text(request, "title")
                    .map(str::to_owned)
                    .or_else(|| {
                        text(request, "toolName").map(|name| format!("Waiting to approve {name}"))
                    })
                    .unwrap_or_else(|| "Waiting for approval".into());
                let key = request_id.or(call_id).unwrap_or_default();
                self.prompts.retain(|(id, _)| id != key);
                self.prompts.push((
                    key.into(),
                    PendingPromptProjection {
                        kind: PromptKind::Permission,
                        tool_call_id: call_id
                            .or_else(|| text(request, "toolCallId"))
                            .or(request_id)
                            .map(str::to_owned),
                        title,
                        options: None,
                        multi_select: None,
                        raised_at: epoch_ms_to_iso(at),
                    },
                ));
                self.progress();
                progress = true;
            }
            "tool.execution_start" => {
                if let Some(prompt) = tool_prompt(data, at) {
                    let key = call_id.unwrap_or_default();
                    self.prompts.retain(|(id, _)| id != key);
                    self.prompts.push((key.into(), prompt));
                }
                self.progress();
                progress = true;
            }
            "tool.execution_complete" | "permission.completed" | "human_response.recorded" => {
                self.prompts.retain(|(key, p)| {
                    if call_id.is_none() && request_id.is_none() {
                        return ty != "human_response.recorded";
                    }
                    Some(key.as_str()) != request_id
                        && !call_id.is_some_and(|id| Some(id) == p.tool_call_id.as_deref())
                });
                if ty != "human_response.recorded" && (self.terminal.is_some() || self.shutdown) {
                    return;
                }
                self.progress();
                progress = ty == "human_response.recorded";
            }
            "session.error" => {
                self.error_count = self.error_count.saturating_add(1);
                self.consecutive_errors = self.consecutive_errors.saturating_add(1);
                self.error = Some(text(data, "message").unwrap_or("Session failed").into());
                self.prompts.clear();
                self.terminal = None;
                progress = true;
            }
            "assistant.turn_end" => {
                if let Some(start) = self.started.take()
                    && at >= start
                {
                    self.duration = Some((at - start) as u64);
                }
                self.prompts.clear();
                if self.terminal.is_some() || self.shutdown {
                    return;
                }
                self.terminal = Some(if self.error.is_some() {
                    TurnOutcome::Failed
                } else {
                    TurnOutcome::Completed
                });
                progress = true;
            }
            "abort" => {
                self.progress();
                self.started = None;
                self.prompts.clear();
                self.terminal = Some(TurnOutcome::Aborted);
            }
            "session.shutdown" => {
                self.prompts.clear();
                self.started = None;
                self.shutdown = true;
                if self.terminal.is_some() {
                    return;
                }
            }
            _ => return,
        }
        if progress
            && let Some(local) = overlay
            && at > local.end_ms
            && (!local.matched || ty == "human_response.recorded")
        {
            *overlay = None;
        }
        self.at = Some(at);
    }

    fn project(self, fresh: bool, fallback: &str) -> SessionEndingProjection {
        let running = fresh
            && !self.shutdown
            && self.at.is_some()
            && self.terminal.is_none()
            && (self.error.is_none() || self.consecutive_errors >= 2);
        let activity = if running {
            SessionActivity::Running
        } else if self.shutdown || self.terminal.is_some() || self.error.is_some() {
            SessionActivity::Ended
        } else {
            SessionActivity::Idle
        };
        let outcome = self
            .terminal
            .unwrap_or(if !running && self.error.is_some() {
                TurnOutcome::Failed
            } else {
                TurnOutcome::Unknown
            });
        let mut ending = SessionEndingProjection::new(
            EndingSource::CopilotSdkJsonl,
            self.at
                .map(epoch_ms_to_iso)
                .unwrap_or_else(|| fallback.to_owned()),
            self.turn_id,
            activity,
            outcome,
        );
        if let Some((_, prompt)) = self.prompts.into_iter().next() {
            ending = ending.with_prompt(prompt);
        } else if self.consecutive_errors >= 2 && running {
            ending.blocker = Some(SessionBlocker {
                kind: BlockerKind::RetryLoop,
                summary: format!("{} consecutive errors", self.consecutive_errors),
                retry_count: Some(self.consecutive_errors),
            });
        } else if let Some(error) = self.error {
            ending = ending.with_error(&error);
        }
        ending
    }
}

pub fn inspect_copilot_tail(events_path: &Path, now: i64) -> CopilotTailInspection {
    inspect_tail(events_path, now, &epoch_ms_to_iso(0), None)
}

pub(super) fn inspect_tail(
    events_path: &Path,
    now: i64,
    fallback: &str,
    mut overlay: Option<LocalTurn>,
) -> CopilotTailInspection {
    let mut sdk = SdkTail::default();
    let mut fresh = false;
    if let Ok(meta) = fs::metadata(events_path)
        && meta.is_file()
    {
        let mtime = meta.modified().map(system_time_to_ms).unwrap_or(0);
        fresh = now.saturating_sub(mtime) < RUNNING_FRESHNESS_MS;
        // Nested agents share this file. A busy child can push the last lead event
        // out of the normal window; widen only when no lead evidence was found.
        for window in [TAIL_SCAN_MAX_BYTES, 4 * 1024 * 1024] {
            let len = meta.len().min(window);
            let Ok(bytes) = read_byte_range(events_path, meta.len() - len, len) else {
                break;
            };
            let mut malformed = false;
            for line in bytes
                .split(|&b| b == b'\n')
                .skip(usize::from(meta.len() > len))
            {
                if line.trim_ascii().is_empty()
                    || matches!(
                        super::leading_event_type(line),
                        Some(
                            b"hook.start"
                                | b"hook.end"
                                | b"session.binary_asset"
                                | b"session.usage_record"
                        )
                    )
                {
                    continue;
                }
                let Ok(event) = serde_json::from_slice::<Value>(line) else {
                    malformed = true;
                    sdk = SdkTail::default();
                    continue;
                };
                let at = text(&event, "timestamp")
                    .and_then(parse_iso_to_ms)
                    .unwrap_or(mtime);
                sdk.apply(&event, at, &mut overlay);
            }
            if sdk.at.is_some() || len == meta.len() || malformed {
                break;
            }
            if window > TAIL_SCAN_MAX_BYTES
                && overlay.as_ref().is_some_and(|local| mtime > local.end_ms)
            {
                // A truncated tail cannot establish that a historical failure is current.
                overlay = None;
            }
        }
    }
    let (ending, last_turn_duration_ms, error_retry_count) = if let Some(turn) = overlay {
        (turn.ending, turn.duration, None)
    } else {
        let retries = (sdk.error_count > 0).then_some(sdk.error_count);
        let duration = sdk.duration;
        (sdk.project(fresh, fallback), duration, retries)
    };
    CopilotTailInspection {
        status: ending.status(),
        status_detail: ending.status_detail(),
        ending,
        last_turn_duration_ms,
        error_retry_count,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::{copilot::CachedCopilotRow, types::now_ms};
    use rusqlite::Connection;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn ahp_failure_beats_abort_cleanup_but_not_another_chat_or_newer_turn() {
        let dir = tempdir().unwrap();
        let storage = dir.path().join("User/globalStorage");
        let owner = dir.path().join("agentSessionData/owner");
        let sdk = dir.path().join("session-state/sdk");
        for folder in [&storage, &owner, &sdk] {
            fs::create_dir_all(folder).unwrap();
        }
        let host = storage.join("agent-host.db");
        Connection::open(&host).unwrap().execute_batch(r#"
            CREATE TABLE chats_v2(chat_uri, owner_session_uri, origin, archived, provider_data, metadata, tombstoned);
            INSERT INTO chats_v2 VALUES ('chat', 'copilotcli:/owner', NULL, 0, '{"sdkSessionId":"sdk"}', '{}', 0);
        "#).unwrap();
        let db = Connection::open(owner.join("session.db")).unwrap();
        db.execute_batch(r#"
            CREATE TABLE turns(id, event_id);
            INSERT INTO turns VALUES ('request_1', 'user-event');
            CREATE TABLE local_turns(turn_id, chat_uri, seq, payload);
            INSERT INTO local_turns VALUES ('request_1', 'chat', 1,
                '{"state":"error","startedAt":"2026-12-26T12:00:00Z","duration":1500,"responseParts":[{"kind":"error","error":{"message":"The Assisted permissions instructions could not be applied at /srv/private/key token=ghp_123456789012345678901234567890123456"}}]}');
            INSERT INTO local_turns VALUES ('other', 'sidechat', 2,
                '{"state":"completed","startedAt":"2026-12-27T12:00:00Z"}');
        "#).unwrap();
        let mut provider =
            CopilotProvider::new(Some(dir.path().into()), None, None, Default::default())
                .with_agent_host_db_path(host);
        provider.load_agent_host_metadata(now_ms());
        let row = CachedCopilotRow {
            id: "sdk".into(),
            cwd: None,
            repository: None,
            summary: Some("Interactive session".into()),
            created_at: None,
            updated_at: epoch_ms_to_iso(now_ms()),
        };
        let events = sdk.join("events.jsonl");
        let aborted = r#"{"type":"user.message","id":"user-event","timestamp":"2026-12-26T12:00:01Z"}
{"type":"abort","timestamp":"2026-12-26T12:00:02Z"}
{"type":"assistant.turn_end","timestamp":"2026-12-26T12:00:03Z"}
{"type":"session.shutdown","timestamp":"2026-12-26T12:00:04Z"}
"#;
        fs::write(&events, aborted).unwrap();
        let summary = provider
            .build_summary(&row, now_ms())
            .unwrap()
            .into_session_summary("machine");
        assert_eq!(summary.status, SessionStatus::Failed);
        let wire = serde_json::to_value(summary).unwrap();
        let ending = &wire["ending"];
        assert_eq!(
            ending["evidence"],
            json!({"source":"ahp_local_turns","turnId":"request_1","recordedAt":"2026-12-26T12:00:01.500Z","supersedesPriorTurns":true})
        );
        assert_eq!(ending["lastTurnOutcome"], "failed");
        assert_eq!(ending["blocker"]["kind"], "error");
        let msg = ending["blocker"]["summary"].as_str().unwrap();
        assert!(msg.starts_with("The Assisted permissions instructions"));
        assert!(!msg.contains("/srv") && !msg.contains("ghp_"));

        for (event, expected) in [
            ("assistant.turn_end", TurnOutcome::Completed),
            ("abort", TurnOutcome::Aborted),
        ] {
            fs::write(
                &events,
                format!(
                    "{aborted}{}\n{}\n",
                    json!({"type":"user.message","timestamp":"2026-12-26T12:01:00Z","id":"next"}),
                    json!({"type":event,"timestamp":"2026-12-26T12:01:01Z"})
                ),
            )
            .unwrap();
            let ending = provider
                .build_summary(&row, now_ms())
                .unwrap()
                .ending
                .unwrap();
            assert_eq!(ending.evidence.source, EndingSource::CopilotSdkJsonl);
            assert_eq!(ending.last_turn_outcome, expected);
            assert!(ending.blocker.is_none());
        }
    }

    #[test]
    fn nested_activity_cannot_hide_the_lead_ending() {
        let dir = tempdir().unwrap();
        let events = dir.path().join("events.jsonl");
        let child = json!({"type":"assistant.message", "agentId":"nested", "data":{"content":"x".repeat(TAIL_SCAN_MAX_BYTES as usize)}});
        fs::write(
            &events,
            format!("{}\n{child}\n", json!({"type":"assistant.turn_end"})),
        )
        .unwrap();
        assert_eq!(
            inspect_copilot_tail(&events, now_ms())
                .ending
                .last_turn_outcome,
            TurnOutcome::Completed
        );
    }

    #[test]
    fn pending_schema_labels_and_tool_lifecycle_are_turn_scoped() {
        let dir = tempdir().unwrap();
        let events = dir.path().join("events.jsonl");
        let at = epoch_ms_to_iso(now_ms());
        let start = json!({
            "type": "tool.execution_start", "timestamp": at,
            "data": {
                "toolName": "ask_user", "toolCallId": "call_1",
                "arguments": {
                    "message": "Choose an action",
                    "requestedSchema": {"properties": {"decision": {
                        "type": "array", "title": "Confirm release",
                        "items": {"anyOf": [
                            {"const": "a", "title": "Merge"},
                            {"const": "b", "title": "Tag"}
                        ]}
                    }}}
                }
            }
        });
        let inspect = |extra: Value| {
            fs::write(&events, format!("{start}\n{extra}\n")).unwrap();
            inspect_copilot_tail(&events, now_ms()).ending
        };
        let pending = inspect(json!({"type":"assistant.turn_end","agentId":"nested"}));
        assert_eq!(pending.status(), SessionStatus::AwaitingInput);
        assert_eq!(pending.blocker.unwrap().kind, BlockerKind::Prompt);
        let prompt = pending.pending_prompt.unwrap();
        assert_eq!(prompt.tool_call_id.as_deref(), Some("call_1"));
        assert_eq!(prompt.title, "Confirm release");
        assert_eq!(prompt.options.unwrap(), ["Merge", "Tag"]);
        assert_eq!(prompt.multi_select, Some(true));
        assert_eq!(prompt.raised_at, at);
        let unrelated =
            inspect(json!({"type":"tool.execution_complete","data":{"toolCallId":"other"}}));
        assert!(unrelated.pending_prompt.is_some());
        for event in [
            "human_response.recorded",
            "tool.execution_complete",
            "user.message",
            "assistant.turn_start",
            "abort",
            "assistant.turn_end",
        ] {
            let ending = inspect(json!({"type":event,"data":{"toolCallId":"call_1"}}));
            assert!(
                ending.pending_prompt.is_none() && ending.blocker.is_none(),
                "{event}"
            );
        }
    }

    #[test]
    fn desktop_handoff_is_not_an_origin_expansion_and_clears_on_abort() {
        let dir = tempdir().unwrap();
        let events = dir.path().join("events.jsonl");
        let request = |kind: &str| {
            json!({
                "type": "tool.execution_start",
                "data": {"toolName": "glade-desktop-desktop_request", "toolCallId": "handoff",
                    "arguments": {"kind": kind, "reason": "Finish sign-in"}}
            })
        };
        let inspect = |body: String| {
            fs::write(&events, body).unwrap();
            inspect_copilot_tail(&events, now_ms()).ending
        };
        assert!(
            inspect(request("expand").to_string())
                .pending_prompt
                .is_none()
        );
        let handoff = request("handoff");
        let prompt = inspect(handoff.to_string()).pending_prompt.unwrap();
        assert_eq!(prompt.kind, PromptKind::DesktopHandoff);
        assert_eq!(prompt.title, "Finish sign-in");
        let aborted = inspect(format!(
            "{handoff}\n{}\n{}",
            json!({"type":"abort"}),
            json!({"type":"assistant.turn_end"})
        ));
        assert_eq!(aborted.last_turn_outcome, TurnOutcome::Aborted);
        assert!(aborted.pending_prompt.is_none());
    }

    #[test]
    fn consecutive_errors_block_only_until_progress() {
        let dir = tempdir().unwrap();
        let events = dir.path().join("events.jsonl");
        let error = json!({"type":"session.error","data":{"message":"transient"}});
        let retry = format!("{error}\n{error}\n");
        fs::write(&events, &retry).unwrap();
        let result = inspect_copilot_tail(&events, now_ms());
        assert_eq!(result.status, SessionStatus::Running);
        let blocker = result.ending.blocker.unwrap();
        assert_eq!(blocker.kind, BlockerKind::RetryLoop);
        assert_eq!(blocker.retry_count, Some(2));
        fs::write(
            &events,
            format!(
                "{retry}{}\n{}\n",
                json!({"type":"user.message"}),
                json!({"type":"assistant.turn_end"})
            ),
        )
        .unwrap();
        let recovered = inspect_copilot_tail(&events, now_ms());
        assert_eq!(recovered.ending.last_turn_outcome, TurnOutcome::Completed);
        assert!(recovered.ending.blocker.is_none() && recovered.error_retry_count.is_none());
    }
}
