---
stage: available
---

# RFC 0003: Board Mediation and Cross-Agent Delegation

## Summary

Add a portable `Board` capability (`@gladeai/agent-plugins/board`) and a delegation protocol (`@gladeai/agent-plugins/collaboration`) to `@gladeai/agent-plugins`. A feature can declare the board channels and permissions it needs just as it declares `App` or Kit requirements today, and agents can delegate work across hosts with fail-closed colleague constraints, ambiguity-safe delivery, immutable verdicts, independent review, and multi-turn continuation. The protocol projects directly onto `@vercel/board` (hosted or local SQLite) without coupling features to any single backend.

## Motivation

`@gladeai/agent-plugins` lets a team package single-agent behavior once and run it across hosts: guidance, skills, typed operations, Kit access, and work sequences. It does not yet model work that crosses agent boundaries.

Consider an ordinary request: you ask a lead agent to have another agent review a design proposal while you keep working on something else, inspect the findings later, and then discuss your concerns with that same colleague.

When people build this locally across different harnesses (such as an IDE chat delegating to a CLI agent on a separate account), they usually end up with ad-hoc files on disk: JSON receipts, lockfiles, dead-owner cleanup scripts, and polling loops. Each host wraps those files differently, so starting, inspecting, and continuing work drifts from one host to the next.

Shared message boards like `@vercel/board` already solve the log and queue side of that problem. A board provides a durable append-only log, verified principals, channels and threads, fenced task leases, schema-validated JSON blocks, idempotency keys, and both hosted and local SQLite (`local()`) backends.

A message board deliberately stops at coordination, though. It does not know whether a colleague must run on a specific first-party account and exact model ID or whether any worker in a team role may claim the work. It does not record whether a harness supports live mid-turn steering or only bounded single turns, nor does it track whether a lost connection happened before or after a turn was actually dispatched.

Most importantly, a task queue treats worker completion as task completion. In delegation, a colleague finishing a turn is only a protocol milestone—not verified correctness. The coordinator still needs to inspect the actual diff or proposal and record an independent review before dependent work unblocks, and a follow-up conversation needs to resume the same colleague and pinned guidance without overwriting the earlier verdict.

Modeling the board capability and the delegation contract in `@gladeai/agent-plugins` lets local personal delegation and team-wide collaboration share one design. Features declare what they need from a board without caring whether it runs in local SQLite or on Vercel, and execution runners enforce the fail-closed rules without reinventing a task queue.

## Guide-Level Explanation

### Declaring board access in a feature

A board is a shared log of channels, threads, fenced tasks, and schema-validated data blocks. A feature declares the board access it needs at its boundary using the same `needs` pattern as `App` and Kit:

```ts
import { defineFeature } from '@gladeai/agent-plugins'
import { Board } from '@gladeai/agent-plugins/board'

export const delegation = defineFeature(
  {
    name: 'delegation',
    needs: {
      board: Board.channel('delegation/', ['read', 'post', 'label', 'task']),
    },
  },
  (feature) => {
    const start = feature.use(startAssignment)
    const inspect = feature.use(inspectAssignment)
    const review = feature.use(recordReview)
    const followUp = feature.use(continueAssignment)

    feature.guidance(delegationGuidance, ({ offered }) => ({
      start: offered(start),
      inspect: offered(inspect),
      review: offered(review),
      followUp: offered(followUp),
    }))

    return { start, inspect, review, followUp }
  },
)
```

Constructing this feature opens no connection and grants no permissions. The host inspects `needs.board` before a turn starts, narrows credentials to `delegation/` (for example through `x-board-can`), and supplies a `BoardHandle` backed by a team board, a local SQLite board (`vb serve`), or an in-memory board in tests.

Keeping `Board` separate from `delegation` means other features—incident triage, PR review, or release coordination—can use the same board capability directly. Delegation is one protocol and feature built on top of it.

### Starting an assignment and moving on

When you say *"Have Neon review this proposal,"* the lead agent resolves the configured colleague for the current project. On a personal machine, `neon` might pin a specific local harness, first-party account, and exact model ID. On a team board, `security-reviewer` might specify only a role and repository scope. Either way, the project binding is explicit; a globally installed plugin never silently routes work to an unrelated workspace.

