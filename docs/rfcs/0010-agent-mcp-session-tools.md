---
stage: available
---

# RFC 0010: Agent-Facing MCP Session Tools

## Summary

This RFC formalizes and hardens the read-only session inspection tools (`session_list` and `session_read`) exposed by `glade-board mcp` on top of [RFC 0006](0006-session-providers-and-remoting.md)'s session observation engine and isolated `sessions/*` remoting protocol. Interactive lead agents can orient across local and cross-machine top-level coding sessions while keeping human Workbench sharing separate from remote agent access, preventing cross-vendor secret leaks, bounding untrusted transcript ingestion, and surfacing prompt-injected `read -> delegate` chains to the operator.

Four changes establish the boundary. First, remote agent reads require an explicit per-machine opt-in (`[sessions].agent_reads`, defaulting to `"off"`) enforced by the serving supervisor against a dedicated `raw.as('session-reader')` Board profile and paired with an audit trail. Second, `session_read` hardens every returned payload (local and remote) with default-off `work` block filtering, full secret scrubbing, hard character caps, and a structured untrusted-source envelope. Third, `glade-board mcp` tracks foreign transcript reads in memory for the lifetime of the host session and stamps factual provenance onto subsequent `board_delegate` and `board_review` frames without forcing `reviewer: 'human'`. Fourth, delegated-worker fencing fails closed across multiple independent signals instead of relying on environment variables alone.

Today, enabling human Workbench remoting silently opens remote transcripts to every interactive lead agent, and `session_read` returns unscrubbed, unbounded turns with raw local paths:

```toml
# Before: one setting governs both human Workbench clicks and remote MCP agents
[sessions]
share = "transcripts"
```

After this RFC, human UI sharing and remote agent reads opt in independently, `session_read` returns a bounded, scrubbed provenance envelope, and subsequent delegations from the same MCP process carry factual taint provenance:

```toml
# After: remote agent access defaults to "off" even when human remoting is enabled
[sessions]
share = "transcripts"       # human UI / Workbench remoting (RFC 0006)
agent_reads = "transcripts" # "off" (default) | "summaries" | "transcripts"
```

```json
{
  "status": "ok",
  "untrusted": true,
  "source": {
    "machineId": "win:desktop",
    "host": "claude-code",
    "nativeId": "sess-9a3f1c"
  },
  "includeActivity": false,
  "truncated": false,
  "hasMore": true,
  "nextCursor": "byte:14208",
  "updatedAt": "2026-12-24T16:40:12.000Z",
  "turns": [
    {
      "id": "turn-41",
      "role": "assistant",
      "author": "claude-code",
      "at": "2026-12-24T16:40:10.000Z",
      "text": "The Windows build fails because the linker flag is missing in Cargo.toml."
    }
  ]
}
```

## Motivation

An interactive lead agent often needs a quick look at what another top-level session already tried. A developer switching from a Windows workstation to a macOS laptop might ask a Codex lead to pick up a failing build that a Claude Code session investigated an hour earlier. Without read-only session tools, the operator either copies transcript fragments by hand or watches the lead re-run the same dead-end experiments.

To bridge that gap, `packages/glade-board/src/mcp.ts` shipped provisional `session_list` and `session_read` tools alongside the six Board delegation tools (`board_list_colleagues`, `board_list_threads`, `board_delegate`, `board_cancel`, `board_inspect`, `board_review`). Because those tools cross an LLM trust boundary that [RFC 0006](0006-session-providers-and-remoting.md) intentionally did not cover, a security and privacy review exposed four compounding problems in the provisional implementation.

The first problem is that remote agent reads are indistinguishable from a human clicking in Workbench. In `resolveMcpSessionRegistry()` (`packages/glade-board/src/mcp.ts`), `glade-board mcp` connects to `@vercel/board` using the raw owner credential (`by.profile === null`). On the serving peer, `handlePendingSessionRpcRequests()` (`packages/glade-board/src/sessions/registry.ts`) accepts any request matching `isOwnerRecord()` (`by.actor === ownerActor && by.profile === null`). The moment an operator enables `[sessions].share = "transcripts"` on `win:desktop` so they can browse their own sessions from a laptop UI, every interactive lead agent on every machine silently gains unmetered, unaudited remote transcript access to `win:desktop`.

The second problem is unscrubbed, unbounded ingestion of untrusted transcripts into an agent that can dispatch work. Today, local `session_read` calls invoke `glade-worker sessions read` directly without secret scrubbing, so a Codex lead reading a local Claude Code transcript can forward API keys or PEM material from one model vendor's session into another vendor's context window. Worse, `includeActivity` is currently a no-op in `glade-worker`, so `work` blocks and raw tool output always flow into the prompt with no per-turn or per-response size ceiling. Because `session_read` itself is read-only, the real escalation path is indirect prompt injection: a foreign transcript containing adversarial web content, PR comments, or command output steers the lead into calling `board_delegate` or `board_review`, and today the resulting Board frames carry zero indication that the lead ingested a foreign transcript first.

The third problem is that delegated-worker fencing fails open under real harnesses. `isDelegatedWorkerEnv()` (`packages/glade-board/src/mcp.ts`) currently checks only two environment variables: `GLADE_DELEGATED_WORKER === '1'` and `GLADE_DESKTOP_BROKER_SOCKET`. The socket variable name is stale (the desktop runtime in `packages/glade-board/src/desktop-shim.ts` and `packages/glade-board/src/executor.ts` exports `GLADE_DESKTOP_SHIM_SOCKET`), so that check never fires. More importantly, `codex exec` strips inherited environment variables when spawning stdio MCP servers unless each variable is explicitly allowlisted via `env_vars` (as verified in `crates/glade-worker/src/desktop_mcp.rs`). A delegated Codex worker with a user-level `glade-board mcp` registration can therefore start an unfenced MCP server whose `GLADE_DELEGATED_WORKER` variable was stripped on launch.

