---
stage: available
---

# RFC 0006: Portable Session Providers and Board-Mediated Remoting

## Summary

Introduce a `SessionProvider` contract and Board-mediated remoting protocol (`glade.sessions@1`, `glade.session-transcript-request@1`, `glade.session-transcript-page@1`) across `@gladeai/agent-plugins/sessions` and `@gladeai/agent-plugins-board/sessions`. Each interactive coding harness (Antigravity, Codex Desktop, Copilot CLI / VS Code Agent Host, local `codex app-server` sessions, and future harnesses such as Claude Code or ACP servers) implements one narrow local provider interface to list recent sessions and read paginated, normalized conversation turns. A unified `SessionRegistry` serves local providers in-process and routes remote queries through `glade-board` supervisors over an isolated, owner-scoped `sessions/` namespace on `@vercel/board`, making interactive sessions across macOS and Windows first-class peers without opening inbound ports.

## Motivation

Cross-machine agent work currently splits down the middle, and only one half is visible. When an operator delegates a task through `glade-board` (RFC 0003), the thread lives on `@vercel/board`, advertises progress across machines, and can be inspected from anywhere. Interactive conversations, where most day-to-day steering happens (an Antigravity chat inside VS Code, a standalone Antigravity App conversation, or a Codex Desktop thread), exist only in harness-private local storage on whichever machine started them: `conversation_summaries.db` and `transcript.jsonl` for Antigravity, or `state_*.sqlite` and rollout JSONL logs for Codex.

Because interactive sessions have no shared abstraction, every local tool that tries to orient the operator across harnesses ends up inventing its own private readers. Early desktop clients such as Workbench had to wire separate backends for local `codex app-server` sessions, `@vercel/board` delegated threads, and read-only local harnesses, leaving native Antigravity and Codex Desktop rows reduced to a single truncated preview line even though the complete transcripts sat on the same disk. Delegated Board threads already have a typed, cross-machine protocol in `@gladeai/agent-plugins/collaboration`; interactive harness sessions have nothing comparable.

The blind spot gets worse across machines. An operator sitting at a MacBook with an active Antigravity or Codex conversation running on a Windows workstation or a second laptop cannot see whether that thread is running, idle, or stuck, and cannot read its latest turns before deciding whether to switch machines or pick up the work locally.

`glade-board` already solves the hard distributed-systems half of this problem. Every participating machine runs a supervised daemon that keeps an outbound-only connection to `@vercel/board`, publishes TTL-bounded machine presence, and enforces strict owner-principal authorization on control frames (the model introduced by `glade.fleet-update@1`, where a supervisor acts only when the Board server attests the sender as the human owner with no agent profile attached). Defining a shared `SessionProvider` trait that runs identically inside a local UI and inside a remote `glade-board` supervisor lets both cases share one parser layer, one normalized turn model, and one security boundary.

## Guide-Level Explanation

### Separating harness storage from caller location

The design separates how a harness stores sessions from where the caller is sitting. Each harness implements `SessionProvider` once for the local machine, knowing only how to list sessions for its own host (`antigravity`, `codex`, and so on) and read a paginated slice of normalized turns for a given `nativeId`. Local providers do not know about fleet configuration or whether `glade-board` is running.

Above those providers sits a `SessionRegistry`. The registry stamps every local record with the machine's `machineId`, resolves overlapping providers by precedence when two adapters see the same underlying thread, and merges live summaries published by remote machines.

```ts
import {
  createAntigravityProvider,
  createCodexProvider,
  createSessionRegistry,
} from '@gladeai/agent-plugins-board/sessions'

const registry = createSessionRegistry({
  // Uses defaultMachineId() when glade-board is configured, or 'local' standalone
  machineId: localMachineId,
  // Ordered by precedence: higher-capability providers win on the same nativeId
  localProviders: [
    workbenchCodexProvider,
    createAntigravityProvider(),
    createCodexProvider(),
  ],
  // Optional: omit for purely local use without glade-board
  remoteBridge: createBoardSessionBridge(boardHandle),
})

const { sessions, diagnostics } = await registry.listSessions({
  maxAgeMs: 3 * 86_400_000,
})

// Identical call whether the session lives on this Mac or on win:STUDIO
const res = await registry.readTranscript(session.ref, { limit: 40 })
if (res.status === 'ok') {
  renderTurns(res.page.turns)
}
```