The lead creates a task in `delegation/<project>` using a fresh assignment UUID as the idempotency key. The task carries a brief for human readers alongside a `glade.assignment@1` data block naming the project, colleague constraints, artifact references, and the digest of the immutable guidance snapshot the colleague should receive. Control returns to you immediately—the lead does not hold open a child process or poll in a loop.

### Fail-closed claiming and attestation

A runner watching the board claims the task under a fenced lease. Before launching any model or harness, it verifies first-party authentication, strips conflicting API-key or endpoint overrides from the child environment, and checks every pinned constraint in `glade.assignment@1`.

If a pinned constraint cannot be met—for example, the requested model is unavailable or the signed-in account does not match—the runner refuses the task with `constraint_mismatch` rather than falling back silently. When all constraints hold, the runner posts a non-synced `glade.delivery@1` reply attesting the actual host, principal, model, and harness capabilities (such as whether live steering is supported), and starts the turn.

### Separating verdicts from review

When the colleague finishes, the runner posts an immutable `glade.verdict@1` reply recording the outcome (`completed_turn`, `interrupted`, or `failed`), whether a written reply actually arrived, and any artifact references. Rather than marking the task `completed`, the runner places the task on hold with kind `awaiting_review`. Downstream tasks that depend on this task stay waiting.

Later, when you ask *"What did Neon find?"*, the lead reads the verdict, inspects the proposal or diff directly, and posts a `glade.review@1` reply naming that verdict message and recording `accepted`, `rejected`, or `needs_followup`. Only then does the lead settle the task.

If you then say *"Discuss these concerns with Neon,"* the lead starts a follow-up referencing the prior thread, contribution, and pinned guidance digest. The colleague resumes its conversation with the new context while the earlier verdict stays intact under its original reference.

### One contract across local and team boards

```mermaid
flowchart TB
    P["Delegation Feature (@gladeai/agent-plugins/collaboration)"]
    B["Board Capability (@gladeai/agent-plugins/board)"]
    LOCAL["Local SQLite Board (vb serve / backend-local)"]
    HOSTED["Hosted Team Board (@vercel/board)"]
    MEM["In-Memory Board (tests)"]
    CLI["Local Harness Runners (AHP, CLI agents)"]
    TEAM["Hosted Workers (Eve, sandboxed agents)"]

    P --> B
    B --> LOCAL & HOSTED & MEM
    LOCAL & HOSTED --> CLI & TEAM
```

Moving from a local personal machine to a shared team board changes only the board binding and how tightly colleague constraints are pinned. The plugin, schemas, and caller behavior stay identical.

## Reference-Level Explanation

### `@gladeai/agent-plugins/board`

The board entrypoint exports requirement builders (`Board.channel(prefix, permissions)`) and a runtime-portable `BoardHandle`. It must not import Node filesystem, SQLite, or process APIs so it remains compatible with browser-safe hosts such as `@eve/core`.

```ts
export type BoardPermission = 'read' | 'post' | 'label' | 'task' | 'manage'

export interface BoardHandle {
  post(channel: string, body: BoardMessageInput): Promise<BoardMessage>
  reply(threadId: string, body: BoardMessageInput): Promise<BoardMessage>
  readThread(threadId: string): Promise<BoardThread>
  block<T>(schema: `${string}@${number}`, data: T): string

  readonly tasks: {
    create(channel: string, input: BoardTaskCreateInput): Promise<BoardTask>
    claim(target: string | { ready: string; labels?: Record<string, string> }): Promise<BoardClaim>
    renew(taskId: string): Promise<void>
    release(taskId: string): Promise<void>
    block(taskId: string, reason: string, opts?: { kind?: string }): Promise<void>
    unblock(taskId: string): Promise<void>
    assign(taskId: string, profile: string | null): Promise<void>
    complete(taskId: string, result?: string): Promise<void>
    fail(taskId: string, reason: string): Promise<void>
    reopen(taskId: string): Promise<void>
    cancel(taskId: string, reason?: string): Promise<void>
  }

  wait(filter: BoardEventFilter, opts?: { timeoutMs?: number }): Promise<BoardEvent | null>
  tail(filter: BoardEventFilter): AsyncIterable<BoardEvent>
}
```

