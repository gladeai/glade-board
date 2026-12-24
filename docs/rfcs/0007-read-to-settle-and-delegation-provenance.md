---
stage: recommended
---

# RFC 0007: Read-to-Settle Consumption and Delegation Provenance

## Summary

This RFC makes MCP `board_inspect` self-settling for agent-owned (`reviewer: 'coordinator'`) delegation threads once a written `completed_turn` verdict arrives. Reading as the owning session records an immutable `glade.receipt@1` (`noSync: true`) consumption frame and completes the Board task.

It also eliminates anonymous agent delegations. Per-host MCP configurations stamp `GLADE_ORIGIN_HOST`, the delegation boundary enforces `originLabel`, and the CLI resolves caller provenance from evidence.

Workers keep holding finished turns in `awaiting_review`. An unresolved hold on a coordinator thread now signals that the parent agent never returned to read the reply, not that it skipped a cleanup call. For the current normative specification across subsequent extensions, see [Board Mediation canon](../canon/board-mediation.md).

Previously, a lead agent delegated without parent context, read the reply, and had to remember a second RPC just to close the loop:

```ts
// Before: anonymous delegation, dangling awaiting_review if board_review is skipped
const { threadId } = await board_delegate({
  project: 'example/docs',
  colleague: 'design-reviewer',
  summary: 'Review layout hierarchy in the design doc.',
})
const view = await board_inspect({ threadId })
// Parent uses the reply and answers the user.
// Without a separate board_review(decision: 'accepted'), the task stays blocked forever.
```

With this RFC, delegations carry parent context from creation and settle automatically when the coordinator reads a completed verdict. Observers inspect read-only, and Round 2 follow-ups still work:

```ts
// After: explicit provenance, factual owner/observer role, read-to-settle consumption
const { threadId } = await board_delegate({
  project: 'example/docs',
  colleague: 'design-reviewer',
  summary: 'Review layout hierarchy in the design doc.',
  originLabel: 'Drafting architecture design doc',
  originSessionId: 'session-4f9c2a1b',
})

// Parent polls and reads as owner: harmless while running, settles on first completed_turn read
const view = await board_inspect({ threadId, role: 'owner' })

// Bystander observers or sibling agents inspect read-only
const snapshot = await board_inspect({ threadId, role: 'observer' })
```

## Motivation

In daily use, an eight-hour-old read-only review delegated by a lead agent surfaced in an operator UI's **Needs attention** band looking identical to a human-commissioned review. To catch dead parent agents, the UI escalates unlinked `reviewer: 'coordinator'` threads that stay blocked in `awaiting_review` past two hours.

Because the delegation arrived with no link to the parent chat and no hint of why it existed, the operator could not tell whether the parent agent had already used the reply hours earlier or had crashed before seeing it. Two independent gaps in the delegation loop compounded to produce that false alarm.

The first gap was turn-completion gravity against cleanup RPCs. Under [RFC 0003](0003-board-mediation-and-delegation.md), `createBoardCoordinator()` in `packages/glade-board/src/coordinator.ts` stamped every assignment with `reviewPolicy: 'independent_review'`, so `postVerdictAndHold()` placed the Board task into `blocked` (`kind: 'awaiting_review'`) when the colleague finished. That hold protects human-commissioned reviews and failure triage, where someone must explicitly accept, reject, or continue the turn.

For agent-to-agent (`reviewer: 'coordinator'`) delegations, however, the parent agent calls `board_inspect`, absorbs the colleague's prose into context, incorporates the feedback, and answers the user. Once the parent has the answer it needed, spending an extra tool call on `board_review(decision: 'accepted')` fights the model's turn-completion boundary. Previously, `packages/glade-board/src/mcp.ts` carried an all-caps `MUST` instruction telling callers to invoke `board_review`, yet agents routinely skipped the cleanup RPC and left finished sub-delegations dangling in `awaiting_review`.

The second gap was anonymous delegations. Both `glade.assignment@1` (`packages/protocol/src/collaboration.ts`) and `board_delegate` (`packages/glade-board/src/mcp.ts`) already supported structured `origin` metadata (`kind`, `host`, `sessionId`, `label`), and `listBoardThreads()` (`packages/glade-board/src/threads.ts`) projected `origin` and `reviewer` onto every thread summary.

Previously, however, `mcp.ts` marked `originHost`, `originSessionId`, and `originLabel` as optional and fell back to `GLADE_ORIGIN_*` environment variables that MCP hosts did not inject. Almost every agent delegation hit the Board carrying only `origin: { kind: 'agent' }`. When a thread genuinely needed attention, an operator UI had no parent session to nest it under and no summary of why it existed.

Fixing only one gap leaves the loop broken. Clearing dangling threads without provenance still leaves real parent crashes looking like cryptic orphans; adding provenance without read-to-settle still floods the parent's workstream with already-consumed reviews. Addressing both together restores `awaiting_review` as a trustworthy signal and gives every delegation legible lineage from creation.

## Guide-Level Explanation

### Consumption versus judgment

Treating every `awaiting_review` hold identically conflates three distinct events:

- **Worker delivery** occurs when the colleague finishes its turn and posts `glade.verdict@1`.
- **Consumption** occurs when the coordinating agent reads that reply into its context via `board_inspect`.
- **Judgment** occurs when a human or coordinator records an explicit `glade.review@1` decision (`accepted`, `rejected`, or `needs_followup`).

Workers keep holding finished turns in `awaiting_review` instead of auto-completing on delivery. Keeping that hold gives `awaiting_review` on a `reviewer: 'coordinator'` thread one sharp meaning: the colleague finished, and the parent agent has not yet returned to read the reply.

Once the parent agent calls `board_inspect({ threadId, role: 'owner' })` on a `reviewer: 'coordinator'` thread whose latest verdict is a written `completed_turn`, reading is consumption. `board_inspect` records a `noSync` `glade.receipt@1` frame on the thread and converges the Board task to `completed` while returning the thread view.

Asking for the caller's factual relationship (`role: 'owner' | 'observer'`) avoids two failure modes at once. It prevents accidental bystander settlement on shared MCP servers, and it avoids the polling trap where an owner polling a running thread reaches for a passive `peek` flag and skips settlement once the verdict arrives.