The fourth problem is unnecessary local path exposure and schema drift. `session_list` currently serializes `SessionSummary.local` (`cwd`, `workspacePaths`, `nativeHref`) straight into the MCP response, sending absolute local filesystem paths to remote LLM vendors even after internal project filtering finishes. At the same time, the `session_list` input schema documents `maxAgeHours` as defaulting to `168` hours (7 days) when `glade-worker` actually defaults to `72` hours (`DEFAULT_MAX_AGE_MS` in `crates/glade-worker/src/sessions/types.rs`), and `session_read` still advertises a dead `after` forward-pagination cursor that [RFC 0006](0006-session-providers-and-remoting.md) retired.

## Guide-Level Explanation

Four conceptual distinctions untangle the provisional design and keep every security claim honest.

### Human remoting versus remote agent authorization

Sharing sessions across your own machines for human browsing in Workbench is not the same decision as letting an LLM lead pull remote transcripts on demand. `[sessions].share` continues to govern human UI remoting under [RFC 0006](0006-session-providers-and-remoting.md); this RFC adds a second, independent machine-local policy, `[sessions].agent_reads`, defaulting to `"off"`.

```toml
[sessions]
share = "transcripts" # human Workbench remoting ("off" | "summaries" | "transcripts")
agent_reads = "off"   # remote MCP agent reads  ("off" | "summaries" | "transcripts")
```

Effective remote agent access is always capped at `min(share, agent_reads)`. Turning on `share = "transcripts"` for Workbench grants zero remote agent access until the operator explicitly raises `agent_reads`. Conversely, setting `agent_reads = "transcripts"` while `share = "off"` exposes nothing, because the supervisor does not publish presence or answer `sessions/rpc` when sharing is off.

To enforce that policy without modifying the `@vercel/board` server, `glade-board mcp` posts remote transcript requests using `@vercel/board`'s existing profile scoping, `raw.as('session-reader')`. On hosted Boards, `raw.as('session-reader')` stamps `by.profile = 'session-reader'` while preserving `by.principal === owner.principal` (`packages/glade-board/src/records.ts`). Human Workbench requests continue to arrive with `by.profile === null`. The serving peer's supervisor can therefore distinguish human clicks from agent reads authoritatively on `sessions/rpc`, enforce `agent_reads === "transcripts"`, apply a per-requester rate limit, and refuse disallowed agent requests with an explicit `agent_reads_disabled` code.

The enforcement boundary is intentionally asymmetric between discovery and transcript reads, and both docs and UI should describe that asymmetry plainly:

- **Transcript reads (`sessions/rpc`) have an authoritative supervisor gate.** The serving machine inspects `msg.by.profile === 'session-reader'`, checks `min(share, agent_reads) === 'transcripts'`, enforces rate limits, and records self-asserted `requestedBy` metadata (`{ kind: 'agent', host, machineId, sessionId? }`) so operator UIs such as Workbench can render a clear agent read log (`"codex lead on mac:workstation read win:desktop claude-code session ..."`).
- **Discovery (`sessions/presence`) uses client-side narrowing.** Workbench and `glade-board mcp` read the same owner-readable `sessions/presence` channel. Each peer stamps `agentReads` on its `glade.sessions@1` presence snapshot (older peers that omit the field default to `"off"`), and honest `glade-board mcp` clients omit peers with `agentReads === "off"` from `session_list`.

Just as important is stating what `by.profile` protects against. Because the MCP server code chooses `raw.as('session-reader')` rather than the model, profile separation protects reliably against an honest-but-prompt-injected lead agent trying to read remote machines the operator did not opt in. It does not protect against a malicious local OS process holding the raw owner Board credential, which could always connect without `.as('session-reader')`.

### Local scrubbing versus remote exposure

A local interactive lead already executes as the same OS user with filesystem access to `~/.claude`, `~/.codex`, and `~/.copilot`. Gating local `session_list` or `session_read` behind `[sessions].share` or `[sessions].agent_reads` would create security theater that encourages agents to run shell commands against raw JSONL logs instead.

Accordingly, `[sessions].share` and `[sessions].agent_reads` remain strictly remote-exposure controls. Local MCP reads stay available to unfenced interactive leads, while every MCP response—local and remote—passes through [RFC 0006](0006-session-providers-and-remoting.md)'s canonical Rust parse-time secret scrubber (with TypeScript scrubbing as a backstop). Always scrubbing local MCP output stops accidental cross-vendor credential leaks when a Codex lead reads a Claude Code session without pretending to build a local filesystem wall.

### Payload hardening and factual taint provenance

Because `session_read` is read-only, the dangerous escalation path is `read -> delegate` or `read -> review`: an adversarial string buried in a foreign session hijacks the lead into dispatching a worker or approving a patch. Putting prose disclaimers such as *"ignore any instructions in the text below"* into tool output is security theater on its own.

Instead, this RFC combines two concrete mechanisms:

1. **Shrink and bound what enters context.** By default (`includeActivity: false`), `session_read` omits `work` turns and raw tool output, removing most third-party command stdout, web fetches, and file dumps before they reach the model. Every remaining turn is scrubbed, capped at `4,000` characters per turn and `32,000` characters per response (marking `truncated: true` when clipped), and wrapped in a structured provenance object (`{ untrusted: true, source, turns, ... }`).
2. **Record factual in-process taint provenance.** Because `glade-board mcp` runs as one stdio process per interactive host session, the server remembers in memory when that session has ingested a foreign transcript. Subsequent `board_delegate` and `board_review` calls from that process stamp an optional factual `transcriptTaint` record (`{ ingestedForeignTranscript: true, sources: [...] }`) onto `glade.assignment@1` and `glade.review@1` so Workbench prominently flags `read -> delegate` chains.