When `session.ref.machineId` matches the local machine, `readTranscript` invokes the local provider directly in-process and reads `transcript.jsonl` or a Codex rollout log in milliseconds. When `session.ref.machineId` belongs to another machine, the registry routes the exact same call through `remoteBridge` over `@vercel/board`.

Delegated Board threads stay governed by `gladeDelegationProtocol` (RFC 0003). Their lifecycle of fenced task leases, `replay: 'never'` delivery proofs, and independent review verdicts is distinct from an interactive chat log. Consumer UIs can display delegated threads beside interactive sessions, or nest them under the interactive session named in `origin.sessionId`, without forcing delegation state machines into `SessionProvider`.

### Machine-local metadata and shared wire summaries

`glade-board` keeps raw filesystem paths, vendor credentials, and desktop launcher commands strictly machine-local. This RFC extends that rule to session discovery.

On the owning machine, a `SessionSummary` may carry an optional `local` metadata bag containing `cwd`, `workspacePaths`, and a native URI hint. Desktop clients rely on that local bag to make native handoff accurate, such as matching an Antigravity conversation's `workspace_uris` against open VS Code `.code-workspace` windows so opening a thread focuses the existing window instead of spawning a duplicate. Before a supervisor publishes summaries onto `@vercel/board`, `redactSessionSummaryForWire` strips `local` completely, leaving only the logical project slug (`vercel/ai-gateway` or `gladeai/agent-plugins`), title, coarse status, timestamps, and declared capabilities.

Full transcripts are never broadcast eagerly. Background presence carries only compact session metadata; conversation turns cross the wire lazily when the operator selects a remote session and the target supervisor verifies owner authorization.

### Capabilities over lowest-common-denominator fiction

Interactive harnesses legitimately differ in what they support today. A `codex app-server` session supports live streaming, inline replies, and interactive tool approvals. A local Antigravity or Codex Desktop conversation supports full transcript reading, while replying or answering a waiting prompt still belongs in the native desktop app until a stable write protocol exists.

Every `SessionSummary` therefore declares an explicit `capabilities` object (`transcript`, `stream`, `reply`, `approvals`). A client builds one conversation pane for all sessions: if `capabilities.transcript` is true it renders normalized turns (`user`, `assistant`, `activity`, `system`), and if `capabilities.reply` is true it mounts an interactive composer rather than a read-only footer. As individual providers add live tailing or write support, clients pick up those abilities automatically without introducing new workstream types.

### Remote transcripts without inbound ports

Remote discovery and transcript fetching use the same outbound-only `@vercel/board` loop as `glade-board`, placed inside a dedicated `sessions/` channel namespace (`sessions/presence` and `sessions/rpc`) outside `delegation/`. Keeping session traffic out of `delegation/` is a hard security requirement: under RFC 0003, delegated worker agents hold `Board.channel('delegation/', ['read', ...])` grants, so posting transcripts inside `delegation/` would let a prompt-injected worker passively scrape every remote conversation the owner inspects.

```mermaid
sequenceDiagram
    participant UI as Operator Client (Mac)
    participant B as ▲ board (sessions/*, noSync)
    participant W as glade-board Supervisor (Win)
    participant P as Local SessionProvider (Win)

    loop On digest change or TTL refresh
        W->>P: listSessions()
        W->>B: glade.sessions@1 (sessions/presence, local stripped)
    end

    UI->>B: glade.session-transcript-request@1 (sessions/rpc, owner principal)
    B-->>W: deliver request
    W->>W: verify owner person principal, profile==null, fresh (<2m), share=='transcripts'
    W->>P: readTranscript(nativeId, { limit, before })
    W->>B: glade.session-transcript-page@1 (reply, inline <=6KB or gzip attachment <=2MB)
    B-->>UI: deliver TranscriptPage
```

During idle operation, each opted-in supervisor runs its local providers periodically and posts a `noSync` `glade.sessions@1` snapshot to `sessions/presence` only when the summary digest changes or its TTL nears expiry. Remote registries read the newest fresh snapshot per remote `machineId`, ignore their own `machineId` to prevent self-echoes, and let sleeping machines age out naturally.

