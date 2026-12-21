---
stage: available
---

# RFC 0007: Read-to-Settle Consumption and Delegation Provenance

## Summary

Make MCP `board_inspect` self-settling for agent-owned (`reviewer: 'coordinator'`) delegation threads once a `completed_turn` verdict arrives, recording an immutable `glade.receipt@1` (`noSync: true`) consumption frame and completing the Board task. At the same time, eliminate anonymous agent delegations by stamping `GLADE_ORIGIN_HOST` in per-host MCP configurations and enforcing `originLabel` (alongside optional `originSessionId`) at the MCP `board_delegate` boundary. Workers continue holding finished turns in `awaiting_review`, so an unresolved hold on a coordinator thread now reliably signals that the parent agent never came back to read the reply rather than that the parent forgot a cleanup call.

Today, a lead agent delegates without parent context, reads the reply, and has to remember a second RPC just to close the loop:

```ts
// Before: anonymous delegation, dangling awaiting_review if board_review is skipped
const { threadId } = await board_delegate({
  project: 'wycats/daily',
  colleague: 'work-astra',
  summary: 'Review layout hierarchy in the design doc.',
})
const view = await board_inspect({ threadId })
// Parent uses the reply and responds to the user.
// Without a separate board_review(decision: 'accepted'), the task stays blocked forever.
```

After this RFC, delegations carry parent context from creation and settle automatically when the coordinator reads a completed verdict, while observers can read without settling and Round 2 follow-ups still work cleanly:

```ts
// After: explicit provenance, factual owner/observer role, read-to-settle consumption
const { threadId } = await board_delegate({
  project: 'wycats/daily',
  colleague: 'work-astra',
  summary: 'Review layout hierarchy in the design doc.',
  originLabel: 'Drafting wycats/daily design doc',
  originSessionId: '022fe743-69f9-4cd7-b780-dcdd39971c4e',
})

// Parent polls/reads as owner -> harmless while running; settles on first completed_turn read
const view = await board_inspect({ threadId, role: 'owner' })

// Bystander observers or sibling agents inspect read-only
const snapshot = await board_inspect({ threadId, role: 'observer' })
```

## Motivation

During ordinary use of Workbench on `wycats/daily`, an eight-hour-old read-only review delegated to `work-astra` appeared in the operator's top-level **Needs attention** band looking identical to a human-commissioned review (`◆ Review work-astra`). To catch dead parent agents, Workbench promotes unlinked `reviewer: 'coordinator'` threads that stay blocked in `awaiting_review` past two hours into **Needs attention**. Because the delegation arrived with no link to the parent chat and no hint of what the parent had been doing, the operator had no way to tell whether the parent agent had already incorporated the reply hours earlier or had died before seeing it.

Two independent gaps in the current delegation loop compounded to produce that false alarm.

The first gap is turn-completion gravity against cleanup RPCs. Under [RFC 0003](0003-board-mediation-and-delegation.md), `createBoardCoordinator()` in `packages/glade-board/src/coordinator.ts` stamps every assignment with `reviewPolicy: 'independent_review'`, so `postVerdictAndHold()` places the Board task into `blocked` (`kind: 'awaiting_review'`) when the colleague finishes. That hold does essential work for human-commissioned reviews and failure triage, where someone must explicitly accept, reject, or continue the turn. For agent-to-agent (`reviewer: 'coordinator'`) delegations, however, the parent agent calls `board_inspect`, absorbs the colleague's prose into context, incorporates the feedback into its own work, and answers the user. Once the parent has the answer it needed, spending an extra tool call on `board_review(decision: 'accepted')` fights the model's natural turn-completion boundary. Even though `packages/glade-board/src/mcp.ts` already carries an all-caps `MUST` instruction on `board_review`, agents routinely skip the cleanup RPC and leave finished sub-delegations dangling in `awaiting_review` indefinitely.

The second gap is that agent delegations are born anonymous. Both `glade.assignment@1` (`packages/protocol/src/collaboration.ts`) and `board_delegate` (`packages/glade-board/src/mcp.ts`) already support structured `origin` metadata (`kind`, `host`, `sessionId`, `label`), and `listBoardThreads()` (`packages/glade-board/src/threads.ts`) already projects `origin` and `reviewer` onto every thread summary. In practice, though, `mcp.ts` marks `originHost`, `originSessionId`, and `originLabel` as optional and falls back to `GLADE_ORIGIN_*` environment variables that MCP hosts do not inject. Almost every agent delegation therefore hits the Board carrying only `origin: { kind: 'agent' }`. When a thread genuinely needs attention, Workbench has no parent session to nest it under and no summary of why it exists.

Fixing only one of these gaps leaves the experience broken. Eliminating dangling threads without provenance still leaves genuine crashes looking like cryptic orphans; adding provenance without read-to-settle still floods the parent's workstream with already-consumed reviews. Addressing both together turns `awaiting_review` back into a trustworthy signal and gives every delegation legible lineage from the moment it is created.

## Guide-Level Explanation

### Consumption versus judgment

The core mistake in treating every `awaiting_review` hold identically is conflating three distinct events: worker delivery, consumption, and judgment. Worker delivery happens when the colleague finishes its turn and posts `glade.verdict@1`. Consumption happens when the coordinating agent actually reads that reply into its own context via `board_inspect`. Judgment happens when a human or coordinator records an explicit `glade.review@1` decision (`accepted`, `rejected`, or `needs_followup`).

Workers should continue holding finished turns in `awaiting_review` rather than auto-completing on delivery. Keeping that hold means `awaiting_review` on a `reviewer: 'coordinator'` thread carries one sharp, actionable meaning: the colleague finished, and the parent agent has not yet come back to read the reply.

Once the parent agent calls `board_inspect({ threadId, role: 'owner' })` on a `reviewer: 'coordinator'` thread whose latest verdict is a written `completed_turn`, reading *is* consumption. `board_inspect` records a `noSync` `glade.receipt@1` frame on the thread and converges the Board task to `completed` as part of returning the thread view. Asking for the caller's factual relationship (`role: 'owner' | 'observer'`) rather than an action verb (`consume` vs `peek`) avoids both accidental bystander settlement on shared MCP servers and the polling trap where an owner polling a running thread reaches for `peek` and accidentally skips settlement once the verdict arrives. The parent no longer has to remember a second housekeeping RPC just to clear its own inbox.