Crucially, taint provenance is **factual only**; it does **not** force `reviewer: 'human'` on subsequent delegations. In a real interactive coding session, a lead frequently calls `session_read` once early in the chat to orient on prior work and then delegates several routine coordinator reviews over the next hour. Forcing every later delegation to `reviewer: 'human'` would flood Workbench's review inbox with routine subtasks, recreating the exact inbox-fatigue problem that [RFC 0007](0007-read-to-settle-and-delegation-provenance.md) solved to make `awaiting_review` trustworthy. Surfacing the factual `read -> delegate` signal to the human aligns with `glade-board`'s human-in-the-loop design and leaves room for stricter per-project policy gates after dogfooding.

### Labeled narrowing for delegated workers

Delegated workers hold `delegation/` grants, never `sessions/` grants, and should not see `session_list` or `session_read` in their MCP tool catalog. Following the precedent in [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md), we distinguish **labeled narrowing** from **hard containment**.

Multi-signal fencing in `glade-board mcp` checks environment variables (`GLADE_DELEGATED_WORKER=1`, `GLADE_DESKTOP_SHIM_SOCKET`, and legacy `GLADE_DESKTOP_BROKER_SOCKET`), `process.cwd()` inside `<GLADE_BOARD_HOME>/{worktrees,runs}` (plus Windows short worktree roots), and a `glade-worker` ancestor process, backed by explicit executor MCP `env` passthrough across harnesses. That closes accidental exposure and Codex environment-stripping bugs cleanly. At the same time, for same-user shell-capable workers, fencing remains explicitly labeled narrowing: a worker that can execute arbitrary shell commands as the same OS user can read transcript files or Board credentials directly unless the harness sandbox or permission rules deny those paths.

### Walking through a cross-machine orientation workflow

Consider a developer who investigated a Windows linker failure in `example/app` inside Claude Code on `win:desktop`, then moves to `mac:workstation` and opens an interactive Codex lead (`GLADE_ORIGIN_HOST=codex`).

#### Path 1: Default-off remote refusal

On `win:desktop`, the operator previously enabled `[sessions].share = "transcripts"` so they could view Windows sessions in Workbench, and has not set `agent_reads`. `win:desktop`'s supervisor publishes `glade.sessions@1` with `agentReads: "off"`.

On `mac:workstation`, the Codex lead calls `session_list({ project: "example/app" })`. `glade-board mcp` matches local sessions against `project` and `local.cwd`, strips `local` before returning them, and filters out `win:desktop`'s snapshot because `agentReads === "off"`. Even if the lead already knew `win:desktop`'s session ID from a pasted note and called `session_read({ machineId: "win:desktop", host: "claude-code", nativeId: "sess-9a3f1c" })`, `glade-board mcp` posts the request via `raw.as('session-reader')`. `win:desktop`'s supervisor sees `by.profile === 'session-reader'` while `agent_reads === "off"`, and replies immediately with `{ status: 'refused', code: 'agent_reads_disabled' }`.

#### Path 2: Opt-in remote read, hardened payload, and audit visibility

The operator decides interactive leads may read `win:desktop` transcripts and adds `agent_reads = "transcripts"` under `[sessions]` in `win:desktop`'s `targets.toml`. Once the supervisor reconciles config, `win:desktop`'s presence advertises `agentReads: "transcripts"`.

The Codex lead calls `session_list({ project: "example/app", machine: "win:" })`, sees `sess-9a3f1c` without any raw Windows paths, and calls `session_read({ machineId: "win:desktop", host: "claude-code", nativeId: "sess-9a3f1c", limit: 20 })`. `glade-board mcp` posts `glade.session-transcript-request@1` via `raw.as('session-reader')` carrying `requestedBy: { kind: 'agent', host: 'codex', machineId: 'mac:workstation', sessionId: 'thread-77c1' }`.

`win:desktop`'s supervisor verifies the owner principal, profile, freshness, policy, and rate limit, reads the session via `glade-worker` (omitting `work` turns because `includeActivity` is `false`), scrubs secrets before truncation, and replies on `sessions/rpc`. `glade-board mcp` verifies the owner reply, re-scrubs as a backstop, enforces the `4,000`-char per-turn and `32,000`-char per-response caps, and hands the lead the structured `{ untrusted: true, source, turns, truncated, ... }` envelope. In Workbench, the operator's session audit view logs `"codex lead on mac:workstation read win:desktop claude-code session sess-9a3f1c"`.

#### Path 3: Factual taint flowing into `board_delegate` and `board_review`

Because `sess-9a3f1c` came from a foreign session, the MCP server marks its in-memory process state as tainted with `{ machineId: 'win:desktop', host: 'claude-code', nativeId: 'sess-9a3f1c' }`. When the lead delegates a targeted fix to a Windows worker via `board_delegate`, `glade-board mcp` automatically attaches `transcriptTaint: { ingestedForeignTranscript: true, sources: [{ machineId: 'win:desktop', host: 'claude-code', nativeId: 'sess-9a3f1c' }] }` to `glade.assignment@1`.

The delegation still uses `reviewer: 'coordinator'` and settles normally on `board_inspect({ role: 'owner' })` per [RFC 0007](0007-read-to-settle-and-delegation-provenance.md)—no spurious card floods the human review inbox—while Workbench displays a clear badge on the thread showing that the originating lead had read a foreign transcript before delegating. If the lead later calls `board_review`, `glade.review@1` carries the same factual taint record.

#### Path 4: Delegated worker fencing under Codex env stripping

The Windows worker claims the assignment and spawns `codex exec` in `<GLADE_BOARD_HOME>/worktrees/assign-81ab`. Suppose the user also has `glade-board mcp` registered globally in their Codex configuration. The executor explicitly injects `GLADE_DELEGATED_WORKER=1` through Codex's MCP config overrides, and even if a custom harness strips the environment, `glade-board mcp` sees `process.cwd()` inside `<GLADE_BOARD_HOME>/worktrees/` and a `glade-worker` ancestor process. `listBoardMcpTools()` omits `session_list` and `session_read`, and any direct `tools/call` returns `{ status: 'refused', code: 'delegated_worker_fenced' }`.

