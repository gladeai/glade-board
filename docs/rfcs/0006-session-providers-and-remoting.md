---
stage: available
---

# RFC 0006: Portable Session Providers and Board-Mediated Remoting

## Summary

This RFC defines a read-only local session observation engine (`glade-worker sessions`), a portable TypeScript contract (`@gladeai/glade-board-protocol/sessions`), a unified `SessionRegistry` (`@gladeai/glade-board/sessions`), and an isolated, owner-only Board remoting protocol (`glade.sessions@1`, `glade.session-transcript-request@1`, `glade.session-transcript-page@1`, `glade.session-triage@1`).

Interactive coding sessions across Antigravity, Claude Code, Codex, Copilot CLI, and VS Code Agent Host become discoverable and readable across macOS, Linux, and Windows without opening inbound network ports. Machine-local filesystem paths stay strictly on the owning host, remote transcripts cross `@vercel/board` lazily on demand over an isolated `sessions/` namespace, and cross-machine archive state syncs cleanly through `sessions/triage`.

For the current present-tense specification of the shipped stack, see [Portable Session Providers & Board-Mediated Remoting](../canon/sessions.md). Interactive writeback, dynamic multi-host composition, live streaming deltas, and agent-facing MCP session tools are intentionally outside this RFC and deferred to focused follow-up RFCs.

## Motivation

Cross-machine agent work splits down the middle when only delegated threads are portable. Tasks delegated through `glade-board` ([RFC 0003](0003-board-mediated-delegation.md)) live on `@vercel/board`, advertise progress across machines, and inspect identically from anywhere. Interactive conversations, where most day-to-day steering happens, live in harness-private SQLite databases and JSONL logs on whichever machine started them.

Without a shared read contract, every local client that orients an operator across harnesses has to maintain its own fragile parsers for Antigravity, Claude Code, Codex, and Copilot storage. Worse, an operator sitting at a laptop cannot tell whether an interactive thread on a remote workstation is still running, waiting on an input prompt, or finished, and cannot read its recent turns before deciding whether to switch machines.

`glade-board` already solves the hard distributed-systems half of this problem. Every participating machine runs a supervised daemon with an outbound-only connection to `@vercel/board`, TTL-bounded machine presence, and strict owner-account verification on control frames. Putting all local harness parsers inside the native `glade-worker` Rust engine and exposing one normalized turn model over an isolated `sessions/` Board namespace gives local UIs, zero-Node CLI commands, and remote peers one parser layer and one security boundary.

## Guide-Level Explanation

### Separating harness storage from caller location

Local session observation and cross-machine remoting meet at three boundaries:

![Portable session providers and Board-mediated remoting: an Operator Client routes local reads to glade-worker and remote queries through BoardSessionBridge over isolated noSync sessions/* channels (sessions/presence, sessions/rpc, sessions/triage), while a Remote Peer supervisor verifies owner identity and share policy, reads five harnesses via glade-worker sessions in Rust, scrubs secrets, and returns inline or gzip-attached transcript pages](assets/0006-session-remoting.svg)

On the **operator client**, `SessionRegistry` stamps local sessions with the canonical `machineId` from `glade-worker`, merges fresh remote presence snapshots, and routes `readTranscript(ref)` either to the local Rust engine (in milliseconds, with no Board hop) or through `BoardSessionBridge` when `ref.machineId` belongs to another machine:

```ts
import {
  createBoardSessionBridge,
  createSessionRegistry,
} from '@gladeai/glade-board/sessions'

const registry = createSessionRegistry({
  // Explicit override; defaults to glade-worker's canonical platform-prefixed machineId
  machineId: localMachineId,
  // Omit for purely local operation without @vercel/board
  remoteBridge: createBoardSessionBridge(boardHandle),
})

const { sessions, diagnostics } = await registry.listSessions({
  maxAgeMs: 3 * 86_400_000,
})

// Identical call whether the session lives locally or on a remote peer
const res = await registry.readTranscript(sessions[0].ref, { limit: 40 })
if (res.status === 'ok') {
  renderTurns(res.page.turns)
}
```

Native CLI callers get the exact same local parsers without spawning Node.js (`glade-board sessions list --json` and `glade-board sessions read <provider> <nativeId> --json` dispatch straight into `crates/glade-worker/src/sessions/`).

Delegated Board threads stay governed by `gladeDelegationProtocol` ([RFC 0003](0003-board-mediated-delegation.md)). Consumer UIs can display delegated threads beside interactive sessions, or nest them under `origin.sessionId` ([RFC 0007](0007-read-to-settle-and-delegation-provenance.md)), without forcing delegation state machines into `SessionProvider`.

### Machine-local metadata and shared wire summaries

`glade-board` keeps raw filesystem paths, vendor credentials, and desktop launcher commands strictly machine-local. On the owning machine, `SessionSummary.local` carries `{ cwd?, workspacePaths?, nativeHref? }` so desktop UIs can focus an existing IDE window or hand off to a native app.

Before any summary is published onto `sessions/presence`, `redactSessionSummaryForWire()` strips `local` completely, and the wire schema rejects any entry containing `local`. Remote peers receive only the logical project slug (`org/repo`), title, coarse status, timestamps, and read capabilities. Full transcripts never broadcast eagerly; turns cross the wire lazily only when the operator opens a remote session.

### Isolated channels and opt-in remoting

Remote session traffic lives strictly inside `sessions/presence`, `sessions/rpc`, and `sessions/triage`, never inside `delegation/*`. Under [RFC 0003](0003-board-mediated-delegation.md), delegated worker agents hold read grants on `delegation/` channels; isolating `sessions/` guarantees a prompt-injected worker cannot scrape session titles or fetched transcripts.

Every frame is posted with `noSync: true` so summaries and transcripts never mirror to external Slack or GitHub bridges. Sharing is opt-in per machine in machine-local `targets.toml`:

```toml
[sessions]
# "off" (default) | "summaries" | "transcripts"
share = "off"
```

Defaulting to `"off"` ensures upgrading `glade-board` on a shared or restricted laptop never broadcasts session metadata silently. Opted-in supervisors wake on local filesystem changes via `glade-worker sessions watch` and subscribe to `@vercel/board` SSE on `sessions/rpc` (with a safety fallback poll) for sub-second remote transcript replies.

## Reference-Level Explanation

### 1. Layer and package split

| Layer | Package / Binary | Responsibility |
| --- | --- | --- |
| **Pure session protocol** | `@gladeai/glade-board-protocol/sessions` (re-exported at `@gladeai/glade-board/sessions`) | Browser-safe, zero-Node.js types, `redactSessionSummaryForWire`, `paginateLocalTranscriptTurns`, and [RFC 0004](0004-board-protocols.md) `defineProtocol` definitions (`gladeSessionsProtocol`). |
| **Node registry & remoting** | `@gladeai/glade-board` (`sessions/registry.ts`, `supervisor.ts`, `records.ts`, `targets.ts`) | `createSessionRegistry`, `watchSessions` NDJSON bridge, `createBoardSessionBridge`, presence publisher, SSE `sessions/rpc` responder, and defense-in-depth secret scrubbing. |
| **Native session engine** | `glade-worker` (`crates/glade-worker/src/sessions/*`) | Sole local provider implementation (`antigravity`, `claude-code`, `codex`, `copilot`, `vscode-copilot`), incremental JSONL reader, read-only SQLite prober, filesystem watcher, and zero-Node `glade-board sessions` CLI. |

TypeScript contains no native filesystem or SQLite harness readers. Passing `localProviders` to `createSessionRegistry` replaces the default `glade-worker` adapter (intended for tests and custom callers) instead of merging across overlapping local providers; interactive clients hosting their own live threads filter those thread IDs explicitly until a dedicated dynamic host-composition RFC exists.

### 2. Core interfaces, rich turns, and discriminated results

Local providers emit machine-agnostic summaries and pages. `SessionRegistry` and `glade-worker` stamp `machineId` from one canonical default (`--machine-id` -> `$GLADE_MACHINE_ID` -> platform-prefixed hostname), with TypeScript passing `--machine-id` explicitly when configured so supervisor and CLI agree.

```ts
export type CanonicalSessionHost =
  | 'antigravity'
  | 'claude-code'
  | 'codex'
  | 'copilot'
  | 'vscode-copilot'

export interface SessionRef {
  readonly machineId: string
  readonly host: string
  readonly nativeId: string
}

export type SessionStatus = 'running' | 'awaiting_input' | 'failed' | 'idle'

export interface SessionCapabilities {
  readonly transcript: boolean
  readonly stream: boolean    // false in v1; reserved for future streaming RFC
  readonly reply: boolean     // false in v1; reserved for future writeback RFC
  readonly approvals: boolean // false in v1; reserved for future writeback RFC
  readonly archive?: boolean  // false in v1; cross-machine triage uses sessions/triage
}

export interface LocalSessionMetadata {
  readonly cwd?: string
  readonly workspacePaths?: readonly string[]
  readonly nativeHref?: string
}

export interface LocalSessionSummary {
  readonly host: string
  readonly nativeId: string
  readonly hostLabel: string
  readonly title: string
  readonly project?: string
  readonly status: SessionStatus
  readonly statusDetail?: string
  readonly updatedAt: string // ISO-8601 UTC
  readonly createdAt?: string
  readonly model?: string
  readonly summary?: string
  readonly capabilities: SessionCapabilities
  /** Strictly machine-local; stripped by redactSessionSummaryForWire(). */
  readonly local?: LocalSessionMetadata
}

