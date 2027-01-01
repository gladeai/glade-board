# Portable Session Providers & Board-Mediated Remoting

Normative present-tense specification for interactive session discovery, transcript reading, live watching, and cross-machine Board remoting across `@gladeai/glade-board-protocol/sessions`, `@gladeai/glade-board/sessions`, and `glade-worker sessions` inside [`gladeai/glade-board`](https://github.com/gladeai/glade-board). Companion to [Board Mediation & Cross-Agent Delegation](board-mediation.md).

---

## 1. Layer & Package Split

| Layer | Package / Binary | Responsibility |
| --- | --- | --- |
| **Pure session protocol** | `@gladeai/glade-board-protocol/sessions` (re-exported at `@gladeai/glade-board/sessions`) | Browser-safe, zero-Node.js contracts: `SessionRef`, `SessionStatus`, `SessionCapabilities`, `LocalSessionSummary`, `SessionSummary`, `WireSessionSummary`, `TranscriptTurn` (including `work`, `question`, and `segments` blocks), `TranscriptPage`, `TranscriptResult`, `SessionProvider`, `SessionRegistry`, `redactSessionSummaryForWire`, `paginateLocalTranscriptTurns`, `gladeSessionsV2Protocol` (`glade.sessions@2`), and `gladeSessionsProtocol` (legacy presence, RPC, triage, and focus deck at `@1`). |
| **Node registry, remoting & MCP** | `@gladeai/glade-board` (`sessions/registry.ts`, `supervisor.ts`, `mcp.ts`, `records.ts`, `targets.ts`) | `createSessionRegistry`, `watchSessions` (NDJSON bridge over `glade-worker`), `createBoardSessionBridge`, `publishMachineSessionPresence`, `handlePendingSessionRpcRequests`, `scrubSecretsFromText` / `scrubTranscriptPage`, supervisor SSE `sessions/rpc` responder, and read-only MCP tools (`session_list`, `session_read`). |
| **Native session engine** | `glade-worker` (`crates/glade-worker/src/sessions/*`) | Sole local provider implementation (`antigravity`, `claude-code`, `codex`, `copilot`, `vscode-copilot`), incremental JSONL reader (`jsonl.rs`), read-only SQLite watermark prober (`sqlite_watermark.rs`), filesystem watcher (`engine.rs`), and zero-Node `glade-board sessions list\|read\|watch` CLI fast path. |

TypeScript contains no native filesystem or SQLite harness readers. Local discovery and transcript reads delegate to `glade-worker sessions`. Passing `localProviders` to `createSessionRegistry` replaces (rather than layers on top of) the default `glade-worker` local provider, primarily for tests and custom callers.

---

## 2. Identity, Capabilities & Turn Model

### Session Identity & Wire Redaction

- **Portable reference (`SessionRef`):** Every session is identified by `{ machineId, host, nativeId }`. Local providers emit machine-agnostic `LocalSessionSummary` / `LocalTranscriptPage` values; `SessionRegistry` and `glade-worker` stamp `machineId` from `--machine-id` -> `$GLADE_MACHINE_ID` -> platform-prefixed hostname (TS always passes `--machine-id` to `glade-worker` so supervisor and MCP agree; under the single-owner model, `machineId` values are self-asserted and unauthenticated).
- **Canonical host IDs:** `antigravity`, `claude-code`, `codex`, `copilot`, and `vscode-copilot`. `provenance.ts` and `mcp.ts` normalize `"claude"` to `"claude-code"`, while `glade-worker sessions --provider` accepts canonical IDs only.
- **Machine-local metadata isolation:** `LocalSessionSummary.local` carries machine-local `{ cwd?, workspacePaths?, workspaceFile?, nativeHref? }` (`workspaceFile` is a strictly local `.code-workspace` provenance/open-target hint, never a portable cluster key). `redactSessionSummaryForWire()` MUST strip `local` before any summary is published onto Board; `gladeSessionsFrameSchema` rejects wire entries carrying `local`.
- **Multi-root repository attribution:** Providers that observe multi-root workspaces (`vscode-copilot` via `agent-host.db` `sessions_v2.payload` `data.workingDirectories` / `data._meta.multiRoot.workspaceFile`, and `antigravity` via `workspace_uris`) populate all unique decoded roots in `local.workspacePaths`, resolve `project` across all roots (explicit `owner/repo`, then Git `origin` remote, then `~/.config/workspaces.toml` root fallback before folder-basename fallback), and emit wire-safe `projects?: readonly string[]` containing canonical `owner/repo` slugs (capped at 32) only when 2+ distinct repositories are resolved. Wire readers reject non-canonical entries on `projects`.
- **Coarse status (`SessionStatus`):** `'running' | 'awaiting_input' | 'failed' | 'idle'`, paired with optional `statusDetail`, `lastTurnDurationMs`, and `errorRetryCount`.
- **Origin & lineage metadata:** Optional additive `originKind` (`'interactive' | 'side_chat' | 'delegated_worker' | 'subagent' | 'probe'`), `nonInteractive`, and `lineage` (`{ parentRef?, continuedFromRef?, forkKind? }`) preserve nested VS Code side chats and cross-harness `/bootstrap-antigravity-chat <uuid>` continuations without breaking older peers. Claude Code marks print runs (`entrypoint: "sdk-cli"`) and SDK runs non-interactive regardless of permission mode. MCP `session_list` and broad `session_search` omit non-interactive sessions; the native inventory retains their metadata.

### Honest session endings (RFC 0003 Phase 2b)

`LocalSessionSummary`, `SessionSummary` and `WireSessionSummary` optionally carry `ending: SessionEndingProjection`. It is additive on `glade.sessions@2`; legacy peers may omit it. `sessions list`, watch upserts and MCP `session_list` preserve the same projection subject to the sharing policy below. A transcript or AHP overlay can change the ending even when the session index is unchanged.

- `activity` (`running`, `idle`, `ended`) describes live activity separately from `lastTurnOutcome` (`completed`, `failed`, `aborted`, `timed_out`, `truncated`, `unknown`). Missing, unreadable or inconclusive evidence means `unknown`, not successful completion. A quiet session need not be complete.
- `pendingPrompt` carries `kind` (`ask_user`, `permission`, `desktop_handoff`), `title` and `raisedAt`, plus `toolCallId`, option labels and `multiSelect` when available. `blocker` carries `kind` (`prompt`, `error`, `retry_loop`, `delivery_wedged`, `delegate_waiting`), `summary` and optional `retryCount`. Neither is inferred from assistant prose.
- `evidence` carries `source` (`ahp_local_turns`, `copilot_sdk_jsonl`, `codex_rollout`, `claude_jsonl`, `antigravity_db`), optional `turnId`, `recordedAt` and `supersedesPriorTurns: true`. Consumers replace the previous ending rather than merging stale blockers into a newer turn. Times are RFC 3339; when event time is unavailable, the provider uses file or index metadata.
- Legacy `status` prioritizes a pending prompt (`awaiting_input`), then failure or timeout (`failed`), then running activity (`running`), otherwise `idle`. Use `ending` to distinguish completion, interruption and missing evidence.
- Wire readers validate nested fields, allowlist the projection and scrub paths and known secret formats. Titles and blocker summaries are limited to 512 UTF-16 code units; up to 32 options may each contain 160 units. Optional opaque IDs are at most 128 ASCII characters. `summaries`-tier sharing and agent reads substitute the kind for free-text prompt titles and blocker summaries and omit options; `transcripts` allows the scrubbed labels. Neither tier includes raw tool arguments or error objects.

### Capabilities & Provider Surface

- `SessionCapabilities` declares `{ transcript, stream, reply, approvals, archive? }`. All shipped Rust providers declare read-only local capabilities (`transcript: true`, `stream: false`, `reply: false`, `approvals: false`, `archive: false`).
- `SessionProvider` exposes `listSessions(options?)`, `readTranscript(nativeId, options?)`, and optional `archiveSession?(nativeId, archived)`. Live `stream`, `reply`, `approvals`, and native `archive` actions are reserved capabilities not implemented by shipped local providers.

### Normalized Transcript Turns & Results

- `TranscriptTurnRole`: `'user' | 'assistant' | 'system' | 'activity' | 'work' | 'question'`. Shipped providers emit `user`, `assistant`, `system`, `work`, and `question`; `'activity'` and `turn.meta` are reserved and currently unemitted.
- Rich structured fields on `TranscriptTurn`:
  - `work?: WorkBlockMeta` — contiguous tool-call rollups carrying `headline`, `startedAt`, `endedAt?`, `stepCount`, bounded recent `steps` (`focus | edit | read | command | subagent | tool`), and optional `checklist?: ChecklistStep[]`.
  - `question?: QuestionBlockMeta` — structured interactive prompt (`pending`, `items[]` with `question`, `options`, `multiSelect?`, `answer?`).
  - `segments?: UserQuoteSegment[]` — structured user reply segments pairing inline `@[Quote]` blocks with reply text.
- `TranscriptResult<P>` is a discriminated union: `{ status: 'ok', page }` | `{ status: 'not_found' }` | `{ status: 'refused', reason }` | `{ status: 'offline', reason }` | `{ status: 'error', reason }`.

---

## 3. Native Session Engine (`glade-worker sessions`)

The native `glade-board` binary routes `glade-board sessions ...` directly to `crates/glade-worker/src/sessions/mod.rs` without spawning Node.js (local-only; the Node TypeScript CLI does not implement `sessions`).

All three subcommands accept common scope and path flags: `--machine-id <id>`, `--provider <id>` (repeatable or comma-separated; empty = all 5), `--exclude-{claude,codex,copilot} <id,...>`, and per-harness root overrides (`--antigravity-db`, `--antigravity-brain-dir`, `--claude-dir`, `--codex-dir`, `--copilot-dir`, `--glade-board-home`, `--glade-board-runs-dir`).

| Subcommand | Output | Subcommand-Specific Flags |
| --- | --- | --- |
| `sessions list` | `--json` (`ListSessionsResponse { machineId, sessions, diagnostics, cursor }`) or TSV | `--max-age-ms` (default `72h`), `--limit` (default `60`), `--now-ms`. |
| `sessions read [--json] [options] -- <provider> <nativeId>` | `--json` (`TranscriptResult<TranscriptPage>`) or plain text | `--limit` (default `40`, clamped `1..=100`), `--before` / `--cursor`, `--after`, `--include-activity` (parsed; `work` blocks stay enabled by default). Honors `--` end-of-flags separator and rejects leading-`-` positionals. |
| `sessions watch` | Always NDJSON `WatchEvent` stream (`session_upserted`, `session_removed`, `transcript_appended`, `cursor`, `diagnostic`; `--json` ignored) | `--since <WatchCursorPayload>`, `--debounce-ms`, `--rescan-ms`, `--max-age-ms`, `--limit`. |

### Cursors, Storage Safety & Watermarks

- **Opaque pagination cursors:** `nextCursor` (for `before`) and `tailCursor` (for `after`) are normatively **opaque** start-anchored cursor tokens; malformed cursors MUST return `{ status: 'error', reason }` rather than an arbitrary slice. *(Non-normative implementation note: `jsonl.rs` currently emits line-start `byte:<u64>` tokens and accepts `byte:` and `idx:`, while `paginateLocalTranscriptTurns` emits exclusive `idx:<n>` tokens; the exact encoding and end semantics are not frozen wire guarantees.)*
- **Bounded sliding-window JSONL reads:** Any single JSONL read window is capped at `64 MiB`, and lines are streamed one at a time so memory tracks one line plus parsed turns rather than the window size. Transcripts larger than the cap stay readable: the initial page parses a tail window that grows (`1 MiB` -> `4 MiB` -> `16 MiB` -> `64 MiB`) only until it holds `limit` turns, returning what it found with `hasMore: true`, and `before` byte cursors page backward through bounded windows ending at the cursor. `error: "too_large"` is reserved for reads that cannot be served from one capped window: a single line spanning the whole window, or an `idx:` `before` cursor on a transcript over the cap. Providers may pre-filter raw lines they ignore (e.g. Copilot `session.binary_asset` and `hook.*` events) before decoding them.
- **Append-safe reads & watch bootstrap:** JSONL readers consume only `\n`-terminated lines so concurrent harness writes do not abort reads. `sessions watch` emits a versioned `WatchCursorPayload` (`version: 1`, base64url JSON) and probes transcript EOF during initial bootstrap so startup emits `session_upserted` + `cursor` without replaying historical turns.
- **Read-only SQLite isolation (`sqlite_watermark.rs`):** SQLite-backed providers (`antigravity`, `codex`, `copilot`) open databases strictly `READ_ONLY | NO_MUTEX` with `PRAGMA busy_timeout = 1000`, mapping lock contention to `DiagnosticCode::Locked` so one locked database never breaks discovery for other providers.
- **Path containment, ID validation & read parity:** `is_safe_id` (`types.rs`) restricts `nativeId` to 1–128 ASCII chars (`[A-Za-z0-9][A-Za-z0-9._-]*`; `codex` also permits `:`), `is_inside_root` (`paths.rs`) enforces canonicalized directory containment (case-insensitive on Windows, rejecting relative Codex `rollout_path`), and every provider enforces `is_readable` exclusion parity on `read_transcript` / `read_transcript_delta` so delegated worker runs, sidechains/subagents, `exec`/sideChat/tool rows, archived conversations, `exclude_ids`, and noise cwds cannot be fetched directly by ID.

---

## 4. Local Harness Providers

Per-harness discovery filters, `is_noise_cwd` worker-run exclusions, GitHub `origin` slug resolution (`resolve_git_repo_slug_from_dir`), and tail-scan status heuristics are **best-effort, non-normative** behaviors that adapt to upstream harness storage formats.

| Host ID(s) | Storage Root & Overrides | Discovery & Worker-Run Filtering | Status Inference (Best-Effort) | `nativeHref` & Rich Parsing |
| --- | --- | --- | --- | --- |
| `antigravity` | `$ANTIGRAVITY_APP_DATA_DIR` (default `~/.gemini/antigravity`)/`conversation_summaries.db` & `brain/<id>/.system_generated/logs/transcript.jsonl` (`--antigravity-db`, `WORKBENCH_ANTIGRAVITY_DB`, `--antigravity-brain-dir`) | Top-level human conversations (`parent_conversation_id=''`, `agent_name=''`, `nesting_depth=0`, `killed=0`, non-CLI, non-archived in FTS). Running rows bypass `max_age_ms`. | DB run state plus structured transcript markers: live `ask_question`, terminal errors/cancellation, or a completed planner response without tool calls. | `conversation://<id>`. Parses `@[Quote]` `segments`, image notices, `update_focus`/`update_steps` `work` + `checklist`, `ask_question` + `A1:` `question` turns, `ERROR_MESSAGE` -> `system(failed)`. |
| `claude-code` | `$CLAUDE_CONFIG_DIR` (default `~/.claude`)/`projects/<proj>/<id>.jsonl` (`--claude-dir`) | Pure filesystem scan. Skips empty/stale/sidechain-only files, `is_noise_cwd`, `--exclude-claude`, and delegated runs indexed in `<runs>/assign-*/<attempt>/runner/{intent,state}.json`. | Tail scan: unanswered `AskUserQuestion`, API errors, live tools and explicit `stop_reason` (including completion and truncation). | No `nativeHref`. Strips `<system-reminder>`/`<local-command-*>` envelopes; parses `AskUserQuestion` + `tool_result` into `question` turns and tool batches into `work` blocks. |
| `codex` | `$CODEX_HOME` (default `~/.codex`), newest `state_<N>.sqlite` + `rollout_path` confined under `sessions/` (`--codex-dir`) | Unarchived `threads` within `max_age_ms`; excludes `source = 'exec'`, `subagent`, `is_noise_cwd`, and `--exclude-codex`. | Bounded rollout tail: turn starts and open tools, matching question or approval lifecycle events, final answers, task completion, errors and interruption markers. | `codex://threads/<uri_encoded_id>`. Skips `# AGENTS.md` / `<environment_context>` / `<permissions instructions>` / `<INSTRUCTIONS>` preambles; maps `turn_aborted` -> `system(failed)` and tool calls -> `work`. |
| `vscode-copilot`, `copilot` | `$COPILOT_HOME` (default `~/.copilot`)/`{session-store.db, session-state/<id>/events.jsonl, workspace.yaml}` (`--copilot-dir`); optional VS Code `agent-host.db` (`GLADE_VSCODE_AGENT_HOST_DB`) | Classified `vscode-copilot` via `agent-host.db` or `workspace.yaml` `client_name: vscode-agent-host`. Excludes `is_noise_cwd`, `--exclude-copilot`, VS Code archived/tool rows, unmapped raw `<side-chat-context>` rows, and AHP worker runs matched against `<runs>/threads/*/ahp-action-store/*/record.json`. Preserves mapped VS Code `sideChat` rows with `originKind: 'side_chat'` + `lineage.parentRef` and extracts `/bootstrap-antigravity-chat <uuid>` into `lineage.continuedFromRef`. | SDK tail plus the latest chat-scoped `local_turns` overlay in `agentSessionData/<owner>/session.db` or `agent-host.db`. AHP failure beats same-turn abort cleanup. Later turns supersede old errors and prompts; matching answers and tool completion clear prompts. Two or more consecutive errors on an active turn signal `retry_loop`. | `agent-host-copilotcli:/<id>` when VS Code `owner_session_uri` is present, else omitted. Maps user/assistant messages, tool runs -> `work`, `session.error` -> `system(failed)`. |

---

## 5. Board Remoting & Channel Isolation (`sessions/*`)

Session traffic uses a dedicated `sessions/` channel namespace strictly separated from `delegation/` so delegated worker grants (`delegation/`) cannot read session presence or fetched transcripts. Session frames are registered with `ensureCollaborationSchemas` and posted with `noSync: true` so summaries and transcripts never mirror to external Slack or GitHub bridges.

Board schema versions are immutable. `glade.sessions@2` is registered alongside `@1`, including on Boards whose strict `@1` schema predates `agentReads`. The `@2` registration permits additional fields on the snapshot and each summary. Readers validate known fields and discard unknown ones. Publishers send snapshots and tombstones only as `@2`; on `schema_not_found` they register `@2` and retry once.

| Channel | Schema | `requirePerson` (Reader) | Normative Wire Contract & Schema Bounds |
| --- | --- | --- | --- |
| `sessions/presence` | `glade.sessions@2`, legacy `glade.sessions@1` | `false` | TTL-bounded machine summary snapshot (`local` stripped, `agentReads` defaults to `off`; schema bounds: `sessions` `maxItems: 60`, `ttlMs` `1,000..86,400,000`, every `s.ref.machineId === record.machineId`). Readers ignore their own `machineId`, order and expire snapshots across both versions by server `msg.createdAt` (rejecting missing or `> 60s` future timestamps), and re-scrub on receive. |
| `sessions/rpc` (root) | `glade.session-transcript-request@1` | `true` | On-demand transcript page request (`requestId`, `targetMachineId`, `host`, `nativeId`, `limit` `1..100`, optional `before`, `after`, `includeActivity`, `requestedAt`), validated at `version === 1`. Requests lacking a valid server `msg.createdAt`, older than `2m` (`120_000 ms`), or already answered in memory or on the Board thread are ignored. |
| `sessions/rpc` (reply) | `glade.session-transcript-page@1` | `false` | Paginated reply (`ok \| not_found \| refused \| error`), validated at `version === 1` with `page.ref === requestedRef`. Small scrubbed JSON payloads travel inline; larger payloads travel as `gzip+json` Board attachments (`<= 2 MiB` compressed, `<= 16 MiB` uncompressed) with exact `compressedBytes` / SHA-256 / `gunzipSync({ maxOutputLength })` / `uncompressedBytes` / `validateTranscriptPage` verification. Errors map to fixed safe codes (`not_found \| invalid_cursor \| too_large \| read_failed`). Oversized un-uploadable pages trim oldest turns (and nested `work`/`segments`/`text` if one turn exceeds the inline budget) with `truncated: true`. |
| `sessions/triage` | `glade.session-triage@1` | `false` | Owner-scoped cross-machine archive/restore records (`ref`, `archived`, `archivedAtUpdatedAt`, `recordedAt`), validated at `version === 1`. Bridge (`readTriageMap` / `publishTriage`) keys by full `SessionRef` (`machineId:host:nativeId`) and resolves last-write-wins by server `msg.createdAt`; consumer UIs apply restore-on-newer-`updatedAt` policy and never hide Board delegation tasks. |
| `sessions/focus-deck` | `glade.focus-deck@1` | `false` | Owner-scoped cross-machine Focus Deck snapshots (`revision`, `visions`, `clusters`, `clusterAssignments`, `watchpoints`, `updatedAt`, optional `updatedByMachineId`), validated at `version === 1` (`workspaceFilePath` forbidden on wire). Bridge (`readFocusDeck` / `publishFocusDeck`) resolves the latest owner-authored snapshot ordered by `(revision, server msg.createdAt)`. |

### Opt-In Sharing Policy, Wakeups & Retention

- **Machine-local opt-in (`targets.toml`):** `[sessions].share` accepts `"off"` (default), `"summaries"`, or `"transcripts"`, parsed solely by `glade-worker config load --json` (invalid values fail closed).
  - `"off"`: supervisor publishes nothing and ignores `sessions/rpc`. Downgrading from `"summaries"` or `"transcripts"` to `"off"` posts an empty tombstone snapshot (`{ sessions: [], ttlMs: 1000 }`) so peers clear stale rows immediately.
  - `"summaries"`: supervisor publishes tiered presence (scrubbed `title` and resolved `org/repo` slugs only, replacing raw directory basenames with `hostLabel` and withholding `summary` and `statusDetail`) and replies `{ status: 'refused' }` to `sessions/rpc`.
  - `"transcripts"`: supervisor publishes scrubbed presence (sorted by `updatedAt` desc before the 40-session cap) and serves scrubbed transcript pages.
- **SSE wakeups (`supervisor.ts`):** When `share !== 'off'`, the supervisor runs `watchSessions` with backoff, subscribes to `@vercel/board` SSE `raw.events({ channel: 'sessions/rpc' })` for sub-second wakeups on `live` transitions and root `message.posted` events, and keeps a safety fallback poll.
- **Retention:** Expiration of presence and RPC requests is read-side only; `@vercel/board` does not automatically prune historical `noSync` messages or gzip attachments in `sessions/*`.
- **Non-normative operational defaults:** Presence publisher currently caps at 40 sessions / `9,200` chars, `5m` default TTL (refresh at 75%), and `15s` minimum interval; RPC uses a `6 KiB` inline cap, `2 MiB` compressed / `16 MiB` uncompressed attachment cap, `350 ms` / `10s` caller poll (`status: 'offline'` on timeout), `60s` SSE fallback poll, and `120s` config reconcile.

---

## 6. Authorization, Secret Scrubbing & MCP Surface

### Owner-Only Record Verification

Every record read from `sessions/presence`, `sessions/rpc`, and `sessions/triage` passes through `records.ts` (`readOwnerChannelRecords` / `readOwnerThreadReplies`). Readers resolve their own owner identity from `board.me()` (when `requirePerson: true`, the reader itself MUST hold an authenticated `person` credential, rejecting `board:client` or agent profiles) and accept only messages where `by.actor === owner.actor`, `by.profile === null`, `from === null`, `editedAt === null`, and `deleted === false`.

### Defense-in-Depth Secret Scrubbing & Privacy Caveats

The canonical linear-time secret scrubber lives in `glade-worker` (`crates/glade-worker/src/sessions/scrub.rs`, capped at `256 KiB` per field) and runs at parse time **before** field truncation so 82/140/160-character limits never clip closing PEM markers or token prefixes. It covers PKCS#8 (`-----BEGIN PRIVATE KEY-----`), RSA/EC/OPENSSH/ENCRYPTED, and unterminated PEM blocks; AWS/GCP/Azure keys and SAS signatures; URL basic-auth credentials; JWTs; GitHub classic and `github_pat_`, GitLab, npm, Hugging Face, Vercel, OpenAI/Anthropic, Stripe, and Slack tokens/webhooks; HTTP and JSON `Authorization` headers; and labeled generic secrets across `turn.text`, `turn.segments`, `turn.work` (`headline`, `steps[].label/detail`, `checklist[].title`), `turn.question`, `turn.meta.command`, and session summaries (`list`, `read`, and `watch`).

TypeScript (`scrubSecretsFromText`, `scrubTranscriptPage`, `scrubWireSessionSummary`) mirrors the same pattern set as a send-side and receive-side backstop for older peers.

Scrubbing remains defense-in-depth, not a confidentiality guarantee, because conversation prose can still carry unprefixed secrets or proprietary code. `work` blocks stay enabled by default for operator UIs; agent-facing MCP payload policies are governed separately by RFC 0010.

### Read-Only MCP Tools (`packages/glade-board/src/mcp.ts`, RFC 0010)

`glade-board mcp` exposes two read-only session inspection tools to unfenced interactive lead sessions:

- **`session_list`**: Filters by `project` (substring on `project` or internal `local.cwd`), `host` (canonicalized via `normalizeOriginHost`), `machine` (substring on `ref.machineId`), `status`, `localOnly` (default `false`), `limit` (`1..100`, default `25`), and `maxAgeHours` (default `72` hours = 3 days, matching `glade-worker`). Strips `local` (`cwd`, `workspacePaths`, `nativeHref`) after filtering, scrubs wire summaries, and hides remote peers whose `agentReads` presence tag is `"off"` or absent (applying `summaries`-tier field redaction when `agentReads === "summaries"`).
- **`session_read`**: Reads a transcript by `(host, nativeId, machineId?, limit?, before?, includeActivity?)`, defaulting `machineId` to the local machine (`limit` default `20`, max `100`; deprecated `after` is refused with `invalid_arguments`).
  - **Remote agent authorization (`[sessions].agent_reads`):** Remote reads post `glade.session-transcript-request@1` via `raw.as('session-reader')` with audit-only `requestedBy` metadata. Serving supervisors verify `isOwnerProfileRecord(msg, owner, 'session-reader')`, enforce `min(share, agent_reads) === 'transcripts'` (default `agent_reads = "off"`, refusing otherwise with `agent_reads_disabled`), and apply a sliding-window rate limit (`20` requests / `60s`, refusing with `rate_limited`).
  - **Payload hardening:** `includeActivity` defaults to `false` (passing `--omit-work` to `glade-worker` so `work`/`activity` turns are filtered before applying `limit`, plus a TS backstop), always scrubs secrets across local and remote reads, enforces `4,000` chars/turn and `32,000` chars/response (`truncated: true`), and returns a structured `{ status: 'ok', untrusted: true, source, includeActivity, truncated, turns, ... }` envelope.
- **Factual taint provenance (`McpSessionTaintTracker`):** Each `runBoardMcpServer()` process tracks foreign `session_read` sources (deduplicated, capped at `8` + `omittedSources`) and stamps optional `transcriptTaint: TranscriptTaintV1` onto subsequent `board_delegate` (`glade.assignment@1`) and `board_review` (`glade.review@1` + follow-up assignments) calls without altering `reviewer` semantics. `listBoardThreads()` projects `transcriptTaint` onto `BoardThreadSummary`.
- **Multi-signal delegated worker fencing (`detectDelegatedWorkerFence`):** Omits `session_list`/`session_read` from `tools/list` and refuses direct calls with `delegated_worker_fenced` when any signal matches: env vars (`GLADE_DELEGATED_WORKER=1`, `GLADE_DESKTOP_SHIM_SOCKET`, legacy `GLADE_DESKTOP_BROKER_SOCKET`), `process.cwd()` inside `<GLADE_BOARD_HOME>/{worktrees,runs}` or `/gbw/`, or a `glade-worker` ancestor process (with `glade-worker` `env::scrub_command` stamping `GLADE_DELEGATED_WORKER=1`). Documented honestly as labeled narrowing on same-user shell-capable workers.
