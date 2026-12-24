---
stage: recommended
---

# RFC 0003: Board Mediation and Cross-Agent Delegation

## Summary

This RFC defines `BoardHandle` and a cross-agent delegation protocol in `@gladeai/glade-board-protocol` (re-exported at `@gladeai/glade-board/protocol`), along with a [`@vercel/board`](https://vercel.com/docs/board) runtime (`@gladeai/glade-board`) and a native machine worker (`glade-worker`). Agents delegate work across hosts and machines with explicit colleague constraints, delivery tracking that avoids blind replays, immutable verdicts, independent review, and multi-turn follow-ups. The same protocol runs on hosted Vercel Team Boards, local SQLite Boards, and in-memory test boards.

Present-tense reference documentation for the shipped contract lives in [docs/canon/board-mediation.md](../canon/board-mediation.md). Later RFCs build on this base: [RFC 0004](0004-board-protocols.md) generalizes frame registration and thread folding into `defineProtocol`, [RFC 0005](0005-worktree-checkpoints.md) adds worktree checkpoints and large-reply attachments, and [RFC 0007](0007-read-to-settle-and-delegation-provenance.md) adds `glade.receipt@1`, provenance, and read-to-settle consumption (see [docs/canon/board-mediation.md](../canon/board-mediation.md) for subsequent lifecycle additions such as `glade.cancel@1`).

## Motivation

Single-agent harnesses can package skills, typed operations, and tool boundaries inside one process. They do not cover work that crosses agent or machine boundaries.

Suppose you ask a lead agent to have another agent review a design proposal while you keep working on something else, inspect the findings later, and then talk through your concerns with that same colleague.

When people build that locally across different harnesses (say, an IDE chat delegating to a CLI agent on a separate account), they usually end up with ad-hoc files on disk: JSON receipts, lockfiles, dead-owner cleanup scripts, and polling loops. Each host wraps those files differently, so starting, inspecting, and continuing work drifts from one host to the next.

Shared message boards like `@vercel/board` already solve the log and queue side of the problem. A board provides a durable append-only log, verified principals, channels and threads, fenced task leases, schema-validated JSON blocks, idempotency keys, and both hosted and local SQLite (`local()`) backends.

A message board stops at coordination. It does not know whether a colleague must run on a specific first-party account and exact model ID, or whether any worker in a team role may claim the work. It does not record whether a harness supports live mid-turn steering or only single turns, and it cannot tell whether a dropped connection happened before or after a turn was actually sent.

A task queue also treats worker completion as task completion. When you delegate to another agent, a finished turn only means the colleague replied. The coordinator still needs to inspect the actual diff or proposal and record a review before dependent work unblocks, and a follow-up conversation needs to resume the same colleague and guidance without overwriting the earlier verdict.

Splitting the pure `BoardHandle` and delegation protocol (`@gladeai/glade-board-protocol`) from the `@vercel/board` runtime (`@gladeai/glade-board`) and native machine runner (`glade-worker`) lets local personal delegation and team-wide collaboration share one design. Callers talk to one backend-agnostic contract whether the Board runs in local SQLite or on Vercel, while workers enforce machine-local constraints on top of the Board's task queue.

## Guide-Level Explanation

### Portable board boundary

A board is a shared log of channels, threads, fenced tasks, and schema-validated data blocks. Callers talk to it through a small, browser-safe `BoardHandle` instead of backend-specific HTTP or SQLite calls:

```ts
import {
  createAssignment,
  readCollaborationThread,
  type BoardHandle,
} from '@gladeai/glade-board-protocol'

async function delegateReview(board: BoardHandle, brief: string) {
  const created = await createAssignment(board, 'delegation/my-repo', {
    briefText: brief,
    assignment: { /* GladeAssignmentV1: project, target constraints, brief */ },
  })
  const view = readCollaborationThread(await board.readThread(created.id))
  return { threadId: created.id, state: view.task?.state }
}
```

The host or runtime constructs the `BoardHandle`, narrows credentials to the relevant channel prefix (for example `delegation/` via `@vercel/board`'s `x-board-can` header), and supplies a backend: a hosted Vercel Team Board, `@vercel/board`'s local SQLite server (`vb serve`, backed by `@vercel/board/backend-local`), or an in-memory board in tests.

Keeping `BoardHandle` separate from delegation lets other workflows (incident triage, multi-seat reviews, release coordination) use the same board boundary directly. Delegation is one protocol built on top of it.

### Starting an assignment and moving on

When you say *"Have Neon review this proposal,"* the lead agent looks up the configured colleague for the current project in machine-local `targets.toml`. On a personal machine, `neon` might pin a specific local harness, first-party account, and exact model ID. On a team board, `security-reviewer` might specify only a role and repository scope. Either way, the project binding is explicit so a globally installed tool never routes work to an unrelated workspace.

The lead creates a task in `delegation/<project>` using a fresh assignment ID as the idempotency key. The task carries a brief for human readers alongside a `glade.assignment@1` block naming the project, colleague constraints, artifact references, and a guidance snapshot field (`guidance.artifactDigest`, reserved on the v1 wire schema and currently set to `'local'` until content-addressed pinning is wired). Control returns to you right away; the lead does not hold open a child process or poll in a loop.

### Claiming and attestation

A worker watching the board claims the task and receives a fenced lease (`{ epoch, token }`). Before launching any model or harness, it verifies first-party sign-in, clears conflicting API-key or endpoint overrides from the child environment, and checks every pinned constraint in `glade.assignment@1`.

If a pinned constraint cannot be met (for example, the requested model is unavailable or the signed-in account does not match), the worker refuses to substitute another target. It posts a `glade.verdict@1` with `outcome: 'constraint_mismatch'` and marks the task `failed` with no `awaiting_review` hold. When all constraints hold, the worker posts a non-synced `glade.delivery@1` reply attesting the actual host, principal, model, and harness capabilities (including whether live steering is supported), and starts the turn.

### Separating verdicts from review

When the colleague finishes, the worker posts an immutable `glade.verdict@1` reply recording the outcome (`completed_turn`, `interrupted`, or `failed`), whether a written reply arrived, and any artifact references. Instead of marking the task `completed`, the worker places the task on hold with kind `awaiting_review`. Downstream tasks that depend on this task stay waiting.

Later, when you ask *"What did Neon find?"*, the lead reads the verdict, inspects the proposal or diff directly, and posts a `glade.review@1` reply naming that verdict message and recording `accepted`, `rejected`, or `needs_followup`. Only then does the lead settle the task.

If you then say *"Discuss these concerns with Neon,"* the lead starts a follow-up referencing the prior thread, contribution, and pinned guidance. The colleague resumes its conversation with the new context while the earlier verdict stays intact under its original reference.

### One contract across local and team boards

![RFC 0003 architecture: one BoardHandle contract across local and team boards](assets/0003-board-layers.svg)

Keeping the protocol contract separate from the Board backend and worker engine lets one caller surface work across hosted Team Boards, local SQLite, and deterministic tests:

| Layer | Package / Binary | Role |
| --- | --- | --- |
| **Pure protocol & `BoardHandle`** | `@gladeai/glade-board-protocol` | Browser-safe `BoardHandle` interface, versioned `glade.*@1` schemas, and pure thread reducers with zero Node or backend imports. |
| **Board runtime & coordinator** | `@gladeai/glade-board` | Projects `BoardHandle` onto `@vercel/board` (hosted Team Board, local SQLite via `vb serve`, or in-memory test board) and exposes CLI, MCP, and supervisor loops. |
| **Machine worker engine** | `glade-worker` | Runs on each participating machine, parses machine-local `targets.toml`, scrubs child environments, enforces constraints, and claims tasks under fenced leases. |

Moving from a personal laptop to a shared team board changes only the Board binding and how tightly `target.constraints` are pinned (for example, pinning a specific local machine, account, and model ID versus matching a team role). The protocol, schemas, and caller behavior stay the same.

## Reference-Level Explanation

### `BoardHandle` contract (`@gladeai/glade-board-protocol`)

`@gladeai/glade-board-protocol` exports `BoardHandle` and its fenced task handles without importing Node filesystem, SQLite, or process APIs so it remains browser-safe. The snippet below shows the foundational v1 surface; [RFC 0005](0005-worktree-checkpoints.md) and [RFC 0007](0007-read-to-settle-and-delegation-provenance.md) add optional attachment (`upload?`, `download?`) and label (`label?`) methods in place.

```ts
export type BoardPermission = 'read' | 'post' | 'label' | 'task' | 'manage'

export interface BoardClaimProof {
  readonly epoch: number
  readonly token: string
}

export interface HeldBoardTask {
  renew(leaseSeconds?: number): Promise<BoardClaim>
  release(): Promise<void>
  block(reason: string, opts?: { readonly kind?: string }): Promise<void>
  complete(result?: string): Promise<void>
  fail(reason: string): Promise<void>
}

export interface BoardClaim extends BoardClaimProof {
  readonly taskId: string
  readonly expiresAt?: string
  readonly held: HeldBoardTask
}

export interface BoardHandle {
  readonly profile?: string
  as(profile: string): BoardHandle
  post(channel: string, input: BoardMessageInput): Promise<BoardMessage>
  reply(threadId: string, input: BoardMessageInput): Promise<BoardMessage>
  readThread(threadId: string): Promise<BoardThread>
  block<T>(schema: `${string}@${number}`, data: T): string

  readonly tasks: {
    create(channel: string, input: BoardTaskCreateInput): Promise<BoardMessage>
    claim(
      target: string | BoardTaskClaimTarget,
      opts?: { readonly leaseSeconds?: number; readonly signal?: AbortSignal },
    ): Promise<BoardClaim>
    held(taskId: string, proof: BoardClaimProof): HeldBoardTask
    block(taskId: string, reason: string, opts?: { readonly kind?: string }): Promise<void>
    unblock(taskId: string): Promise<void>
    assign(taskId: string, profile: string | null): Promise<void>
    reopen(taskId: string): Promise<void>
    cancel(taskId: string, reason?: string): Promise<void>
  }
}
```

Messages accept `idempotencyKey`, `noSync` (to keep internal protocol traffic out of synced Slack, GitHub, or Linear threads), `labels`, and fenced `blocks` (`json#<name>@<version>`) returned parsed on reads as `message.blocks`.

Non-reserved board labels can be changed by anyone with `label` permission and carry no author provenance. Labels are routing and filtering hints only. Authoritative intent, constraints, attestations, verdicts, and reviews live in immutable message blocks tied to their author.

### Delegation frames (`@gladeai/glade-board-protocol`)

RFC 0003 defines five versioned block schemas validated with Standard Schema and registered on the board when the backend supports schema registration. [RFC 0004](0004-board-protocols.md) later unifies them onto `defineProtocol`, while [RFC 0005](0005-worktree-checkpoints.md) and [RFC 0007](0007-read-to-settle-and-delegation-provenance.md) extend `@1` with optional fields (`workspaceMode: 'worktree'`, checkpoints, `origin`, `reviewer`) and companion frames (`glade.receipt@1`, plus `glade.cancel@1` in [docs/canon/board-mediation.md](../canon/board-mediation.md)):

```ts
// Task root (idempotencyKey = assignmentId)
interface GladeAssignmentV1 {
  readonly assignmentId: string // unique assignment ID (task idempotencyKey)
  readonly project: {
    readonly name: string
    readonly workspace?: string
    readonly workspaceMode?: 'required' | 'none'
  }
  readonly target: {
    readonly profile: string
    readonly constraints: {
      readonly host?: string
      readonly machine?: string
      readonly model?: string
      readonly reasoning?: string
      readonly account?: string
    }
  }
  readonly guidance: {
    readonly artifactDigest: string
    readonly revision: string
    readonly requiredSkills?: readonly string[]
  }
  readonly brief: {
    readonly promptHash: string
    readonly summary: string
    readonly artifactRefs?: readonly string[]
  }
  readonly predecessor?: {
    readonly threadId: string
    readonly contributionId: string
    readonly conversationRef?: string
  }
  readonly reviewPolicy: 'independent_review' | 'auto_complete'
}

// Non-synced reply from the claiming runner before and after dispatch
interface GladeDeliveryV1 {
  readonly assignmentId: string
  readonly attemptId: string
  readonly transportState: 'started' | 'not_sent' | 'sent_unanswered' | 'answered'
  readonly attested: {
    readonly host: string
    readonly machine?: string
    readonly accountPrincipal: string
    readonly model: string
    readonly modelAttestation: 'per_turn' | 'catalog' | 'host_selected'
    readonly reasoning?: string
    readonly capabilities: {
      readonly streaming: boolean
      readonly steering: boolean
      readonly liveSkillServing: boolean
    }
  }
  readonly conversationRef?: string
  readonly observedAt: string
  readonly lastChangedAt?: string
}

// Immutable reply when a turn terminates
interface GladeVerdictV1 {
  readonly assignmentId: string
  readonly attemptId: string
  readonly contributionId: string
  readonly outcome: 'completed_turn' | 'interrupted' | 'failed' | 'constraint_mismatch'
  readonly hasWrittenReply: boolean
  readonly summary: string
  readonly artifactRefs?: readonly string[]
  readonly error?: string
}

// Coordinator's independent assessment bound to a specific verdict message
interface GladeReviewV1 {
  readonly assignmentId: string
  readonly contributionId: string
  readonly verdictMessageId: string
  readonly decision: 'accepted' | 'rejected' | 'needs_followup'
  readonly notes: string
}

// Idempotent mid-turn steering request (reserved on the v1 wire contract)
interface GladeSteerV1 {
  readonly steerId: string // UUID
  readonly payloadHash: string
  readonly message: string
}
```

### Behavioral invariants

#### Pre-flight constraints and environment scrubbing

Before running a harness, a worker verifies first-party sign-in, strips conflicting API-key or endpoint overrides from the child environment, enforces machine-local `[projects.*]` domain and workspace policies from `targets.toml`, and checks every pinned field in `target.constraints`.

If `constraints.machine` names a different machine, the worker releases the claim cleanly so the intended machine can pick it up. If any other pinned constraint or project domain policy fails, the worker posts `glade.verdict@1` with `outcome: 'constraint_mismatch'` and fails the task.

#### Machine-local workspace binding

Workspaces are resolved **on the worker** from its local `[projects.*].workspace` mapping in `targets.toml`, so the caller's filesystem path is never stamped onto the Board. When `workspaceMode` is `'none'`, the worker binds an empty per-attempt scratch directory instead.

Before posting `glade.delivery@1` (`started`), a worker checks that a valid local checkout exists for the project. If not, it records a `noSync` `not_sent` delivery and releases the claim so another eligible machine can take the task.

To stop an infinite claim/release loop when no machine has the checkout, the worker parks the task on a `missing_workspace` hold whenever the assignment pins that machine, that machine already recorded a miss, or multiple distinct machines recorded misses. That hold surfaces remediation instructions without posting a false failure verdict.

Conversation references (`conversationRef`) are opaque per-machine tokens (whether CLI run handles or Agent Host Protocol (AHP) editor thread keys). Round 2 continuations automatically pin `constraints.machine` to the machine that attested Round 1.

#### Verdict prose and reader projection

`postVerdictAndHold` puts a short summary (≤400 chars) inside the `glade.verdict@1` JSON block and places the full Markdown reply (up to the Board's 10,000-char limit; larger replies overflow into attachments per [RFC 0005](0005-worktree-checkpoints.md)) in the message body.

`readCollaborationThread()` attaches that prose (with fenced protocol blocks stripped) to each recorded block's `body` field so coordinators and MCP inspection (`board_inspect`) read complete replies directly from the Board without touching worker-local run directories. Coordinators also derive live per-attempt `progress` from the thread's delivery stream at inspect time (see [docs/canon/board-mediation.md](../canon/board-mediation.md) for the projection shape).

#### Avoiding blind replays and fencing leases

Absence of a verdict does not prove a turn was never sent. As a fixed protocol invariant (`replay: 'never'`), if any prior attempt for the same `assignmentId` ended with a latest `glade.delivery@1` state of `started`, `sent_unanswered`, or `answered` and no terminal verdict, workers treat delivery as uncertain and hold the task in `needs_reconciliation`. Only `not_sent` or no prior attempt permits a fresh dispatch.

When a host explicitly proves no prompt was sent before session creation failed (such as a transient pre-dispatch session timeout), the runner may retry with capped, jittered backoff under a fresh host action address while staying within that invariant.

Workers schedule non-overlapping lease renewals from the granted `expiresAt`, persist `{ epoch, token }` proofs locally, and re-verify lease ownership before writing `answered` or `glade.verdict@1`. If the Board rejects renewal with `409 claim_lost`, the worker aborts without posting a stale verdict (returning `lease_lost`).

#### Worker presence and liveness

Supervised workers periodically re-run their `doctor` health probe and post a non-synced presence record to `delegation/workers` carrying `machineId`, ready/degraded target health, optional usage windows, local project patterns, and a freshness `ttlMs`.

Readers filter out stale heartbeats by default so sleeping or offline machines are not advertised as live workers. When a target becomes ready later (such as an editor opened after login), it shows up automatically without restarting the service.

#### Independent review rules

Recording a `glade.review@1` on a failed or interrupted verdict records the coordinator's assessment of the failure without completing the task as accepted. Settling reviews (`accepted` or `rejected`) must reference a verdict from the latest assignment round on the thread.

#### Reserved v1 fields not yet wired in the reference executor

Two parts of the v1 schema are validated at the schema and reducer layer, while end-to-end runner wiring is still pending:

- `guidance.artifactDigest` is validated on the wire and currently populated with `'local'` by `glade-board mcp`.
- `glade.steer@1` is defined on the wire while workers currently attest `capabilities.steering: false`.

### Projection onto `@vercel/board`

The protocol runs on `@vercel/board` without custom server forks.

An assignment is created with `tasks.create(channel, { text, idempotencyKey, for: profile, labels })`, with the fenced `glade.assignment@1` block in `text`. Workers claim under fenced leases via `tasks.claim` and call `renew`, `block`, `release`, `complete`, and `fail` through the returned `HeldBoardTask`. Delivery and progress updates are posted with `noSync: true` so internal traffic stays out of synced Slack or GitHub threads.

When a turn finishes, the worker posts `glade.verdict@1` and calls `held.block(reason, { kind: 'awaiting_review' })`, which ends its claim and holds the task for review. To settle a reviewed task without racing a worker re-claim, the coordinator posts `glade.review@1` and runs `tasks.assign(id, coordinator)` → `tasks.unblock(id)` → `tasks.claim(id)` → `held.complete(result)` (or `held.fail(reason)`).

Active multi-round reviews stay on one thread: the coordinator posts a `glade.review@1` (`needs_followup`) reply, posts the next `glade.assignment@1` reply referencing the prior contribution, and calls `tasks.unblock(id)` so the assigned worker claims the next round under a fresh lease. When continuing work *after* a task has already completed (either accepted via review or read-settled under [RFC 0007](0007-read-to-settle-and-delegation-provenance.md)), the coordinator opens a linked follow-up task with `predecessor` set and posts a cross-link reply on the original thread.

### Upstream alignment with `vercel/board`

Three open issues in `vercel/board` match the workarounds above:

- `vercel/board#928`: reopening completed tasks so post-completion continuations can stay on one thread.
- `vercel/board#929`: typed, revision-bound answers on holds, collapsing the four-step settlement sequence into one call.
- `vercel/board#1059`: a draft/backlog state before `ready` so multi-colleague plans can be staged without early claims.

Shipping the projection first lets us use the protocol today and feed real usage back into those issues instead of waiting on server changes.

## Drawbacks

A Board backend adds a runtime dependency compared to plain files. Running `@vercel/board/backend-local` via `vb serve` requires Node 24+ and either a managed local process or a hosted Team Board. In exchange, we drop custom lockfiles, lease expiry code, and polling scripts.

Schema-validated blocks (`json#glade.*@1`) must be registered on a board before first write. `ensureCollaborationSchemas` automates this at startup, though it remains an explicit setup step on a fresh board.

Until `vercel/board#928` and `#929` land, the projection carries the four-step `assign → unblock → claim → complete` settlement sequence and linked follow-up tasks after completion.

## Rationale and Alternatives

Keeping local file receipts and a dedicated delegation MCP server would avoid any Board dependency, but it leaves the delegation tool maintaining its own locks, dead-owner recovery, and waits. It also splits personal local delegation from team-wide Vercel Board collaboration.

Using `@vercel/board` with skill prose alone is quick to adopt, but strict model and account constraints, avoiding blind replays, and separating worker completion from coordinator review all become prompt conventions that hosts cannot enforce.

Building a separate Glade coordination bus and bridging it to Board later would duplicate the SQLite log, fenced task engine, OIDC and Tailscale auth, and conformance suite that `@vercel/board` already maintains. Defining the protocol in `@gladeai/glade-board-protocol` and projecting it onto `@vercel/board` in `@gladeai/glade-board` gives immediate interoperability and clear evidence where upstream Board primitives fall short.

Splitting the pure protocol, Node runtime, and native engine keeps `@gladeai/glade-board-protocol` zero-dependency and browser-safe so web inspectors, hosted runtimes, and host plugin systems can import the exact schemas and reducers without pulling in Node, SQLite, or process spawning. Meanwhile `glade-worker` stays the single parser for machine-local `targets.toml` and billing policy.

Hosted Vercel Team Boards (configured by `glade-board setup`) are the default because they work across machines (macOS ↔ Windows) without Tailscale. For local-only boards (started via `glade-board up`), callers fail fast with a start hint instead of spawning `vb serve` lazily inside an MCP tool call, which keeps a single explicit SQLite writer and predictable login-service supervision.

## Prior Art

`@vercel/board` provides the append-only log, fenced task leases, versioned JSON blocks, `local()` SQLite backend, `vb serve --tailscale`, and MCP Events that this proposal projects onto.

Existing `@vercel/board` agent integrations established the `--no-sync` note pattern for agent-to-agent traffic, documented why mutable labels cannot carry authoritative state, and demonstrated narrowed `can` permissions, claim renewal hooks, and keeping durable watch records in message text instead of labels.

Earlier local agent-delegation prototypes established the three-axis separation (host/account, model ID, conversation identity), strict first-party auth checks, intent-before-dispatch, immutable verdicts, and independent review that this RFC turns into a portable protocol.

## Unresolved Questions

None. Core v1 protocol decisions are settled; live mid-turn steering (`glade.steer@1`) and content-addressed `guidance.artifactDigest` pinning are reserved on the v1 wire schema and tracked under Future Possibilities below.

## Future Possibilities

Wiring native harness steering hooks (turning `capabilities.steering` on per harness) and computing real content digests for `guidance.artifactDigest` builds directly on the reserved v1 fields without changing the wire contract.

Mounting a durable step/reducer runtime inside a Board worker would let long-running delegated turns resume after a local crash without replaying completed work.

Pairing deterministic entry checks, bounded runs, and approval policies with Board-mediated delegation would let automations gate open-ended multi-agent investigation and review.

Once hosted team agents share the same `glade.assignment@1` and `glade.review@1` schemas, a lead agent can delegate to a local colleague or a hosted team agent through the same surface without changing its workflow.

Adopting `vercel/board#928`, `#929`, and `#1059` as they land will remove the post-completion linked-task fallback and collapse four-step settlement into a single hold answer.