When the operator opens a session owned by `win:STUDIO`, the local client posts a `noSync` `glade.session-transcript-request@1` frame to `sessions/rpc` and waits with a bounded timeout for a reply on that thread. The `win:STUDIO` supervisor validates the sender, confirms that local policy allows transcript sharing, calls its local `SessionProvider.readTranscript()`, runs defense-in-depth secret scrubbing, and replies with a `noSync` `glade.session-transcript-page@1` frame. Small pages travel inline; larger pages travel as a gzip-compressed Board attachment.

## Reference-Level Explanation

### Package placement and browser safety

Following the package boundary established in RFC 0001, the pure contracts live in `@gladeai/agent-plugins/sessions` (`node=[]`, browser-safe). That entrypoint exports the TypeScript interfaces (`SessionRef`, `SessionCapabilities`, `SessionStatus`, `LocalSessionSummary`, `SessionSummary`, `TranscriptTurn`, `TranscriptPage`, `TranscriptResult`, `SessionProvider`, `SessionRegistry`), the RFC 0004 `defineProtocol` definitions for `sessions/presence` and `sessions/rpc`, pure pagination helpers, and `redactSessionSummaryForWire`.

The Node runtime implementations live in `@gladeai/agent-plugins-board/sessions` (Node >= 24). That entrypoint exports the filesystem and SQLite providers (`createAntigravityProvider`, `createCodexProvider`), `createSessionRegistry`, `createBoardSessionBridge`, and the supervisor-side publisher and RPC responder. Browser bundles and SvelteKit client modules import only from `@gladeai/agent-plugins/sessions`, keeping `node:sqlite`, `node:fs`, and platform path helpers strictly on the server.

### Core interfaces and discriminated results

Local providers return machine-agnostic `LocalSessionSummary` and `LocalTranscriptPage` values. `SessionRegistry` stamps `machineId` onto each record so providers stay decoupled from fleet configuration and work identically when `glade-board` is not installed.