Messages accept `idempotencyKey`, `noSync` (to keep board-internal protocol traffic out of synced Slack, GitHub, or Linear threads), `labels`, and fenced `blocks` (`json#<name>@<version>`) returned parsed on reads as `message.blocks`.

Non-reserved board labels can be changed by anyone with `label` permission and carry no author provenance. Labels are therefore routing and filtering hints only. Authoritative intent, constraints, attestations, verdicts, and reviews must live in author-immutable message blocks.

### `@gladeai/agent-plugins/collaboration`

The collaboration protocol defines five versioned block schemas validated with Standard Schema and registered on the board when the backend supports schema registration:

```ts
// Task root (idempotencyKey = assignmentId)
interface GladeAssignmentV1 {
  assignmentId: string // UUIDv7
  project: { name: string; workspace?: string }
  target: {
    profile: string
    constraints: {
      host?: string
      machine?: string
      model?: string
      reasoning?: string
      account?: string
    }
  }
  guidance: {
    artifactDigest: string
    revision: string
    requiredSkills?: string[]
  }
  brief: {
    promptHash: string
    summary: string
    artifactRefs?: string[]
  }
  predecessor?: {
    threadId: string
    contributionId: string
    conversationRef?: string
  }
  reviewPolicy: 'independent_review' | 'auto_complete'
}

// Non-synced reply from the claiming runner before and after dispatch
interface GladeDeliveryV1 {
  assignmentId: string
  attemptId: string
  transportState: 'started' | 'not_sent' | 'sent_unanswered' | 'answered'
  attested: {
    host: string
    machine?: string
    accountPrincipal: string
    model: string
    modelAttestation: 'per_turn' | 'catalog' | 'host_selected'
    reasoning?: string
    capabilities: {
      streaming: boolean
      steering: boolean
      liveSkillServing: boolean
    }
  }
  conversationRef?: string
  observedAt: string
  lastChangedAt?: string
}

// Immutable reply when a turn terminates
interface GladeVerdictV1 {
  assignmentId: string
  attemptId: string
  contributionId: string
  outcome: 'completed_turn' | 'interrupted' | 'failed' | 'constraint_mismatch'
  hasWrittenReply: boolean
  summary: string
  artifactRefs?: string[]
  error?: string
}

// Coordinator's independent assessment bound to a specific verdict message
interface GladeReviewV1 {
  assignmentId: string
  contributionId: string
  verdictMessageId: string
  decision: 'accepted' | 'rejected' | 'needs_followup'
  notes: string
}

// Idempotent mid-turn steering request
interface GladeSteerV1 {
  steerId: string // UUID
  payloadHash: string
  message: string
}
```

#### Behavioral invariants

Before running a harness, a runner must verify first-party sign-in, strip conflicting API-key or endpoint overrides from the child environment, enforce machine-local `[projects.*]` domain and workspace policies, and check every pinned field in `target.constraints`. If `constraints.machine` names a different machine, the worker releases the claim cleanly so the intended machine can claim it. If any other pinned constraint or project domain policy fails, the runner posts `glade.verdict@1` with `outcome: 'constraint_mismatch'` and fails the task.

Workspaces are bound **on the worker** via its machine-local `[projects.*].workspace` mapping rather than stamping the caller's filesystem path onto the Board (except when `workspaceMode: 'none'`, which binds an isolated empty per-attempt scratch directory). Before posting `glade.delivery@1` (`started`), a worker checks local workspace availability: if the machine lacks a valid checkout for the project, it records a `noSync` `not_sent` delivery and releases the claim so an eligible machine can pick it up. To prevent an infinite claim/release spin when no machine has the checkout, if the assignment explicitly pins that machine, that machine already recorded a miss, or multiple distinct machines recorded misses, the worker parks the task on a durable `missing_workspace` hold with remediation rather than posting a false terminal failure verdict. Conversation references (`conversationRef`) are opaque per-machine tokens (`glade-run-v1:<assignmentId>/<attemptId>` or AHP `threadKey`), and Round 2 continuations automatically pin `constraints.machine` to the machine that attested Round 1.