Explicit judgment stays gated everywhere it genuinely matters. Human-commissioned delegations (`reviewer: 'human'`), legacy threads where `reviewer` was omitted, and any abnormal outcome (`interrupted`, `failed`, `constraint_mismatch`, a verdict with no written reply, or a `needs_reconciliation` or `missing_workspace` hold) are never settled by `board_inspect`. Those cases still require an explicit `board_review` decision or operator action. Coordinator-owned worktree delegations (`workspaceMode: 'worktree'`) *do* settle on `board_inspect({ role: 'owner' })` once a `completed_turn` verdict arrives—their thin Git bundle checkpoint remains durable and fetchable/publishable on the `completed` thread—while human-reviewed patches use `reviewer: 'human'` (or the CLI default) so they remain held until explicit review.

```mermaid
flowchart LR
    V["Worker posts glade.verdict@1"] --> H["blocked (awaiting_review)"]
    H -->|"reviewer: coordinator + completed_turn + board_inspect"| R["glade.receipt@1 -> completed"]
    R -->|"board_review (needs_followup)"| L["Linked Round 2 task (predecessor)"]
    H -->|"reviewer: human or abnormal outcome"| G["Remains held for explicit board_review"]
    G -->|"board_review (needs_followup)"| I["In-place Round 2 on same thread"]
```

### Non-orphan delegation provenance

Knowing *whether* a reply was read is only half the story; when a reply goes unread, the operator needs to know *who* asked for it and *why*.

Provenance splits cleanly between static host identity and per-delegation intent. Host identity (`antigravity`, `codex`, `claude`) does not change from turn to turn, so it belongs in the per-host MCP server configuration via `GLADE_ORIGIN_HOST`, which takes precedence over model-supplied values rather than trusting the model to repeat which editor it is running inside. Intent does change with every task, so MCP `board_delegate` requires `originLabel`: a concise phrase naming what the parent session is working on or why it is delegating. Whenever the calling harness exposes a conversation or thread identifier in context (such as Antigravity's Conversation ID or Codex's thread ID), the caller also passes `originSessionId`.

With those fields populated, operator UIs like Workbench can nest agent delegations under their parent interactive session (matching the `SessionRef` model in [RFC 0006](0006-session-providers-and-remoting.md)). When cross-harness session linking is unavailable, the UI still has `origin.host` and `origin.label` to render honest context instead of a bare colleague name.

### Walking through a delegation

To see how consumption, judgment, and provenance interact across normal and failure paths, consider an Antigravity lead session drafting a design doc in `wycats/daily`. Antigravity's MCP configuration sets `GLADE_ORIGIN_HOST=antigravity`. The lead delegates a read-only visual review to `work-astra`:

```ts
const { threadId } = await board_delegate({
  project: 'wycats/daily',
  colleague: 'work-astra',
  summary: 'Review the visual hierarchy and section density in docs/design.md.',
  artifactRefs: ['docs/design.md'],
  originLabel: 'Drafting wycats/daily design doc',
  originSessionId: '022fe743-69f9-4cd7-b780-dcdd39971c4e',
})
```

The Board records `origin: { kind: 'agent', host: 'antigravity', sessionId: '022fe743-...', label: 'Drafting wycats/daily design doc' }` and `reviewer: 'coordinator'` on the root `glade.assignment@1` block. `work-astra` claims the task, runs its review, posts `glade.verdict@1` with `outcome: 'completed_turn'` and `hasWrittenReply: true`, and places the task in `blocked` (`kind: 'awaiting_review'`).

#### Path 1: Ordinary consumption (happy path)

A few minutes later, the Antigravity lead checks on `work-astra` with `board_inspect({ threadId, role: 'owner' })`. While `work-astra` is still running (`claimed`), `role: 'owner'` is a harmless read; on the first call after `work-astra` posts a written `completed_turn` verdict (with matching `origin.host` and `origin.sessionId`), `board_inspect` records `glade.receipt@1`, settles the Board task to `completed`, and returns the full `InspectedThreadView` (with `settledOnRead: true`). The lead incorporates `work-astra`'s notes directly into `docs/design.md` and answers the user. No cleanup RPC is needed, `board_list_threads({ state: 'open' })` no longer lists the thread, and Workbench never surfaces a stale **Needs attention** card.

#### Path 2: Immediate Round 2 follow-up

Suppose instead that after reading `work-astra`'s reply, the lead disagrees with one recommendation and wants a Round 2 exchange. Even though `board_inspect` already settled the Round 1 task to `completed`, the lead calls `board_review` just as it would on an open thread:

```ts
const followUp = await board_review({
  threadId,
  verdictMessageId,
  decision: 'needs_followup',
  notes: 'Keep the two-column layout; focus Round 2 on the header density.',
  followUpSummary: 'Re-evaluate header density assuming the two-column layout stays.',
})
```

Because Round 1 is already completed, `board_review` records the `needs_followup` decision on Round 1, starts a linked Round 2 task carrying Round 1's `predecessor` reference, pinned machine, and any worktree checkpoint, and returns `followUp.nextThreadId` alongside `nextAssignmentId`. The lead monitors `followUp.nextThreadId` for Round 2, and `work-astra` resumes its exact Round 1 conversation with full continuity.

#### Path 3: Parent crash or interruption (failure mode)

Now suppose the Antigravity lead crashes, hits a context limit, or is closed by the user while `work-astra` is still running. When `work-astra` finishes ten minutes later, it posts `glade.verdict@1` and holds the task in `awaiting_review`. Because nobody called `board_inspect`, no `glade.receipt@1` is written and the task stays blocked.

When the operator opens Workbench after the thread goes unread past the escalation threshold, the thread surfaces with its full provenance: nested under the `wycats/daily` Antigravity session (escalating that parent workstream into **Needs attention**) or labeled `antigravity · Drafting wycats/daily design doc` when no session match exists. The operator immediately knows why `work-astra` was invoked and that the parent session never consumed the result, making it obvious whether to read the review directly or cancel the leftover work.

#### Path 4: Bystander reads and human-gated reviews (boundary cases)

Three boundaries protect against accidental settlement. First, operator UIs and CLI inspection do not call MCP `board_inspect`: Workbench reads threads via `handle.readThread()`, and the terminal CLI `glade-board inspect <threadId>` invokes `coordinator.inspect(threadId)` with settlement disabled (`settle: false`), so opening a thread in Workbench or a shell never steals a parent agent's read.

Second, MCP observers such as fleet-monitoring coordinator skills or sibling agents inspecting someone else's thread must declare `role: 'observer'` (`board_inspect({ threadId, role: 'observer' })`). Because `role` is required, an observer cannot settle a thread on autopilot by omitting a flag; and even if a cross-host or cross-session bystander mistakenly passes `role: 'owner'`, the `GLADE_ORIGIN_HOST` and `sessionId` mismatch guards keep the thread read-only and report `settlementSkipped: 'host_mismatch' | 'session_mismatch'` so an intentional cross-session handoff knows it stayed open and can close it explicitly via `board_review(decision: 'accepted')`. Even in the narrowest edge case where two sessions on the same host omit `sessionId` and one passes `role: 'owner'` on the other's thread, no data is ever lost: the immutable verdict stays on the thread and `board_inspect` still returns the full prose to the real parent when it comes back.