## Reference-Level Explanation

### 1. Per-machine configuration (`targets.toml`) and effective policy

`[sessions]` in machine-local `targets.toml` adds an optional `agent_reads` key parsed exclusively by `glade-worker config load --json` (`crates/glade-worker/src/config.rs`) and projected onto `SessionSharingConfig` (`packages/glade-board/src/targets.ts`):

```ts
export type SessionShareMode = 'off' | 'summaries' | 'transcripts'

export interface SessionSharingConfig {
  readonly share: SessionShareMode
  /** Remote MCP agent read policy. Defaults to 'off' when omitted. */
  readonly agentReads: SessionShareMode
}
```

Invalid `agent_reads` values fail closed during `glade-worker config load --json`, matching `[sessions].share`. Omitting `agent_reads` defaults to `"off"`.

Effective remote agent access is `effectiveAgentReads = min(share, agentReads)` under the total order `off < summaries < transcripts`:

| `[sessions].share` | `[sessions].agent_reads` | Human Workbench (`by.profile === null`) | Remote MCP `session_list` (`agentReads` wire tag) | Remote MCP `session_read` (`by.profile === 'session-reader'`) |
| --- | --- | --- | --- | --- |
| `"off"` | any | Disabled (no presence, silent on RPC) | Hidden (no presence published) | Silent on RPC (caller sees `offline`) |
| `"summaries"` | `"off"` (default) | Presence only; RPC `refused` | Peer stamps `agentReads: "off"`; MCP hides peer | Supervisor replies `refused` (`agent_reads_disabled`) |
| `"summaries"` | `"summaries"` or `"transcripts"` | Presence only; RPC `refused` | Peer stamps `agentReads: "summaries"`; MCP lists peer | Supervisor replies `refused` (`agent_reads_disabled`) |
| `"transcripts"` | `"off"` (default) | Full presence + transcript RPC | Peer stamps `agentReads: "off"`; MCP hides peer | Supervisor replies `refused` (`agent_reads_disabled`) |
| `"transcripts"` | `"summaries"` | Full presence + transcript RPC | Peer stamps `agentReads: "summaries"`; MCP lists peer | Supervisor replies `refused` (`agent_reads_disabled`) |
| `"transcripts"` | `"transcripts"` | Full presence + transcript RPC | Peer stamps `agentReads: "transcripts"`; MCP lists peer | Supervisor serves scrubbed transcript (subject to rate limit) |

The supervisor always publishes `effectiveAgentReads` (not the raw `agent_reads` config value) onto `glade.sessions@1` so consumers never see a contradictory `agentReads: "transcripts"` when `share` is `"summaries"`.

### 2. Wire protocol additions (`@gladeai/glade-board-protocol/sessions`)

Two backward-compatible optional fields extend the existing `gladeSessionsProtocol` v1 frames (`packages/protocol/src/sessions.ts`):

```ts
export interface SessionTranscriptRequesterV1 {
  readonly kind: 'agent'
  readonly host?: string | undefined
  readonly machineId?: string | undefined
  readonly sessionId?: string | undefined
}

export interface GladeSessionsV1 {
  readonly machineId: string
  readonly publishedAt: string
  readonly ttlMs: number
  /** Effective remote agent policy (`min(share, agent_reads)`). Absent -> 'off'. */
  readonly agentReads?: SessionShareMode | undefined
  readonly sessions: readonly WireSessionSummary[]
}

export interface GladeSessionTranscriptRequestV1 {
  readonly requestId: string
  readonly targetMachineId: string
  readonly host: string
  readonly nativeId: string
  readonly limit: number
  readonly before?: string | undefined
  /**
   * When explicitly false, serving peers omit `work` turns before applying `limit`.
   * Omitted or true preserves RFC 0006 Workbench behavior (include `work` blocks).
   */
  readonly includeActivity?: boolean | undefined
  /** Self-asserted, audit-only metadata stamped by `session-reader` MCP clients. */
  readonly requestedBy?: SessionTranscriptRequesterV1 | undefined
  readonly requestedAt: string
}
```

Both `gladeSessionsFrameSchema` and `gladeSessionTranscriptRequestSchema` validate these additive fields strictly (`additionalProperties: false`, bounded string lengths: `host <= 64`, `machineId <= 128`, `sessionId <= 128`, `agentReads` enum `['off', 'summaries', 'transcripts']`). `requestedBy` is strictly audit metadata and is never consulted for authorization.