```ts
export interface SessionRef {
  readonly machineId: string
  readonly host: string // 'antigravity' | 'codex' | 'workbench' | 'claude' | ...
  readonly nativeId: string
}

export type SessionStatus = 'running' | 'awaiting_input' | 'failed' | 'idle'

export interface SessionCapabilities {
  readonly transcript: boolean
  readonly stream: boolean
  readonly reply: boolean
  readonly approvals: boolean
  readonly archive: boolean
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
  readonly project?: string // canonical 'org/repo' slug or short workspace name
  readonly status: SessionStatus
  readonly statusDetail?: string
  readonly updatedAt: string // ISO-8601 UTC
  readonly createdAt?: string
  readonly model?: string
  readonly summary?: string
  readonly capabilities: SessionCapabilities
  /** Strictly machine-local; stripped before publishing onto Board. */
  readonly local?: LocalSessionMetadata
}

export interface SessionSummary extends Omit<LocalSessionSummary, 'host' | 'nativeId'> {
  readonly ref: SessionRef
}

export type TranscriptTurnRole = 'user' | 'assistant' | 'system' | 'activity' | 'work'

export interface WorkStepSummary {
  readonly id: string
  readonly kind: 'focus' | 'edit' | 'read' | 'command' | 'subagent' | 'tool'
  readonly label: string
  readonly detail?: string
  readonly at: string
}

export interface WorkBlockMeta {
  /** Human-readable headline (e.g. Antigravity update_focus phrase or concise tool rollup). */
  readonly headline: string
  readonly startedAt: string
  readonly endedAt?: string
  readonly stepCount: number
  readonly steps: readonly WorkStepSummary[]
}

export interface TranscriptTurn {
  /** Deterministic within the conversation (step index or native message ID) for stable UI diffing. */
  readonly id: string
  readonly role: TranscriptTurnRole
  readonly author: string
  readonly at: string // ISO-8601 UTC
  readonly text: string // Markdown for user/assistant/system; headline for work
  readonly status?: 'running' | 'completed' | 'failed'
  readonly work?: WorkBlockMeta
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
  readonly turns: readonly TranscriptTurn[] // oldest -> newest within the page
  readonly totalTurns?: number
  readonly hasMore: boolean
  /** Start-anchored opaque cursor for loading older turns via `before`. */
  readonly nextCursor?: string
  /** Start-anchored opaque cursor for polling newer turns via `after`. */
  readonly tailCursor?: string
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

export interface ProviderDiagnostic {
  readonly source: string // e.g. 'local:antigravity' or 'remote:win:STUDIO'
  readonly code: 'unavailable' | 'locked' | 'timeout' | 'error'
  readonly message: string
}

export interface ListSessionsOptions {
  readonly maxAgeMs?: number
  readonly limit?: number
  readonly nowMs?: number
}

export interface ReadTranscriptOptions {
  /** Maximum turns to return (default 40, hard cap 100 per page). */
  readonly limit?: number
  /** Opaque start-anchored cursor returned by `nextCursor` to fetch older turns. */
  readonly before?: string
  /** Opaque start-anchored cursor returned by `tailCursor` to fetch turns appended since last read. */
  readonly after?: string
  /** Include tool/command activity turns alongside user/assistant messages (default false). */
  readonly includeActivity?: boolean
}

export interface SessionProvider {
  readonly host: string
  readonly hostLabel: string
  readonly capabilities: SessionCapabilities

  listSessions(options?: ListSessionsOptions): Promise<readonly LocalSessionSummary[]>
  readTranscript(
    nativeId: string,
    options?: ReadTranscriptOptions,
  ): Promise<TranscriptResult<LocalTranscriptPage>>

  /** Optional live subscription for local interactive or file-tailed providers. */
  subscribe?(
    nativeId: string,
    options: Pick<ReadTranscriptOptions, 'limit' | 'includeActivity'>,
    onEvent: (event:
      | { readonly type: 'page'; readonly page: LocalTranscriptPage }
      | { readonly type: 'closed' }
      | { readonly type: 'error'; readonly message: string }
    ) => void,
  ): () => void

  /** Capability-gated interactive actions (only present when capabilities.reply / approvals / archive is true). */
  sendMessage?(nativeId: string, text: string, opts?: { steer?: boolean; interrupt?: boolean }): Promise<void>
  respondApproval?(nativeId: string, approvalId: string, decision: 'accept' | 'acceptForSession' | 'decline'): Promise<void>
  archiveSession?(nativeId: string, archived: boolean): Promise<void>
}
```

### Pagination, cursors, and failure isolation

Cursors must stay valid while an active conversation appends new turns to the tail of its log. Providers therefore anchor cursors from the start of the append-only log (such as `byte:<offset>` byte offsets in JSONL files, or `idx:<startIndex>` over an in-memory sequence) rather than counting backward from the end. Byte-anchored cursors also allow providers to open multi-megabyte transcripts lazily by reading only a trailing byte window on cold open, advancing cached parser state incrementally across appended bytes (`offset..size`) on live polls, and expanding backward only when the operator requests earlier pages.

When neither `before` nor `after` is supplied, `readTranscript` returns the latest `limit` turns in chronological (`oldest -> newest`) order, setting `nextCursor` to the start boundary of that page whenever earlier turns exist and `tailCursor` to the boundary immediately past the newest returned turn. Passing `before: page.nextCursor` walks backward through older history without duplicating or skipping turns even if the harness appends concurrently. Passing `after: page.tailCursor` returns only turns appended since the previous read, giving non-streaming remote `running` sessions a lightweight incremental refresh path.

Cursors are scoped to a fixed `includeActivity` setting; changing `includeActivity` resets pagination to a fresh tail fetch. Malformed cursors fail explicitly with `{ status: 'error', reason: 'Invalid cursor.' }` rather than silently returning wrong slices. When reading a JSONL log that a host is actively writing, a truncated or malformed trailing line is ignored rather than aborting the read.

`SessionRegistry.listSessions()` isolates failures per source. An uninstalled harness returns an empty list with no diagnostic, whereas a locked SQLite database, unreadable state file, or unreachable Board bridge records a `ProviderDiagnostic` and returns all healthy sessions from the remaining providers. Standalone callers running without `glade-board` default `machineId` to `'local'` and omit `remoteBridge`; callers with a bridge attached filter out remote `glade.sessions@1` snapshots matching their own `machineId`.