Third, human-commissioned reviews and non-clean outcomes stay strictly gated. If the lead delegated with `reviewer: 'human'` so the user could inspect `work-astra`'s findings directly in Workbench, or if `work-astra` terminated with `outcome: 'interrupted'`, `'failed'`, `'constraint_mismatch'`, `hasWrittenReply: false`, or a `needs_reconciliation` hold, calling `board_inspect({ threadId, role: 'owner' })` never writes a receipt or settles the task.

## Reference-Level Explanation

### Consumption frame (`glade.receipt@1`)

Add a sixth frame, `receipt`, to `gladeDelegationProtocol` in `packages/protocol/src/collaboration.ts` (`GLADE_RECEIPT_SCHEMA = 'glade.receipt@1'`, `noSync: true`) and include it in `COLLABORATION_BOARD_SCHEMAS`:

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

`CollaborationThreadView` gains `readonly receipts: readonly RecordedBlock<GladeReceiptV1>[]`, reduced by `gladeDelegationProtocol` alongside `assignments`, `deliveries`, `verdicts`, `reviews`, and `steers`. Recording a receipt posts a `noSync: true` reply with deterministic `idempotencyKey: ${assignmentId}:${verdictMessageId}:receipt`, keeping it completely separate from `glade.review@1`'s `${assignmentId}:${verdictMessageId}:review` key.

Recording consumption as an author-immutable block preserves RFC 0003's core invariant (blocks carry authority; Board task state is projection and routing) and closes two stuck-state races described below. Older `readCollaborationThread()` clients that only know the original five `glade.*@1` frames record an `unknown_frame` diagnostic mapped to `invalid_block` (`packages/protocol/src/protocol.ts` and `packages/protocol/src/collaboration.ts`). No worker or coordinator guard gates on `diagnostics`, so older readers degrade cleanly while `ensureCollaborationSchemas()` registers `glade.receipt@1` in a single idempotent pass on upgraded hosts.

### Read-to-settle eligibility and convergent settlement

Read-settlement is gated at the coordinator boundary (`BoardCoordinator.inspect` in `packages/glade-board/src/coordinator.ts`) and defaults to disabled so non-MCP callers remain pure reads:

