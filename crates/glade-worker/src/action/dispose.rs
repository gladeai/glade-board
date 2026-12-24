//! Safe, reservation-held disposal of verified, idle, terminal AHP host
//! sessions (`glade-worker action dispose <store> <req.json>`).
//!
//! Disposal requires positive local creation provenance from an exact
//! `ActionRef` in the local action journal — never an arbitrary session URI or
//! `cwd` guess. It holds the session reservation and all cross-store owner
//! locks through host verification and `disposeSession`, verifies that no
//! active turn, foreign client, saved assignment, or externally resumed turns
//! exist, and writes an idempotent durable receipt while preserving `runs/`
//! archives untouched.

use super::{
    admission,
    backend::{self, Ahp, DisposeRpcOutcome, EndpointLookup, SavedChatProbe, SessionSnapshots},
    binding::{self, Transport},
    continuation, evidence, settlement,
    store::{self, Store},
    types::*,
};
use crate::assignment::profile::Config;
use crate::lease::FileLease;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File},
    path::PathBuf,
};

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct DisposeRequest {
    pub action: ActionRef,
    #[serde(default = "default_true")]
    pub dry_run: bool,
    /// Opt-in for unenrolled legacy stores whose captured VS Code `instanceId`
    /// restarted on the exact same CLI and profile. Never overrides an
    /// enrolled shared runtime binding.
    #[serde(default)]
    pub allow_restarted_profile: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DisposalReceipt {
    version: u32,
    session: String,
    action: ActionRef,
    disposed_at: String,
    instance_id: String,
    restarted_profile: bool,
    outcome: String,
}

fn receipt_path(store: &Store, session: &str) -> PathBuf {
    store
        .root()
        .join(".disposed")
        .join(format!("{}.json", hash(session.as_bytes())))
}

fn load_receipt(store: &Store, session: &str) -> Option<DisposalReceipt> {
    let path = receipt_path(store, session);
    let file = File::open(path).ok()?;
    let receipt: DisposalReceipt = serde_json::from_reader(file).ok()?;
    (receipt.version == 1 && receipt.session == session && !receipt.disposed_at.is_empty())
        .then_some(receipt)
}

fn write_receipt(store: &Store, receipt: &DisposalReceipt) -> Result<()> {
    let dir = store.root().join(".disposed");
    fs::create_dir_all(&dir).map_err(|_| "cannot create disposal receipt directory")?;
    store::save(&receipt_path(store, &receipt.session), receipt)
}

fn closed_without_work(action: &ActionRecord) -> bool {
    matches!(
        action.progress,
        Stage::Closed { .. } | Stage::Rejected { .. }
    )
}

fn is_quarantined(action: &ActionRecord) -> bool {
    action.terminal.as_ref().is_some_and(|turn| {
        settlement::local_settlement(turn).is_some()
            || turn["responseParts"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|part| {
                    part["kind"] == "error"
                        && part["error"]["_meta"]
                            .get("vscode.copilot.localSettlement")
                            .is_some()
                })
    })
}

fn skip(session: &str, code: &str, reason: impl Into<String>, extra: Option<Value>) -> Value {
    let mut out = json!({
        "status": "skipped",
        "code": code,
        "session": session,
        "reason": reason.into(),
    });
    if let Some(Value::Object(map)) = extra
        && let Some(target) = out.as_object_mut()
    {
        for (k, v) in map {
            target.insert(k, v);
        }
    }
    out
}

struct ReservedSession {
    anchor: ActionRecord,
    /// Map of recorded chat URI -> number of recorded local actions targeting
    /// that chat (used to detect externally resumed turns).
    recorded_chats: BTreeMap<String, usize>,
    _leases: Vec<FileLease>,
}

/// Reserve the session across every store in its admission scope and verify
/// every local action referencing it has terminal evidence, no active owner,
/// no quarantine, and no saved assignment.
fn reserve_session_for_disposal(
    store: &Store,
    reference: &ActionRef,
) -> std::result::Result<std::result::Result<ReservedSession, Value>, String> {
    reference.validate()?;
    let locked = store.lock_ref(reference)?;
    let Some(anchor) = locked.record.actions.get(&reference.key).cloned() else {
        return Ok(Err(json!({
            "status": "not-found",
            "code": "rejected_before_session",
            "session": Value::Null,
            "reason": "Action was rejected before session creation.",
        })));
    };
    drop(locked);

    if backend::session_channels(&[&anchor.session]).is_err() {
        return Ok(Err(skip(
            &anchor.session,
            "invalid_session_uri",
            "Recorded session URI is not a valid AHP session channel.",
            None,
        )));
    }

    if let Some(receipt) = load_receipt(store, &anchor.session) {
        return Ok(Err(json!({
            "status": "already-disposed",
            "session": anchor.session,
            "receipt": receipt,
        })));
    }

    let (scope, roots, pairs) = match admission::conversation_scope(store.root()) {
        Ok(tuple) => tuple,
        Err(reason) => {
            return Ok(Err(skip(
                &anchor.session,
                "scope_unavailable",
                reason,
                None,
            )));
        }
    };

    let conv_lease = match continuation::lease(&scope, &anchor.session) {
        Ok(lease) => lease,
        Err(reason) => {
            return Ok(Err(skip(&anchor.session, "reservation_busy", reason, None)));
        }
    };
    let mut leases = vec![conv_lease];

    if pairs.iter().any(|pair| pair.session() == anchor.session) {
        return Ok(Err(skip(
            &anchor.session,
            "saved_assignment_excluded",
            "Session is linked to a saved assignment and is excluded from Phase 1 disposal.",
            None,
        )));
    }

    let mut recorded_chats: BTreeMap<String, usize> = BTreeMap::new();
    for root in &roots {
        let member_store = Store::new(root);
        let operations = match member_store.operation_ids() {
            Ok(ops) => ops,
            Err(reason) => {
                return Ok(Err(skip(
                    &anchor.session,
                    "store_unreadable",
                    reason,
                    None,
                )));
            }
        };
        for operation in operations {
            let op_locked = match member_store.lock_operation(&operation) {
                Ok(locked) => locked,
                Err(reason) => {
                    return Ok(Err(skip(
                        &anchor.session,
                        "journal_unreadable",
                        reason,
                        None,
                    )));
                }
            };
            for (key, action) in &op_locked.record.actions {
                if action.session != anchor.session {
                    continue;
                }
                let member = op_locked.record.reference(key);
                let lifetime = match store::open_lock(&member_store.owner_path(&member, "lock")) {
                    Ok(lock) => lock,
                    Err(reason) => {
                        return Ok(Err(skip(&anchor.session, "lock_error", reason, None)));
                    }
                };
                if lifetime.try_lock_shared().is_err() {
                    return Ok(Err(skip(
                        &anchor.session,
                        "owner_running",
                        "Session still has a running owner or service process.",
                        None,
                    )));
                }
                leases.push(FileLease::acquired(lifetime));

                if action.terminal.is_none() && !closed_without_work(action) {
                    return Ok(Err(skip(
                        &anchor.session,
                        "non_terminal_action",
                        "Session has an active or uncertain action without terminal evidence.",
                        None,
                    )));
                }
                if is_quarantined(action) {
                    return Ok(Err(skip(
                        &anchor.session,
                        "quarantined_work",
                        "Session has quarantined provider work; preserving for inspection.",
                        None,
                    )));
                }
                if let Some(chat) = action.progress.chat()
                    && !closed_without_work(action)
                {
                    *recorded_chats.entry(chat.to_owned()).or_insert(0) += 1;
                }
            }
        }
    }

    Ok(Ok(ReservedSession {
        anchor,
        recorded_chats,
        _leases: leases,
    }))
}

/// Verify cached session state returned by `initialize` (`initialSubscriptions`).
/// Returns `Ok(())` only when provider, workspace, idle activity, empty active
/// clients, empty pending inputs, and recorded chat membership all check out.
fn verify_cached_session_for_disposal(
    session_uri: &str,
    snapshots: &SessionSnapshots,
    session_state: &Value,
    config: &Config,
    recorded_chats: &BTreeMap<String, usize>,
) -> std::result::Result<(), (&'static str, String)> {
    let expected_provider = config.target.provider.as_deref().unwrap_or("");
    if expected_provider.is_empty() || session_state["provider"] != expected_provider {
        return Err((
            "provenance_mismatch",
            "Host session provider differs from local action provenance.".into(),
        ));
    }
    if let Err(err) = config.verify_workspace_for_disposal(&session_state["workingDirectories"]) {
        return Err((
            "provenance_mismatch",
            format!("Host session workspace differs from local action provenance: {err}"),
        ));
    }
    if let Some(clients) = session_state["activeClients"].as_array()
        && !clients.is_empty()
    {
        return Err((
            "active_clients_present",
            format!(
                "Host session still has {} active client(s); refusing to dispose.",
                clients.len()
            ),
        ));
    }
    if let Some(inputs) = session_state["inputNeeded"].as_array()
        && !inputs.is_empty()
    {
        return Err((
            "pending_input",
            format!(
                "Host session still has {} pending input/approval request(s).",
                inputs.len()
            ),
        ));
    }
    let known_chats: BTreeSet<&str> = recorded_chats.keys().map(String::as_str).collect();
    if let Some(chats) = session_state["chats"].as_array() {
        for chat in chats {
            let Some(chat_uri) = chat["resource"].as_str() else {
                return Err((
                    "unverified_host_chat",
                    "Host session reported a chat without a resource URI.".into(),
                ));
            };
            if !known_chats.is_empty() && !known_chats.contains(chat_uri) {
                return Err((
                    "extra_host_chat",
                    format!("Host session contains unrecorded chat {chat_uri}."),
                ));
            }
            let activity = snapshots.activity(session_uri, chat_uri);
            match activity["turnActive"].as_bool() {
                Some(false) => {}
                Some(true) => {
                    return Err((
                        "active_turn",
                        format!("Host session chat {chat_uri} has an active turn."),
                    ));
                }
                None => {
                    return Err((
                        "activity_unknown",
                        format!("Host session chat {chat_uri} activity could not be verified idle."),
                    ));
                }
            }
        }
    }
    Ok(())
}

fn is_status_idle(status: Option<u64>) -> Option<bool> {
    let bits = status?;
    if bits & 8 != 0 {
        Some(false)
    } else if bits & 16 == 0 && bits & 3 != 0 {
        Some(true)
    } else {
        None
    }
}

/// Verify a persisted session summary returned by AHP `listSessions`.
fn verify_listed_session_for_disposal(
    session_uri: &str,
    item: &Value,
    config: &Config,
    recorded_chats: &BTreeMap<String, usize>,
) -> std::result::Result<(), (&'static str, String)> {
    if item["resource"].as_str() != Some(session_uri) {
        return Err((
            "provenance_mismatch",
            "Listed host session URI differs from local action provenance.".into(),
        ));
    }
    let expected_provider = config.target.provider.as_deref().unwrap_or("");
    if expected_provider.is_empty() || item["provider"] != expected_provider {
        return Err((
            "provenance_mismatch",
            "Listed host session provider differs from local action provenance.".into(),
        ));
    }
    if let Err(err) = config.verify_workspace_for_disposal(&item["workingDirectories"]) {
        return Err((
            "provenance_mismatch",
            format!("Listed host session workspace differs from local action provenance: {err}"),
        ));
    }
    match is_status_idle(item["status"].as_u64()) {
        Some(true) => {}
        Some(false) => {
            return Err((
                "active_turn",
                "Listed host session currently has an active turn.".into(),
            ));
        }
        None => {
            return Err((
                "activity_unknown",
                "Listed host session status could not be verified idle.".into(),
            ));
        }
    }
    let known_chats: BTreeSet<&str> = recorded_chats.keys().map(String::as_str).collect();
    if let Some(chats) = item["chats"].as_array() {
        for chat in chats {
            let Some(chat_uri) = chat["resource"].as_str() else {
                return Err((
                    "unverified_host_chat",
                    "Listed host session reported a chat without a resource URI.".into(),
                ));
            };
            if !known_chats.is_empty() && !known_chats.contains(chat_uri) {
                return Err((
                    "extra_host_chat",
                    format!("Listed host session contains unrecorded chat {chat_uri}."),
                ));
            }
            match is_status_idle(chat["status"].as_u64()) {
                Some(true) => {}
                Some(false) => {
                    return Err((
                        "active_turn",
                        format!("Listed host session chat {chat_uri} has an active turn."),
                    ));
                }
                None => {
                    return Err((
                        "activity_unknown",
                        format!(
                            "Listed host session chat {chat_uri} status could not be verified idle."
                        ),
                    ));
                }
            }
        }
    }
    Ok(())
}

/// Core verification + optional disposal once an `Ahp` observer and its
/// `SessionSnapshots` are established. Separated for deterministic mock-peer
/// unit tests.
async fn verify_and_dispose_with_observer(
    store: &Store,
    reference: &ActionRef,
    reserved: &ReservedSession,
    observer: &mut Ahp,
    snapshots: &SessionSnapshots,
    transport_instance_id: &str,
    restarted_profile: bool,
    dry_run: bool,
) -> Result<Value> {
    let session = &reserved.anchor.session;
    let config = Config::from_route(reserved.anchor.route.clone()).map_err(str::to_owned)?;
    let expected_provider = config.target.provider.as_deref();

    let mut present_on_host = false;
    if let Some(session_state) = snapshots.session(session) {
        present_on_host = true;
        if let Err((code, reason)) = verify_cached_session_for_disposal(
            session,
            snapshots,
            session_state,
            &config,
            &reserved.recorded_chats,
        ) {
            return Ok(skip(session, code, reason, None));
        }
    }

    // Even when not cached in memory (e.g. persisted in agent-host.db across a
    // VS Code restart), passively inspect `vscode/readSavedChat` when supported
    // to confirm provenance and ensure no extra externally resumed turns exist.
    if observer.supports_saved_chat() && !reserved.recorded_chats.is_empty() {
        for (chat_uri, expected_turns) in &reserved.recorded_chats {
            match observer.saved_chat_optional(session, chat_uri).await {
                Ok(SavedChatProbe::Found(saved)) => {
                    present_on_host = true;
                    if let Err(err) = evidence::nominated_for_disposal(
                        &saved,
                        session,
                        chat_uri,
                        expected_provider,
                        &config,
                    ) {
                        return Ok(skip(
                            session,
                            "provenance_mismatch",
                            format!("Saved chat provenance check failed: {err}"),
                            None,
                        ));
                    }
                    if let Some(turns) = saved["turns"].as_array()
                        && turns.len() > *expected_turns
                    {
                        return Ok(skip(
                            session,
                            "externally_resumed",
                            format!(
                                "Saved chat has {} turn(s), exceeding {} locally recorded action(s); refusing to dispose.",
                                turns.len(),
                                expected_turns
                            ),
                            None,
                        ));
                    }
                }
                Ok(SavedChatProbe::NotFound) => {}
                Ok(SavedChatProbe::Unsupported) => {
                    // Provider (e.g. `copilotcli`) does not expose a saved-chat
                    // reader; fall back to passive `listSessions` + local
                    // Copilot `events.jsonl` inspection below.
                    break;
                }
                Err(err) => {
                    return Ok(skip(
                        session,
                        "host_verification_failed",
                        format!("Passive saved-chat check failed: {err}"),
                        None,
                    ));
                }
            }
        }
    }

    // When a persisted session is not loaded in memory and `vscode/readSavedChat`
    // is unavailable for this provider, verify provenance and idle status via
    // passive `listSessions`.
    if !present_on_host {
        let items = match observer.list_sessions(expected_provider).await {
            Ok(items) => items,
            Err(err) => {
                return Ok(skip(
                    session,
                    "host_verification_failed",
                    format!("Passive listSessions check failed: {err}"),
                    None,
                ));
            }
        };
        if let Some(item) = items
            .iter()
            .find(|item| item["resource"].as_str() == Some(session.as_str()))
        {
            present_on_host = true;
            if let Err((code, reason)) = verify_listed_session_for_disposal(
                session,
                item,
                &config,
                &reserved.recorded_chats,
            ) {
                return Ok(skip(session, code, reason, None));
            }
        }
    }

    if !present_on_host {
        return Ok(json!({
            "status": "not-found",
            "session": session,
            "restartedProfile": restarted_profile,
            "reason": "Session is not present in host cache or saved history.",
        }));
    }

    // For `copilotcli`, passively inspect `~/.copilot/session-state/<uuid>/events.jsonl`
    // when present so externally resumed turns or active Copilot runs are never disposed.
    let expected_total_turns: usize = reserved.recorded_chats.values().sum();
    if expected_provider == Some("copilotcli")
        && let Some(events_path) = crate::sessions::copilot::copilot_session_events_path(session)
        && let Some(check) =
            crate::sessions::copilot::inspect_copilot_session_for_disposal(&events_path)
    {
        if check.active_or_waiting {
            return Ok(skip(
                session,
                "active_turn",
                "Local Copilot session events indicate an active or awaiting-input turn.",
                None,
            ));
        }
        if expected_total_turns > 0 && check.user_messages > expected_total_turns {
            return Ok(skip(
                session,
                "externally_resumed",
                format!(
                    "Local Copilot events contain {} user message(s), exceeding {} locally recorded action(s); refusing to dispose.",
                    check.user_messages, expected_total_turns
                ),
                None,
            ));
        }
    }

    if dry_run {
        return Ok(json!({
            "status": "eligible",
            "session": session,
            "restartedProfile": restarted_profile,
            "instanceId": transport_instance_id,
            "workspace": config.target.workspace,
            "workspaceExists": config.target.workspace.exists(),
        }));
    }

    let rpc_outcome = observer.dispose_session(session).await?;
    let outcome_label = match rpc_outcome {
        DisposeRpcOutcome::Disposed => "disposed",
        DisposeRpcOutcome::NotFound => "not-found",
    };
    let receipt = DisposalReceipt {
        version: 1,
        session: session.clone(),
        action: reference.clone(),
        disposed_at: chrono::Utc::now().to_rfc3339(),
        instance_id: transport_instance_id.to_owned(),
        restarted_profile,
        outcome: outcome_label.to_owned(),
    };
    write_receipt(store, &receipt)?;

    Ok(json!({
        "status": outcome_label,
        "session": session,
        "restartedProfile": restarted_profile,
        "instanceId": transport_instance_id,
        "receipt": receipt,
    }))
}

pub(super) async fn run(store: &Store, req: DisposeRequest) -> Result<Value> {
    let reserved = match reserve_session_for_disposal(store, &req.action)? {
        Ok(reserved) => reserved,
        Err(early_response) => return Ok(early_response),
    };
    let session = &reserved.anchor.session;

    let resolved = match binding::resolve(store.root(), &reserved.anchor.route) {
        Ok(resolved) => resolved,
        Err(reason) => {
            return Ok(skip(session, "missing_binding", reason, None));
        }
    };

    let (transport, restarted_profile) = if resolved.generation.is_some() {
        (resolved.transport, false)
    } else {
        match backend::lookup_editor_endpoint(&resolved.transport).await {
            EndpointLookup::Matched(_) => (resolved.transport, false),
            EndpointLookup::Replaced { live_instances } => {
                if !req.allow_restarted_profile {
                    return Ok(skip(
                        session,
                        "editor_instance_restarted",
                        "Captured editor instance was replaced; re-run with --allow-restarted-profile to verify on the same CLI and profile.",
                        Some(json!({
                            "liveInstances": live_instances.len(),
                        })),
                    ));
                }
                if live_instances.len() != 1 {
                    return Ok(skip(
                        session,
                        "editor_instance_ambiguous",
                        format!(
                            "Expected 1 live editor endpoint for captured profile, found {}.",
                            live_instances.len()
                        ),
                        None,
                    ));
                }
                (
                    Transport {
                        cli: resolved.transport.cli,
                        profile: resolved.transport.profile,
                        instance_id: live_instances[0].clone(),
                    },
                    true,
                )
            }
            EndpointLookup::Unavailable(reason) => {
                return Ok(skip(session, "editor_unavailable", reason, None));
            }
        }
    };

    let instance_id = transport.instance_id.clone();
    let (mut observer, snapshots) = match Ahp::observer_sessions(
        &reserved.anchor.route,
        transport,
        &[session.as_str()],
    )
    .await
    {
        Ok(pair) => pair,
        Err(reason) => {
            return Ok(skip(session, "host_connection_failed", reason, None));
        }
    };

    verify_and_dispose_with_observer(
        store,
        &req.action,
        &reserved,
        &mut observer,
        &snapshots,
        &instance_id,
        restarted_profile,
        req.dry_run,
    )
    .await
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::action::{Start, read, tests::{setup, terminal}};
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;

    async fn mock_ahp_observer(
        route: Value,
        session: &str,
        init_reply: Value,
        saved_chats: BTreeMap<String, Option<Value>>,
    ) -> (Ahp, SessionSnapshots, tokio::task::JoinHandle<Vec<Value>>) {
        mock_ahp_observer_full(route, session, init_reply, saved_chats, false, Vec::new()).await
    }

    async fn mock_ahp_observer_full(
        route: Value,
        session: &str,
        init_reply: Value,
        saved_chats: BTreeMap<String, Option<Value>>,
        saved_chat_unsupported: bool,
        listed_items: Vec<Value>,
    ) -> (Ahp, SessionSnapshots, tokio::task::JoinHandle<Vec<Value>>) {
        let (mut ahp, mut ws, channels) = backend::tests::observer_pair(route, &[session]).await;
        let expected_session = session.to_owned();
        let server = tokio::spawn(async move {
            let mut disposed_channels = Vec::new();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let msg: Value = serde_json::from_str(&text).unwrap();
                let id = msg["id"].clone();
                match msg["method"].as_str().unwrap_or("") {
                    "initialize" => {
                        ws.send(Message::Text(
                            json!({"jsonrpc":"2.0","id":id,"result":init_reply})
                                .to_string()
                                .into(),
                        ))
                        .await
                        .unwrap();
                    }
                    "vscode/readSavedChat" => {
                        let chat = msg["params"]["chat"].as_str().unwrap_or("");
                        let reply = if saved_chat_unsupported {
                            json!({"jsonrpc":"2.0","id":id,"error":{"code":-32603,"message":"Error: Saved chat reader is unavailable for copilotcli"}})
                        } else {
                            match saved_chats.get(chat).and_then(|v| v.as_ref()) {
                                Some(saved) => json!({"jsonrpc":"2.0","id":id,"result":saved}),
                                None => json!({"jsonrpc":"2.0","id":id,"error":{"code":-32602,"message":"unknown saved chat"}}),
                            }
                        };
                        ws.send(Message::Text(reply.to_string().into()))
                            .await
                            .unwrap();
                    }
                    "listSessions" => {
                        ws.send(Message::Text(
                            json!({"jsonrpc":"2.0","id":id,"result":{"items": listed_items}})
                                .to_string()
                                .into(),
                        ))
                        .await
                        .unwrap();
                    }
                    "disposeSession" => {
                        assert_eq!(msg["params"]["channel"], expected_session);
                        disposed_channels.push(msg["params"].clone());
                        ws.send(Message::Text(
                            json!({"jsonrpc":"2.0","id":id,"result":{}})
                                .to_string()
                                .into(),
                        ))
                        .await
                        .unwrap();
                    }
                    other => panic!("unexpected mock AHP method: {other}"),
                }
            }
            disposed_channels
        });

        let snapshots = backend::tests::init_observer_for_test(&mut ahp, &channels)
            .await
            .unwrap();
        (ahp, snapshots, server)
    }

    fn seed_terminal_action(
        store: &Store,
        req: &Start,
        session: &str,
        chat: &str,
        workspace: &std::path::Path,
        with_terminal: bool,
    ) -> ActionRef {
        let mut route: Value = read(req.config.as_ref().unwrap()).unwrap();
        route["workspace"] = json!(workspace.display().to_string());
        let route_digest = digest(&route).unwrap();
        let request = req.request();
        let request_digest = request.digest().unwrap();
        let mut action = ActionRecord {
            request,
            request_digest,
            route,
            route_digest,
            owner: "owner-1".into(),
            session: session.into(),
            turn_id: "turn-1".into(),
            client_id: "client-1".into(),
            client_seq: 1,
            progress: Stage::Accepted {
                chat: chat.into(),
            },
            terminal: None,
            delivery: None,
        };
        if with_terminal {
            action.terminal = Some(terminal(&action));
        }
        let mut locked = store.lock(&req.original).unwrap();
        locked.record.actions.insert(req.key.clone(), action);
        locked.save().unwrap();
        req.reference().unwrap()
    }

    #[tokio::test]
    async fn dry_run_and_apply_dispose_live_idle_session_with_idempotent_receipt() {
        let (temp, store, req) = setup();
        let workspace = temp.path().join("ws");
        fs::create_dir_all(&workspace).unwrap();
        let ws_uri = url::Url::from_directory_path(&workspace)
            .unwrap()
            .to_string();
        let session = "ahp-session:/11111111-2222-3333-4444-555555555555";
        let chat = "ahp-chat:/chat-1";
        let reference = seed_terminal_action(&store, &req, session, chat, &workspace, true);

        let reserved = reserve_session_for_disposal(&store, &reference)
            .unwrap()
            .expect("should reserve");

        let init_reply = json!({
            "protocolVersion": "1.1.0",
            "serverSeq": 10,
            "_meta": {},
            "snapshots": [{
                "resource": session,
                "fromSeq": 10,
                "state": {
                    "provider": reserved.anchor.route["provider"],
                    "workingDirectories": [ws_uri],
                    "activeClients": [],
                    "inputNeeded": [],
                    "chats": [{"resource": chat, "status": 1}]
                }
            }]
        });

        let (mut observer, snapshots, server) = mock_ahp_observer(
            reserved.anchor.route.clone(),
            session,
            init_reply.clone(),
            BTreeMap::new(),
        )
        .await;

        let dry = verify_and_dispose_with_observer(
            &store,
            &reference,
            &reserved,
            &mut observer,
            &snapshots,
            "inst-1",
            false,
            true,
        )
        .await
        .unwrap();
        assert_eq!(dry["status"], "eligible");

        let applied = verify_and_dispose_with_observer(
            &store,
            &reference,
            &reserved,
            &mut observer,
            &snapshots,
            "inst-1",
            false,
            false,
        )
        .await
        .unwrap();
        assert_eq!(applied["status"], "disposed");
        drop(observer);
        let calls = server.await.unwrap();
        assert_eq!(calls.len(), 1, "dry-run must not call disposeSession; apply calls once");

        // Re-running after receipt exists returns already-disposed without contacting host.
        drop(reserved);
        let Err(second) = reserve_session_for_disposal(&store, &reference).unwrap() else {
            panic!("should short-circuit with already-disposed");
        };
        assert_eq!(second["status"], "already-disposed");
    }

    #[tokio::test]
    async fn skips_active_turn_foreign_client_non_terminal_and_externally_resumed() {
        let (temp, store, req) = setup();
        let workspace = temp.path().join("ws");
        fs::create_dir_all(&workspace).unwrap();
        let ws_uri = url::Url::from_directory_path(&workspace)
            .unwrap()
            .to_string();
        let session = "ahp-session:/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
        let chat = "ahp-chat:/chat-active";

        // 1. Non-terminal action (terminal: None) is rejected before even connecting.
        let reference = seed_terminal_action(&store, &req, session, chat, &workspace, false);
        let Err(skipped) = reserve_session_for_disposal(&store, &reference).unwrap() else {
            panic!("non-terminal action must skip");
        };
        assert_eq!(skipped["status"], "skipped");
        assert_eq!(skipped["code"], "non_terminal_action");

        // Now mark it terminal.
        let reference = seed_terminal_action(&store, &req, session, chat, &workspace, true);
        let reserved = reserve_session_for_disposal(&store, &reference)
            .unwrap()
            .expect("should reserve");

        // 2. Active turn on host (status bit 8) must skip.
        let active_reply = json!({
            "protocolVersion": "1.1.0",
            "serverSeq": 10,
            "_meta": {},
            "snapshots": [{
                "resource": session,
                "fromSeq": 10,
                "state": {
                    "provider": reserved.anchor.route["provider"],
                    "workingDirectories": [ws_uri],
                    "activeClients": [],
                    "chats": [{"resource": chat, "status": 8}]
                }
            }]
        });
        let (mut obs, snaps, srv) = mock_ahp_observer(
            reserved.anchor.route.clone(),
            session,
            active_reply,
            BTreeMap::new(),
        )
        .await;
        let res = verify_and_dispose_with_observer(
            &store, &reference, &reserved, &mut obs, &snaps, "inst-1", false, false,
        )
        .await
        .unwrap();
        assert_eq!(res["status"], "skipped");
        assert_eq!(res["code"], "active_turn");
        drop(obs);
        assert!(srv.await.unwrap().is_empty());

        // 3. Foreign activeClient must skip.
        let foreign_reply = json!({
            "protocolVersion": "1.1.0",
            "serverSeq": 10,
            "_meta": {},
            "snapshots": [{
                "resource": session,
                "fromSeq": 10,
                "state": {
                    "provider": reserved.anchor.route["provider"],
                    "workingDirectories": [ws_uri],
                    "activeClients": [{"clientId": "interactive-user"}],
                    "chats": [{"resource": chat, "status": 1}]
                }
            }]
        });
        let (mut obs, snaps, srv) = mock_ahp_observer(
            reserved.anchor.route.clone(),
            session,
            foreign_reply,
            BTreeMap::new(),
        )
        .await;
        let res = verify_and_dispose_with_observer(
            &store, &reference, &reserved, &mut obs, &snaps, "inst-1", false, false,
        )
        .await
        .unwrap();
        assert_eq!(res["status"], "skipped");
        assert_eq!(res["code"], "active_clients_present");
        drop(obs);
        assert!(srv.await.unwrap().is_empty());

        // 4. Persisted saved chat with extra externally resumed turns must skip.
        let uncached_reply = json!({
            "protocolVersion": "1.1.0",
            "serverSeq": 10,
            "_meta": {"vscode.readSavedChat": true},
            "snapshots": []
        });
        let mut saved_map = BTreeMap::new();
        saved_map.insert(
            chat.to_owned(),
            Some(json!({
                "session": session,
                "chat": chat,
                "provider": reserved.anchor.route["provider"],
                "identity": "id-1",
                "workspace": {"kind": "folder", "workingDirectories": [ws_uri]},
                "turns": [{"id": "turn-1"}, {"id": "human-followup-turn-2"}]
            })),
        );
        let (mut obs, snaps, srv) = mock_ahp_observer(
            reserved.anchor.route.clone(),
            session,
            uncached_reply,
            saved_map,
        )
        .await;
        let res = verify_and_dispose_with_observer(
            &store, &reference, &reserved, &mut obs, &snaps, "inst-1", true, false,
        )
        .await
        .unwrap();
        assert_eq!(res["status"], "skipped");
        assert_eq!(res["code"], "externally_resumed");
        drop(obs);
        assert!(srv.await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn disposes_persisted_dead_cwd_session_via_saved_chat_provenance() {
        let (temp, store, req) = setup();
        let dead_worktree = temp.path().join("worktrees").join("deleted-attempt");
        fs::create_dir_all(&dead_worktree).unwrap();
        let ws_uri = url::Url::from_directory_path(&dead_worktree)
            .unwrap()
            .to_string();
        // Simulate worktree deleted after Round 1 completed.
        fs::remove_dir_all(&dead_worktree).unwrap();

        let session = "ahp-session:/deadbeef-1111-2222-3333-444444444444";
        let chat = "ahp-chat:/chat-dead-cwd";
        let reference = seed_terminal_action(&store, &req, session, chat, &dead_worktree, true);
        let reserved = reserve_session_for_disposal(&store, &reference)
            .unwrap()
            .expect("should reserve");

        let uncached_reply = json!({
            "protocolVersion": "1.1.0",
            "serverSeq": 10,
            "_meta": {"vscode.readSavedChat": true},
            "snapshots": []
        });
        let mut saved_map = BTreeMap::new();
        saved_map.insert(
            chat.to_owned(),
            Some(json!({
                "session": session,
                "chat": chat,
                "provider": reserved.anchor.route["provider"],
                "identity": "id-dead",
                "workspace": {"kind": "folder", "workingDirectories": [ws_uri]},
                "turns": [{"id": "turn-1"}]
            })),
        );
        let (mut obs, snaps, srv) = mock_ahp_observer(
            reserved.anchor.route.clone(),
            session,
            uncached_reply,
            saved_map,
        )
        .await;
        let res = verify_and_dispose_with_observer(
            &store, &reference, &reserved, &mut obs, &snaps, "inst-2", true, false,
        )
        .await
        .unwrap();
        assert_eq!(res["status"], "disposed");
        assert_eq!(res["restartedProfile"], true);
        drop(obs);
        assert_eq!(srv.await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn falls_back_to_list_sessions_when_read_saved_chat_is_unavailable_for_provider() {
        let (temp, store, req) = setup();
        let dead_worktree = temp.path().join("worktrees").join("deleted-copilot");
        fs::create_dir_all(&dead_worktree).unwrap();
        let ws_uri = url::Url::from_directory_path(&dead_worktree)
            .unwrap()
            .to_string();
        fs::remove_dir_all(&dead_worktree).unwrap();

        let session = "ahp-session:/cafebabe-1111-2222-3333-444444444444";
        let chat = "ahp-chat:/chat-listed";
        let reference = seed_terminal_action(&store, &req, session, chat, &dead_worktree, true);
        let reserved = reserve_session_for_disposal(&store, &reference)
            .unwrap()
            .expect("should reserve");

        let uncached_reply = json!({
            "protocolVersion": "1.1.0",
            "serverSeq": 10,
            "_meta": {"vscode.readSavedChat": true},
            "snapshots": []
        });
        let listed = vec![json!({
            "resource": session,
            "provider": reserved.anchor.route["provider"],
            "status": 1,
            "workingDirectories": [ws_uri],
            "chats": [{"resource": chat, "status": 1}]
        })];
        let (mut obs, snaps, srv) = mock_ahp_observer_full(
            reserved.anchor.route.clone(),
            session,
            uncached_reply,
            BTreeMap::new(),
            true,
            listed,
        )
        .await;
        let res = verify_and_dispose_with_observer(
            &store, &reference, &reserved, &mut obs, &snaps, "inst-3", true, false,
        )
        .await
        .unwrap();
        assert_eq!(res["status"], "disposed");
        drop(obs);
        assert_eq!(srv.await.unwrap().len(), 1);
    }
}