Explicit judgment stays gated everywhere it matters. Human-commissioned delegations (`reviewer: 'human'`), legacy threads where `reviewer` was omitted, and abnormal outcomes (`interrupted`, `failed`, `constraint_mismatch`, a verdict with no written reply, or a `needs_reconciliation` or `missing_workspace` hold) are never settled by `board_inspect`. Those cases still require an explicit `board_review` decision or operator action.

Coordinator-owned worktree delegations (`workspaceMode: 'worktree'`) do settle on `board_inspect({ role: 'owner' })` once a `completed_turn` verdict arrives, because their thin Git bundle checkpoint remains durable and fetchable on the `completed` thread. Human-reviewed patches use `reviewer: 'human'` (or the CLI default for human callers) so they stay held until explicit review.

![Consumption versus explicit judgment: coordinator-reviewed clean turns settle on read via glade.receipt@1 and continue on linked Round 2 threads, while human-reviewed and abnormal outcomes stay held for explicit board_review and reopen in place](assets/0007-read-to-settle.svg)

### Non-orphan delegation provenance

Knowing whether a reply was read still leaves operators blind when a parent crashes; an unread hold also needs to say who asked for the work and why.

Provenance separates static host identity from per-delegation intent. Host identity (`antigravity`, `claude-code`, `codex`, `copilot`; `"claude"` aliases to `"claude-code"`) stays constant across turns, so per-host MCP server configs stamp `GLADE_ORIGIN_HOST`, which takes precedence over model-supplied values.

Intent changes with every task, so MCP `board_delegate` requires `originLabel`: a concise phrase naming what the parent session is doing. Whenever the calling harness exposes a conversation or thread identifier in context, the caller also passes `originSessionId`.

With those fields populated, an operator UI can nest agent delegations under their parent interactive session (matching the `SessionRef` model in [RFC 0006](0006-session-providers-and-remoting.md)). When cross-harness session linking is unavailable, `origin.host` and `origin.label` still give operators readable context instead of a bare colleague name.

### Walking through a delegation

Consider an Antigravity lead session drafting a design doc in `example/docs`, with Antigravity's MCP configuration setting `GLADE_ORIGIN_HOST=antigravity`. The lead delegates a read-only visual review to `design-reviewer`:

```ts
const { threadId } = await board_delegate({
  project: 'example/docs',
  colleague: 'design-reviewer',
  summary: 'Review the visual hierarchy and section density in docs/design.md.',
  artifactRefs: ['docs/design.md'],
  originLabel: 'Drafting architecture design doc',
  originSessionId: 'session-4f9c2a1b',
})
```

The Board records `origin: { kind: 'agent', host: 'antigravity', sessionId: 'session-4f9c2a1b', label: 'Drafting architecture design doc' }` and `reviewer: 'coordinator'` on the root `glade.assignment@1` block. `design-reviewer` claims the task, runs its review, posts `glade.verdict@1` (`outcome: 'completed_turn'`, `hasWrittenReply: true`), and holds the task in `blocked` (`kind: 'awaiting_review'`).

#### Path 1: Ordinary consumption

A few minutes later, the lead checks on `design-reviewer` with `board_inspect({ threadId, role: 'owner' })`. While `design-reviewer` is still running (`claimed`), `role: 'owner'` is a harmless read.

On the first call after the written `completed_turn` verdict arrives (with matching `origin.host` and `origin.sessionId`), `board_inspect` records `glade.receipt@1`, settles the task to `completed`, and returns the full `InspectedThreadView` with `settledOnRead: true`. The lead folds the feedback into `docs/design.md` and answers the user. No cleanup RPC is required, `board_list_threads({ state: 'open' })` drops the thread, and the operator UI never raises a stale **Needs attention** card.

#### Path 2: Immediate Round 2 follow-up

Suppose the lead disagrees with one recommendation after reading the reply and wants a Round 2 exchange. Even though `board_inspect` already settled Round 1 to `completed`, the lead calls `board_review` as usual:

```ts
const followUp = await board_review({
  threadId,
  verdictMessageId,
  decision: 'needs_followup',
  notes: 'Keep the two-column layout; focus Round 2 on the header density.',
  followUpSummary: 'Re-evaluate header density assuming the two-column layout stays.',
})
```

Because Round 1 is already `completed`, `board_review` records `needs_followup` on Round 1 and starts a linked Round 2 task carrying Round 1's `predecessor` reference, pinned machine, and any worktree checkpoint. It returns `followUp.nextThreadId` alongside `nextAssignmentId`. The lead monitors `followUp.nextThreadId`, and `design-reviewer` resumes its Round 1 conversation with full continuity.

#### Path 3: Parent crash or interruption

Suppose the lead crashes, hits a context limit, or is closed while `design-reviewer` is still running. Ten minutes later, `design-reviewer` posts `glade.verdict@1` and holds the task in `awaiting_review`. Because nobody called `board_inspect` as the owning session, no `glade.receipt@1` is written and the task stays blocked.

Once the unread thread crosses the UI's escalation threshold, it surfaces with full provenance: nested under the parent Antigravity session or labeled `antigravity · Drafting architecture design doc`. The operator immediately sees why `design-reviewer` ran and that the parent never consumed the reply.

#### Path 4: Bystander reads and human-gated reviews

Three boundaries prevent accidental settlement:

- **Operator UIs and default CLI reads stay read-only.** Operator UIs read threads through `handle.readThread()`. The terminal CLI `glade-board inspect <threadId>` defaults to `--role observer` (`settle: false`), settling only when a caller explicitly passes `--role owner`.
- **MCP observers declare `role: 'observer'`, backed by host and session checks.** Requiring `role` keeps bystanders from settling a thread by omitting a parameter. If a cross-host or cross-session caller passes `role: 'owner'`, mismatch guards keep the thread read-only and report `settlementSkipped: 'host_mismatch' | 'session_mismatch'`, signaling an intentional handoff to close via `board_review(decision: 'accepted')`. Even if two same-host sessions both omit `sessionId` and one settles early, the immutable verdict stays on the thread so no data is lost.
- **Human reviews and abnormal outcomes stay gated.** Delegations with `reviewer: 'human'`, or verdicts ending in `interrupted`, `failed`, `constraint_mismatch`, `hasWrittenReply: false`, or `needs_reconciliation`, never write a receipt or settle on `board_inspect`.