```ts
export interface InspectThreadOptions {
  /**
   * When true, record glade.receipt@1 and settle an eligible
   * `reviewer: 'coordinator'` thread on read. Defaults to false.
   */
  readonly settle?: boolean | undefined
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

`coordinator.inspect(threadId, opts)` invokes read-settlement if and only if all six fail-closed conditions hold:

1. `opts?.settle === true` (supplied by MCP `board_inspect` when `args.role === 'owner'`, and never by `glade-board inspect` CLI or `handle.readThread()`). As a separate convergence rule (`convergeExistingReceipt: true`), if a valid `glade.receipt@1` for the latest verdict already exists on the thread while the task is still `blocked` (`awaiting_review`) or `ready`, *any* MCP `board_inspect` (regardless of `role` or mismatch) finishes task settlement because consumption has already been durably recorded.
2. No caller host or session mismatch: if both `latestAssignment.origin?.host` and `opts?.consumer?.host` are non-empty and differ (case-insensitive), or if both `latestAssignment.origin?.sessionId` and `opts?.consumer?.sessionId` are non-empty and differ, `coordinator.inspect()` treats the caller as a bystander, skips writing a new receipt or initiating settlement, and reports `settlementSkipped: 'host_mismatch' | 'session_mismatch'` on the returned view (still finishing convergence if a receipt already exists).
3. `view.taskState?.state` is `'blocked'` with `blockKind === 'awaiting_review'`, OR `'ready'` when the matching verdict reply is already present (recovering either from a partial-settlement crash after `assign`/`unblock` or from an expired worker lease after a durable verdict was posted), OR `'claimed'` when the matching verdict reply is already present on the thread (handling a read arriving during `postVerdictAndHold`'s write-then-block window).
4. The latest assignment on the thread (`latestAssignment = view.assignments.at(-1)?.data`) exists and explicitly specifies `latestAssignment.reviewer === 'coordinator'`. Using `reviewer === 'coordinator'` rather than introducing a new `reviewPolicy` enum value ensures older workers continue validating `glade.assignment@1` cleanly (`packages/glade-board/src/worker.ts`). Threads with `reviewer: 'human'` or `reviewer === undefined` (legacy pre-`reviewer` assignments) are never read-settled.
5. The latest `glade.verdict@1` matching `latestAssignment.assignmentId` exists and has both `outcome === 'completed_turn'` and `hasWrittenReply === true`.
6. No `glade.review@1` block of *any* decision (`accepted`, `rejected`, or `needs_followup`) already exists for that verdict, preventing settlement underneath a partially completed `needs_followup` continuation.

The resulting behavior across all combinations is summarized below:

| Caller path | `reviewer` | Task state / `blockKind` | Latest verdict (`outcome`, `hasWrittenReply`) | Action on read |
| --- | --- | --- | --- | --- |
| MCP `board_inspect` (`role: 'owner'`, no mismatch) | `'coordinator'` | `blocked` / `awaiting_review` | `'completed_turn'`, `true` | Write `glade.receipt@1`, settle to `completed` |
| MCP `board_inspect` (`role: 'owner'`, no mismatch) | `'coordinator'` | `ready` (verdict already posted) | `'completed_turn'`, `true` | Ensure `glade.receipt@1`, reassign if needed, settle to `completed` |
| MCP `board_inspect` (`role: 'owner'`, no mismatch) | `'coordinator'` | `claimed` (verdict already posted) | `'completed_turn'`, `true` | Write `glade.receipt@1`; post-hold check converges to `completed` |
| MCP `board_inspect` (`role: 'owner'`, host or session mismatch) | `'coordinator'` | Any (no existing receipt) | Any | Pure read + `settlementSkipped`; finishes pending settlement only if a receipt already exists |
| MCP `board_inspect` (`role: 'observer'`) | `'coordinator'` | Any (no existing receipt) | Any | Pure read; finishes pending settlement only if a receipt already exists |
| MCP `board_inspect` (any `role`) | `'human'` or omitted | Any | Any | Pure read; no receipt, no state change |
| MCP `board_inspect` (any `role`) | `'coordinator'` | `blocked` / `awaiting_review` | Non-`completed_turn` or `hasWrittenReply: false` | Pure read; no receipt, no state change |
| MCP `board_inspect` (any `role`) | `'coordinator'` | `blocked` / `needs_reconciliation` or `missing_workspace` | Any / none | Pure read; no receipt, no state change |
| CLI `glade-board inspect` / Workbench `readThread()` | Any | Any | Any | Pure read; no receipt, no state change |

#### Convergent settlement helper (`settleConsumedThread`)

Settlement lives in `settleConsumedThread(board, threadId, receipt, opts)` in `packages/protocol/src/collaboration.ts`:

1. Post `glade.receipt@1` (`noSync: true`, `idempotencyKey: ${assignmentId}:${verdictMessageId}:receipt`) before mutating task state. Immediately re-read the thread after writing the receipt: if the task is now `blocked` (`awaiting_review`) or `ready` assigned to the coordinator, continue to step 2; if it is still `claimed`, stop and return `{ settled: false }` because the worker's write-then-read post-hold check will see this receipt after placing the hold and finish convergence.
2. Derive `targetProfile = opts?.coordinatorProfile ?? board.profile` (matching `recordReviewAndSettle()` so in-process `board:client` handles with no bound profile assign `null` and do not fail profile resolution) and `claimHandle = targetProfile && targetProfile !== board.profile ? board.as(targetProfile) : board`.
3. If the task is in `blocked`, reassign via `board.tasks.assign(threadId, targetProfile ?? null)` and call `board.tasks.unblock(threadId)`. If the task is already in `ready` assigned to `targetProfile` (recovery after a crash between `unblock` and `claim`), skip straight to claiming; if it is in `ready` assigned to the worker profile (an expired lease after a durable verdict was already posted), reassign via `board.tasks.assign(threadId, targetProfile ?? null)` before claiming.
4. Claim the task under `claimHandle.tasks.claim(threadId)`. Immediately inside the fenced claim, re-read the thread via `board.readThread(threadId)` and verify that `latestAssignment.assignmentId`, the target verdict, and the absence of any `glade.review@1` for that verdict still hold. If a newer Round 2 assignment or a `glade.review@1` appeared mid-race, call `claim.held.release()` and return `{ settled: false }` instead of completing a superseded round.
5. Call `claim.held.complete('Consumed via board_inspect')` and return `{ settled: true }`.

To keep `packages/protocol` strictly backend-agnostic (with no import of `@vercel/board`'s error classes), `settleConsumedThread()` wraps steps 3–5 in a single catch: on any error, it re-reads the thread once. If the fresh read shows `task?.state === 'completed'`, it returns `{ settled: false, thread: freshThread }` so concurrent `board_inspect` callers never fail on a race; otherwise it rethrows.

Critically, **a settlement failure must never fail the read.** `supervisor.ts` registers `ensureCollaborationSchemas(raw)` best-effort unconditionally on startup (even when `sessions.share = 'off'`), and `coordinator.inspect()` wraps `settleConsumedThread()` with a one-shot lazy `ensureCollaborationSchemas(raw)` + retry if writing `glade.receipt@1` fails on an upgraded hosted Board. If settlement still fails after retry, `coordinator.inspect()` still returns the full `InspectedThreadView` with `settledOnRead: false` and appends a `settlement_error` diagnostic explaining why settlement did not complete. When settlement succeeds, `coordinator.inspect()` returns the refreshed `InspectedThreadView` reporting `taskState.state === 'completed'`, `progress.state === 'completed'`, the recorded `receipts` entry, and `settledOnRead: true`.

#### Worker-side post-hold receipt check (`postVerdictAndHold`, `sweepPersistedClaims`, and `runWorkerTask`)

To close the timing window between posting `glade.verdict@1` and placing the `awaiting_review` hold without a classic store-load interleaving bug, **both sides must write first and read second**. Checking for receipts *before* calling `held.block()` can still strand a thread if the worker reads no receipt, the inspector writes the receipt and sees `claimed`, and the worker then places the hold.

Instead, all three worker paths that place an `awaiting_review` hold—`postVerdictAndHold()` (`packages/protocol/src/collaboration.ts`), `sweepPersistedClaims()` (`packages/glade-board/src/worker.ts`), and `runWorkerTask()`'s `already_settled` hold-repair path (`packages/glade-board/src/worker.ts`)—follow the write-then-read handshake for eligible `reviewer: 'coordinator'` `completed_turn` verdicts with `hasWrittenReply === true`:

1. Place the `awaiting_review` hold as today (`held.block(..., { kind: 'awaiting_review' })` or `tasks.block(...)`).
2. Immediately re-read the thread and inspect `view.receipts` for a `glade.receipt@1` matching `(assignmentId, verdictMessageId)`.
3. If a matching receipt already exists, invoke `settleConsumedThread()` to converge the task to `completed`.

Because the inspector writes `glade.receipt@1` before reading task state and the worker writes `blocked(awaiting_review)` before reading `view.receipts`, at least one side is guaranteed to observe the other's write, and `settleConsumedThread()` is idempotent if both observe each other simultaneously.

#### Interaction with `needs:` dependencies

This RFC introduces one deliberate refinement to [RFC 0003](0003-board-mediation-and-delegation.md): for `reviewer: 'coordinator'` threads, downstream Board tasks declaring `needs: [threadId]` unblock when the coordinating agent consumes the verdict via `board_inspect` (transitioning the task to `completed`), before any optional post-read `rejected` review. Workflows whose downstream tasks must wait for an explicit `glade.review@1` (`accepted`) should continue delegating with `reviewer: 'human'`.

### Follow-up continuations on read-settled threads (`continueInLinkedTask`)

In `@vercel/board@0.86.1`, `finished(task)` includes `completed`, `failed`, and `canceled`. Calling `board.tasks.reopen(id)` succeeds only on `failed` tasks; calling `reopen`, `assign`, or `unblock` on a `completed` task throws `409 Conflict ("task_finished")`. `board.reply(threadId, ...)` remains valid on completed threads because thread messages are append-only.

`coordinator.review()` (`packages/glade-board/src/coordinator.ts`) therefore branches on the thread's task state when `decision === 'needs_followup'`:

#### Blocked threads (in-place continuation)

When `view.taskState?.state === 'blocked'` (human-gated threads, `role: 'observer'` reads, or failed/interrupted verdicts), `coordinator.review()` keeps the existing single-thread `continueOnThread()` flow with three hardening updates. First, `continueOnThread()` also stamps `successorAssignmentId: validNext.assignmentId` on its `glade.review@1` (`needs_followup`) block so that if a concurrent read-settle completes the task mid-flight and a retry transitions to the linked path, the existing review already binds `nextId` instead of rejecting the retry as a fork (if an in-place assignment reply had already landed before the conflict, Round 1 retains that benign phantom round sharing `nextId` while execution proceeds on the linked task). Second, to prevent `@vercel/board` `409 duplicate_id` collisions if an in-place reply key is ever reused as a root task key, `continueOnThread()` checks `view.assignments` for `validNext.assignmentId` before replying (protecting in-flight retries across upgrades) and uses `${validNext.assignmentId}:inplace` as the reply `idempotencyKey` while `createAssignment()` retains `valid.assignmentId`. Third, `continueOnThread()` unsets any `glade.decision` hint label on `threadId` so Round 2 never carries a stale Round 1 decision label.

#### Completed threads without prior review (linked follow-up task)

Linked follow-up tasks apply strictly to **`completed` threads with no prior `glade.review@1` for the target verdict** (covering both read-settled threads with a `glade.receipt@1` and `reviewPolicy: 'auto_complete'` threads, so the receipt is optional here). If a verdict was already explicitly judged `accepted` or `rejected`, `glade.review@1`'s per-verdict idempotency key and conflicting-review guard refuse `needs_followup` as before; starting new work after a terminal review uses a fresh `board_delegate`.

If `coordinator.review(needs_followup)` encounters a task in `ready` or `claimed`: when `state === 'ready'` and a `glade.receipt@1` already exists for the latest verdict (a stuck partial settlement), `coordinator.review()` finishes converging settlement first and then proceeds to the linked path; otherwise (`claimed` or active `ready` work in flight), it refuses cleanly with an explicit state error rather than continuing an unfinished round.

Add an optional `successorAssignmentId?: string` field to `GladeReviewV1` (`packages/protocol/src/collaboration.ts`). Because `validateSpec` ignores unknown properties and `toJsonSchema` omits `additionalProperties: false`, adding an optional field to `glade.review@1` is backward-compatible with existing Board registrations and older readers.

Implement `continueInLinkedTask(board, threadId, review, nextAssignment, opts)` in `packages/protocol/src/collaboration.ts` alongside `continueOnThread()` and `settleConsumedThread()`:

1. Compute a deterministic candidate `nextId` (`input.nextAssignmentId?.trim() || assign-followup-${sha256(verdictMessageId + ':' + nextPromptHash).slice(0, 16)}`) and include `successorAssignmentId: nextId` on the `GladeReviewV1` payload.
2. Pre-check `view.reviews` on `threadId` before writing: if a review for `verdictMessageId` already exists with a conflicting decision (`accepted`/`rejected`) or a different `successorAssignmentId`, refuse immediately before hitting the wire. Otherwise post `glade.review@1` (`decision: 'needs_followup'`) on `threadId` with `idempotencyKey: ${verdict.data.assignmentId}:${verdictMessageId}:review`—wrapping the write so that if `@vercel/board` returns a `409 duplicate_id` conflict (thrown when the same key is sent with a different body), the helper re-reads `threadId` and inspects the persisted review. Re-read `threadId` to confirm the persisted review: if it has a conflicting decision or a different `successorAssignmentId`, throw and refuse the forked `followUpSummary` rather than spawning a second parallel task against the same runner directory or AHP session. If it persisted `needs_followup` with the matching `successorAssignmentId`, continue to steps 3–5 so retries after a mid-flight failure converge cleanly without duplicating Round 2.
3. Resolve the target channel from `thread.root.channel` (falling back to `projectChannelName(reviewedAssignment.project.name)` if needed). Build the successor `GladeAssignmentV1` with `assignmentId: persistedSuccessorId`, inherited-or-updated provenance (using caller-supplied `originLabel` / `originSessionId` when provided, otherwise inheriting Round 1's `origin.label`—and inheriting Round 1's `origin.sessionId` *only* when the effective host matches Round 1's `origin.host` so cross-host follow-ups never forge a mismatched `SessionRef`; overriding `origin.kind` and `reviewer` only when the caller is human, such as Workbench UI clicking Follow Up), updated `project.inputCheckpoint` when `workspaceMode === 'worktree'` and `verdict.data.checkpoint` exists, pinned `target.constraints.machine`, and `predecessor: { threadId, contributionId: verdict.data.contributionId, conversationRef: reviewedDelivery?.conversationRef }`.
4. Create the linked follow-up task via `createAssignment(board, channel, nextAssignment, createOpts)` (whose `idempotencyKey` is `nextAssignment.assignmentId`, deduplicating retries cleanly and preserving `labels: { 'glade.machine': pinnedMachine }` when pinned).
5. Post a cross-link reply on `threadId` (`idempotencyKey: ${verdictMessageId}:${nextAssignment.assignmentId}:continued`) naming the successor `nextThreadId`, and stamp `glade.decision=needs_followup` on `threadId` so `listBoardThreads()` retains `latestDecision: 'needs_followup'` even though the plain-text cross-link reply becomes `entry.last`.

`ReviewResult` extends the `'continued'` variant with `nextThreadId` (equal to `threadId` for in-place continuations, or the newly created task's root message ID for linked continuations):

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

Once upstream `vercel/board#928` allows reopening `completed` tasks, `coordinator.review()` can prefer in-place `reopen` + `continueOnThread()` and retain `continueInLinkedTask()` only as a compatibility fallback, with no change to `board_review`'s MCP contract or `nextThreadId`.