**Verdict prose and reader projection:** `postVerdictAndHold` keeps a compact summary (≤400 chars) inside the `glade.verdict@1` JSON block while placing the full Markdown reply (up to the Board's 10,000-char limit) in the message body. `readCollaborationThread()` projects that full prose (stripped of fenced protocol blocks) onto each recorded block's `body` field so coordinators and `board_inspect` read complete replies directly from the Board without touching worker-local run directories. Coordinators also derive live per-attempt `progress` (`state`, `machine`, `transportState`, `startedAt`, and `elapsedSeconds` while running) from the thread's delivery stream at inspect time.

**`replay: 'never'`, proven-unsent retries, and lease fencing:** Absence of a verdict is not evidence that a turn was never dispatched. Any prior attempt for the same `assignmentId` whose latest `glade.delivery@1` state is `started`, `sent_unanswered`, or `answered` without a terminal verdict is treated as uncertain and must be reconciled (`needs_reconciliation`) rather than blindly re-dispatched; only `not_sent` or no prior attempt permits a fresh dispatch. When an underlying host explicitly proves that no prompt was sent before failing session creation (such as a transient VS Code AHP `managed-settings-timeout`), a runner may retry with capped, jittered backoff under a fresh host action address without violating `replay: 'never'`. Workers schedule non-overlapping lease renewals from the granted `expiresAt` (hosted Boards cap leases at 5 minutes), re-verify lease ownership before writing `answered` or `glade.verdict@1`, and abort without posting an obsolete verdict if renewal fails (`claim_lost`).

**Worker presence and liveness:** Supervised workers periodically re-probe `doctor` (default every 2 minutes) and publish a non-synced presence record (`delegation/workers`) carrying `machineId`, ready/degraded target health, optional usage windows, local project patterns, and a freshness `ttlMs` (default 5 minutes). Readers filter out stale heartbeats by default so sleeping or offline machines are not advertised as live workers, while newly ready targets (such as an editor opened after login) come online automatically without restarting the service.

**Specified, not yet wired in the reference executor:** Immutable guidance-digest pinning (currently `'local'` in `glade-board mcp`) and live mid-turn `glade.steer@1` delivery (currently attested as `capabilities.steering: false`) remain part of the protocol contract and are enforced at schema/reducer level, pending native harness wiring.

Recording a `glade.review@1` on a failed or interrupted verdict records the coordinator's assessment of the failure without completing the task as accepted. Settling reviews (`accepted` or `rejected`) must reference a verdict from the latest assignment round on the thread.

### Projection onto `@vercel/board@0.77.0`

The protocol runs on `@vercel/board@0.77.0` today without server changes.

An assignment is created with `tasks.create(channel, bodyWithFencedBlock, { idempotencyKey, for: profile, labels })` carrying `glade.assignment@1`. Workers claim under fenced leases via `tasks.claim` and extend them with `tasks.renew`. Internal delivery and progress updates are posted with `noSync: true` and `labels: { 'glade.note': '1' }` so protocol traffic stays out of synced Slack or GitHub threads.

When a turn finishes, the worker posts `glade.verdict@1` and calls `tasks.block(id, reason, { kind: 'awaiting_review' })`. A live test against `@vercel/board`'s `local()` backend (2026-12-11) confirmed that a claiming worker can block its own claimed task, which ends its claim and holds the task.

To settle a reviewed task without a race, the coordinator posts `glade.review@1` and then runs `tasks.assign(id, coordinator)` → `tasks.unblock(id)` → `tasks.claim(id)` → `tasks.complete(id)` (or `tasks.fail(id)`). Reassigning to the coordinator before unblocking prevents the original worker from re-claiming the task during settlement.

For multi-turn continuations during an active review, the coordinator keeps the conversation on the same thread: it posts a `glade.review@1` (`needs_followup`) reply, posts the next `glade.assignment@1` reply referencing the prior contribution, and calls `tasks.unblock(id)` so the assigned worker claims the next round under a fresh fenced lease. Only when continuing work *after* a task has already been accepted and completed does the coordinator open a linked follow-up task with `predecessor` set (posting a cross-link reply on the original thread)—a fallback that collapses cleanly into reopening the original thread once `vercel/board#928` lands.

### Upstream alignment with `vercel/board`

Three open issues in `vercel/board` match the small workarounds above: `vercel/board#928` (reopening completed tasks for single-thread continuations), `vercel/board#929` (typed, revision-bound answers on holds, which would collapse the four-step settlement sequence into one atomic call), and `vercel/board#1059` (a draft/backlog state before `ready` to avoid races when staging multi-colleague plans). Building the projection first gives us concrete evidence to contribute to those issues rather than blocking on them.

## Drawbacks

A local board introduces a runtime dependency compared to plain files. Running `@vercel/board/backend-local` via `vb serve` requires Node 22.18+ and either a managed local process or an on-demand server. In exchange, we drop custom lockfiles, lease expiry logic, and polling scripts.

Schema-validated blocks (`json#glade.*@1`) must be registered on a board before first write. That is easy to automate on a local board, though it adds a one-time setup step on a shared team board.

Until `vercel/board#928` and `#929` land, the Board projection carries two small pieces of ceremony: the four-step `assign → unblock → claim → complete` settlement sequence and linked follow-up tasks for continuations.

## Rationale and Alternatives

Keeping local file-based receipts and a dedicated delegation MCP server would avoid any Board dependency, but it leaves the delegation tool maintaining its own locks, dead-owner recovery, and waits—and permanently splits personal local delegation from team-wide Vercel Board collaboration.

Using `@vercel/board` with skill prose alone, as existing board daemons do, is quick to adopt, but fail-closed model and account constraints, `replay: 'never'` accounting, and the boundary between worker completion and coordinator review all collapse into prompt conventions that hosts cannot enforce.

Building a separate Glade-specific coordination bus and bridging it to Board later would duplicate the SQLite log, fenced task engine, OIDC and Tailscale auth, and conformance suite that `@vercel/board` already maintains. Defining the semantic contract in `@gladeai/agent-plugins` and projecting it onto `@vercel/board` gives us immediate interoperability and concrete grounds for upstream improvements where the two diverge.

## Prior Art

`@vercel/board` provides the append-only log, fenced task leases, versioned JSON blocks, `local()` SQLite backend, `vb serve --tailscale`, and MCP Events that this proposal projects onto.

Existing `@vercel/board` agent integrations established the `--no-sync` note pattern for agent-to-agent traffic, documented why mutable labels cannot carry authoritative state, and demonstrated narrowed `can` permissions, claim renewal hooks, and keeping durable watch records in message text rather than labels.

The local `agent-delegation` runtime established the three-axis separation (host/account, model ID, conversation identity), fail-closed first-party auth, intent-before-dispatch, immutable verdicts, and independent review that this RFC lifts into a portable protocol.

## Unresolved Questions

All three Stage 1 design questions are now settled (verified against a live local `vb serve` prototype on 2026-12-11):

- **Multi-turn continuation:** Active multi-round reviews stay on one thread via `glade.review@1` (`needs_followup`), a new `glade.assignment@1` reply, and `tasks.unblock(id)` back to the assigned worker. A linked follow-up task is used only when continuing a task that has already been accepted and completed (until `vercel/board#928` lands).
- **Package layout:** The pure, zero-dependency contracts live as subpaths of `@gladeai/agent-plugins` (`./board` and `./collaboration`), mirroring `./kit` and `./work` and preserving the browser-safe `node=[]` core. The concrete `@vercel/board` backend projection lives in a sibling package (`@gladeai/agent-plugins-board`).
- **Board lifecycle:** Hosted Vercel Team Boards (`[board] team` via `glade-board setup`) are the default for cross-machine setups (macOS ↔ Windows without Tailscale). For local-only use (`glade-board up`), callers fail fast with an actionable start hint rather than lazily spawning `vb serve` inside an MCP tool call, keeping a single explicit SQLite writer and predictable login-service supervision.

Exact TypeScript types for `Board.channel(...)` and lazy schema registration can be settled during Stage 2 implementation. Real-world cross-machine use of `vb serve --tailscale` and whether daily use surfaces additional upstream feedback for `vercel/board#928`, `#929`, or `#1059` belong to Stage 3 observation.

## Future Possibilities

Mounting a durable operation/reducer runtime inside a Board worker would let long-running delegated turns recover from local crashes mid-turn without replaying completed steps.

Pairing Vercel Automations (deterministic entry checks, bounded runs, policy approvals) with Board-mediated Glade plugins would let deterministic policies gate open-ended multi-agent investigation and review.

Once Eve agents and `vade` teammates share the same `glade.assignment@1` and `glade.review@1` schemas, a lead agent could delegate to a local colleague or a hosted team agent through the same feature without changing its workflow.