### Concrete v1 local providers

All filesystem providers resolve storage roots from `os.homedir()` and platform environment variables rather than hardcoded Unix prefixes, decode `file://` URIs with `node:url`'s `fileURLToPath`, and verify path containment using `fs.realpathSync.native` with case-insensitive comparisons on `win32`. SQLite readers open databases read-only with `PRAGMA busy_timeout = 1000` so concurrent writes from a running IDE or desktop app do not stall discovery.

#### Antigravity (`host: 'antigravity'`)

The Antigravity provider reads `conversation_summaries.db` and `brain/` under `ANTIGRAVITY_APP_DATA_DIR` (falling back to `join(homedir(), '.gemini', 'antigravity')`). During discovery it queries top-level human conversations (`parent_conversation_id = ''`, `agent_name = ''`, `nesting_depth = 0`), excluding killed rows (`killed = 0`), CLI runs (`source != 'CORTEX_TRAJECTORY_SOURCE_CLI'`), and archived rows (`conversations_fts.archived = 0` on `chunk_index = -1`), retaining `CASCADE_RUN_STATUS_RUNNING` rows alongside recent idle threads within `maxAgeMs`. Requiring `agent_name = ''` is necessary because `run_workflow` subagents can leave `parent_conversation_id` empty in `conversation_summaries` while still recording a non-empty `agent_name` (such as `'research'` or `'self'`). It decodes `workspace_uris` into `local.workspacePaths` and `local.cwd`, and resolves canonical `org/repo` slugs from local `.git/config` (following worktree `gitdir:` and `commondir` pointers, cached per directory). Because `conversation_summaries.db` reports `CASCADE_RUN_STATUS_RUNNING` even while the agent is blocked waiting on `ask_question`, the provider inspects the tail of `transcript.jsonl` for running sessions and promotes an unanswered `ask_question` tool call to `status: 'awaiting_input'`.

For transcripts, the provider validates `nativeId` against `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` and confirms that `brain/<nativeId>/.system_generated/logs/transcript.jsonl` resolves inside the canonical `brain/` directory. It maps `USER_INPUT` entries (stripping `<USER_REQUEST>` and `<ADDITIONAL_METADATA>` envelopes while preserving uploaded-image notices and structured inline `@[Quote]` segments), non-empty `PLANNER_RESPONSE` replies, `ask_question` prompts paired with their `A1:` / `A2:` answers (`role: 'question'`), and `ERROR_MESSAGE` records into deterministic line-indexed `TranscriptTurn` values. Contiguous tool-call sequences between messages (or in flight at the tail of a running turn) fold into a single `role: 'work'` block carrying the latest `update_focus` headline, `update_steps` checklist, start/end timestamps for live elapsed duration, and up to 24 concise expandable step summaries (`edit`, `read`, `command`, `subagent`, `focus`).

#### Codex Desktop (`host: 'codex'`)

The Codex provider locates the newest `state_<N>.sqlite` and `sessions/` directory under `CODEX_HOME` (falling back to `join(homedir(), '.codex')`). Discovery queries unarchived `threads` within `maxAgeMs` and excludes headless worker runs (`source = 'exec'`), subagent spawns (`source` containing `subagent`), and temporary or Board run directories. Logical project slugs come from `git_origin_url` first, falling back to local `.git/config` resolution and then directory basename. Like Antigravity, Codex's SQLite index does not currently persist a structured `awaiting_input` state, so local Codex rows report `'idle'` unless an active turn signal is observed.

For transcripts, the provider validates `nativeId`, reads `rollout_path` from SQLite, verifies that its canonical path lies strictly inside `<codexDir>/sessions/`, and maps `response_item` messages into `TranscriptTurn` records. User messages that consist solely of injected `# AGENTS.md instructions` or `<environment_context>` preambles are skipped, while `event_msg:turn_aborted` entries surface as failed system turns.

#### Copilot CLI and VS Code Agent Host (`host: 'copilot'`)

The Copilot provider reads `session-store.db` and `session-state/<nativeId>/events.jsonl` under `COPILOT_HOME` (falling back to `join(homedir(), '.copilot')`). Discovery queries `sessions` (`id`, `cwd`, `repository`, `branch`, `summary`, `updated_at`) joined with recent model usage metadata, and filters out Board's own AHP-dispatched worker sessions (which also execute through `vscode-agent-host` and write into the same SQLite store) by matching known worker session IDs or excluding worker run workspaces.