#### Cross-thread predecessor verification and checkpoint chains

Because linked follow-up tasks live on a different `threadId` than Round 1, both resumable worker backends and checkpoint fetching must verify and traverse `predecessor.threadId` fail-closed.

First, extend `DelegationExecutor['executeTurn']` (`packages/glade-board/src/worker.ts`) with an optional thread reader callback mirroring `downloadAttachment`:

```ts
readonly readThread?:
  | ((threadId: string) => Promise<CollaborationThreadView>)
  | undefined
```

`runWorkerTask()` binds `readThread` to `async (id) => readCollaborationThread(await workerHandle.readThread(id))`.

Second, update both `resolveCodexPredecessor()` (`packages/glade-board/src/codex-predecessor.ts`) and `ahp-runner.ts` (`packages/glade-board/src/ahp-runner.ts`) to run a uniform cross-thread verification sequence whenever `assignment.predecessor.threadId !== threadId`:

1. Require `request.readThread` and fetch `predecessorThread = await request.readThread(previous.threadId)`, verifying `predecessorThread.threadId === previous.threadId`.
2. Verify that `predecessorThread` contains a unique matching assignment, answered delivery (`conversationRef === previous.conversationRef`), and verdict (`contributionId === previous.contributionId`) with identical `project.name`, `project.workspaceMode`, `project.workspace`, `target.profile`, and pinned `machine`.
3. Require a `glade.review@1` block on `predecessorThread` with `decision === 'needs_followup'`, `verdictMessageId === verdict.messageId`, and `successorAssignmentId === assignment.assignmentId` regardless of whether Round 1's verdict outcome was `completed_turn` or `failed`. Requiring an explicit `successorAssignmentId`-bound review on cross-thread continuations prevents any unrelated actor with channel post permission from resuming another thread's Codex runner directory or AHP `threadKey`.
4. For Codex, continue running the existing attestation equality and symlink-free runner-directory checks against `predecessorThread`.