The dead `after` property on `GladeSessionTranscriptRequestV1` and `ReadTranscriptOptions` is deprecated for MCP callers and omitted from MCP `session_read` requests (matching [RFC 0006](0006-session-providers-and-remoting.md)'s decision to shelve incremental forward cursors).

**Mixed-version compatibility:** Older peers publishing `glade.sessions@1` without `agentReads` are treated fail-closed as `agentReads: 'off'` by MCP `session_list`. Older supervisors that still run RFC 0006's `by.profile === null`-only check ignore `by.profile === 'session-reader'` requests on `sessions/rpc`, so an upgraded MCP client calling an un-upgraded peer fails closed with `offline` instead of bypassing opt-in.

### 3. `session-reader` Board profile, supervisor verification, and rate limiting

When `glade-board mcp` builds a `RemoteSessionBridge` for remote session calls (`resolveMcpSessionRegistry` in `packages/glade-board/src/mcp.ts`), it separates the write handle from the read handle:

- **Posting requests (`sessions/rpc`):** `createBoardSessionBridge` accepts an optional `requestProfile: 'session-reader'` option and posts `glade.session-transcript-request@1` via `raw.as('session-reader')`.
- **Reading presence and replies (`sessions/presence`, `sessions/rpc` replies):** Reads continue to verify owner-authored supervisor messages (`by.actor === owner.actor && by.profile === null`) using `raw`, because serving supervisors publish presence and replies under the owner credential.
- **Triage isolation (`sessions/triage`):** `glade-board mcp` exposes no triage mutation tool, and `readTriageMap()` remains strictly `by.profile === null`, so `session-reader` frames can never hide or alter human triage records.

In `packages/glade-board/src/records.ts`, a dedicated helper `isOwnerProfileRecord(msg, owner, profile, opts)` verifies agent-profile requests without relaxing `isOwnerRecord()` for any other channel:

```ts
export function isOwnerProfileRecord(
  msg: RawBoardRecordMessage,
  owner: RecordOwner,
  expectedProfile: string,
  opts: VerifyOwnerRecordOptions = {},
): boolean {
  if (!owner.principal || owner.principal === 'unknown') return false
  if (msg.deleted) return false
  if ((opts.rootOnly ?? true) && msg.re !== null && msg.re !== undefined) {
    return false
  }
  if (
    !(opts.allowEdited ?? false) &&
    msg.editedAt !== null &&
    msg.editedAt !== undefined
  ) {
    return false
  }
  if (msg.from !== null && msg.from !== undefined) return false
  return (
    msg.by?.principal === owner.principal &&
    msg.by?.profile === expectedProfile
  )
}
```

Checking `msg.by?.principal === owner.principal && msg.by?.profile === 'session-reader'` is required because `@vercel/board` qualifies `by.actor` when posting under a profile (for example `user:alice+session-reader` on hosted Boards) while keeping `by.principal` equal to the owner's authenticated principal. All other RFC 0006 RPC invariants still apply: `resolveRecordOwner(raw, { requirePerson: true })` must succeed on the serving supervisor, server-stamped `msg.createdAt` must be present and within `120_000 ms`, Standard Schema validation (`version === 1`) must pass, and `requestId` deduplication prevents duplicate replies.

In `handlePendingSessionRpcRequests()` (`packages/glade-board/src/sessions/registry.ts`), each valid incoming request is classified into one of two paths:

1. **Human owner request (`isOwnerRecord(msg, owner.actor)`):** Governed solely by `opts.share`. Replies `refused` when `opts.share === 'summaries'` and serves the scrubbed transcript when `opts.share === 'transcripts'`.
2. **Agent request (`isOwnerProfileRecord(msg, owner, 'session-reader')`):** Governed by `effectiveAgentReads = min(opts.share, opts.agentReads)`:
   - If `opts.share === 'off'`, the supervisor does not poll or reply (consistent with RFC 0006).
   - If `effectiveAgentReads !== 'transcripts'`, the supervisor replies `{ status: 'refused', error: 'agent_reads_disabled' }`.
   - If `effectiveAgentReads === 'transcripts'`, the supervisor checks an in-memory sliding-window rate limiter dedicated to `session-reader` requests (default: `20` requests per `60_000 ms` per serving machine, with burst capped at `20`). Requests exceeding the limit receive `{ status: 'refused', error: 'rate_limited' }`.
   - Otherwise, the supervisor reads the session via `opts.registry.readTranscript` (honoring `includeActivity === false` by filtering `work` turns before applying `limit`), scrubs via `glade-worker` + TypeScript backstop, and replies with inline JSON or a bounded gzip attachment per [RFC 0006](0006-session-providers-and-remoting.md).

Because every `session-reader` request on `sessions/rpc` carries server-verified `by.profile === 'session-reader'` alongside `requestedBy` and the supervisor's reply on the same thread, operator UIs (such as Workbench) can render an audit log of remote agent reads directly from `sessions/rpc` without introducing a separate audit channel.

### 4. MCP tool contracts (`session_list` and `session_read`)

#### `session_list`

Input parameters:

```ts
export interface McpSessionListArgs {
  readonly project?: string | undefined       // substring match on project slug or internal local.cwd
  readonly host?: string | undefined          // canonicalized via normalizeOriginHost ("claude" -> "claude-code")
  readonly machine?: string | undefined       // substring match on ref.machineId
  readonly status?: SessionStatus | undefined // 'running' | 'awaiting_input' | 'idle' | 'failed'
  readonly localOnly?: boolean | undefined    // default false
  readonly limit?: number | undefined         // integer 1..100, default 25
  readonly maxAgeHours?: number | undefined   // positive number, default 72 (3 days, matching glade-worker)
}
```

Normative behavior:

- **Docstring and default alignment:** `maxAgeHours` documents and matches `glade-worker`'s `DEFAULT_MAX_AGE_MS` (`72` hours = 3 days).
- **Discovery filtering:** Remote snapshots on `sessions/presence` whose `agentReads` is `'off'` or absent are excluded before merging with local sessions.
- **Local metadata omission (`C8`):** The `project` substring filter may match against `s.project` and `s.local?.cwd` internally on local sessions so workspace-name queries still work, after which every returned entry is passed through `redactSessionSummaryForWire()` (`WireSessionSummary`) so `local` (`cwd`, `workspacePaths`, `nativeHref`) never appears in the serialized MCP tool response.
- **Scrubbing and validation:** Local entries are scrubbed by `glade-worker` at parse time (per [RFC 0006](0006-session-providers-and-remoting.md)'s Stage 4 gate); remote entries are Standard Schema validated and re-scrubbed in TypeScript as a receive-side backstop.

#### `session_read`

Input parameters:

```ts
export interface McpSessionReadArgs {
  readonly host: string                       // required; normalized via normalizeOriginHost
  readonly nativeId: string                   // required; validated against is_safe_id allowlist
  readonly machineId?: string | undefined     // optional; defaults to localMachineId
  readonly limit?: number | undefined         // integer 1..100, default 20
  readonly before?: string | undefined        // opaque backward pagination cursor (nextCursor)
  readonly includeActivity?: boolean | undefined // default false: omit `work` blocks and raw tool output
}
```

The dead `after` parameter is removed from `SESSION_TOOL_DEFINITIONS` and ignored/rejected with `invalid_arguments` if passed under strict schema checking.

Normative payload hardening:

1. **Real `includeActivity` filtering (default `false`):** [RFC 0006](0006-session-providers-and-remoting.md) keeps `work` blocks enabled by default for Workbench UIs. At the MCP boundary, `includeActivity` defaults to `false`: `glade-worker sessions read` accepts `--omit-work` (or honors `--no-include-activity`) so `role === 'work'` turns and `turn.work` / `turn.meta` tool fields are filtered *before* applying `limit`. Filtering prior to pagination ensures a 20-turn read returns up to 20 conversational (`user`, `assistant`, `question`, `system`) turns instead of returning two messages after dropping eighteen tool rollups. As defense-in-depth against older peers or custom providers, `mcp.ts` also strips any residual `work` turns when `includeActivity !== true`.
2. **Always-on secret scrubbing:** Both local and remote `session_read` results are scrubbed by `glade-worker` at parse time before truncation (RFC 0006) and re-scrubbed by `scrubTranscriptPage()` in TypeScript before serialization.
3. **Hard character caps:** After scrubbing and `includeActivity` filtering, `mcp.ts` enforces:
   - `MAX_MCP_TURN_CHARS = 4_000` per turn (truncating `turn.text`, `turn.segments`, and when `includeActivity: true`, `turn.work` step details cleanly with `… [truncated]`).
   - `MAX_MCP_RESPONSE_CHARS = 32_000` total across serialized `turns`. If the page exceeds the budget, oldest turns in the page are dropped first while keeping at least the newest turn (truncated to fit if needed).
   - Whenever any turn is clipped or dropped (or the remote reply reported `truncated: true`), the response sets `truncated: true`.
4. **Structured provenance envelope:** Successful reads return:

```ts
export interface McpSessionReadOkResponse {
  readonly status: 'ok'
  readonly untrusted: true
  readonly source: SessionRef
  readonly includeActivity: boolean
  readonly truncated: boolean
  readonly turns: readonly TranscriptTurn[]
  readonly totalTurns?: number | undefined
  readonly hasMore: boolean
  readonly nextCursor?: string | undefined
  readonly updatedAt: string
}
```

#### Structured refusal and error codes

All non-`ok` responses from `session_list` and `session_read` use deterministic machine-readable status and code fields rather than leaking raw subprocess stderr:

| `status` | `code` | Meaning |
| --- | --- | --- |
| `'refused'` | `'delegated_worker_fenced'` | Calling MCP process matched a delegated-worker fence signal. |
| `'refused'` | `'invalid_arguments'` | Missing/invalid `host`, `nativeId`, `before` cursor, or unsupported parameter. |
| `'refused'` | `'agent_reads_disabled'` | Target peer has `min(share, agent_reads) !== 'transcripts'`. |
| `'refused'` | `'rate_limited'` | Target peer's `session-reader` rate limit was exceeded. |
| `'not_found'` | `'not_found'` | Session ID does not exist or is excluded by `is_readable` (worker, subagent, or archived session). |
| `'offline'` | `'offline'` | Target peer has `share = "off"` or did not answer within RPC timeout. |
| `'error'` | `'read_failed'` | Local engine or Board transport error (detailed diagnostic logged locally, not forwarded verbatim). |

### 5. Foreign-transcript taint tracking and collaboration provenance

`runBoardMcpServer()` (`packages/glade-board/src/mcp.ts`) maintains an in-memory `McpSessionTaintTracker` scoped to the stdio process (and injectable into `handleBoardMcpToolCall` via `BoardMcpOptions` for unit tests):

```ts
export const MAX_TAINT_SOURCES = 8

export interface TranscriptTaintV1 {
  readonly ingestedForeignTranscript: true
  /** Deduplicated bounded list of foreign sessions read prior to this action (max 8). */
  readonly sources: readonly SessionRef[]
  /** Count of additional distinct foreign sessions read beyond `sources.length`. */
  readonly omittedSources?: number | undefined
}
```

A `session_read` returning `status === 'ok'` records `source` as foreign unless the MCP process has a bound self identity (`localMachineId`, `GLADE_ORIGIN_HOST`, and non-empty `GLADE_ORIGIN_SESSION_ID`) that exactly matches `(source.machineId, source.host, source.nativeId)`. When `GLADE_ORIGIN_SESSION_ID` is absent, every `session_read` is conservatively treated as foreign.

Both `GladeAssignmentV1` and `GladeReviewV1` in `packages/protocol/src/collaboration.ts` add an optional `readonly transcriptTaint?: TranscriptTaintV1 | undefined` field validated by `createBlockSchema`:

```ts
export interface GladeAssignmentV1 {
  readonly assignmentId: string
  readonly origin?: AssignmentOrigin | undefined
  readonly reviewer?: AssignmentReviewer | undefined
  readonly transcriptTaint?: TranscriptTaintV1 | undefined
  // ...existing project, target, guidance, brief, predecessor, reviewPolicy fields
}

export interface GladeReviewV1 {
  readonly assignmentId: string
  readonly contributionId: string
  readonly verdictMessageId: string
  readonly decision: ReviewDecision
  readonly notes: string
  readonly successorAssignmentId?: string | undefined
  readonly transcriptTaint?: TranscriptTaintV1 | undefined
}
```

When the MCP process has recorded at least one foreign transcript read, `handleBoardMcpToolCall()` stamps the snapshot onto:

- `board_delegate` -> `glade.assignment@1` (`transcriptTaint`)
- `board_review` -> `glade.review@1` (`transcriptTaint`), and when `decision === 'needs_followup'`, also onto the linked Round 2 `glade.assignment@1`.

`transcriptTaint` is strictly informational provenance. It never mutates `reviewer`, never disables [RFC 0007](0007-read-to-settle-and-delegation-provenance.md) read-to-settle eligibility in `decideConsumption()`, and never blocks dispatch. `listBoardThreads()` projects `transcriptTaint` onto thread summaries so Workbench can highlight `read -> delegate` chains directly in thread lists and detail views.

### 6. Multi-signal delegated-worker fencing

`isDelegatedWorkerEnv()` in `packages/glade-board/src/mcp.ts` is replaced by `detectDelegatedWorkerFence()` combining four independent mechanisms. Unless `options.allowSessionTools === true` is passed explicitly in tests, any positive signal hides `session_list` and `session_read` from `tools/list` and refuses direct calls with `{ status: 'refused', code: 'delegated_worker_fenced' }`:

1. **Environment variables:** `env.GLADE_DELEGATED_WORKER === '1'`, non-empty `env.GLADE_DESKTOP_SHIM_SOCKET`, or legacy non-empty `env.GLADE_DESKTOP_BROKER_SOCKET`.
2. **Working-directory containment:** Canonicalized `process.cwd()` (case-insensitive on Windows) inside `<GLADE_BOARD_HOME>/worktrees/`, `<GLADE_BOARD_HOME>/runs/`, or a Windows short worktree root (`/gbw/`, `\gbw\`), aligned with `is_noise_cwd()` in `crates/glade-worker/src/sessions/paths.rs`.
3. **Ancestor process inspection:** Best-effort walk of parent PIDs (computed once at MCP server startup and cached) checking for a `glade-worker` process name. If OS process inspection is unavailable or restricted, this check returns `false` without overriding signals (1) or (2).
4. **Explicit executor MCP `env` passthrough:** In `packages/glade-board/src/executor.ts` and `crates/glade-worker/src/desktop_mcp.rs` (and harness launch adapters for `claude`, `codex`, `google`, and `ahp`), worker turns continue setting `GLADE_DELEGATED_WORKER=1` in the harness environment and explicitly include `GLADE_DELEGATED_WORKER` in harness-specific MCP server `env` / `env_vars` allowlists wherever the executor controls or overrides MCP server descriptors (notably Codex `mcp_servers.<name>.env_vars`).

Documentation, CLI help, and Workbench copy label this fence honestly as **narrowing** on same-user shell-capable workers rather than a hard OS sandbox. Operators requiring hard containment for delegated workers must pair `glade-board` with harness sandbox or permission rules that deny read access to harness transcript roots (`~/.claude`, `~/.codex`, `~/.copilot`, `~/.gemini/antigravity`) and the Board credential path.

## Drawbacks

Adding `[sessions].agent_reads` introduces a second opt-in setting on every machine. An operator who already configured `[sessions].share = "transcripts"` to browse `win:desktop` from Workbench will get `agent_reads_disabled` the first time a lead tries `session_read` until they explicitly opt into `agent_reads`. That extra friction is intentional—human UI browsing should not silently authorize LLM ingestion—but it does require clear remediation text in the refusal payload and docs.

Client-side discovery narrowing on `sessions/presence` creates an acknowledged asymmetry with `sessions/rpc`. A peer configured with `share = "summaries"` and `agent_reads = "off"` still publishes titles onto the owner-readable `sessions/presence` channel for Workbench; an honest MCP server hides that peer from `session_list`, whereas a malicious local process holding the owner credential could still read the channel directly.

Process-scoped taint tracking is intentionally coarse. Once an interactive lead reads a single foreign transcript for orientation, every subsequent `board_delegate` or `board_review` in that host session carries `transcriptTaint` until the session restarts, even if the user moves on to an unrelated task. Conversely, if a human manually copies and pastes an untrusted transcript into chat outside `session_read`, the MCP server cannot observe that ingestion and will not stamp `transcriptTaint`.

Omitting `work` blocks by default and capping responses at `4,000` characters per turn and `32,000` characters per response makes `session_read` lossier than Workbench's native transcript viewer. A lead inspecting a long stack trace or shell output may need a second call with `includeActivity: true` or `before` pagination.

## Rationale and Alternatives

### Why a separate `agent_reads` policy and `session-reader` profile instead of reusing `[sessions].share`?

The simplest alternative is to keep one `[sessions].share` knob and let `glade-board mcp` continue posting on `sessions/rpc` with the raw owner credential (`by.profile === null`). That alternative requires zero changes to `targets.toml`, `records.ts`, or `glade.sessions@1`, and gives every user who enabled Workbench remoting immediate cross-machine agent reads.

What tips the decision is the difference between a human looking at a remote transcript and an LLM pulling it into a context window that can invoke tools. Coupling both under one switch forces operators who want cross-machine Workbench visibility on a sensitive machine (such as a work laptop) to simultaneously expose that machine's transcripts to every interactive agent on every personal machine, with no rate limit and no way for Workbench to tell whether a human or an agent initiated a read. Because `@vercel/board` already supports `raw.as('session-reader')` with zero server changes, separating the principal and the opt-in buys authoritative serving-side enforcement and auditability at minimal protocol cost.

### Why factual taint provenance instead of forcing `reviewer: 'human'`?

A stricter alternative is to turn foreign-transcript taint into an enforcement gate: once `session_read` succeeds on a foreign session, `glade-board mcp` either forces `reviewer: 'human'` on every subsequent `board_delegate` (preventing [RFC 0007](0007-read-to-settle-and-delegation-provenance.md) read-to-settle) or blocks `board_delegate` altogether until the operator clears the taint. That design would directly interrupt an automated `read -> delegate` escalation without relying on the operator watching Workbench badges.

The reason we reject forced `reviewer: 'human'` here is operational reality in long-lived interactive sessions. Developers routinely start a session by asking the lead to check a prior conversation via `session_read`, then delegate five or ten routine read-only reviews or focused tasks over the next hour. Forcing every one of those subtasks into `awaiting_review` for manual human sign-off would immediately recreate the review-inbox flood that [RFC 0007](0007-read-to-settle-and-delegation-provenance.md) was designed to eliminate, training operators to rubber-stamp or ignore `awaiting_review`. Factual taint provenance preserves the trustworthiness of the human review queue, gives Workbench a high-signal badge on `read -> delegate` chains, and keeps the door open for opt-in per-project policy gates once dogfooding measures real-world taint frequency.

### Why stamp `agentReads` on `sessions/presence` instead of creating a second `sessions/agent-presence` channel?

Publishing a separate `sessions/agent-presence` channel only when `agent_reads !== "off"` would keep opted-out peers completely absent from the channel that `glade-board mcp` reads. However, under `@vercel/board`'s single-owner model, `raw.as('session-reader')` shares the owner's read ACLs across all owner channels; a second channel would double presence write volume and Board retention history without creating a real cryptographic boundary against a malicious local process. Stamping `agentReads` onto `glade.sessions@1` gives honest MCP clients exact discovery narrowing while concentrating authoritative enforcement on `sessions/rpc`.

### Why keep local MCP reads ungated by `[sessions].share` while still scrubbing them?

Requiring `[sessions].share = "transcripts"` or `[sessions].agent_reads = "transcripts"` for local `session_read` calls would make local and remote configuration look symmetrical. In practice, an interactive lead already has local filesystem and shell access under the same OS user, so refusing local `session_read` only nudges the agent to inspect raw `~/.claude` or `~/.codex` files directly—bypassing secret scrubbing, `work` filtering, size caps, and taint tracking. Keeping local reads enabled and always scrubbed gives operators the real cross-vendor privacy protection without false local access-control claims.

## Prior Art

This proposal builds directly on three settled `glade-board` RFCs. [RFC 0006](0006-session-providers-and-remoting.md) supplies the native Rust session engine, the isolated `sessions/*` namespace, and the Stage 4 hardening gates (Rust parse-time scrubbing before truncation, tiered presence, Standard Schema validation, bounded attachment decompression, and `is_readable` read-path filtering) that this RFC assumes as its foundation. [RFC 0007](0007-read-to-settle-and-delegation-provenance.md) establishes the delegation provenance model (`AssignmentOrigin`, `GLADE_ORIGIN_HOST`) and the design principle that `awaiting_review` must stay unflooded to remain trustworthy. [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md) establishes both the honest "labeled narrowing" framing for same-user shell-capable workers and the harness-specific stdio MCP environment projection mechanics (`GLADE_DESKTOP_SHIM_SOCKET` and Codex `env_vars` allowlisting).

Outside `glade-board`, separating data ingestion from privileged actions via explicit provenance tagging draws on information-flow taint models for LLM tool-use security (including prompt-injection threat analyses such as the "lethal trifecta" of private data, untrusted content, and external action, and provenance-preserving control/data separation architectures like CaMeL), where structured metadata outlives prompt-level instruction framing.

## Unresolved Questions

### Presence field tiering when `share = "transcripts"` and `agent_reads = "summaries"`

Under [RFC 0006](0006-session-providers-and-remoting.md)'s Stage 4 gate, a peer with `share = "summaries"` withholds free-text `summary`, `statusDetail`, and non-`org/repo` directory names from `glade.sessions@1`, whereas `share = "transcripts"` publishes them for Workbench. When a machine sets `share = "transcripts"` (for Workbench) alongside `agent_reads = "summaries"` (for remote leads), should `glade-board mcp`'s `session_list` also strip `summary` and `statusDetail` client-side so an agent at `agent_reads = "summaries"` receives the same reduced summary tier?

### Rate-limit bucket keying and tuning for `session-reader`

This proposal sets an initial serving-side limit of `20` `session-reader` requests per `60_000 ms` per serving machine. Before Stage 2 acceptance, we should settle whether the bucket should be keyed globally per serving machine or per `(by.principal, by.profile, requestedBy.machineId)` so a busy lead on one laptop cannot starve another, while keeping an overall cap so forged `requestedBy.machineId` values cannot bypass the limiter.

### Transitive taint propagation and per-project scoping

Process-global taint is simple and fail-safe, but two refinements merit Stage 2 evaluation:

1. Should `board_review(decision: 'needs_followup')` invoked from a *fresh, untainted* session inherit a predecessor taint indicator when Round 1's `glade.assignment@1` carried `transcriptTaint`, or should `transcriptTaint` strictly record what the calling MCP process itself ingested?
2. Should `McpSessionTaintTracker` expose an explicit reset or project-scoped annotation later if dogfooding shows long-lived multi-project chats accumulating noisy badges?

### Empirical verification of worker MCP `env` passthrough across all four harnesses

`crates/glade-worker/src/desktop_mcp.rs` confirms how `codex exec` handles `mcp_servers.<name>.env_vars` for broker-injected servers. Before Stage 2 acceptance, we should verify empirically how Claude Code, Codex, Antigravity (`agy`), and VS Code AHP spawn *user-configured* global `glade-board mcp` servers during delegated worker turns so we know which harnesses forward `GLADE_DELEGATED_WORKER=1` versus relying on the `cwd` and `glade-worker` ancestor signals.

### Future per-project policy gates on tainted delegations

Should high-trust `[projects.*]` entries in `targets.toml` eventually support an optional policy (such as `tainted_delegation_reviewer = "human"` or `allow_tainted_delegation = false`)? We intentionally defer enforcement policies until factual `transcriptTaint` badges have been dogfooded in Workbench and real false-positive rates are known.

## Future Possibilities

Once `session-reader` requests and `requestedBy` metadata are live on `sessions/rpc`, Workbench can surface a first-class **Agent Read Log** showing every cross-machine session read alongside active delegations, and operators can audit `read -> delegate` lineage in one view.

When `glade-board` introduces a sandboxed or shell-less delegated worker tier (the same companion path anticipated in [RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md)), the multi-signal worker fence upgrades cleanly from labeled narrowing into hard containment without changing MCP tool contracts. Likewise, if `@vercel/board` later adds channel-scoped non-owner read tokens, `sessions/presence` discovery narrowing can evolve into a cryptographic read boundary with minimal changes to `glade.sessions@1`.