Because `events.jsonl` records structured lifecycle events (`user.message`, `assistant.turn_start` / `assistant.turn_end`, `assistant.message`, `tool.execution_start` / `tool.execution_complete`, `permission.requested` / `permission.completed`, and `session.shutdown`), the Copilot provider directly exercises both `status: 'awaiting_input'` (when an unanswered `permission.requested` event is live at the tail) and grouped `role: 'work'` blocks between turns without heuristics.

#### Interactive `codex app-server` (`host: 'workbench'`)

Clients hosting interactive `codex app-server` sessions expose them through a `SessionProvider` declaring `{ transcript: true, stream: true, reply: true, approvals: true }`. Because `SessionRegistry` resolves overlapping `(host, nativeId)` or linked `codexThreadId` entries by provider order, placing the interactive provider ahead of the read-only Codex SQLite provider supersedes the underlying rollout row automatically without maintaining static exclusion lists.

### Isolated wire protocol (`sessions/presence` and `sessions/rpc`)

All remote frames are defined with RFC 0004's `defineProtocol` (`StandardSchemaV1 & StandardJSONSchemaV1`) and posted with `noSync: true` so neither summaries nor transcripts ever mirror to external Slack or GitHub bridges. Session traffic lives strictly in `sessions/presence` and `sessions/rpc`, never in `delegation/workers` or `delegation/control`, and `glade-board` excludes `sessions/` from delegated worker grants so a compromised worker cannot read the operator's session presence or fetched transcripts.

#### `glade.sessions@1` (`sessions/presence`)

Each supervisor opted into session sharing hashes its latest summary list (capped at 40 active or recent sessions, with `local` stripped) and posts a `glade.sessions@1` frame whenever the digest changes or before its 5-minute TTL expires:

```ts
{
  machineId: string
  publishedAt: string
  ttlMs: number
  sessions: Array<Omit<SessionSummary, 'local'>>
}
```

#### `glade.session-transcript-request@1` (`sessions/rpc`)

When a client needs turns from another machine, it posts a root message on `sessions/rpc` naming the target machine, host, native session ID, and pagination options:

```ts
{
  requestId: string
  targetMachineId: string
  host: string
  nativeId: string
  limit: number // 1..100
  before?: string
  after?: string
  includeActivity?: boolean
  requestedAt: string
}
```

#### `glade.session-transcript-page@1` (`sessions/rpc` reply)

The target supervisor replies on the same thread with a status and either an inline `TranscriptPage` (when serialized JSON is at most 6 KB, staying comfortably inside `@vercel/board`'s 10,000-character message cap) or a gzip-compressed Board attachment capped at 2 MB compressed:

```ts
{
  requestId: string
  machineId: string
  status: 'ok' | 'not_found' | 'refused' | 'error'
  page?: TranscriptPage
  attachment?: {
    id: string
    encoding: 'gzip+json'
    sha256: string
    compressedBytes: number
    uncompressedBytes: number
  }
  truncated?: boolean // true if an oversized turn had to be trimmed to fit 2 MB
  error?: string
  respondedAt: string
}
```

#### `glade.session-triage@1` (`sessions/triage`)

Archiving or dismissing an idle conversation from an operator's inbox must not live in a single machine's local JSON file, or cleaning up finished sessions on macOS immediately breaks when switching to Windows. When a `SessionProvider` sets `capabilities.archive: true`, archiving delegates to the harness's own archive store. When a harness does not yet expose an archive write path (such as Antigravity's CLI today), operator clients persist lightweight triage state in an owner-only `noSync` `glade.session-triage@1` frame on `sessions/triage`:

```ts
{
  ref: SessionRef
  archived: boolean
  /** Session's updatedAt when archived; any newer turn auto-restores the session into the active inbox. */
  archivedAtUpdatedAt: string
  recordedAt: string
}
```

Board delegation threads (`needs_reconciliation`, `awaiting_review`, etc.) are never hidden via session triage; operators resolve their real underlying task state on Board (`accept`, `reject`, `needs_followup`, `cancel`, or `unblock`) so the resolution propagates cleanly across every machine.