Third, update `fetchThreadCheckpoint()` (`packages/glade-board/src/checkpoint-cli.ts`) to walk `assignment.predecessor?.threadId` (bounded with a visited-thread `Set`) when populating `byCommit`, collecting `inputCheckpoint` and verdict checkpoints from ancestor threads before building the Git bundle chain. Because `@vercel/board` stores attachments globally under `board/attachments/${id}`, `opts.handle.download(ancestor.attachmentId)` retrieves Round 1 bundles natively from any linked Round 2 thread.

### Post-read explicit `board_review` (`accepted` or `rejected`)

If a caller invokes `board_review(decision: 'accepted' | 'rejected')` on a thread that was already read-settled to `completed`, `recordReviewAndSettle()` (`packages/protocol/src/collaboration.ts`) validates the verdict and latest-round binding, rejects any conflicting review decision on the same verdict, writes the immutable `glade.review@1` block under `${assignmentId}:${verdictMessageId}:review`, captures the refreshed `BoardThread` from its post-write read (avoiding stale `task.state` races), and returns cleanly because `refreshedThread.task?.state` is already `'completed'`.

To keep review decisions visible in list queries without N+1 thread reads or waiting on an upstream `completed → failed` transition in `@vercel/board`, `BoardHandle` adds an optional `label?(messageId, { set, unset })` method (backed by `board.label()` in `createVercelBoardHandle()`). `recordReviewAndSettle()` stamps `glade.decision=accepted` or `glade.decision=rejected` best-effort on the root thread message (and `continueInLinkedTask()` stamps `glade.decision=needs_followup`, while `continueOnThread()` unsets `glade.decision`). Consistent with RFC 0003's labels-as-hints rule, the `glade.review@1` block remains authoritative while the label lets `board.tasks.list(..., { latest: true })` cleanly distinguish three `completed` list states: `latestDecision: 'accepted'`, `'rejected'`, or `undefined` (consumed via receipt without explicit review). Starting corrective work after reading still uses `needs_followup`.

### Projector, thread listing, and CLI surfaces

`BoardThreadSummary` (`packages/glade-board/src/threads.ts`) adds two optional fields:

- `predecessorThreadId?: string`, extracted from the root `glade.assignment@1` block's `predecessor.threadId` inside `extractAssignmentMeta()`, keeping linked Round 2 threads visibly connected to Round 1 in thread listings and operator UIs.
- `latestDecision?: 'accepted' | 'rejected' | 'needs_followup'`, projected from the root message's `glade.decision` hint label (when present) or from `entry.last` when the latest reply itself carries a `glade.review@1` block.

`delegationProjector` (`packages/glade-board/src/projector.ts`) tracks `glade.receipt@1` frames per assignment round. On the final non-empty section, if a `glade.receipt@1` exists for that round and the section's status is still `'awaiting review'` (meaning no explicit `glade.review@1` superseded it), the projector updates both `lastSection.status` and `latestOutcome` to `{ label: 'consumed', tone: 'ok' }`. When the root assignment carries `predecessor`, `delegationProjector` labels the opening section as a continuation round (for example, `'follow-up'`) and includes a `Predecessor` header fact referencing `predecessor.threadId`.

In `packages/glade-board/src/cli.ts` and `packages/glade-board/src/setup.ts`:

- `glade-board review` prints `nextThreadId` alongside `reviewMessageId` in non-JSON output whenever `res.status === 'continued'` and `res.nextThreadId !== threadId`, so terminal callers immediately see which thread to inspect for Round 2.
- `glade-board inspect <threadId> [--role owner|observer]` prints `Receipts` alongside `Assignments`, `Deliveries`, `Verdicts`, and `Reviews`, notes `(consumed)` on receipted completed threads, and defaults to `--role observer` (read-only). Passing `--role owner` enables read-to-settle for coordinator-reviewed threads using the resolved host and session identity.
- `glade-board delegate` resolves caller provenance (`origin.kind`) from evidence first via the shared pure resolver (`packages/glade-board/src/provenance.ts`) and then derives `reviewer` (`human` for humans, `coordinator` for agents unless overridden via `--reviewer`):
  1. `GLADE_ORIGIN_KIND=agent|human` (workers always inject `GLADE_ORIGIN_KIND=agent` in their sanitized execution environment).
  2. `--origin-kind` (`human` is refused when agent session or harness evidence is present).
  3. `--origin-session` or `GLADE_ORIGIN_SESSION_ID` -> `agent`.
  4. Known coding-agent harness environment variable (`ANTIGRAVITY_AGENT`/`ANTIGRAVITY_CONVERSATION_ID`, `CLAUDECODE`/`CLAUDE_CODE_ENTRYPOINT`, `CODEX_THREAD_ID`, `GITHUB_COPILOT_CLI`/`COPILOT_CLI`) -> `agent` (inferring canonical host ID and session ID where available).
  5. Both `stdin` and `stderr` are TTYs (`stdout` is ignored so piped human commands like `--json | jq` stay `human`/`human`) -> `human`.
  6. Otherwise (unrecognized non-TTY caller) -> fail closed with exit code 2 and print the exact flags required (`--origin-kind human --reviewer human` or `--origin-kind agent --origin-label "..."`).
- Unknown flags passed to `glade-board delegate` (such as `--reviwer coordinator`) fail closed instead of silently falling back to default review semantics, and agent CLI callers must supply `--origin-label` (max 140 chars), matching MCP `board_delegate`. Precedence matches MCP across both surfaces (`GLADE_ORIGIN_HOST` beats `--origin-host`, normalized with `claude` aliasing to `claude-code`; `--origin-session` beats `GLADE_ORIGIN_SESSION_ID`).

### MCP tool surface changes (`packages/glade-board/src/mcp.ts`)

#### `board_inspect`

Require a factual `role` parameter (`'owner' | 'observer'`) alongside `threadId` in `board_inspect`'s `inputSchema`, plus optional `sessionId`:

```ts
{
  name: 'board_inspect',
  description:
    'Inspect a Board delegation thread, returning task state, attested deliveries, immutable verdicts, receipts, reviews, and diagnostics. Pass role="owner" if this session delegated the thread (harmless read while running; records glade.receipt@1 and settles to completed on the first read after a completed_turn verdict for reviewer="coordinator", unless blocked by a host or session mismatch). Pass role="observer" for bystanders, dashboards, or sibling agents inspecting someone else\'s thread.',
  inputSchema: {
    type: 'object',
    required: ['threadId', 'role'],
    properties: {
      threadId: { type: 'string' },
      role: {
        type: 'string',
        enum: ['owner', 'observer'],
        description:
          'Factual caller relationship to this thread: "owner" if this session delegated the thread (safe on every poll while running; settles once a completed_turn verdict arrives), or "observer" if viewing another session\'s thread read-only.',
      },
      sessionId: {
        type: 'string',
        description:
          'Optional calling session identifier (SessionRef.nativeId) recorded on glade.receipt@1 for audit provenance and used to prevent accidental cross-session settlement.',
      },
    },
  },
}
```

In `handleBoardMcpToolCall`, `board_inspect` refuses missing or invalid `role` values (`{ status: 'refused', code: 'invalid_role', ... }`) and passes `{ settle: role === 'owner', convergeExistingReceipt: true, consumer }` to `coordinator.inspect()`, populating `consumer.host` from `process.env.GLADE_ORIGIN_HOST` (lowercased, when set) and `consumer.sessionId` from `args.sessionId` (falling back to `process.env.GLADE_ORIGIN_SESSION_ID` when injected by a per-session host).

#### `board_delegate`

MCP `board_delegate` enforces non-orphan provenance at the tool boundary. Add `'originLabel'` (`maxLength: 140`) to `inputSchema.required` (`['project', 'colleague', 'summary', 'originLabel']`) and drop the `process.env.GLADE_ORIGIN_LABEL` fallback, which would defeat per-delegation intent with a static environment string. `handleBoardMcpToolCall` collapses internal whitespace/newlines and caps `originLabel` at 140 characters; if missing or blank after normalization, it returns a structured `DelegateResult` refusal (`{ status: 'refused', code: 'missing_origin_label', ... }`).

Remove the undocumented raw `args.origin` object branch in `handleBoardMcpToolCall` (`packages/glade-board/src/mcp.ts`) so a model caller cannot spoof `origin: { kind: 'human' }` on an MCP call; MCP `board_delegate` always stamps `origin.kind = 'agent'`. Resolve `originHost` from `process.env.GLADE_ORIGIN_HOST?.trim().toLowerCase()` first, falling back to `args.originHost?.trim().toLowerCase()` only when the environment variable is unset so static host configuration takes precedence over model-supplied strings.

Align provenance identifiers with [RFC 0006](0006-session-providers-and-remoting.md): `origin.host` matches `SessionRef.host` (`'antigravity'`, `'codex'`, `'claude'`, `'workbench'`) and `origin.sessionId` matches `SessionRef.nativeId`. Strongly guide callers in `originSessionId`'s tool description to pass their harness conversation or thread ID whenever exposed in context, falling back to `process.env.GLADE_ORIGIN_SESSION_ID` only when a per-session host injects it.

The underlying `glade.assignment@1` wire schema (`packages/protocol/src/collaboration.ts`) keeps `origin` and `origin.label` optional so existing Board schema registrations remain valid and human CLI or programmatic callers are not broken by an MCP-boundary requirement.

#### `board_review`

Add optional `originLabel` and `originSessionId` inputs to `board_review`'s `inputSchema` so a coordinator continuing a thread from a resumed or handed-off session can update provenance on a linked Round 2 successor (when omitted, Round 2 inherits Round 1's `origin.label` and `origin.sessionId` rather than turning anonymous). Update `board_review`'s description to explain that `board_review` is used for explicit `reviewer: 'human'` reviews, failure triage, post-read audit rejections, and Round 2 `needs_followup` continuations, and that `needs_followup` on a completed thread returns a new `nextThreadId` that the caller should inspect for Round 2. Remove the obsolete instruction telling coordinator agents they must call `board_review(decision: 'accepted')` after every read.

### Per-host MCP configuration (`GLADE_ORIGIN_HOST`)

Each host's static MCP server entry stamps `GLADE_ORIGIN_HOST` so every `board_delegate` call from that host automatically records `origin.host`:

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

TOML-configured hosts such as Codex stamp `GLADE_ORIGIN_HOST = "codex"` in `[mcp_servers.glade-board.env]`, and Claude Code stamps `"GLADE_ORIGIN_HOST": "claude"`. Static shared-server configs must *never* set `GLADE_ORIGIN_SESSION_ID`, because a shared stdio MCP server process can serve multiple sessions over its lifetime; `GLADE_ORIGIN_SESSION_ID` is safe only when a host spawns a dedicated MCP process per conversation.

## Drawbacks

Read-to-settle gives MCP `board_inspect` at-most-once consumption semantics: if a parent agent calls `board_inspect` on one or more parallel delegations and crashes mid-turn before acting on the replies, those tasks are already `completed` and will not re-surface in `awaiting_review`. In practice, the seconds-long window between inspecting and finishing a turn is orders of magnitude narrower than the hours-long false alarms caused by forgotten cleanup calls, and the immutable verdicts remain readable on the Board thread.

Making `board_inspect` settle on `role: 'owner'` also means a same-host bystander agent that falsely passes `role: 'owner'` without a `sessionId` can clear an unread hold before the true parent returns (cross-host bystanders are blocked by `GLADE_ORIGIN_HOST`). While no data is lost (the parent still gets the full verdict when it calls `board_inspect`), the unread-by-parent escalation signal is prematurely cleared for that thread.

Adding `glade.receipt@1` to `COLLABORATION_BOARD_SCHEMAS` requires `ensureCollaborationSchemas()` to run once on existing Boards before the first receipt write (with `board_inspect` degrading gracefully to returning the view plus a diagnostic if schema registration has not yet run), older `readCollaborationThread()` clients will surface a benign `invalid_block` (`unknown_frame`) diagnostic until upgraded, and unupgraded workers will not run the post-hold receipt check during a mixed-version rollout (leaving the brief verdict-to-hold timing window open until workers update).

Until upstream `vercel/board#928` allows reopening `completed` tasks, a Round 2 follow-up on a read-settled thread creates a linked successor task on a new thread rather than staying on one Board thread. That differs from human-gated multi-round threads and requires cross-thread predecessor verification in both Codex and AHP workers plus ancestor-thread walking in `fetchThreadCheckpoint()`.

Finally, enforcing `originLabel` on MCP `board_delegate` adds a mandatory argument to the primary delegation tool and will fail calls from older skills or prompt templates that omit it until they are updated.

## Rationale and Alternatives

### Task-only completion without `glade.receipt@1`

Settling purely via Board task completion (`assign → unblock → claim → complete('Consumed via board_inspect')`) with no new protocol frame would require zero schema registrations and produce zero `unknown_frame` diagnostics on older `readCollaborationThread()` clients.