## Reference-Level Explanation

### Consumption frame (`glade.receipt@1`)

`gladeDelegationProtocol` (`packages/protocol/src/collaboration.ts`) defines the `receipt` frame (`GLADE_RECEIPT_SCHEMA = 'glade.receipt@1'`, `noSync: true`) and registers it in `COLLABORATION_BOARD_SCHEMAS` (see [Board Mediation canon](../canon/board-mediation.md) for the full seven-frame protocol including the subsequent `glade.cancel@1` frame):

```ts
export interface GladeReceiptV1 {
  readonly assignmentId: string
  readonly verdictMessageId: string
  readonly consumedAt: string
  readonly consumer?:
    | {
        readonly host?: string | undefined
        readonly sessionId?: string | undefined
      }
    | undefined
}
```

`CollaborationThreadView` exposes `readonly receipts: readonly RecordedBlock<GladeReceiptV1>[]`, reduced alongside `assignments`, `deliveries`, `verdicts`, `reviews`, and `steers`. Recording a receipt posts a `noSync: true` reply with deterministic `idempotencyKey: ${assignmentId}:${verdictMessageId}:receipt`, separate from `glade.review@1`'s `${assignmentId}:${verdictMessageId}:review` key.

Storing consumption as an author-immutable block preserves RFC 0003's core invariant (blocks carry authority; Board task state is projection and routing) and closes the crash and timing races detailed below.

Older `readCollaborationThread()` clients that only know the original five `glade.*@1` frames record an `unknown_frame` diagnostic mapped to `invalid_block` (`packages/protocol/src/protocol.ts` and `packages/protocol/src/collaboration.ts`). Dispatch, recovery, and consumption decisions (`decideDispatch`, `decideRecovery`, `decideConsumption`) do not gate on `diagnostics`, so older readers degrade safely while `ensureCollaborationSchemas()` registers `glade.receipt@1` in one idempotent pass on upgraded hosts.

### Read-to-settle eligibility and convergent settlement

Read-settlement is controlled at `BoardCoordinator.inspect` (`packages/glade-board/src/coordinator.ts`) and defaults to disabled so non-MCP callers remain pure reads (see [Board Mediation canon](../canon/board-mediation.md) for later inspection options and fields such as `full`, `maxVerdictChars`, `disposition`, and `cancellationReason`):

```ts
export interface InspectThreadOptions {
  /**
   * When true, record glade.receipt@1 and settle an eligible
   * `reviewer: 'coordinator'` thread on read. Defaults to false.
   */
  readonly settle?: boolean | undefined
  /**
   * When true, finish converging a thread that already carries a matching
   * glade.receipt@1 even if `settle` is false.
   */
  readonly convergeExistingReceipt?: boolean | undefined
  readonly consumer?:
    | {
        readonly host?: string | undefined
        readonly sessionId?: string | undefined
      }
    | undefined
}

export interface InspectedThreadView extends CollaborationThreadView {
  readonly progress: ThreadProgressSnapshot
  readonly settledOnRead?: boolean | undefined
  readonly settlementSkipped?: 'host_mismatch' | 'session_mismatch' | undefined
}
```

Eligibility is evaluated by `decideConsumption(round)` (`packages/protocol/src/round.ts`), which returns `'ineligible'`, `'record'`, `'wait'`, or `'converge'`. `coordinator.inspect(threadId, opts)` writes a new receipt and settles the thread if and only if all six fail-closed conditions hold:

1. **`opts?.settle === true`** (supplied by MCP `board_inspect` when `args.role === 'owner'`, and by CLI `glade-board inspect` only when `--role owner` is passed; never by `handle.readThread()`). Independently, when `opts?.convergeExistingReceipt === true` and `decideConsumption(round) === 'converge'`, `coordinator.inspect()` finishes converging an already-receipted task regardless of `role` or caller mismatch.
2. **No caller host or session mismatch.** When both `latestAssignment.origin?.host` and `opts?.consumer?.host` are non-empty and differ (case-insensitive), or both `sessionId` values are non-empty and differ, and the thread would otherwise record a new receipt (`opts.settle` is true and `decideConsumption(round) === 'record'`), `coordinator.inspect()` skips writing a receipt and returns `settlementSkipped: 'host_mismatch' | 'session_mismatch'`. Mismatches on running, failed, or otherwise ineligible threads do not emit `settlementSkipped`.
3. **Eligible task state.** `view.taskState?.state` is `'blocked'` with `blockKind === 'awaiting_review'`, `'ready'` with the matching verdict already present (partial-settlement crash or expired worker lease), or `'claimed'` with the matching verdict already present (a read during `postVerdictAndHold`'s write-then-block window).
4. **Coordinator-owned review.** The latest assignment (`round.assignment?.data`) sets `reviewer === 'coordinator'`. Reusing `reviewer === 'coordinator'` instead of adding a `reviewPolicy` enum value preserves compatibility with older workers validating `glade.assignment@1`. Threads with `reviewer: 'human'` or omitted `reviewer` are never read-settled.
5. **Written `completed_turn` verdict.** The latest `glade.verdict@1` matching `latestAssignment.assignmentId` has `outcome === 'completed_turn'` and `hasWrittenReply === true`.
6. **No review or cancellation.** No `glade.review@1` of any decision (`accepted`, `rejected`, or `needs_followup`) and no `glade.cancel@1` cancellation frame exist for that round.

The behavior across caller paths and states:

| Caller path | `reviewer` | Task state / `blockKind` | Latest verdict (`outcome`, `hasWrittenReply`) | Action on read |
| --- | --- | --- | --- | --- |
| MCP `board_inspect` (`role: 'owner'`, no mismatch) or CLI `--role owner` | `'coordinator'` | `blocked` / `awaiting_review` | `'completed_turn'`, `true` | Write `glade.receipt@1`, settle to `completed` |
| MCP `board_inspect` (`role: 'owner'`, no mismatch) or CLI `--role owner` | `'coordinator'` | `ready` (verdict posted) | `'completed_turn'`, `true` | Ensure `glade.receipt@1`, reassign if needed, settle to `completed` |
| MCP `board_inspect` (`role: 'owner'`, no mismatch) or CLI `--role owner` | `'coordinator'` | `claimed` (verdict posted) | `'completed_turn'`, `true` | Write `glade.receipt@1`; post-hold check converges to `completed` |
| MCP `board_inspect` (`role: 'owner'`, mismatch) or CLI `--role owner` (mismatch) | `'coordinator'` | Eligible (`record`) | `'completed_turn'`, `true` | Pure read + `settlementSkipped` |
| MCP `board_inspect` (`role: 'observer'`) | `'coordinator'` | Any (no existing receipt) | Any | Pure read; converges only if a receipt already exists |
| MCP `board_inspect` / CLI (any `role`) | `'human'` or omitted | Any | Any | Pure read; no receipt, no state change |
| MCP `board_inspect` / CLI (any `role`) | `'coordinator'` | `blocked` / `awaiting_review` | Non-`completed_turn` or `hasWrittenReply: false` | Pure read; no receipt, no state change |
| MCP `board_inspect` / CLI (any `role`) | `'coordinator'` | `blocked` / `needs_reconciliation` or `missing_workspace` | Any / none | Pure read; no receipt, no state change |
| CLI `glade-board inspect` (default `--role observer`) / UI `readThread()` | Any | Any | Any | Pure read; no receipt, no state change |

#### Convergent settlement helper (`settleConsumedThread`)

Settlement lives in `settleConsumedThread(board, threadId, target, opts)` in `packages/protocol/src/collaboration.ts`, where `target` is `{ assignmentId, verdictMessageId, receipt? }`:

1. Read the thread. When `target.receipt` is supplied and `decideConsumption(round) === 'record'`, post `glade.receipt@1` (`noSync: true`, `idempotencyKey: ${assignmentId}:${verdictMessageId}:receipt`) before mutating task state, then re-read the thread.
2. Check `decideConsumption(round) === 'converge'` on the latest snapshot. If the task is still `claimed` (`'wait'`) or no longer eligible, return `{ settled: false, thread }`; the worker's post-hold check will observe the receipt and finish convergence.
3. Derive `targetProfile = opts?.coordinatorProfile ?? board.profile` (matching `recordReviewAndSettle()` so unbound `board:client` handles assign `null`) and `claimHandle = targetProfile && targetProfile !== board.profile ? board.as(targetProfile) : board`.
4. Transition the task to `ready` assigned to `targetProfile`: if `blocked`, call `board.tasks.assign(threadId, targetProfile ?? null)` and `board.tasks.unblock(threadId)`; if `ready` with a different assignee (such as an expired worker lease), call `board.tasks.assign(threadId, targetProfile ?? null)`.
5. Claim the task with `claimHandle.tasks.claim(threadId)`. Inside the fenced claim, re-read the thread and verify `decideConsumption(round) === 'wait'` for `(assignmentId, verdictMessageId)`. If a newer assignment, review, or cancellation appeared mid-race, call `claim.held.release()` and return `{ settled: false, thread }`.
6. Call `claim.held.complete('Consumed via board_inspect')` and return `{ settled: true, thread }`.

To keep `packages/protocol` backend-agnostic (without importing `@vercel/board` error classes), steps 4–6 sit inside one `catch` block. On any error, `settleConsumedThread()` re-reads the thread once and returns `{ settled: false, thread }` if `task?.state === 'completed'`, preventing concurrent `board_inspect` calls from failing on a race. Otherwise it rethrows.

**A settlement failure never fails the read.** `supervisor.ts` runs `ensureCollaborationSchemas(raw)` best-effort on startup (even when `sessions.share = 'off'`), and `coordinator.inspect()` retries once after a lazy `ensureCollaborationSchemas(raw)` call if writing `glade.receipt@1` fails on an upgraded Board.

If settlement still fails, `coordinator.inspect()` returns the full `InspectedThreadView` with `settledOnRead: false` and appends a `settlement_error` diagnostic. When settlement succeeds, it returns the refreshed view with `taskState.state === 'completed'`, `progress.state === 'completed'`, the recorded `receipts` entry, and `settledOnRead: true`.

#### Worker-side post-hold receipt check (`postVerdictAndHold` and `recoverClaim`)

Closing the verdict-to-hold window without a store-load interleaving bug requires **both sides to write first and read second**. Checking for receipts before calling `held.block()` can still strand a thread if the worker reads no receipt, the inspector writes the receipt and sees `claimed`, and the worker then places the hold.

Both worker hold paths follow the write-then-read handshake for eligible `reviewer: 'coordinator'` written `completed_turn` verdicts: `postVerdictAndHold()` (`packages/protocol/src/collaboration.ts`) and the unified `recoverClaim()` executor (`packages/glade-board/src/worker.ts`), which handles startup `sweepPersistedClaims`, replay checks, and partial-write recovery via `decideRecovery`:

1. Place the lease-fenced hold via `held.block(..., { kind: 'awaiting_review' })`.
2. Call `convergeAfterHold()`, which immediately re-reads the thread and checks `decideConsumption(round) === 'converge'` (verifying a matching `glade.receipt@1` exists).
3. If a matching receipt is present, call `settleConsumedThread()` to converge the task to `completed`.

Because the inspector writes `glade.receipt@1` before reading task state and the worker writes `blocked(awaiting_review)` before reading receipts, at least one side observes the other's write, and `settleConsumedThread()` is idempotent if both observe each other at once.

#### Interaction with `needs:` dependencies

This RFC refines [RFC 0003](0003-board-mediation-and-delegation.md) in one deliberate respect: for `reviewer: 'coordinator'` threads, downstream Board tasks declaring `needs: [threadId]` unblock when the coordinating agent consumes the verdict via `board_inspect` (transitioning the task to `completed`), before any optional post-read `rejected` review.

Workflows whose downstream tasks must wait for an explicit `glade.review@1` (`accepted`) should delegate with `reviewer: 'human'`.

### Follow-up continuations on read-settled threads (`continueInLinkedTask`)

In `@vercel/board@0.86.1`, `finished(task)` includes `completed`, `failed`, and `canceled`. Calling `board.tasks.reopen(id)` succeeds only on `failed` tasks; calling `reopen`, `assign`, or `unblock` on a `completed` task throws `409 Conflict ("task_finished")`. `board.reply(threadId, ...)` remains valid on completed threads because thread messages are append-only.

`coordinator.review()` (`packages/glade-board/src/coordinator.ts`) therefore branches on task state when `decision === 'needs_followup'`.

#### Blocked threads (in-place continuation)

When `view.taskState?.state === 'blocked'` (human-gated threads, observer reads, or failed/interrupted verdicts), `coordinator.review()` uses the single-thread `continueOnThread()` flow with three hardening guarantees:

- `continueOnThread()` stamps `successorAssignmentId: validNext.assignmentId` on its `glade.review@1` (`needs_followup`) block. If a concurrent read-settle completes the task mid-flight and a retry falls through to the linked path, the persisted review already binds `nextId` instead of rejecting the retry as a fork.
- To avoid `@vercel/board` `409 duplicate_id` collisions if an in-place reply key is ever reused as a root task key, `continueOnThread()` checks `view.assignments` for `validNext.assignmentId` before replying and uses `${validNext.assignmentId}:inplace` as the reply `idempotencyKey`, while `createAssignment()` retains `valid.assignmentId`.
- `continueOnThread()` unsets any `glade.decision` hint label on `threadId` so Round 2 does not inherit a stale Round 1 decision label.

#### Completed threads without prior review (linked follow-up task)

Linked follow-up tasks apply strictly to **`completed` threads with no prior `glade.review@1` for the target verdict**, covering both read-settled threads and `reviewPolicy: 'auto_complete'` threads. If a verdict was already judged `accepted` or `rejected`, `glade.review@1`'s per-verdict idempotency key and conflicting-review guard refuse `needs_followup`; starting new work after a terminal review uses a fresh `board_delegate`.

If `coordinator.review(needs_followup)` encounters `state === 'ready'` with an existing `glade.receipt@1` (a stuck partial settlement), it converges settlement first and then runs the linked path. If the task is `claimed` or active `ready` work is in flight, it refuses with an explicit state error.

`GladeReviewV1` (`packages/protocol/src/collaboration.ts`) includes an optional `successorAssignmentId?: string` field. Because `validateSpec` ignores unknown properties and `toJsonSchema` omits `additionalProperties: false`, this addition is backward-compatible with existing Board registrations and older readers.

Before calling `continueInLinkedTask(board, threadId, review, nextAssignment, opts)` (`packages/protocol/src/collaboration.ts`), `coordinator.review()` derives a deterministic `nextId` (`input.nextAssignmentId?.trim() || assign-followup-${sha256(verdictMessageId + ':' + nextPromptHash).slice(0, 16)}`), attaches `successorAssignmentId: nextId` to the review, and builds `nextAssignment` with:

- `assignmentId: nextId`
- inherited or updated provenance: caller-supplied `originLabel` / `originSessionId` override Round 1; otherwise Round 2 inherits `origin.label`, and inherits `origin.sessionId` only when the effective host matches Round 1's `origin.host` (preventing mismatched cross-host `SessionRef` links). `origin.kind` and `reviewer` change only for human callers.
- updated `project.inputCheckpoint` when `workspaceMode === 'worktree'` and `verdict.data.checkpoint` exists
- pinned `target.constraints.machine`
- `predecessor: { threadId, contributionId: verdict.data.contributionId, conversationRef: reviewedDelivery?.conversationRef }`

`continueInLinkedTask()` then executes four steps:

1. **Pre-check and post `glade.review@1` on Round 1.** Refuse immediately if `view.reviews` already has a conflicting decision or a different `successorAssignmentId` for `verdictMessageId`. Otherwise post `glade.review@1` (`decision: 'needs_followup'`) with `idempotencyKey: ${verdict.data.assignmentId}:${verdictMessageId}:review`, catching `409 duplicate_id` on a body mismatch.
2. **Verify persisted binding.** Re-read `threadId` and verify the persisted review has `decision === 'needs_followup'` and `successorAssignmentId === validNext.assignmentId`. Reject any forked `followUpSummary` so two parallel tasks cannot target the same runner directory or AHP session, while letting retries of the same `nextId` converge.
3. **Create the linked task.** Resolve the target channel from `thread.root.channel` (falling back to `projectChannelName(reviewedAssignment.project.name)`) and call `createAssignment(board, channel, nextAssignment, createOpts)` with `idempotencyKey: nextAssignment.assignmentId` and `labels: { 'glade.machine': pinnedMachine }` when pinned.
4. **Cross-link Round 1 and preserve list projection.** Post a reply on `threadId` (`idempotencyKey: ${verdictMessageId}:${nextAssignment.assignmentId}:continued`) naming `nextThreadId`, and stamp `glade.decision=needs_followup` on `threadId` so `listBoardThreads()` retains `latestDecision: 'needs_followup'` after the cross-link reply becomes `entry.last`.

`ReviewResult` includes `nextThreadId` on its `'continued'` variant (equal to `threadId` for in-place continuations, or the newly created task's root message ID for linked continuations):

```ts
export type ReviewResult =
  | {
      readonly status: 'continued'
      readonly reviewMessageId: string
      readonly nextThreadId: string
      readonly nextAssignmentId: string
      readonly assignmentMessageId: string
    }
  | {
      readonly status: 'accepted' | 'rejected'
      readonly reviewMessageId: string
    }
```

Once upstream `vercel/board#928` allows reopening `completed` tasks, `coordinator.review()` can prefer in-place `reopen` + `continueOnThread()` and retain `continueInLinkedTask()` as a fallback without changing `board_review`'s MCP contract or `nextThreadId`.

#### Cross-thread predecessor verification and checkpoint chains

Because linked follow-up tasks live on a different `threadId` than Round 1, resumable worker backends and checkpoint fetching verify and traverse `predecessor.threadId` fail-closed.

`DelegationExecutor['executeTurn']` (`packages/glade-board/src/worker.ts`) accepts an optional `readThread` callback mirroring `downloadAttachment`:

```ts
readonly readThread?:
  | ((threadId: string) => Promise<CollaborationThreadView>)
  | undefined
```

`runWorkerTask()` binds `readThread` to `async (id) => readCollaborationThread(await workerHandle.readThread(id))`.

Both `resolveCodexPredecessor()` (`packages/glade-board/src/codex-predecessor.ts`) and `ahp-runner.ts` (`packages/glade-board/src/ahp-runner.ts`) run a uniform cross-thread verification sequence whenever `assignment.predecessor.threadId !== threadId`:

1. Require `request.readThread`, fetch `predecessorThread = await request.readThread(previous.threadId)`, and verify `predecessorThread.threadId === previous.threadId`.
2. Verify that `predecessorThread` contains a unique matching assignment, answered delivery (`conversationRef === previous.conversationRef`), and verdict (`contributionId === previous.contributionId`) with identical `project.name`, `project.workspaceMode`, `project.workspace`, `target.profile`, and pinned `machine`.
3. Require a `glade.review@1` block on `predecessorThread` with `decision === 'needs_followup'`, `verdictMessageId === verdict.messageId`, and `successorAssignmentId === assignment.assignmentId` (for both `completed_turn` and `failed` Round 1 verdicts). This prevents an unrelated actor from resuming another thread's Codex runner directory or AHP `threadKey`.
4. For Codex, continue running attestation equality and symlink-free runner-directory checks against `predecessorThread`.

`fetchThreadCheckpoint()` (`packages/glade-board/src/checkpoint-cli.ts`) walks `assignment.predecessor?.threadId` (bounded by a visited-thread `Set`) when populating `byCommit`, collecting `inputCheckpoint` and verdict checkpoints from ancestor threads before assembling the Git bundle chain.

Because `@vercel/board` stores attachments globally under `board/attachments/${id}`, `opts.handle.download(ancestor.attachmentId)` retrieves Round 1 bundles from any linked Round 2 thread.

### Post-read explicit `board_review` (`accepted` or `rejected`)

When a caller invokes `board_review(decision: 'accepted' | 'rejected')` on a read-settled `completed` thread, `recordReviewAndSettle()` (`packages/protocol/src/collaboration.ts`) validates the verdict and latest-round binding and rejects any conflicting review on the same verdict. It then writes `glade.review@1` under `${assignmentId}:${verdictMessageId}:review`, reads the refreshed `BoardThread`, and returns without mutating task state because `refreshedThread.task?.state` is already `'completed'`.

To surface review decisions in list queries without N+1 thread reads or an upstream `completed -> failed` transition in `@vercel/board`, `BoardHandle` provides an optional `label?(messageId, { set, unset })` method (backed by `board.label()` in `createVercelBoardHandle()`).

`recordReviewAndSettle()` stamps `glade.decision=accepted` or `glade.decision=rejected` best-effort on the root message, `continueInLinkedTask()` stamps `glade.decision=needs_followup`, and `continueOnThread()` unsets `glade.decision`. Consistent with RFC 0003's labels-as-hints rule, the `glade.review@1` block remains authoritative while the label lets `board.tasks.list(..., { latest: true })` distinguish `latestDecision: 'accepted'`, `'rejected'`, and `undefined` (consumed via receipt without explicit review). Starting corrective work after reading still uses `needs_followup`.

### Projector, thread listing, and CLI surfaces

`BoardThreadSummary` (`packages/glade-board/src/threads.ts`) exposes two optional fields:

- `predecessorThreadId?: string`, extracted from the root `glade.assignment@1` block's `predecessor.threadId` in `extractAssignmentMeta()`, keeping linked Round 2 threads connected to Round 1 in listings and operator UIs.
- `latestDecision?: 'accepted' | 'rejected' | 'needs_followup'`, projected from the root message's `glade.decision` hint label or from `entry.last` when the latest reply carries `glade.review@1`.

`delegationProjector` (`packages/glade-board/src/projector.ts`) tracks `glade.receipt@1` frames per round. When `deriveDisposition(round) === 'consumed'` (a valid receipt exists for the latest written `completed_turn` verdict with no superseding review or cancellation), the projector renders the round's status and `latestOutcome` as `{ label: 'consumed', tone: 'ok' }`.

When the root assignment carries `predecessor`, `delegationProjector` labels the opening section as a follow-up round and adds a `Predecessor` header fact referencing `predecessor.threadId`.

In `packages/glade-board/src/cli.ts`, `packages/glade-board/src/provenance.ts`, and `packages/glade-board/src/setup.ts`:

- `glade-board review` prints `nextThreadId` alongside `reviewMessageId` in non-JSON output whenever `res.status === 'continued'` and `res.nextThreadId !== threadId`.
- `glade-board inspect <threadId> [--role owner|observer]` prints `Receipts` alongside `Assignments`, `Deliveries`, `Verdicts`, and `Reviews`, marks receipted completed threads as `(consumed)`, and defaults to `--role observer` (read-only). Passing `--role owner` enables `{ settle: true, convergeExistingReceipt: true, consumer }` resolved through `resolveInspectConsumer()` (accepting optional `--origin-host` and `--origin-session` flags).
- `glade-board delegate` resolves caller provenance (`origin.kind`) from evidence first via `resolveDelegationProvenance()` in `packages/glade-board/src/provenance.ts`, then derives `reviewer` (`human` for humans, `coordinator` for agents unless overridden via `--reviewer`):
  1. `GLADE_ORIGIN_KIND=agent|human` (workers inject `GLADE_ORIGIN_KIND=agent` in their sanitized execution environment).
  2. `--origin-kind` (`human` is refused when agent session or harness evidence is present).
  3. `--origin-session` or `GLADE_ORIGIN_SESSION_ID` -> `agent`.
  4. Known coding-agent harness environment variable (`ANTIGRAVITY_AGENT` / `ANTIGRAVITY_CONVERSATION_ID`, `CLAUDECODE` / `CLAUDE_CODE_ENTRYPOINT`, `CODEX_THREAD_ID`, `GITHUB_COPILOT_CLI` / `COPILOT_CLI`) -> `agent` (inferring canonical host ID and session ID where available).
  5. Both `stdin` and `stderr` are TTYs (`stdout` is ignored so piped commands like `--json | jq` stay `human`) -> `human`.
  6. Otherwise (unrecognized non-TTY caller) -> fail closed with exit code 2 and print the exact flags required (`--origin-kind human --reviewer human` or `--origin-kind agent --origin-label "..."`).
- Unknown flags passed to `glade-board delegate` fail closed instead of falling back to default review semantics. Agent CLI callers must supply `--origin-label` (single-line, max 140 chars), matching MCP `board_delegate`, with identical host and session precedence (`GLADE_ORIGIN_HOST` beats `--origin-host`, normalizing `"claude"` to `"claude-code"`; `--origin-session` beats `GLADE_ORIGIN_SESSION_ID`).

### MCP tool surface (`packages/glade-board/src/mcp.ts`)

#### `board_inspect`

`board_inspect` requires a factual `role` parameter (`'owner' | 'observer'`) alongside `threadId`, plus optional `sessionId` (with verdict-sizing options such as `full` and `maxVerdictChars` documented in [Board Mediation canon](../canon/board-mediation.md)):

```ts
{
  required: ['threadId', 'role'],
  properties: {
    threadId: { type: 'string' },
    role: {
      type: 'string',
      enum: ['owner', 'observer'],
    },
    sessionId: {
      type: 'string',
    },
  },
}
```

In `handleBoardMcpToolCall`, `board_inspect` refuses missing or invalid `role` values (`{ status: 'refused', code: 'invalid_role', ... }`). It resolves `consumer` via `resolveInspectConsumer({ env, sessionId: args.sessionId })` (`GLADE_ORIGIN_HOST` -> `detectHarnessFromEnv(env).host`, and `args.sessionId` -> `GLADE_ORIGIN_SESSION_ID` -> `detectHarnessFromEnv(env).sessionId`), then calls `coordinator.inspect()` with `{ settle: role === 'owner', convergeExistingReceipt: true, consumer }`.

#### `board_delegate`

MCP `board_delegate` enforces non-orphan provenance at the tool boundary through `resolveDelegationProvenance({ surface: 'mcp', ... })` in `packages/glade-board/src/provenance.ts`:

- `inputSchema.required` includes `'originLabel'` (`maxLength: 140`). Internal whitespace and newlines collapse to single spaces; if missing or blank after normalization, `board_delegate` returns `{ status: 'refused', code: 'missing_origin_label', ... }`. There is no `GLADE_ORIGIN_LABEL` fallback, which would replace per-delegation intent with a static string.
- MCP `board_delegate` accepts no raw `args.origin` object and always stamps `origin.kind = 'agent'`, preventing model callers from spoofing `origin: { kind: 'human' }`. It also validates `reviewer` against `'human' | 'coordinator'`.
- `origin.host` resolves from `GLADE_ORIGIN_HOST`, then `args.originHost`, then `detectHarnessFromEnv(env).host` (normalized to `SessionRef.host` from [RFC 0006](0006-session-providers-and-remoting.md): `'antigravity'`, `'claude-code'`, `'codex'`, `'copilot'`, aliasing `'claude'` to `'claude-code'`).
- `origin.sessionId` resolves from `args.originSessionId`, then `GLADE_ORIGIN_SESSION_ID`, then `detectHarnessFromEnv(env).sessionId`, matching `SessionRef.nativeId`.

The underlying `glade.assignment@1` wire schema (`packages/protocol/src/collaboration.ts`) keeps `origin` and `origin.label` optional so existing Board registrations remain valid and human CLI or programmatic callers are unaffected.

#### `board_review`

`board_review` accepts optional `originLabel` and `originSessionId` inputs so a coordinator continuing a thread from a resumed or handed-off session can update provenance on a linked Round 2 successor. When omitted, Round 2 inherits Round 1's `origin.label`, and inherits Round 1's `origin.sessionId` only when the effective host matches Round 1's `origin.host`.

The tool description explains that `board_review` serves `reviewer: 'human'` reviews, failure triage, post-read audit rejections, and Round 2 `needs_followup` continuations (which return `nextThreadId` when Round 1 was already completed). It omits the obsolete mandate to call `board_review(decision: 'accepted')` after every coordinator read.

### Per-host MCP configuration (`GLADE_ORIGIN_HOST`)

Each host's static MCP server entry stamps `GLADE_ORIGIN_HOST` so every `board_delegate` call from that host records `origin.host`:

```json
{
  "mcpServers": {
    "glade-board": {
      "command": "glade-board",
      "args": ["mcp"],
      "env": {
        "GLADE_ORIGIN_HOST": "antigravity"
      }
    }
  }
}
```

TOML-configured hosts such as Codex stamp `GLADE_ORIGIN_HOST = "codex"` in `[mcp_servers.glade-board.env]`, and Claude Code stamps `"GLADE_ORIGIN_HOST": "claude-code"` (`"claude"` is accepted as a legacy alias and normalized to `"claude-code"`).

Static shared-server configs must never set `GLADE_ORIGIN_SESSION_ID`, because one stdio MCP server process can serve multiple sessions over its lifetime. `GLADE_ORIGIN_SESSION_ID` is safe only when a host spawns a dedicated MCP process per conversation.

## Drawbacks

Read-to-settle gives MCP `board_inspect` at-most-once consumption semantics: if a parent agent inspects parallel delegations and crashes mid-turn before acting on the replies, those tasks are already `completed` and will not re-surface in `awaiting_review`. In practice, the seconds-long window between inspecting and finishing a turn is orders of magnitude narrower than the hours-long false alarms caused by skipped cleanup calls, and the immutable verdicts stay readable on the Board thread.

Settling on `role: 'owner'` also means a same-host bystander that falsely passes `role: 'owner'` without a `sessionId` can clear an unread hold before the real parent returns (cross-host bystanders are blocked by `GLADE_ORIGIN_HOST`). No data is lost because the parent still reads the full verdict, but the unread-by-parent escalation signal is cleared early.

Adding `glade.receipt@1` to `COLLABORATION_BOARD_SCHEMAS` requires `ensureCollaborationSchemas()` to run once on existing Boards before the first receipt write (falling back to returning the view plus a `settlement_error` diagnostic if registration has not yet run). Older `readCollaborationThread()` clients emit a benign `invalid_block` (`unknown_frame`) diagnostic until upgraded, and unupgraded workers skip the post-hold receipt check during a mixed-version rollout.

Until upstream `vercel/board#928` allows reopening `completed` tasks, a Round 2 follow-up on a read-settled thread creates a linked successor task on a new thread instead of staying on one Board thread. That differs from human-gated multi-round threads and requires cross-thread predecessor verification in Codex and AHP workers plus ancestor-thread walking in `fetchThreadCheckpoint()`.

Finally, requiring `originLabel` on MCP `board_delegate` adds a mandatory parameter to the primary delegation tool and rejects calls from older skills or prompt templates until they are updated.

## Rationale and Alternatives

### Task-only completion without `glade.receipt@1`

Settling solely via Board task completion (`assign -> unblock -> claim -> complete('Consumed via board_inspect')`) would require no schema registration and produce no `unknown_frame` diagnostics on older readers. Three concrete failure modes weigh in favor of `glade.receipt@1`:

- **Violates block-first authority.** Task-only settlement breaks RFC 0003's core invariant that author-immutable message blocks carry authority while task state acts as projection and routing, leaving `delegationProjector` unable to distinguish read-settlement from `reviewPolicy: 'auto_complete'` or manual completion without parsing prose.
- **Strands partial-settlement crashes.** A crash after `assign` and `unblock` but before `claim` and `complete` leaves the task in `ready` assigned to `+coordinator` with no block recording that consumption happened.
- **Races the verdict-to-hold window.** A polling parent calling `board_inspect` after `postVerdictAndHold()` posts `glade.verdict@1` and before `held.block()` runs sees `state: 'claimed'` and skips settlement, letting the hold land moments later and recreate the false orphan.

Writing `glade.receipt@1` first makes both crash and timing windows converge to `completed`.

### Worker auto-completion (`reviewPolicy: 'auto_complete'`)

`postVerdictAndHold()` (`packages/protocol/src/collaboration.ts`) already supports `reviewPolicy: 'auto_complete'`, completing a task as soon as the worker posts a `completed_turn` verdict. Using `auto_complete` for `reviewer: 'coordinator'` assignments would keep `board_inspect` read-only, avoid `glade.receipt@1`, and drop the settlement dance during inspect.

Parent failure rules this out. Delegated colleague turns often run for several minutes while the parent works elsewhere. If the parent crashes, loses context, or is closed before reading the reply, worker auto-complete marks the task `completed` anyway and hides the orphaned result from every open queue. Holding in `awaiting_review` until the parent reads preserves the failure signal operators need while removing manual cleanup on the happy path.

### Pure `board_inspect` plus a separate `board_collect` or `board_ack` tool

Keeping `board_inspect` read-only and adding a dedicated `board_collect` (read-and-settle) or `board_ack` (settle) tool preserves GET purity on `board_inspect` and eliminates accidental bystander settlement.

In practice, splitting read and settle loses to the same turn-completion gravity that broke `board_review(decision: 'accepted')`. With `board_ack`, agents call `board_inspect`, absorb the prose, and move on without calling `board_ack`. With `board_collect` alongside `board_inspect` (or an action parameter like `mode: 'consume' | 'peek'`), models reach for the passive read verb while polling a running thread and read the finished verdict without settling.

Asking the factual question `role: 'owner' | 'observer'` aligns settlement with the single call the parent already makes while keeping bystander reads explicit.

### Prompting agents harder to call `board_review(decision: 'accepted')`

Stronger tool and skill prose requires no code or schema changes and keeps an explicit `glade.review@1` block on every completed thread. Daily use already disproved this approach: `mcp.ts` previously told coordinator agents they `MUST` call `board_review`, and real sessions still accumulated eight-hour-old dangling `awaiting_review` threads. Relying on an LLM to emit an extra post-answer housekeeping call fights the runtime's turn-completion mechanics.

### Holding read-settled threads in a non-terminal `blocked` kind (`consumed`)

Re-blocking read-settled threads under a distinct kind such as `consumed` would keep them non-terminal under `@vercel/board@0.86.1`, letting Round 2 follow-ups stay on one thread via `unblock` without waiting for `vercel/board#928` or adding cross-thread verification.

However, `@vercel/board` treats every `blocked` task as `state: 'open'` in `board.tasks.list({ state: 'open' })` and withholds downstream `needs:` dependencies until `completed`. Leaving consumed delegations permanently open breaks Board's native queue and dependency semantics.

## Prior Art

[RFC 0003](0003-board-mediation-and-delegation.md) separated worker completion (`glade.verdict@1` plus `awaiting_review` hold) from coordinator settlement (`assign -> unblock -> claim -> complete`), anchored authority in author-immutable blocks instead of mutable labels or task state, and documented linked follow-up tasks as the fallback for continuing completed tasks until `vercel/board#928` lands. This RFC refines that lifecycle with `glade.receipt@1` for agent consumption while keeping RFC 0003's explicit review gates intact for human reviews and failures.

[RFC 0006](0006-session-providers-and-remoting.md) defined the portable `SessionRef` identity model (`machineId`, `host`, `nativeId`) for interactive harness sessions and anticipated nesting delegated Board threads under their parent interactive session via `origin.sessionId`. The provenance rules here supply the `host` and `nativeId` producer values that make that nesting work.

Read-to-settle consumption mirrors AMQP `autoAck=true` and at-most-once message receive semantics (distinct from visibility-timeout brokers like SQS, which redeliver if a consumer crashes after receiving). Delivery to the broker remains separate from consumer receive, so unread replies survive parent crashes before inspection while ordinary reads settle immediately without a second acknowledgment round-trip.

## Unresolved Questions

None.

## Future Possibilities

Once upstream `vercel/board#928` allows `tasks.reopen()` on `completed` tasks, `coordinator.review()` can collapse linked follow-up tasks back into single-thread `continueOnThread()` continuations without changing any MCP tool signature or breaking `nextThreadId`.

As MCP hosts add native per-session environment injection or standardized request metadata for conversation IDs, `board_delegate` can populate `originSessionId` automatically (mirroring `GLADE_ORIGIN_HOST`) and `board_inspect` can enforce owner-only settlement without relying on model-supplied session IDs.

Operator UIs can also explore giving post-read rejections (`completed` threads annotated with `glade.decision=rejected`) a distinct history badge or follow-up affordance alongside ordinary `completed` delegations.

Finally, `glade-board setup` can grow an optional host-config pass that writes `GLADE_ORIGIN_HOST` into detected Antigravity, Codex, and Claude Code MCP configurations during onboarding.