export interface SessionSummary extends Omit<LocalSessionSummary, 'host' | 'nativeId'> {
  readonly ref: SessionRef
}

export type TranscriptTurnRole =
  | 'user'
  | 'assistant'
  | 'system'
  | 'work'
  | 'question'
  | 'activity' // reserved; unemitted in v1

export interface WorkBlockMeta {
  readonly headline: string
  readonly startedAt: string
  readonly endedAt?: string
  readonly stepCount: number
  readonly steps: readonly {
    readonly id: string
    readonly kind: 'focus' | 'edit' | 'read' | 'command' | 'subagent' | 'tool'
    readonly label: string
    readonly detail?: string
    readonly at: string
  }[]
  readonly checklist?: readonly {
    readonly title: string
    readonly status: 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed'
  }[]
}

export interface QuestionBlockMeta {
  readonly pending: boolean
  readonly items: readonly {
    readonly question: string
    readonly options: readonly string[]
    readonly multiSelect?: boolean
    readonly answer?: string
  }[]
}

export interface UserQuoteSegment {
  readonly quote: string
  readonly text: string
}

export interface TranscriptTurn {
  /** Stable within the session so UIs can upsert mutated trailing work/question turns. */
  readonly id: string
  readonly role: TranscriptTurnRole
  readonly author: string
  readonly at: string // ISO-8601 UTC
  readonly text: string
  readonly status?: 'running' | 'completed' | 'failed'
  readonly work?: WorkBlockMeta
  readonly question?: QuestionBlockMeta
  readonly segments?: readonly UserQuoteSegment[]
  readonly meta?: {
    readonly command?: string
    readonly exitCode?: number | null
    readonly threadId?: string
    readonly colleague?: string
  }
}

export interface LocalTranscriptPage {
  readonly host: string
  readonly nativeId: string
  readonly turns: readonly TranscriptTurn[] // oldest -> newest
  readonly totalTurns?: number
  readonly hasMore: boolean
  /** Opaque start-anchored cursor for loading older history via `before`. */
  readonly nextCursor?: string
  readonly updatedAt: string
}

export interface TranscriptPage extends Omit<LocalTranscriptPage, 'host' | 'nativeId'> {
  readonly ref: SessionRef
}

export type TranscriptResult<P = TranscriptPage> =
  | { readonly status: 'ok'; readonly page: P }
  | { readonly status: 'not_found' }
  | { readonly status: 'refused'; readonly reason: string }
  | { readonly status: 'offline'; readonly reason: string }
  | { readonly status: 'error'; readonly reason: string }