Three concrete failure modes tip the decision in favor of `glade.receipt@1`. First, task-only settlement violates RFC 0003's core invariant that author-immutable message blocks carry authority while task state acts as projection and routing, leaving `delegationProjector` unable to distinguish read-settlement from `reviewPolicy: 'auto_complete'` or manual completion without parsing prose. Second, if a process crashes after `assign` + `unblock` but before `claim`/`complete`, the task is stranded in `ready` assigned to `+coordinator` with no block recording that consumption occurred. Third, if a polling parent calls `board_inspect` during the gap after `postVerdictAndHold()` posts `glade.verdict@1` and before it calls `held.block()`, task-only settlement sees `state: 'claimed'` and skips settlement, allowing the hold to land moments later and recreate the exact false orphan this RFC sets out to eliminate. Writing `glade.receipt@1` first makes both crash and timing windows converge cleanly to `completed`.

### Worker auto-completion (`reviewPolicy: 'auto_complete'`)

`postVerdictAndHold()` (`packages/protocol/src/collaboration.ts`) already supports `reviewPolicy: 'auto_complete'`, which completes a task as soon as the worker posts a `completed_turn` verdict. Setting `reviewPolicy: 'auto_complete'` for `reviewer: 'coordinator'` assignments would keep `board_inspect` strictly read-only, eliminate `glade.receipt@1`, and remove the four-step settlement sequence during inspect.

What tips the decision against auto-complete is parent failure. Delegated colleague turns frequently run for several minutes while the parent works elsewhere. If the parent crashes, loses context, or is closed before reading the reply, worker auto-complete marks the task `completed` anyway and makes the orphaned result disappear from every open queue. Holding in `awaiting_review` until the parent reads preserves the exact failure signal an operator needs while still removing manual cleanup on the happy path.

### Pure `board_inspect` plus a separate `board_collect` or `board_ack` tool

Keeping `board_inspect` strictly read-only and adding a dedicated `board_collect` (read-and-settle) or `board_ack` (lightweight settle) tool preserves HTTP GET purity on `board_inspect` and eliminates accidental bystander settlement.

In practice, splitting read and settle into two tools loses to the same turn-completion gravity that broke `board_review(decision: 'accepted')`. With `board_ack`, agents call `board_inspect`, absorb the prose, and move on without calling `board_ack`. With `board_collect` alongside `board_inspect` (or an action-oriented `mode: 'consume' | 'peek'` parameter), models routinely reach for the passive read verb while polling a running thread and accidentally read the finished verdict without settling. Asking the factual question `role: 'owner' | 'observer'` on `board_inspect` aligns the protocol with the single call the parent must already make while keeping bystander reads explicit.

### Prompting agents harder to call `board_review(decision: 'accepted')`

Stronger tool and skill prose requires zero code or schema changes and keeps an explicit `glade.review@1` block on every completed thread. We already tested this in daily use: `mcp.ts` already states that coordinator agents `MUST` call `board_review`, and real sessions still accumulated eight-hour-old dangling `awaiting_review` threads. Relying on an LLM to emit an extra post-answer housekeeping tool call fights the runtime's basic turn-completion mechanics.

### Holding read-settled threads in a non-terminal `blocked` kind (`consumed`)

Re-blocking read-settled threads under a distinct kind such as `consumed` would keep them non-terminal under `@vercel/board@0.86.1`, allowing Round 2 follow-ups to stay on a single thread via `unblock` without waiting for `vercel/board#928` or adding cross-thread verification. However, `@vercel/board` treats every `blocked` task as `state: 'open'` in `board.tasks.list({ state: 'open' })` and refuses to satisfy downstream `needs:` dependencies until `completed`. Leaving consumed delegations permanently open breaks Board's native queue and dependency semantics.

## Prior Art

[RFC 0003](0003-board-mediation-and-delegation.md) established the separation between worker completion (`glade.verdict@1` + `awaiting_review` hold) and coordinator settlement (`assign → unblock → claim → complete`), anchored authority in author-immutable message blocks rather than mutable labels or task state alone, and documented the linked follow-up task pattern as the fallback for continuing completed tasks until `vercel/board#928` lands. This RFC refines that lifecycle by introducing `glade.receipt@1` for agent consumption while keeping RFC 0003's explicit review gates intact for human reviews and failures.

[RFC 0006](0006-session-providers-and-remoting.md) defined the portable `SessionRef` identity model (`machineId`, `host`, `nativeId`) for interactive harness sessions and anticipated nesting delegated Board threads under their parent interactive session via `origin.sessionId`. The provenance rules in this RFC supply the exact `host` and `nativeId` producer-side values that make that nesting work reliably.

Read-to-settle consumption mirrors AMQP `autoAck=true` and at-most-once message receive semantics (distinct from visibility-timeout brokers like SQS, which redeliver if a consumer crashes after receiving). Delivery to the broker remains separate from consumer receive, so unread replies survive parent crashes before inspection while ordinary reads settle immediately without a second acknowledgment round-trip.

## Unresolved Questions

### Live Workbench UX for post-read rejections and linked continuations

The protocol design questions raised during review are now settled in the specification above: MCP `board_inspect` requires factual `role: 'owner' | 'observer'` plus `GLADE_ORIGIN_HOST` and `sessionId` mismatch guards (`settlementSkipped`); `originLabel` is enforced strictly on day one (single-line, max 140 chars); review decisions stamp `glade.decision` hint labels across `accepted`, `rejected`, and `needs_followup` (unset on in-place `continueOnThread`); `glade-board delegate` CLI defaults unconditionally to `human`; and coordinator-owned worktree delegations settle on `board_inspect` while keeping their checkpoint bundles durable and fetchable.

One experiential question remains to validate in live use once Stage 2 is running in Workbench: whether displaying a read-settled thread that was later annotated `glade.decision=rejected` alongside ordinary `completed` delegations in project history feels clear enough in practice, or whether Workbench should give post-read rejections a distinct badge or follow-up affordance after observing real threads.

## Future Possibilities

Once upstream `vercel/board#928` allows `tasks.reopen()` on `completed` tasks, `coordinator.review()` can collapse linked follow-up tasks back into single-thread `continueOnThread()` continuations automatically without changing any MCP tool signature or breaking `nextThreadId`.

As MCP hosts gain native per-session environment injection or standardized request metadata for conversation IDs, `board_delegate` can populate `originSessionId` automatically (mirroring `GLADE_ORIGIN_HOST`) and `board_inspect` can enforce owner-only read settlement without relying on model-supplied session IDs.

Finally, `glade-board setup` can grow an optional host-config pass that writes `GLADE_ORIGIN_HOST` into detected Antigravity, Codex, and Claude Code MCP configurations automatically during onboarding.