The requesting bridge verifies that `reply.requestId` matches, `reply.machineId === targetMachineId`, and the Board server attested the reply under the owner's account. If no valid reply arrives within 10 seconds, `readTranscript` returns `{ status: 'offline', reason: 'Remote machine did not respond within 10s.' }`.

### Authorization, opt-in policy, and privacy boundaries

Remote transcript serving rejects the request if any check fails. A supervisor accepts a `glade.session-transcript-request@1` frame only when the Board server attests the exact four invariants enforced for `glade.fleet-update@1`: `msg.by.principal === (await board.me()).principal` with an authenticated `person` principal, `msg.by.profile === null` (rejecting all agent-profile callers), `msg.from === null` (rejecting externally synced messages), and `msg.editedAt === null`. Requests older than two minutes by server `createdAt`, or carrying an already-answered `requestId`, are ignored.

Session sharing is disabled by default on every machine and opted into explicitly in machine-local `targets.toml`:

```toml
[sessions]
share = "off" # "off" (default) | "summaries" | "transcripts"
```

Defaulting to `"off"` ensures that upgrading `glade-board` on a shared or work-restricted laptop never begins broadcasting session titles or answering transcript requests silently. Machines configured with `share = "summaries"` publish `glade.sessions@1` presence but reply to transcript requests with `{ status: 'refused', reason: 'Remote transcript sharing is disabled on this machine.' }`.

Before returning a remote `TranscriptPage`, the supervisor applies best-effort scrubbing for well-known secret formats (PEM private key blocks, `Authorization: Bearer` headers, and recognized token prefixes such as `sk-`, `ghp_`, `vck_`, and `xoxb-`) and defaults `includeActivity` to `false` so raw shell output is excluded unless explicitly requested. That scrubber is defense-in-depth rather than a confidentiality guarantee, since conversation prose can still contain unprefixed secrets, internal URLs, or proprietary code. The real privacy boundary is the combination of an owner-only personal board, the isolated `sessions/` namespace, explicit per-machine opt-in, and lazy on-demand fetching.

## Drawbacks

Depending directly on host-private SQLite databases (`conversation_summaries.db`, `state_*.sqlite`) and JSONL logs exposes local providers to upstream schema drift whenever Antigravity or Codex changes internal tables or rollout formats. Encapsulating each harness inside one `SessionProvider` adapter localizes breakage and lets any provider move to an official RPC or ACP endpoint later without touching callers, but it still requires defensive parsing and fixture tests against real harness files.

Routing remote transcripts through `@vercel/board` carries two platform costs. Opening a remote machine's transcript incurs Board polling and attachment transfer latency (roughly 0.5–2 seconds on first load) compared to a direct loopback socket. More importantly, `noSync: true` prevents mirroring into Slack or GitHub channels, not durable storage inside `@vercel/board`'s own database; fetched remote transcript pages and their gzip attachments remain in `sessions/rpc` subject to the Board instance's retention policy until pruned.

Normalizing heterogeneous harness histories into `TranscriptTurn` Markdown is also intentionally lossy. Harness-native structures such as interactive diff hunks, collapsible thinking traces, embedded MCP app views, and uploaded image binaries are either flattened into short notices or left inside the native desktop app behind an external open action. That tradeoff favors fast cross-machine orientation while accepting that deep visual inspection stays in the owning harness.

## Rationale and Alternatives

An obvious alternative to defining a TypeScript `SessionProvider` trait is adopting an existing wire protocol such as ACP (Agent Client Protocol) or exposing local sessions as MCP Resources from each machine. Neither removes the need for per-harness adapters today: Antigravity's local SQLite/JSONL store and Codex Desktop's rollout files do not speak ACP or MCP natively, and MCP assumes a direct client-server link rather than outbound-only, sleep-tolerant fan-out across roaming laptops. A small `SessionProvider` trait models the exact discovery, pagination, and capability surface needed now while leaving an `AcpSessionProvider` straightforward to plug in once harnesses expose ACP session APIs.