export interface ReadTranscriptOptions {
  /** Maximum turns to return (default 40, hard cap 100 per page). */
  readonly limit?: number
  /** Opaque cursor from `page.nextCursor` to fetch older turns. */
  readonly before?: string
}

export interface SessionProvider {
  readonly host: string
  readonly hostLabel: string
  readonly capabilities: SessionCapabilities

  listSessions(options?: {
    readonly maxAgeMs?: number
    readonly limit?: number
    readonly nowMs?: number
  }): Promise<readonly LocalSessionSummary[]>
  readTranscript(
    nativeId: string,
    options?: ReadTranscriptOptions,
  ): Promise<TranscriptResult<LocalTranscriptPage>>
  archiveSession?(nativeId: string, archived: boolean): Promise<void>
}
```

### 3. Backward pagination, mutable trailing turns, and storage isolation

Backward history pagination uses opaque start-anchored cursors (`before: page.nextCursor`) so concurrent appends at the tail of an active JSONL log never shift older page boundaries. Malformed cursors fail explicitly with `{ status: 'error', reason }` instead of returning an arbitrary slice, and JSONL readers consume only `\n`-terminated lines so in-flight harness writes never abort a read.

Live refresh re-fetches the latest tail page and merges it against loaded history by stable `turn.id`. Shipped `work` blocks and `question` turns mutate in place as new tool calls fold into an active rollup or an operator answers a pending prompt; tail-page refresh handles those in-place mutations cleanly without an append-only cursor silently missing updates at an unchanged starting byte offset. Incremental forward delta cursors (`after` / `tailCursor`) and `capabilities.stream` are intentionally omitted from this RFC's normative contract.

`SessionRegistry.listSessions()` isolates failures per source. An uninstalled harness returns an empty list with no diagnostic, while a locked SQLite store, unreadable file, or unreachable Board bridge records a `ProviderDiagnostic` (`unavailable | locked | timeout | error`) without dropping healthy providers.

Every Rust provider enforces strict storage safety. SQLite stores open strictly `READ_ONLY | NO_MUTEX` with `PRAGMA busy_timeout = 1000`, mapping lock contention to `locked` so a busy database never breaks discovery for other providers. Every `nativeId` is validated against a strict ASCII allowlist (`1..128` characters), and every resolved transcript path (including Codex `rollout_path`) is canonicalized and verified inside its harness storage root with case-insensitive containment on Windows.

### 4. Local harness providers in `glade-worker`

Per-harness discovery filters, worker-run exclusions, Git remote slug resolution, and tail-scan status heuristics are best-effort adapters that evolve with upstream harness formats:

| Host ID(s) | Storage Root | Worker-Run Filtering & Status | Rich Turn Normalization |
| --- | --- | --- | --- |
| `antigravity` | `$ANTIGRAVITY_APP_DATA_DIR` (`conversation_summaries.db`, `brain/<id>/.../transcript.jsonl`) | Top-level human chats (`parent_conversation_id=''`, `agent_name=''`, `nesting_depth=0`, `killed=0`, non-CLI, non-archived). Running rows inspect tail for unanswered `ask_question` -> `awaiting_input`. | `@[Quote]` `segments`, `update_focus`/`update_steps` `work` + `checklist`, `ask_question` + `A1:` `question`, `ERROR_MESSAGE` -> failed `system`. |
| `claude-code` | `$CLAUDE_CONFIG_DIR` (`projects/<proj>/<id>.jsonl`) | Filesystem scan excluding empty/stale/sidechain files, noise directories, and delegated runs indexed under `glade-board` run directories. Tail scan infers `awaiting_input`, `failed`, `running`, or `idle`. | Strips system/command envelopes; folds contiguous tool calls into `work` blocks and `AskUserQuestion` + `tool_result` into `question` turns. |
| `codex` | `$CODEX_HOME` (newest `state_<N>.sqlite` + `sessions/` rollouts) | Unarchived `threads` within `maxAgeMs`, excluding `source='exec'`, subagent spawns, and noise directories. Reports `idle` (SQLite index exposes no live turn state). | Skips injected instruction/environment preambles; maps `turn_aborted` -> failed `system` and tool calls -> `work`. |
| `vscode-copilot`, `copilot` | `$COPILOT_HOME` (`session-store.db`, `session-state/<id>/events.jsonl`, `workspace.yaml`) + optional VS Code `agent-host.db` | Classifies `vscode-copilot` from `agent-host.db` or `workspace.yaml`; excludes VS Code side/archived chats and Board AHP worker runs. Tail scan detects `ask_user`/`permission.requested` -> `awaiting_input`, `session.error` -> `failed`, or active turns -> `running`. | Maps structured lifecycle events into user/assistant turns, `work` rollups, and failed `system` turns; sets `nativeHref` when VS Code `owner_session_uri` is present. |

### 5. Isolated Board wire protocol (`sessions/*`)

All four frames are defined via [RFC 0004](0004-board-protocols.md) `defineProtocol` (`StandardSchemaV1 & StandardJSONSchemaV1`), validated on read, and posted with `noSync: true`:

| Channel | Schema | Payload & Bounds |
| --- | --- | --- |
| `sessions/presence` | `glade.sessions@1` | `{ machineId, publishedAt, ttlMs, sessions: WireSessionSummary[] }` (schema caps: `maxItems: 60`, `ttlMs: 1_000..86_400_000`, `local` forbidden). Readers ignore their own `machineId` and drop snapshots past `ttlMs`. Switching `share` to `"off"` publishes an empty tombstone snapshot so stale rows clear immediately instead of lingering until TTL. |
| `sessions/rpc` (root) | `glade.session-transcript-request@1` | `{ requestId, targetMachineId, host, nativeId, limit: 1..100, before?, requestedAt }`. Supervisors ignore requests older than `120_000 ms` or with an already-answered `requestId`. |
| `sessions/rpc` (reply) | `glade.session-transcript-page@1` | `{ requestId, machineId, status: 'ok' \| 'not_found' \| 'refused' \| 'error', page?, attachment?, truncated?, error?, respondedAt }`. Serialized pages up to `6 KiB` travel inline; larger pages travel as `gzip+json` Board attachments up to `2 MiB` compressed with SHA-256 verification and bounded decompression. |
| `sessions/triage` | `glade.session-triage@1` | `{ ref: SessionRef, archived, archivedAtUpdatedAt, recordedAt }`. Keyed by full `SessionRef` (`machineId`, `host`, `nativeId`) with last-write-wins by `recordedAt`; consumer UIs auto-restore a session when its `updatedAt` advances past `archivedAtUpdatedAt` and never hide Board delegation threads. |

If no matching owner-attested reply arrives on `sessions/rpc` within the caller timeout (default `10s`), `readTranscript` returns `{ status: 'offline', reason }`.

### 6. Authorization, scrubbing, and privacy boundaries

Every record read from `sessions/presence`, `sessions/rpc`, and `sessions/triage` must satisfy owner-only verification against `board.me()`:

```ts
function isOwnerSessionRecord(msg: BoardMessage, owner: BoardIdentity, requirePerson: boolean): boolean {
  if (requirePerson && owner.kind !== 'person') return false
  return (
    msg.by.actor === owner.actor &&
    msg.by.profile === null && // rejects all agent-profile callers
    msg.from === null &&       // rejects externally synced bridge messages
    msg.editedAt === null &&
    msg.deleted === false
  )
}
```

On `sessions/rpc` requests, the supervisor passes `requirePerson = true` so only an authenticated human owner credential can trigger remote transcript reads. Machines configured with `[sessions].share = "summaries"` publish presence snapshots and reply `{ status: 'refused' }` to transcript requests; `"off"` suppresses presence (after clearing with a tombstone) and ignores RPC.

`work` blocks are included by default so remote UIs render the same structured focus, checklist, and step rollups as local UIs.

Because tool summaries and command details travel in `work` blocks, defense-in-depth secret scrubbing must run in `glade-worker` at parse time before field truncation (so 140-character step or 160-character summary limits never clip closing PEM markers or token prefixes), with TypeScript re-scrubbing on both send and receive as a backstop.

Scrubbing covers `turn.text`, `turn.segments`, `turn.work` (`headline`, `steps[].label`, `steps[].detail`, `checklist[].title`), `turn.question`, `turn.meta`, and `sessions/presence` fields. At `share = "summaries"`, presence publishes only scrubbed `title` and resolved `org/repo` project slugs, withholding free-text `summary`, `statusDetail`, and raw directory basenames until `share = "transcripts"`.

Scrubbing remains defense-in-depth, not a confidentiality guarantee, because conversation prose can still contain unprefixed secrets or proprietary code. The real privacy boundary is the combination of an owner-only personal Board, strict `sessions/` channel isolation away from worker `delegation/` grants, explicit per-machine `[sessions].share` opt-in, and lazy on-demand transcript fetching.

**Platform caveat on retention:** `noSync: true` prevents mirroring into external Slack or GitHub channels, not durable storage inside `@vercel/board`. Until `@vercel/board` supports TTL expiry or owner-initiated pruning on `sessions/rpc`, fetched remote transcript pages and their gzip attachments remain subject to the Board instance's retention policy.

## Drawbacks

Reading host-private SQLite databases and JSONL logs exposes `glade-worker` to upstream schema drift whenever a harness changes its internal tables or log format. Concentrating all five parsers in one native Rust crate with fixture tests localizes that maintenance, but defensive parsing remains an ongoing cost until harnesses expose stable local read APIs.

Routing remote transcripts through `@vercel/board` trades sub-100ms loopback latency for zero inbound ports and sleep-tolerant fan-out across roaming laptops. First load of a remote transcript incurs roughly 0.5–2 seconds of Board round-trip and attachment transfer latency, and fetched pages persist in `sessions/rpc` until Board-level pruning exists.

Normalizing heterogeneous transcripts into `TranscriptTurn` records is intentionally lossy. Harness-native diffs, raw thinking traces, embedded interactive widgets, and image binaries stay inside the owning desktop app behind a native open handoff.

## Rationale and Alternatives

**Why a native Rust engine instead of TypeScript providers?** Early prototyping considered keeping v1 providers in TypeScript, but moving all five providers into `glade-worker` eliminated Node.js startup overhead for `glade-board sessions`, avoided `node:sqlite` version skew across machines, shared one incremental JSONL/SQLite implementation across CLI, supervisor, and MCP, and aligned directly with `glade-board`'s self-contained native binary distribution.

**Why drop `includeActivity` filtering and keep `work` blocks always-on?** Early drafts treated raw tool output as an opt-out `'activity'` stream. Once compact `work` rollups replaced raw tool dumps, Workbench depended on `work` blocks by default and `--include-activity` became a dead flag claiming privacy filtering it did not perform. Retiring that dead promise and scrubbing `work` fields directly is both more honest and safer.

**Why omit interactive writeback, static precedence layering, incremental `after` cursors, and MCP session tools from this RFC?** Each represents a distinct boundary that would be prematurely frozen inside a read-only remoting contract:

| Deferred Surface | Why It Stays Out of RFC 0006 | Follow-Up Track |
| --- | --- | --- |
| **Agent-facing MCP tools** (`session_list`, `session_read`) | Crosses an LLM trust boundary: untrusted transcript ingestion, local scrubbing, and owner-vs-agent principal distinction on `sessions/rpc`. | Dedicated Stage 1 RFC (next in queue) |
| **Dynamic multi-host composition** | Static `localProviders` precedence cannot handle hosts freely joining and leaving; HITL workflows can use Board as rendezvous and surface overlap to the operator. | Dedicated dynamic membership RFC |
| **Interactive writeback** (`reply`, `approvals`, `subscribe`) | Requires safe harness write protocols (`codex app-server`, ACP, AHP) that do not race an open desktop window. | Follow-up writeback RFC |
| **Live streaming & `after` deltas** | Mutable trailing `work` and `question` turns break naive append-only cursors; durable Board messages are poorly suited to chatty step-by-step streaming. | Follow-up streaming RFC if workloads demand it |

**Why `@vercel/board` over direct peer-to-peer HTTP?** Direct machine-to-machine HTTP over Tailscale would require every laptop to run an inbound listener, manage peer credentials and roaming sleep transitions, and defend another lateral-movement surface. Reusing `glade-board`'s outbound-only Board loop, SSE wakeups, owner verification, and attachment storage works identically across macOS, Linux, and Windows.

## Prior Art

The outbound-only supervisor loop, TTL-bounded presence snapshots, and owner-account verification carry forward `glade-board`'s worker presence and `glade.fleet-update@1` control model. Wire schemas build on [RFC 0004](0004-board-protocols.md) (`defineProtocol`), oversized transcript pages reuse the Board attachment contract from [RFC 0005](0005-worktree-checkpoints.md), and session-to-delegation nesting connects to `origin.sessionId` in [RFC 0007](0007-read-to-settle-and-delegation-provenance.md).

## Stage 4 Promotion Gates (Remaining Before `recommended`)

An independent colleague security audit identified concrete wire-privacy and hardening gates that must land before promoting this RFC from `available` to `recommended`:

| Gate | Requirement |
| --- | --- |
| **Rust-side full-surface scrubbing** | Move the canonical scrubber into `glade-worker` before field truncation; fix PKCS#8 (`BEGIN PRIVATE KEY`) and unterminated PEM blocks with bounded spans; add AWS, GCP, Azure, URL basic-auth, JWT, `github_pat_`, Stripe, GitLab/npm/HF, Slack, JSON `authorization`, and labeled-secret patterns; cover `work`, `question`, `meta`, and presence; keep TypeScript send/receive scrubbing as a backstop. |
| **Tiered presence & tombstone** | At `share = "summaries"`, withhold `summary`, `statusDetail`, and non-`org/repo` directory names; publish an empty tombstone (`sessions: [], ttlMs: 1000`) when `[sessions].share` downgrades to `"off"`. |
| **Remote schema validation & bounded gunzip** | Validate every consumed `sessions/*` frame with Standard Schema (`version === 1`), order and expire by server `msg.createdAt` (fail closed if absent), verify `s.ref.machineId === record.machineId` and `page.ref === requestedRef`, enforce attachment `compressedBytes` (`<= 2 MiB`), and bound `gunzipSync` with `maxOutputLength` (`<= 16 MiB`, exact `uncompressedBytes`). |
| **Read-path & argv hardening** | Enforce discovery exclusions (`is_readable`) on `sessions read` so worker, subagent, and archived IDs cannot be fetched by ID; pass `--` before positional args in TypeScript and reject `-`-prefixed positionals in Rust; map RPC errors to fixed codes instead of forwarding stderr; cap full-file `idx:` reads (`<= 64 MiB`). |
| **Dead-flag & triage hygiene** | Retire the no-op `includeActivity` privacy claim, key `readTriageMap` by full `SessionRef` (`machineId:host:nativeId`), check existing thread replies to bound `answeredRequestIds`, and reconcile local `board:client` `requirePerson` handling. |

## Future Possibilities

The immediate follow-up is a dedicated RFC for agent-facing MCP session tools (`session_list` and `session_read`), covering local secret scrubbing, untrusted-transcript prompt-injection framing, fixed worker fencing (`GLADE_DESKTOP_SHIM_SOCKET`), and explicit policy for agent-initiated remote reads.

Longer term, dynamic host membership can replace static provider precedence using Board as a rendezvous bus with human-in-the-loop conflict surfacing, safe harness write protocols can layer `reply` and `approvals` onto this read-only base, and `sessions/rpc` can adopt automatic TTL expiry or owner-initiated pruning as soon as `@vercel/board` exposes retention controls.