Normalizing turns on the owning machine inside `SessionProvider.readTranscript()` was chosen over shipping raw JSONL byte ranges to the caller. Shipping raw logs would place unredacted tool outputs, injected system prompts, and machine-local paths onto the shared Board before filtering, and would force every client to understand every harness's private schema. Producer-side normalization keeps raw files strictly local, cuts payload sizes dramatically when `includeActivity` is false, and lets a new provider added on Windows work immediately in an older macOS client.

Using `@vercel/board` for remoting instead of direct machine-to-machine HTTP over Tailscale trades sub-100ms latency for dramatically simpler operations and a smaller attack surface. Direct HTTP would require every laptop to run an authenticated inbound server, manage TLS certificates and peer tokens, track roaming IPs and sleep transitions, and defend an additional lateral-movement port. Reusing `glade-board`'s outbound-only Board loop, owner-principal checks, and attachment storage works identically across macOS, Linux, and Windows with no inbound listeners.

Starting the v1 providers in TypeScript rather than writing a Rust crate first is a deliberate sequencing choice, not a commitment against Rust. Every immediate consumer (`glade-board`, Workbench, and browser bundles) is TypeScript, `glade-board` currently updates across macOS, Linux, and Windows via pure-JS `npm install --ignore-scripts` with no native release matrix, and per-harness schema quirks are still settling during Stage 1 and Stage 2. Defining every wire and normalized turn type as Standard Schema compiled to JSON Schema (RFC 0004), paired with shared JSONL fixture suites, keeps the contract language-agnostic so a portable Rust engine (compiled to native CLI/daemon or WASM for TypeScript consumers) can drop in underneath the same schemas once provider semantics stabilize.

Doing nothing leaves every operator UI coupled to machine-local file scrapers, keeps interactive sessions on remote machines invisible unless manually wrapped in Board delegations, and multiplies parser duplication as new harnesses appear.

## Prior Art

The outbound-only supervisor loop, TTL-bounded presence snapshots, and owner-principal-only authorization model are carried forward from `glade-board`'s worker presence (`delegation/workers`) and `glade.fleet-update@1` control protocol in `@gladeai/agent-plugins-board`. The wire schemas and pure frame validation build directly on RFC 0004 (`defineProtocol`), and oversized transcript pages reuse the Board attachment contract established in RFC 0005. The strict separation between shared logical metadata and machine-local desktop paths mirrors the boundary established for local IDE and Codex Desktop launchers in Workbench's Open Targets design.

## Unresolved Questions

- Does hosted `@vercel/board` support TTL expiry or owner-initiated deletion for `noSync` messages and attachments in `sessions/rpc`, so remote transcript pages do not accumulate indefinitely? (Settle before Stage 2.)
- How should canonical project slugs be normalized across macOS and Windows for non-GitHub Git remotes, multi-root workspaces spanning several repositories, and non-Git folders? Local prototyping confirmed that reading `.git/config` (including worktree `commondir` pointers) handles standard GitHub remotes cleanly. (Settle during Stage 2.)
- Does `fs.watch` plus incremental byte-offset tailing on Antigravity `transcript.jsonl` and Codex rollout JSONL behave reliably across macOS FSEvents and Windows `ReadDirectoryChangesW` without leaking descriptors or missing tail flushes, so local providers can advertise `capabilities.stream: true`? (Settle during Stage 2.)
- Once read-only cross-machine inspection is in daily use, which harness write protocols (`codex app-server`, `agy` CLI/ACP, VS Code AHP) can safely support inline replies and waiting-for-input prompts without racing an open native desktop window? (Observe in Stage 3.)

## Future Possibilities

External wait signals such as open GitHub pull requests, failing CI checks, npm package propagation, or linked Slack threads waiting on a reply can attach cleanly to `SessionSummary` or a sibling enrichment layer so workstreams surface external friction beside harness activity. For providers that gain `capabilities.reply` or `capabilities.approvals`, the same isolated `sessions/rpc` channel can carry owner-only `glade.session-action@1` frames so an operator on macOS can approve a tool call or send a follow-up to a session running on Windows. Additional local providers such as `ClaudeCodeProvider` and a generic `AcpSessionProvider` plug into `SessionRegistry` without changing any client code, and other local tools can adopt `@gladeai/agent-plugins-board/sessions` instead of maintaining separate harness readers.
