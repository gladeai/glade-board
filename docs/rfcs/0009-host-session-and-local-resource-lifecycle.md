---
stage: available
---

# RFC 0009: Host-Session and Local Resource Lifecycle

## Summary

Establish a unified, automated lifecycle contract across `@gladeai/glade-board-protocol`, `@gladeai/glade-board`, and `glade-worker` that governs every delegated host session (`ahp`, `claude`, `codex`, `google`), local workspace or scratch directory, and supervisor-managed storage tree. Instead of tearing down `workspaceMode: "worktree"` checkouts inside `executor.ts`'s `finally` block while leaking 100% of host-side harness sessions indefinitely, `glade-board` separates three independent lifetimes—**interactive harness state**, **durable readable archives**, and **continuation warmth**—and reconciles all three behind an exhaustive `ProviderBackendAdapter` seam and a supervisor-owned resource reaper.

Under this contract, every delegated turn stays warm (retaining both its host session and its local workspace or scratch checkout) through confirmed checkpoint upload and verdict publication, and remains warm until explicit final settlement (`accepted`, `rejected`, or `canceled`), expiry of a `60m` [RFC 0007](0007-read-to-settle-and-delegation-provenance.md) `read-to-settle` consumption grace window, or expiry of a `24h` unsettled idle TTL. Once a warm resource is reaped—or when a follow-up round routes to another machine—continuations transition explicitly to a verified **cold-start execution disposition** backed by portable checkpoints rather than crashing on a deleted working directory or weakening fail-closed predecessor checks.

This RFC builds directly on Phase 1's shipped relief in PR #39 (commit `43ba3a3` — `glade-worker action dispose`, `Ahp::create` pre-prompt leak cleanup, detached `action owner` fast-fail, collision-resistant `worktree.rs` naming, `is_noise_cwd` filtering, and conservative AHP-only `glade-board gc`). It explicitly **supersedes and amends** [RFC 0005](0005-worktree-checkpoints.md)'s per-attempt worktree teardown wording (in particular the assumption that each attempt destroys its worktree immediately upon turn exit while relying solely on per-attempt cold rebuilds); RFC 0005's frontmatter `amended_by:` metadata will be updated at Stage 3→4 freeze.

```ts
// Before: executor.ts deletes worktreeDir in finally before worker.ts uploads
// checkpoints or publishes verdicts, while 100% of host sessions leak forever.
// Round 2 in workspaceMode: "worktree" fails deterministically on all 4 backends.

// After: unified warm-until-settled contract via ProviderBackendAdapter + reaper
export interface ProviderBackendAdapter {
  executeTurn(ctx: AdapterTurnContext): Promise<TurnExecutionResult>
  checkLiveness(handle: LocalResourceHandle): Promise<LivenessState>
  disposeHostSession(
    handle: LocalResourceHandle,
    opts: DisposeSessionOptions,
  ): Promise<DisposeSessionOutcome>
}

export type LivenessState = 'alive' | 'stopped' | 'unverified'
export type DisposeSessionOutcome =
  | 'eligible'
  | 'disposed'
  | 'not_found'
  | 'still_active'
  | 'unsupported'
  | 'unverified'
  | 'partial_failure'
```

## Motivation

An investigation into wedged interactive VS Code Copilot chats revealed that `glade-board` had silently leaked **175 delegated AHP sessions** into VS Code's `agent-host.db` and `agentSessionData/` stores. Many of those sessions still pointed at long-deleted `worktrees/assign-*` checkouts and `runs/.../scratch` directories. Those dead-`cwd` zombie sessions were not merely cosmetic clutter: they kept orphaned MCP child processes running in the background, triggered **146 `git` `ENOENT` failures** during a single **99.25-second** `listSessions` scan, and amplified Agent Host `config-change` bursts across the editor.

Auditing all four supported delegation backends showed that host-state leakage was **100% across the entire fleet**, not an AHP quirk:

- **`ahp` (VS Code Local Agent Host / `copilotcli`):** Every delegated session persisted indefinitely in `agent-host.db`, `agentSessionData/`, and `~/.copilot/session-store.db`.
- **`claude`:** Every delegated turn persisted transcripts and project entries under `~/.claude/projects/`, including leaked per-attempt `runs/.../scratch` project directories.
- **`codex`:** Every `source='exec'` delegated turn persisted indefinitely in `~/.codex/state_5.sqlite` and rollout files under `~/.codex/sessions/`.
- **`google`:** Every delegated Antigravity turn persisted indefinitely under `~/.gemini/antigravity-cli/` and its mirrored UI database.

Digging deeper into why dead-`cwd` zombies existed at all uncovered four compounding lifecycle failures in the current codebase:

1. **Deterministic multi-round failure in `workspaceMode: "worktree"` across all four backends.** When a reviewer records `needs_followup`, `coordinator.ts` attaches both `project.inputCheckpoint` and `predecessor.conversationRef` onto the Round 2 assignment while sending only `followUpSummary` as the brief and pinning `target.constraints.machine`. Meanwhile, `executor.ts` unconditionally calls `rm(materialized.worktreeDir, { recursive: true, force: true })` inside `executeTurn()`'s `finally` block—deleting Round 1's directory *before* `worker.ts` even uploads the checkpoint bundle or publishes `glade.verdict@1`. When Round 2 attempts to resume `predecessor.conversationRef`, every backend crashes deterministically: AHP fails `verify_workspace`, and `claude`, `codex`, and `google` fail because the predecessor's recorded `cwd` no longer exists. Simply stripping `conversationRef` while retaining `predecessor` is not a workaround either: `ahp-runner.ts` (`missing_or_malformed_predecessor_ref`) and `codex-predecessor.ts` (`resolveCodexPredecessor`) deliberately fail closed on missing or mismatched predecessor references, and `coordinator.ts` / `worker.ts` pin the predecessor machine.
2. **Cold checkpoint portability fragility and ~4.4 GiB of unbounded local disk growth.** In `crates/glade-worker/src/worktree.rs`, `materialize_worktree()` unbundles an inbound checkpoint and returns that snapshot commit as the attempt's `base_oid`; `export_worktree_checkpoint()` then commits on top of that synthetic snapshot, exports a thin incremental bundle (`base..refs/glade/tmp/<id>`), and deletes the temporary ref (`update-ref -d`). Because `executor.ts` downloads only the single latest `project.inputCheckpoint` attachment, a Round 3 turn (or a Round 2 turn following a `--dirty` inbound snapshot) exports a bundle whose prerequisite commit exists nowhere on `origin` and is unreferenced in the local bare cache. Moving to another machine—or pruning `git-cache/`—breaks hydration. At the same time, local storage grows without bound (measured at ~4.4 GiB on an active workstation): only managed binaries under `versions/` have any retention limit (`MANAGED_VERSIONS_TO_KEEP = 3` in `packages/glade-board/src/install.ts`), while `git-cache/`, `board/local.db`, `runs/`, and `supervisor.stdout.log` / `supervisor.stderr.log` never shrink. Worse, `crates/glade-worker/src/sessions/copilot.rs` and `claude_code.rs` walk `runs/` to hide delegated worker sessions from interactive session listings, meaning pruning `runs/` today would silently resurface historical worker chats into the operator's UI.
3. **Unreaped `retainWorktree` orphans and inconsistent uncertainty retention.** When an AHP turn aborts while its detached owner may still be running, `executor.ts` sets `retainWorktree = true` and leaves the checkout on disk—yet nothing in `supervisor.ts` (`pollSessionRpc`, `reconcile`, or any timer loop) ever reconciles or reaps that worktree or its host session after the detached owner stops. Conversely, several `kind: 'uncertain'` return paths in `ahp-runner.ts` (non-zero launch exit without signal abort, unexpected launch status, malformed launch JSON, `needs-recovery` owner state, and interrupted `runAhpSavedAssignmentTurn`) omit `retainWorktree: true`, risking premature deletion while a detached process is still active.
4. **Wedged `claimed` tasks cannot be canceled or reclaimed.** In `packages/protocol/src/round.ts`, `decideCancellation()` refuses cancellation on any `claimed` task (`Cannot cancel a claimed task.`), and `glade-board cancel` / `board_cancel` have no path to abort a wedged live attempt. When a detached `action owner` hangs or loses contact while holding a lease, it pins a concurrency-1 worker slot until lease expiry—and even after `board.tasks.cancel` aborts the worker's `AbortController`, the detached `action owner` subprocess has no stop command wired to terminate it cleanly and dispose its session.

Phase 1 (PR #39, commit `43ba3a3`) shipped urgent manual relief: `glade-worker action dispose` (reservation-held, positive local provenance, live cache plus passive `vscode/readSavedChat` / `listSessions` fallback for `copilotcli` and local Copilot `events.jsonl` turn-count verification, durable `.disposed/` receipts), `Ahp::create` pre-prompt leak cleanup (never touching inherited continuations), detached `action owner` fast-fail on replaced `instanceId` or `session.shutdown` with a tightened 60-second `max_disconnected` timeout, collision-resistant SHA-256 `worktree.rs` directory naming with occupied-dir refusal, `is_noise_cwd` filtering for `worktrees/` and `\gbw\`, and the dry-run-by-default AHP-only `glade-board gc` CLI (verified live against 199 local stores and a 5-session canary). Phase 1 proved that safe host-session disposal works in practice, but manual AHP-only GC cannot fix multi-round `worktree` crashes, cross-backend leakage, cold checkpoint portability, `claimed`-task wedges, or unbounded disk growth. Those require one coherent lifecycle architecture.

## Guide-Level Explanation

### The organizing mental model: three independent lifetimes

Almost every lifecycle bug above came from conflating three resources that actually have completely different purposes and natural lifetimes:

1. **Interactive harness state** — session records inside VS Code's `agent-host.db` and `agentSessionData/`, `~/.copilot/`, `~/.claude/projects/`, `~/.codex/state_5.sqlite` and rollouts, and `~/.gemini/antigravity-cli/`. Harnesses treat every session as an interactive user conversation worth indexing, reviving MCP servers for, and scanning on startup. Delegated worker sessions should live here *only while the delegation is active or genuinely warm for a follow-up*, and must be disposed promptly on thread settlement, consumption grace expiry, or idle TTL so interactive editors stay clean and orphaned MCP children exit.
2. **Durable readable archive** — `glade-board`'s own audit trail under `~/.local/share/glade-board/runs/` (`record.json`, `events.jsonl`, `final.txt`), the Board thread itself, and uploaded `.bundle` checkpoints. Operators revisit transcripts and fetch checkpoints days or weeks after a task finishes. Archives therefore follow an explicit, bounded retention schedule (working default: `30d` or a configurable size cap), and **compact ownership and tombstone records are stored independently of `runs/`** so pruning old transcripts never erases provenance or resurfaces old worker sessions in `sessions/copilot.rs` or `sessions/claude_code.rs`.
3. **Continuation warmth** — the local retained workspace or scratch directory paired with a live host session so Round 2 resumes with full model memory and prompt cache intact. Warmth is valuable while a thread is open or actively being reviewed, and worthless days later.

Empirical measurement of **194 local AHP delegation threads** confirmed how sharply continuation warmth clusters in real use: **85%** of delegations finish in a single round, **15%** continue across multiple rounds (34 total follow-up hops), **94%** of follow-ups arrive within **40 minutes** (median **9–12 minutes**), and **0%** ever resume a days-old session live. Keeping resources warm while open plus a **60-minute** grace period after [RFC 0007](0007-read-to-settle-and-delegation-provenance.md) `read-to-settle` consumption (and a **24-hour** idle TTL for abandoned unsettled threads) captures virtually every real warm follow-up while bounding steady-state host occupancy to roughly 1–3 active sessions with valid working directories.

```mermaid
stateDiagram-v2
    [*] --> Active: Round 1 claim + materialize
    Active --> RetainedOpen: Checkpoint uploaded & verdict posted (awaiting_review)
    Active --> RetainedUncertain: Uncertain / interrupted exit (retainWorktree)
    RetainedOpen --> ConsumedGrace: RFC 0007 board_inspect(role="owner") (60m grace)
    RetainedOpen --> WarmReuse: needs_followup before 24h TTL
    ConsumedGrace --> WarmReuse: needs_followup within 60m grace
    WarmReuse --> Active: Atomic lease transfer (gen + 1)
    RetainedOpen --> Settled: accepted / rejected / canceled
    RetainedOpen --> Expired: 24h unsettled idle TTL
    RetainedUncertain --> Settled: Reconciled / canceled & owner stopped
    RetainedUncertain --> Expired: Owner stopped & TTL expired
    ConsumedGrace --> Expired: 60m grace elapsed without successor
    Settled --> Reaped: Reaper (liveness=stopped) -> dispose host -> rm dir -> tombstone
    Expired --> Reaped: Reaper (liveness=stopped) -> dispose host -> rm dir -> tombstone
    Reaped --> ColdContinuation: Later needs_followup (or other machine)
    ColdContinuation --> Active: Explicit cold-start disposition + portable checkpoint + digest
```

### Warm continuation versus explicit cold continuation

Warm continuation and cold continuation serve different realities and must never be blurred into silent fallback.

When a follow-up arrives while the predecessor's local workspace and host session are still warm on the same machine, Round 2 takes the **warm path**: ownership transfers atomically from the settled predecessor to the successor, Round 2 executes inside the exact retained directory with the live host session, and the model keeps its Round 1 working memory and prompt cache.

When the predecessor has already been reaped after its grace or TTL window—or when the operator routes Round 3 to a different machine (for example, macOS to Windows verification)—Round 3 takes an **explicit cold-start execution disposition** stamped by the coordinator onto the successor assignment. Cold continuation preserves the verified predecessor lineage (`threadId`, `contributionId`), intentionally lifts machine pinning, hydrates a fresh checkout from the portable `inputCheckpoint`, and prepends a compact prior-round digest plus an explicit cold-continuation marker to the prompt. Crucially, cold continuation is *only* entered when the assignment explicitly requests it; malformed `conversationRef` values, failed attestation checks, and uncertain deliveries continue to fail closed exactly as `ahp-runner.ts` and `codex-predecessor.ts` require today.

### Relationship to RFC 0005, RFC 0007, and RFC 0008

Three existing RFCs intersect directly with this lifecycle:

- **[RFC 0005](0005-worktree-checkpoints.md) (Worktrees and Checkpoints):** RFC 0005 originally described worktrees as strictly ephemeral per-attempt directories destroyed immediately after checkpoint export so every follow-up round would rebuild cold. Practice showed that immediate teardown breaks native session continuation across all four backends and loses prompt cache for the 94% of follow-ups that occur within 40 minutes. RFC 0009 **amends and supersedes RFC 0005's per-attempt worktree teardown wording**: worktrees are retained warm across the thread's open/grace/TTL lifetime and reaped by the supervisor once settled or expired, while RFC 0005's checkpoint transport (`glade-board fetch`, `glade-board publish`, hookless `.git`-free checkouts, and secret/size guards) remains the durable portability layer—strengthened here so cold continuations hydrate cleanly across any hop count or machine.
- **[RFC 0007](0007-read-to-settle-and-delegation-provenance.md) (Read-to-Settle Consumption):** When a coordinator consumes a `completed_turn` verdict via `board_inspect({ role: 'owner' })`, the Board task transitions to `completed` with a `glade.receipt@1` frame. Rather than treating consumption as immediate final disposal (which would kill Round 2 warmth whenever a coordinator inspects a reply and spends ten minutes formulating follow-up feedback), `consumed` threads enter the **60-minute consumption grace window**. Explicit final judgment (`accepted`, `rejected`, or `canceled`) disposes immediately.
- **[RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md) (Lease-Bound Desktop Grants):** Warmth applies strictly to the harness session and workspace directory, **never** to desktop or browser authority. `worker.ts`'s per-attempt RFC 0008 revocation barrier stays intact: every attempt receives a fresh attempt-scoped `GLADE_DESKTOP_ATTEMPT_TOKEN` and revokes its `BrowserContext` before verdict publication. Warm AHP or native sessions must never inherit or reuse a prior attempt's MCP credentials.

### Walking through a multi-round `workspaceMode: "worktree"` delegation

Follow a realistic three-round `workspaceMode: "worktree"` delegation on project `acme/widget` to see how retention, warm transfer, reaping, cold continuation, and cancellation work together.

#### Round 1: Warm creation and the retention barrier

A coordinator delegates a `--dirty` code-change task on `acme/widget` with `workspaceMode: "worktree"` and `reviewer: "coordinator"`. The coordinator snapshots uncommitted local edits against a portable base commit, uploads the inbound bundle, and posts `glade.assignment@1`.

A worker on `mac:dev-a` claims the task, registers a new manifest entry keyed by a **stable resource ID** (`res-<uuid>`) with lease generation `1`, and calls `worktree.rs` to materialize a collision-resistant `.git`-free checkout under `~/.local/share/glade-board/worktrees/<prefix>-<hash12>`. The colleague executes Round 1 inside that directory through `ProviderBackendAdapter.executeTurn()`.

When the turn finishes, RFC 0008 revokes any attempt-scoped desktop MCP grant immediately, `worktree.rs` exports the Round 1 checkpoint from the retained checkout, and `worker.ts` uploads the bundle and posts `glade.verdict@1` (`awaiting_review`). Notice what does **not** happen: `executor.ts`'s `finally` block no longer deletes `worktreeDir`. Both the checkout and the live host session stay retained through confirmed upload and verdict publication—and would likewise remain retained if the turn had ended `uncertain`.

#### Round 2 (within `60m` grace): Warm continuation and atomic ownership transfer

Five minutes later, the coordinator calls `board_inspect({ threadId: t1, role: 'owner' })`. Per RFC 0007, `t1` records `glade.receipt@1` (`consumedAt`) and settles to `completed`. The supervisor's resource manifest sees `disposition === 'consumed'` and anchors `res-<uuid>`'s **60-minute consumption grace window** to `glade.receipt@1.consumedAt` (not yet eligible for reaping).

Twelve minutes later, the coordinator decides to request a follow-up revision and calls `board_review({ threadId: t1, decision: 'needs_followup', followUpSummary: '...' })`. Because `t1` is already `completed`, `coordinator.ts` creates linked successor thread `t2` via `continueInLinkedTask()` carrying `t1`'s `inputCheckpoint`, `predecessor.conversationRef`, and pinned machine `mac:dev-a` (when `t1` is instead still `blocked(awaiting_review)`, `continueOnThread()` posts the next assignment directly on `t1` in place; both paths follow the same manifest transfer rules). Before `t1` can become eligible for reaping, the supervisor observes the bound `needs_followup` review and transitions `res-<uuid>` to `'transfer_pending'` (advancing generation `1 → 2`), and claiming `t2` transitions it to `'active'` under `t2`'s assignment (advancing generation `2 → 3`). Even if `t1`'s grace window expires seconds later, `t1` holds generation `1` and cannot reap a newer generation.

The worker on `mac:dev-a` claims `t2`, verifies that the retained checkout at `res-<uuid>` matches `inputCheckpoint`'s expected tree/commit OID (or the manifest's `lastTreeOid` when Round 1 produced no edits), binds a fresh per-attempt RFC 0008 desktop MCP token if desktop brokerage is enabled, and runs Round 2 in the **exact same directory** against the **live host session**. Round 1's conversation memory and prompt cache stay warm, and Round 2 exports its checkpoint cleanly from the same checkout.

#### Round 3 (after `24h` TTL or on a different machine): Reaping and explicit cold continuation

Suppose Round 2 finishes and sits unreviewed in `awaiting_review` for more than 24 hours. On its next `reapResources()` pass, `supervisor.ts` observes that `res-<uuid>` has exceeded the `24h` unsettled idle TTL with no active successor lease. It calls `adapter.checkLiveness(handle)` and proceeds **only** when liveness returns `'stopped'` (never tearing down `'alive'` or `'unverified'` work). It then runs teardown in strict order:

1. Calls `adapter.disposeHostSession(handle, ...)` first (for AHP, via `glade-worker action dispose`, so the host shuts down any orphaned MCP child processes holding open handles inside the checkout before filesystem deletion and avoids `ENOENT` storms on VS Code).
2. Removes `~/.local/share/glade-board/worktrees/<prefix>-<hash12>` from disk.
3. Writes a compact durable tombstone record (independent of `runs/`) recording the disposed host session ID, resource ID, and timestamp so `sessions/copilot.rs` and `sessions/claude_code.rs` continue hiding the delegated session even after `runs/` archives are eventually pruned.

Two days later, the operator wakes up the thread and requests Round 3—or routes Round 3 to a Windows peer (`win:test-box`) for platform verification. Because the elapsed TTL / local tombstone indicates the warm session is gone (or the target machine differs from `mac:dev-a`), `coordinator.ts` creates Round 3 with an explicit **cold-start execution disposition** (`predecessor.mode: 'cold_start'`). Machine pinning is lifted; the worker on `win:test-box` sees the explicit cold-start disposition (so it intentionally bypasses native session resume without weakening fail-closed checks for ordinary malformed refs), hydrates Round 2's portable checkpoint cleanly into a fresh `%LOCALAPPDATA%\gbw\<prefix>-<hash12>` checkout even with an empty or pruned `git-cache/`, and prepends a compact prior-round digest plus an explicit cold-continuation marker before the Round 3 brief. (If a `warm_resume` Round 3 instead races right at the `60m`/`24h` boundary and arrives after the worker already reaped `res-<uuid>`, the worker fails closed with `predecessor_resource_reaped` so the caller can explicitly retry with `--cold` rather than silently downgrading.)

#### Failure mode: Canceling a wedged `claimed` task

Now suppose during a busy afternoon a delegated AHP turn wedges inside VS Code while `claimed`, pinning the concurrency-1 worker slot on `mac:dev-a`. Meanwhile, the operator also has an interactive Copilot chat open in VS Code pointed at the exact same repository `cwd` (`/srv/repo`).

The originating coordinator runs `glade-board cancel <threadId> --assignment-id <id> --reason "Wedged turn"` (or MCP `board_cancel`), or a human Board owner runs `glade-board cancel <threadId> --owner --reason "Wedged turn"`. The Board cancels the task immediately to fence the worker lease; `supervisor.ts` propagates the abort to `runWorkerTask()`, which aborts `controller.signal`, invokes `glade-worker action stop` (or the backend's stop hook) to terminate the detached `action owner` cleanly, revokes any RFC 0008 desktop grant, and frees the worker slot. Once `checkLiveness()` confirms `'stopped'`, the supervisor reaper immediately disposes the canceled delegated session via positive local provenance (`ActionRef` + held reservations) and removes its temporary workspace. Because disposal never guesses ownership from `cwd` or issues project-wide purges, the operator's interactive VS Code chat sharing `/srv/repo` remains completely untouched.

## Reference-Level Explanation

### 1. Unified warm-until-settled contract and lifecycle windows

Every delegation target and every `workspaceMode` (`worktree`, `required`, and `none`) follows one uniform resource retention and expiry policy.

#### Lifecycle windows

| Task state / `BoardThreadDisposition` | Host session & retained workspace/scratch | Disposal trigger |
|---|---|---|
| Active (`ready`, `claimed`) or `cancellation_pending` | Retained under active attempt lease | Never reaped while lease active, `cancellation_pending`, or liveness `!== 'stopped'` |
| `blocked` (`awaiting_review`, `needs_reconciliation`, `missing_workspace`) including `outcome === 'failed'` held for review | Retained warm up to **`24h` idle TTL** (configurable, anchored to `retainedAt`) | Reaped when idle TTL elapses and liveness is `'stopped'` |
| `consumed` ([RFC 0007](0007-read-to-settle-and-delegation-provenance.md) `glade.receipt@1`) | Retained warm for **`60m` consumption grace** (configurable, anchored to `glade.receipt@1.consumedAt`, not `thread.updatedAt`) | Reaped when `60m` grace elapses without warm successor transfer and liveness is `'stopped'` |
| Explicit final settlement (`accepted`, `rejected`, `canceled_by_coordinator`, `canceled_externally`, or terminal `worker_failed` on `state === 'failed'`) | Eligible for **immediate disposal** | Reaped on next event/reaper tick once liveness is `'stopped'` |
| Warm `needs_followup` successor (`continueInLinkedTask` or in-thread `continueOnThread`) | Transitions `retained → transfer_pending → active` with generation bump | Predecessor cannot reap; `transfer_pending` expires after `24h` if never claimed; **cold-start or cross-machine successors do not pin the old machine's warm resource** |

#### Retention barrier and `uncertain` parity

1. **`executor.ts` must never delete `materialized.worktreeDir` or `scratchDir` in `executeTurn()`'s `finally` block.** Only ephemeral per-attempt control files such as `desktop-mcp.json` (which carry single-attempt RFC 0008 tokens) are removed in `finally`.
2. **Upload and publication barrier:** A warm workspace and host session remain protected by the attempt's active lease throughout `exportWorktreeCheckpoint()`, `workerHandle.upload()`, and `postVerdictAndHold()` in `packages/glade-board/src/worker.ts`. Only after `runWorkerTask()` finishes publishing its verdict or hold does the lease transition from `active` to `retained` (eligible for future reaping according to the table above).
3. **Uniform `uncertain` retention:** Every `kind: 'uncertain'` return path across all adapters—including the previously inconsistent paths in `packages/glade-board/src/ahp-runner.ts` (non-zero launch exit without signal abort, unexpected `launched.status`, launch JSON parse error, `owner.state === 'needs-recovery'`, and aborted `runAhpSavedAssignmentTurn`)—must keep the resource retained until `checkLiveness()` confirms `'stopped'` and either reconciliation or TTL expiry authorizes reaping.

#### Warm workspace identity and `workspaceMode` nuances

- **`workspaceMode: "worktree"`:** `crates/glade-worker/src/worktree.rs` materializes `.git`-free file checkouts against a supervisor-owned bare cache clone (`git --git-dir <bare> --work-tree <wt> checkout --force <oid> -- .`, with bare-cache mutation serialization already landed in PR #38 / `4a4a000`), not registered `git worktree add` entries. On a warm continuation, the worker reuses the **exact retained directory** recorded in the resource manifest rather than creating a new path. Before invoking the harness, the worker validates checkpoint equivalence (comparing the directory's current tree OID via a temporary `GIT_INDEX_FILE` against `inputCheckpoint.treeOid` when present, or the manifest's `lastTreeOid` when the prior round produced no edits, and refusing fail-closed if unexpected external mutation occurred) and exports the Round N checkpoint from that same directory.
- **`workspaceMode: "required"`:** The local repository checkout belongs to the operator and is **never deleted** by the reaper; only the delegated host session and any worker-private control files are managed and disposed under the resource lifecycle.
- **`workspaceMode: "none"` (non-uniform backend lineage rules):** Scratch directories are **not** uniform across backends and must preserve each runner's verified contract:
  - In `executor.ts`, `scratchDir` is placed inside `runs/<assign>/<attempt>/scratch`. Step C of reaping removes **only** `scratch/` (`ownedPath` and any `auxiliaryPaths`), never the enclosing `runs/<assign>/<attempt>/` archive directory.
  - **`claude` (`crates/glade-worker/src/claude.rs`) and `google` (`crates/glade-worker/src/google.rs`):** On `--resume-from`, `native-runner.ts` omits `--cwd`, and both runners inherit the predecessor's recorded `cwd` (its original `scratch/` directory) and fail closed if it is missing. Additionally, `google.rs` writes its concurrency lock (`owner.json`) inside the original `lineage` run directory (`previous["lineage"]`). The manifest therefore records prior lineage run directories in `referencedRunDirs` so `runs/` archive GC never prunes Round 1's `runner/` directory while Round 2 is alive, and disposal checks the original lineage lock.
  - **`codex` (`crates/glade-worker/src/codex.rs`):** On `--resume-from --fresh-scratch`, `predecessor_thread()` canonicalizes and validates *both* the new attempt's `scratch/` directory and the predecessor attempt's `scratch/` directory (`scratch(prior)`). Warm retention keeps `scratch(prior)` in `auxiliaryPaths` and `referencedRunDirs` while the Codex session remains warm.
- **No ephemeral CLI flags on continuable turns:** Normal continuable turns MUST NOT pass `--ephemeral`, `--no-session-persistence`, or equivalent flags that prevent native Round 2 warm resume.

### 2. Explicit cold-start execution disposition and checkpoint portability

#### Cold-start protocol extension (`@gladeai/glade-board-protocol`)

Extend `GladeAssignmentV1.predecessor` in `packages/protocol/src/collaboration.ts` with an optional, backwards-compatible disposition field (compatible with RFC 0004 open-object `@1` schemas):

```ts
export type ContinuationMode = 'warm_resume' | 'cold_start'

export interface GladePredecessorV1 {
  readonly threadId: string
  readonly contributionId: string
  readonly conversationRef?: string | undefined
  /**
   * Defaults to 'warm_resume' when omitted (backwards-compatible with existing
   * assignments). 'cold_start' preserves verified predecessor lineage while
   * explicitly instructing the worker to start a fresh host session from
   * inputCheckpoint + prior-round digest instead of resuming conversationRef.
   */
  readonly mode?: ContinuationMode | undefined
  /**
   * Short coordinator-constructed summary of prior round decisions/outcomes
   * injected when mode === 'cold_start' (bounded to <= 2,000 chars so
   * createAssignment stays well inside Board's 10,000-char message limit).
   */
  readonly coldContextDigest?: string | undefined
}
```

Normative rules:

1. **Fail-closed preservation across all four backends:** When `predecessor` is present and `predecessor.mode` is omitted or `'warm_resume'`, **all four backends** must enforce fail-closed predecessor verification. Today `ahp-runner.ts` and `codex-predecessor.ts` already enforce this, whereas `packages/glade-board/src/native-runner.ts` currently falls through silently to a fresh cold session for `claude` and `google` if `resolveResumeDir(conversationRef)` returns `null`. RFC 0009 closes that gap by routing `claude` and `google` through the same Board-lineage and `conversationRef` validation so missing or malformed `conversationRef`, attestation mismatch, missing bound `needs_followup` review, or uncertain prior delivery MUST NEVER silently downgrade into a cold start on any backend. Contradictory frames carrying both `mode: 'cold_start'` and a non-empty `conversationRef` MUST fail schema/worker validation closed.
2. **Explicit cold-start selection & cross-machine visibility:** `coordinator.ts` sets `predecessor.mode = 'cold_start'` when explicitly requested (`glade-board review --cold`), when targeting a different `--machine`, or when warm availability is known to have expired (via local `tombstones/` when running on the same machine, or via Board timestamps: `consumedAt` older than `60m` or `awaiting_review` older than `24h` when running remotely over hosted `@vercel/board`). When selecting `'cold_start'`, `coordinator.ts` omits `conversationRef`, omits the inherited `target.constraints.machine` pin (and unsets any `glade.machine` label when continuing in place via `continueOnThread()`), retains `project.inputCheckpoint` (for `workspaceMode: "worktree"`), and attaches a bounded `coldContextDigest` (leaving `brief.promptHash` hashing only `followUpSummary` so `coordinator.ts`'s idempotent `stableSuffix` deduplication remains deterministic). Conversely, if a `warm_resume` assignment arrives at a worker after the local resource was already reaped (for example during a narrow `T = 60m` boundary race), the worker MUST fail closed with a distinct typed error (`predecessor_resource_reaped`) so the caller can explicitly retry with `--cold`.
3. **Worker cold-start execution & rolling-upgrade compatibility:** When `predecessor.mode === 'cold_start'`, the worker still verifies the predecessor's immutable Board lineage (`threadId`, `contributionId`, bound `needs_followup` review — including in-thread continuations where `predecessor.threadId === threadId` — plus matching `project.name`, `project.workspaceMode`, and `target.profile`, while intentionally relaxing `machine`, local `project.workspace` path, and `accountPrincipal`). It then allocates a fresh resource manifest entry and host session, hydrates `inputCheckpoint` into a fresh checkout, and prepends an explicit cold-continuation marker plus `coldContextDigest` ahead of `assignment.brief.summary`. Because pre-RFC 0009 workers fail closed on missing `conversationRef` (AHP/Codex) or ignore `coldContextDigest` (Claude/Google), `coordinator.ts` only emits `mode: 'cold_start'` when targeting workers advertising RFC 0009 cold-start capability (or when explicitly forced via `--cold`).

#### Checkpoint portability via shared multi-hop chain hydration

Before any `git-cache/` eviction or cross-machine cold continuation can be relied upon, `crates/glade-worker/src/worktree.rs` and `packages/glade-board/src/executor.ts` close the synthetic-prerequisite gap using **multi-hop chain hydration** paired with local ref pinning:

- Today, Round 1 exports `origin_base..r1_snap` (where `r1_snap` is a synthetic commit created by `commit-tree`) and deletes `refs/glade/tmp/<id>`. Round 2 exports `r1_snap..r2_snap`. If Round 3 hydrates on a fresh machine (or on the same machine after `git gc` or `git-cache/` eviction removes the unreferenced `r1_snap`), `git bundle unbundle` of `r2.bundle` fails with a missing prerequisite object.
- **Object pinning invariant:** While any local resource or open thread references a synthetic checkpoint commit in `git-cache/<slug>.git`, `worktree.rs` MUST maintain a named ref under `refs/glade/checkpoints/<resource-or-attempt-id>` rather than immediately deleting `tmp_ref`, releasing that ref only when the owning resource is reaped (and protecting pinned refs from `git-cache/` GC/eviction).
- **Shared multi-hop chain hydration:** `packages/glade-board/src/checkpoint-cli.ts` (`fetchThreadCheckpoint`) already walks `inputCheckpoint`, thread verdicts, and linked predecessor threads (`byCommit` graph walk) to download and import ancestor bundles in order when `baseOid` is absent locally. Extract that chain-resolution logic into a shared helper used by **both** `fetchThreadCheckpoint()` and `executor.ts` cold materialization (`materializeAttemptWorktree()`). Each round continues exporting a compact incremental bundle well under RFC 0005's 4 MiB v1 cap (`MAX_CHECKPOINT_BUNDLE_BYTES`), while a cold continuation on any peer machine with an empty or pruned `git-cache/` (sharing only `origin` commits) deterministically hydrates the full ancestor chain before checking out `inputCheckpoint`.

### 3. Exhaustive `ProviderBackendAdapter` (TS) and Rust `<backend> dispose` seams

#### TypeScript adapter contract (`packages/glade-board`)

Replace the ad-hoc `if (target.backend === ...)` dispatch tree in `packages/glade-board/src/executor.ts` (including the separate `target.backend === 'ahp' && target.kind === 'saved_assignment'` branch) with an exhaustive registry typed against `DelegationTarget['backend']` (`TargetBackend = 'ahp' | 'claude' | 'google' | 'codex'`):

```ts
export type LivenessState = 'alive' | 'stopped' | 'unverified'

export type DisposeSessionOutcome =
  | 'eligible'
  | 'disposed'
  | 'not_found'
  | 'still_active'
  | 'unsupported'
  | 'unverified'
  | 'partial_failure'

export interface ProviderBackendAdapter {
  readonly backend: DelegationTarget['backend']
  executeTurn(ctx: AdapterTurnContext): Promise<TurnExecutionResult>
  stopAttempt?(handle: LocalResourceHandle): Promise<'stopped' | 'not_running' | 'unverified'>
  checkLiveness(handle: LocalResourceHandle): Promise<LivenessState>
  disposeHostSession(
    handle: LocalResourceHandle,
    opts: { readonly dryRun: boolean; readonly allowRestartedProfile?: boolean },
  ): Promise<{
    readonly outcome: DisposeSessionOutcome
    readonly code?: string
    readonly detail?: string
  }>
}

export const PROVIDER_ADAPTERS = {
  ahp: ahpAdapter,
  claude: claudeAdapter,
  codex: codexAdapter,
  google: googleAdapter,
} satisfies Record<DelegationTarget['backend'], ProviderBackendAdapter>
```

Adding a fifth backend to `TargetBackend` in `targets.ts` becomes a compile-time error until liveness probing and session disposal are explicitly implemented.

Key behavioral invariants of the adapter contract:

1. **Per-attempt RFC 0008 credential isolation:** `executeTurn(ctx)` continues injecting a fresh attempt-scoped `desktopMcpPath` per attempt and `worker.ts` continues revoking the RFC 0008 desktop grant before verdict publication, even when `ctx` resumes a warm host session.
2. **Mandatory tri-state liveness:** `checkLiveness(handle)` MUST return `'alive' | 'stopped' | 'unverified'`. The reaper is **forbidden** from disposing a host session or deleting a workspace when liveness is `'alive'` or `'unverified'`.
3. **Dry-run & retryable `partial_failure`:** In `dryRun: true` mode, eligible sessions return `'eligible'` without mutating host state (and Phase 1 `action dispose`'s `'already-disposed'` receipt maps to `'disposed'` so idempotent retries advance cleanly). In apply mode, `disposeHostSession()` distinguishes permanent unsupported/unverifiable outcomes (`'unsupported'`, `'unverified'`) from transient or partial cleanup errors (`'partial_failure'`, for instance when a CLI removes its rollout file but fails to update its mirrored database). Only `'disposed'` or `'not_found'` advances the manifest to workspace deletion and tombstoning; `'partial_failure'` stays queued for bounded exponential backoff (up to 5 attempts before surfacing an operator-visible diagnostic without deleting `ownedPath`).
4. **Saved assignments:** `ahp` targets with `kind: 'saved_assignment'` route through `ahpAdapter` rather than bypassing lifecycle accounting, while explicitly preserving Phase 1's `saved_assignment_excluded` guard in `dispose.rs` so operator-saved persistent sessions are never auto-disposed.

#### Backend disposal seams (`crates/glade-worker` & TS adapters)

| Backend | Seam | Host deletion mechanism | Provenance & safety constraints |
|---|---|---|---|
| `ahp` | `glade-worker action dispose <store> <req.json>` *(shipped in Phase 1)* | AHP `disposeSession` RPC | Positive local provenance from exact `ActionRef`; held session + cross-store owner `FileLease`; live cache + passive `vscode/readSavedChat` / `listSessions` fallback (required because `copilotcli` does not expose `vscode/readSavedChat`); passive `~/.copilot/session-state/<uuid>/events.jsonl` turn-count and active/waiting check; durable `.disposed/<hash>.json` receipt. Because host-side `disposeSession` is unconditional, all provenance and quiescence checks are mandatory before invoking it. |
| `codex` | `glade-worker codex dispose --thread-id <uuid> --codex-home <abs> --run-dir <abs>` | `codex delete --force <UUID>` *(verified against `codex-cli 0.167.0`; version-gate in Stage 2)* | Bound strictly to the original `CODEX_HOME` recorded in `intent.json` / `completion.json`; verifies UUID matches `events.jsonl` `thread.started` and local completion receipt before calling `codex delete --force <UUID>` with scrubbed env. |
| `google` | `glade-worker google dispose --conversation-id <uuid> --run-dir <abs>` | `agy conversations clean --yes <id>` *(verified against `agy 1.6.3`; version-gate in Stage 2)* | Validates exact 36-char UUID matching `completion.json` (`conversationId`) and lineage lock (`owner.json` absent or dead PID); **never** invokes `agy conversations clean` with empty or wildcard args; verifies whether mirrored UI DB entries are cleaned and reports `partial_failure` if stale UI rows remain. |
| `claude` | `glade-worker claude dispose --session-id <uuid> --run-dir <abs>` | Scoped Rust file removal of verified `~/.claude/projects/<encoded-cwd>/<uuid>.jsonl` and optional `<uuid>/` subagent dir (matching `@anthropic-ai/claude-agent-sdk` `deleteSession` semantics without a 5.7 MB Node dependency) | **NEVER invoke `claude purge --yes <path>`** and **never touch `~/.claude.json` or sibling interactive session files**. Verifies exact UUID against `completion.json` / `intent.json`, dead worker PID/lock, and `.jsonl` user-message count + recent `mtime` so any session manually resumed via `claude --resume <uuid>` is skipped (`'still_active'` / `'unverified'`). Removes the enclosing `<encoded-cwd>` directory *only* when empty and positively proven to be a `glade-board` `worktrees/` or `runs/.../scratch` path. Full readable transcripts survive in `runs/` and on the Board. Fails closed (`'not_found'` / `'unverified'`) if a future Claude Code version changes its on-disk layout. |

#### Absolute no-interactive-deletion guarantee

No adapter, CLI, or reaper may ever delete a host session based on `cwd` heuristics, timestamp age alone, or project-wide purge commands. If positive local creation provenance cannot be established, or if host-side evidence indicates extra externally resumed turns or active clients, the adapter MUST return `'unverified'` or `'still_active'` (or `'unsupported'` where the harness lacks safe per-session deletion) and leave the host session completely untouched.

### 4. Stable resource identity, attempt leases, successor transfer, and supervisor reaper

#### Why resource manifests cannot be keyed by `threadId` or `threadKey`

In `packages/glade-board/src/ahp-runner.ts`, a linked Round 2 thread (`t2`) inherits Round 1's `threadKey` (`const threadKey = prevRef?.threadKey ?? safeThread`) so both threads share `<runsDir>/threads/<threadKey>/ahp-action-store`, while each round journals actions by its own `assignmentId`. Keying a resource manifest by `threadId` breaks across linked threads (`t1` and `t2` share one physical host session and one worktree directory); keying by inherited `threadKey` breaks if a thread splits or enters cold continuation with a fresh host session.

Instead, the supervisor maintains a local manifest store under `~/.local/share/glade-board/resources/` keyed by an immutable **`resourceId`** (UUID created when a fresh host session and/or workspace is provisioned) plus a secondary index by stable backend handle (`(backend, nativeSessionId)`).

```ts
export interface LocalResourceManifest {
  readonly version: 1
  readonly resourceId: string
  readonly backend: DelegationTarget['backend']
  readonly targetKind: 'colleague' | 'saved_assignment'
  readonly targetName: string
  readonly projectName: string
  readonly workspaceMode: 'worktree' | 'required' | 'none'
  /** Retained checkout or scratch path owned by glade-board (omitted for 'required'). */
  readonly ownedPath?: string | undefined
  /** Additional prior-scratch paths owned by glade-board (e.g., codex scratch(prior)). */
  readonly auxiliaryPaths?: readonly string[] | undefined
  /** All runs/ directories referenced by this lineage (protects google/codex lineage dirs from runs/ GC). */
  readonly referencedRunDirs: readonly string[]
  /** Pinned bare-repo ref (refs/glade/checkpoints/<id>) and last verified tree/base OIDs for warm reuse. */
  readonly pinnedCheckpointRef?: string | undefined
  readonly lastBaseOid?: string | undefined
  readonly lastTreeOid?: string | undefined
  readonly hostHandle: {
    readonly nativeSessionId?: string | undefined
    readonly actionStore?: string | undefined
    readonly actionRef?: ActionRef | undefined
    readonly runDir: string
    readonly codexHome?: string | undefined
  }
  readonly owner: {
    readonly threadId: string
    readonly assignmentId: string
    readonly attemptId: string
    readonly generation: number
    readonly leaseState: 'active' | 'retained' | 'transfer_pending' | 'reaping'
    readonly retainedAt?: string | undefined
    readonly consumedAt?: string | undefined
    readonly pendingSuccessorAssignmentId?: string | undefined
    readonly transferPendingSince?: string | undefined
  }
  readonly reapRetry?: {
    readonly attempts: number
    readonly nextRetryAt: string
    readonly lastError: string
  } | undefined
}
```

Manifests are registered in **two phases**: a provisional `leaseState: 'active'` record is written at claim time *before* `materialize_worktree()` or harness launch (so a mid-materialization crash never orphans an unmanifested directory), then updated atomically once `nativeSessionId` / `actionRef` / `pinnedCheckpointRef` / `lastTreeOid` are established.

#### Generation-checked atomic successor ownership transfer

A critical race exists in the window between a reviewer writing `glade.review@1` (`decision: 'needs_followup'`, `successorAssignmentId: nextId`) on thread `t1` and the worker claiming the next assignment—whether on a linked successor thread `t2` (`continueInLinkedTask`) or in place on `t1` (`continueOnThread`) (`packages/protocol/src/collaboration.ts`, `packages/glade-board/src/coordinator.ts`). If `t1` was already `consumed` near minute 59 of its grace window, a naïve reaper polling `t1` could dispose `res-<uuid>` right as `t2` is created.

Two layered invariants govern this transition cleanly:

1. **Board-level descendant fence (reaper precondition):** Mirroring Phase 1's `evaluateBoardLineage()` in `packages/glade-board/src/gc.ts`, `reapResources()` refuses to reap any resource whose owning thread carries a `needs_followup` review referencing a warm `successorAssignmentId`, or any transitive linked child thread that is not yet settled/expired—unless that successor explicitly declares `predecessor.mode === 'cold_start'` or pins a different machine (in which case the old machine's warm resource is released rather than pinned forever).
2. **Explicit `'transfer_pending'` + generation-checked atomic transfer:**
   - When `reapResources()` observes a bound `needs_followup` review whose successor has not yet been claimed, it transitions `retained → transfer_pending` (bumping `generation`, recording `pendingSuccessorAssignmentId` and `transferPendingSince`). A `transfer_pending` manifest never reaps for up to `24h`, after which it expires safely if the coordinator crashed between posting `glade.review@1` and creating the successor assignment.
   - When a warm continuation claims the successor assignment (`t2` or in-thread next round), the worker transitions `retained | transfer_pending → active`, bumping `owner.generation` (`gen → gen + 1`) and updating `owner.{threadId, assignmentId, attemptId}` under a per-resource advisory lock (`resources/.reap.lock` + per-manifest atomic rename).
   - Every reaper step snapshots `(resourceId, expectedGeneration)` before probing liveness and re-verifies `manifest.owner.generation === expectedGeneration` under lock before transitioning `leaseState` to `'reaping'`. A settled ancestor holding generation `g` can **never** reap a resource transferred to generation `g + 1`. (If a coordinator posts `needs_followup` *after* the reaper has already entered `'reaping'`, the subsequent `warm_resume` fails closed with `predecessor_resource_reaped` so the caller can explicitly retry with `--cold`.)

#### Supervisor reaper loop (`packages/glade-board/src/supervisor.ts`)

Add a startup sweep plus a periodic `reapResources()` pass (working default: every `5m`, also triggered promptly on local settlement/cancellation events) inside `runSupervisedWorkers()`, serialized against manual `glade-board gc` invocations via a shared advisory lock (`~/.local/share/glade-board/resources/.gc.lock`):

1. **Startup reconciliation:** On supervisor boot—alongside `sweepPersistedClaims()`—scan `resources/` manifests for any crashed `active`, `reaping`, or `retainWorktree` entries, verify liveness via `adapter.checkLiveness()`, and either resume idempotent reaping (for `leaseState === 'reaping'`, since Steps B–D are idempotent) or retain for reconciliation.
2. **Eligibility check:** Query Board thread dispositions fail-closed (if the Board is unreachable, skip Board-dependent reaping rather than guessing). A manifest is eligible when `targetKind !== 'saved_assignment'`, `leaseState === 'retained'` (or `transfer_pending` past its `24h` orphan timeout), no active warm successor or `needs_followup` review exists, and one of the three lifecycle triggers holds (explicit final settlement, `consumed` past `60m` from `glade.receipt@1.consumedAt`, or unsettled past `24h` from `retainedAt`).
3. **Strict teardown ordering:**
   - **Step A (Liveness gate):** Call `adapter.checkLiveness(handle)`. Proceed **only** on `'stopped'`.
   - **Step B (Host session first):** Call `adapter.disposeHostSession(handle, { dryRun: false })`. Disposing the host session *before* removing the workspace directory stops orphaned MCP child processes from holding open file handles (preventing Windows `EBUSY`/`EPERM` deletion failures) and avoids `ENOENT` storms inside VS Code (note Phase 1's `verify_workspace_for_disposal` in `profile.rs` already tolerates already-deleted leaf paths during recovery). If the outcome is `'partial_failure'`, update `reapRetry` with exponential backoff and stop; if `'still_active'` or `'unverified'`, abort reaping and leave the directory intact; if `'unsupported'` (e.g., if Claude lacks safe per-session deletion), proceed with Step C only for `glade-board`-owned worktree/scratch dirs while recording `hostDisposed: false` in the tombstone so operators have full visibility.
   - **Step C (Owned filesystem & pinned ref removal):** Remove `ownedPath`, `auxiliaryPaths`, and delete `pinnedCheckpointRef` from `git-cache/<slug>.git` (identified by `manifest.projectName`). Never remove the parent `runs/<assign>/<attempt>/` archive directory.
   - **Step D (Independent tombstone):** Append/write a compact tombstone record under `~/.local/share/glade-board/tombstones/` and remove the live manifest from `resources/`.
4. **No unmanifested age-deletion:** The reaper MUST NEVER age-delete arbitrary directories under `worktrees/` or `runs/` that lack positive manifest/journal ownership proof. Legacy pre-RFC 0009 directories remain handled through explicit operator-invoked `glade-board gc`.

### 5. `claimed`-task cancellation and worker-slot reclaim

To unblock concurrency-1 worker slots when a live delegated turn wedges—without breaking RFC 0003's `replay: 'never'` guarantee or risking accidental cross-session kills—extend cancellation across the protocol, coordinator, supervisor, and worker binary:

1. **Protocol (`packages/protocol/src/round.ts` and `packages/protocol/src/collaboration.ts`):**
   - Extend `GladeCancelV1.previousState` to `'ready' | 'claimed' | 'blocked'` (additive enum expansion within `@1`, with `previousBlockKind` omitted when `previousState === 'claimed'`).
   - Update **both** `selectCurrentRound()` (which currently rejects any `glade.cancel@1` whose `previousState !== 'ready'` without `previousBlockKind`) and `decideCancellation()` so coordinator cancellation of a `claimed` task is accepted when no terminal verdict or review has been recorded yet.
   - Keep explicit human/Board-owner CLI cancel (`glade-board cancel <threadId> --owner --reason <text>`) clean and unambiguous: rather than relaxing coordinator-origin provenance on `glade.cancel@1`, an authenticated Board owner invokes `board.tasks.cancel(threadId, reason)` directly (yielding `canceled_externally`, which already triggers `watchTaskCancellation` and immediate settlement reaping without requiring `--assignment-id` or agent origin headers).
2. **Race-safe Board cancellation ordering (`packages/glade-board/src/cancel.ts`):**
   - Because `worker.ts` only checks its lease on `held.renew()` and the final `held.block()` / `held.complete()`—not on `board.reply(verdict)` or `workerHandle.upload()`—a `claimed` task has no pre-post reserve fence like `ready` tasks' `cancel_pending` block. Posting `glade.cancel@1` *before* `board.tasks.cancel()` would risk a racing verdict landing in the middle and wedging the thread in `cancellation_pending`.
   - Therefore, for `claimed` tasks, `cancelRound()` MUST call `board.tasks.cancel(threadId, nativeReason)` **first** (immediately fencing the worker's lease server-side) and then append the immutable `noSync` `glade.cancel@1` audit frame (`idempotencyKey: ${threadId}:${assignmentId}:cancel`). If a caller crashes between the two calls, the task cleanly settles as `canceled_externally`; if a racing worker reply landed milliseconds earlier, `deriveDisposition()` already gives `task.state === 'canceled'` precedence over unclosed verdicts.
3. **Worker abort propagation, process-tree termination, and detached owner stop (`subprocess.ts`, `supervisor.ts`, `worker.ts`, `glade-worker`):**
   - `supervisor.ts` already subscribes to `raw.events()` via `watchTaskCancellation` and aborts `worker.ts`'s `controller.signal` on `task.canceled` (with `held.renew()` `409 claim_lost` as backup). Distinguish abort cause explicitly: **`task_canceled`** invokes hard stop and settlement disposal, whereas **supervisor shutdown/drain** MUST NOT kill a healthy detached AHP owner that crash-recovery can reconcile later.
   - Harden `packages/glade-board/src/subprocess.ts` (`runSubprocess`) to spawn native children (`claude`, `codex`, `google`) in their own process group (`detached: true` on Unix; Job Object / `taskkill /T /F` on Windows) and escalate `SIGTERM → bounded grace → SIGKILL` on `signal` abort so grandchildren holding stdio pipes can never stall `executeTurn()`.
   - For detached AHP owners (`ahp`), add `glade-worker action stop <store> <req.json>` invoked via `adapter.stopAttempt(handle)` on `task_canceled` abort: it verifies the owner's `FileLease` lifetime lock first (returning `'not_running'` if unheld to prevent OS PID-reuse hazards), writes a cooperative stop sentinel watched by `runtime.rs`'s `serve_until` loop so the owner exits cleanly (attempting host-side turn abort if supported by AHP, otherwise exiting cleanly and releasing its lock), and falls back to verified-PID termination only after a bounded grace timeout.
   - Wait for `stopAttempt()` (bounded timeout) and RFC 0008 desktop grant revocation before returning control to the worker claim loop. If `stopAttempt()` times out returning `'unverified'`, free the worker claim loop only after marking the manifest `'retained'` with a non-stopped warning so the reaper keeps polling `checkLiveness()` (which inspects both the local owner lock and host turn state) and disposes the session + worktree as soon as `'stopped'` is confirmed—never touching interactive sessions sharing the same `cwd`.

### 6. Bounded local disk GC, independent tombstones, and denylist retirement

1. **Compact independent ownership/tombstone store (`~/.local/share/glade-board/tombstones/`):**
   - Record minimal, bounded entries (`{ backend, nativeSessionId, resourceId, threadId, disposedAt, hostDisposed }`) independently of `runs/`.
   - Update `crates/glade-worker/src/sessions/copilot.rs` and `crates/glade-worker/src/sessions/claude_code.rs` to consult active `resources/` manifests plus the compact tombstone index instead of scanning every historical directory under `runs/`.
   - Once automatic disposal and tombstones are live across upgraded hosts, retire `copilot.rs`'s `runs/threads/*/ahp-action-store` filesystem walker (keeping `is_noise_cwd` as a defense-in-depth fallback for legacy pre-RFC 0009 sessions).
2. **Bounded `runs/` archive retention:**
   - Prune completed, tombstoned `runs/` directories older than a configurable retention window (working default: `30d`) and/or exceeding a configurable byte cap (oldest settled archives first), never deleting any directory listed in a live `resources/` manifest's `referencedRunDirs`.
3. **Bounded `git-cache/` eviction (gated on checkpoint portability):**
   - `git gc --auto` alone is insufficient because stale project bare clones and packed historical objects accumulate indefinitely. Once the checkpoint portability prerequisite in Section 2 is implemented and active synthetic commits are pinned under `refs/glade/checkpoints/*`, add a bounded `git-cache/` policy: run `git gc --prune=now` on unpinned objects and evict LRU bare clones whose projects have no active manifests or recent runs when `git-cache/` exceeds a configurable size cap.
4. **Supervisor and Board log rotation:**
   - Rotate `supervisor.stdout.log` / `supervisor.stderr.log` (configured in `crates/glade-worker/src/service/macos.rs` for launchd), `supervisor.log` (`crates/glade-worker/src/service/supervisor.rs`, `windows.rs`, `service/mod.rs`), and `board.log` (`packages/glade-board/src/local.ts`) using size-bounded rotation (for example, 10 MiB × 3 rotated files). Because renaming a file out from under a running launchd stdout/stderr redirect does not free disk space while the FD remains open, route supervised log writes through an in-process rotating sink inside `glade-worker service supervisor` / `supervisor.ts` (or use `copytruncate` where external redirection is unavoidable).
5. **Local Board database boundary (`board/local.db`) and write hygiene:**
   - `@vercel/board` owns the internal SQLite schema of `board/local.db` (`board_versions`, `a2_events`, cursors, and `log_index`). `glade-board` MUST NOT execute raw SQL `DELETE` statements against `@vercel/board`'s internal tables; local Board SQLite compaction/retention is explicitly outside RFC 0009 and tracked as an upstream `@vercel/board` capability if local-Board users need it.
   - `glade-board` owns write hygiene: empirical inspection of an 809 MiB `board/local.db` showed 99.9% (665 MiB) came from just two historical tasks trapped in a tight `claim ↔ release` loop (64,600+ `board_versions` snapshots each before `missing_workspace` / `constraint_mismatch` holds landed; every normal thread is 0.04–0.12 MiB). Workers must preserve bounded hold/backoff semantics so no failure mode can ever tight-loop `claim ↔ release` writes.
6. **Shared interactive VS Code Local Agent Host in v1:**
   - Keep delegating against the operator's existing interactive VS Code Local Agent Host in v1 rather than spawning an isolated VS Code host/profile per worker. With settled and dead-`cwd` sessions disposed automatically, steady-state delegated occupancy drops from 175+ dead-`cwd` zombies to ~1–3 valid-`cwd` sessions without duplicating VS Code authentication, extension installs, or BYOK provider configuration. In v1, AHP disposal relies on positive local provenance, held cross-store locks, passive `listSessions`/`events.jsonl` verification, and quiescent maintenance boundaries; a non-blocking upstream AHP feature request for an optional host-side idle/zero-client precondition on `disposeSession` is tracked separately alongside upstream `microsoft/vscode` `onDidRootConfigChange` bugs and BYOK startup readiness hardening.

## Drawbacks

- **Bounded warm footprint during grace and TTL windows:** Keeping worktrees and host sessions alive for `60m` after consumption or up to `24h` while awaiting review uses more transient disk space and keeps 1–3 delegated sessions visible in host storage longer than immediate teardown would. For repositories with large working trees, operators may want shorter project-level TTL overrides.
- **Cold continuation fidelity drop:** After a warm resource is reaped (or when moving across machines), Round N+1 cannot rely on the model's exact KV/prompt cache or verbatim unpersisted reasoning state. It depends on the quality of `coldContextDigest` and the portable Git checkpoint, which will occasionally cost extra tokens as the fresh session re-reads changed files.
- **Claude on-disk layout coupling:** Scoped Rust `glade-worker claude dispose` avoids a 5.7 MB `@anthropic-ai/claude-agent-sdk` dependency and cleans empty `glade-board` scratch/worktree project directories, at the cost of coupling to Claude Code's internal `~/.claude/projects/<encoded-cwd>/<uuid>.jsonl` layout. Because disposal verifies exact UUID provenance and fails closed (`'not_found'` / `'unverified'`), layout changes in future Claude Code versions degrade safely rather than risking wrong-file deletion, and can be swapped for a native `claude` CLI verb if Anthropic ships one.
- **Added local state machine in the supervisor:** Introducing `resources/` manifests, generation-checked ownership transfers, `tombstones/`, and a periodic reaper adds stateful local bookkeeping to `supervisor.ts` that must remain resilient to crashes, partial writes, and concurrent manual `glade-board gc` invocations.
- **Continued coupling to the shared VS Code Agent Host:** Keeping the shared interactive host in v1 avoids duplicating auth and extensions, but leaves delegated AHP turns sharing one host process with interactive VS Code chats whenever upstream `microsoft/vscode` host bugs occur.

## Rationale and Alternatives

### Alternative 1: Per-attempt immediate teardown with ephemeral harness flags (`--ephemeral` / `--no-session-persistence`)

The simplest way to eliminate host-state leakage is to keep `executor.ts`'s `finally` deletion of `worktreeDir` (moving it just after checkpoint upload in `worker.ts`) and run every backend with ephemeral or no-persistence flags (`--no-session-persistence`, `--ephemeral`, or immediate post-turn `disposeSession`). That design needs no `resources/` manifest, no generation-checked successor transfer, and no 60m/24h reaper timers.

This alternative is genuinely cleaner on single-round tasks, which make up 85% of observed threads. What tips the decision against it is the other 15%—the multi-round code-review and iterative-implementation threads that represent the hardest, highest-value delegated work. Empirical measurement of 194 local AHP threads showed that **94% of follow-ups arrive within 40 minutes** (median 9–12 minutes). Ephemeral per-attempt teardown throws away Round 1's full conversation memory, tool context, and prompt cache on *every single follow-up*, forces a cold checkpoint rebuild and synthetic digest on every Round 2, and turns iterative colleague collaboration into a sequence of amnesiac one-shots. Meanwhile, warm-until-settled already achieves near-zero steady-state leakage (~1–3 live valid-`cwd` sessions) while preserving warm continuation for 94% of real follow-ups and falling back cleanly to cold continuation only after expiry or machine change.

### Alternative 2: Dedicated isolated VS Code Agent Host or profile per worker

Another compelling design is launching a dedicated VS Code `--user-data-dir` (or isolated Agent Host process) exclusively for `glade-board` workers. Complete isolation prevents delegated bursts from touching the operator's interactive `agent-host.db`, eliminates any risk of deleting an interactive chat during cleanup, and makes nuke-on-exit trivial.

We reject isolated hosts for v1 because the operational cost is high and the empirical diagnosis showed it solves the wrong bottleneck. Isolating `--user-data-dir` duplicates VS Code sign-in, GitHub Copilot / organization policy enrollment, extension installation, and BYOK model configuration on every machine—creating a second editor environment operators must maintain and re-authenticate. More importantly, our trace of the 99.25-second `listSessions` stall showed the contention was caused by **175 leaked dead-`cwd` zombie sessions** accumulating over weeks, not by 1–3 active valid-`cwd` sessions sharing the host. Fixing lifecycle disposal eliminates the zombie problem directly across all four backends (whereas an isolated VS Code profile only helps AHP), and isolated host profiles remain cleanly additive later if high-concurrency fleets ever need them.

### Alternative 3: Wait for upstream harness GC or rely solely on manual `glade-board gc`

A minimal-effort alternative is to stop after Phase 1: keep `glade-board gc` as an on-demand operator command, wait for VS Code, Claude Code, Codex, and Antigravity to add native TTL garbage collection, and patch only the `worktree` Round 2 crash locally.

This fails on three structural counts. First, **no upstream harness understands Board thread settlement**, linked successors (`needs_followup`), or RFC 0007's `read-to-settle` consumption grace window—upstream TTLs would either expire sessions prematurely mid-review or keep dead-`cwd` sessions around for days. Second, manual `glade-board gc` does not fire automatically on settlement, does not solve the `claude`/`codex`/`google` leakage, does not unblock wedged `claimed` tasks, and does not enforce checkpoint portability before disk pruning. Third, relying on manual operator hygiene guarantees that dead-`cwd` zombies and multi-gigabyte `runs/` / `git-cache/` / log growth will silently recur on every workstation.

## Prior Art

- **Phase 1 Lifecycle Relief (PR #39, commit `43ba3a3`):** Established `glade-worker action dispose`, positive local provenance verification, passive `listSessions` + local Copilot `events.jsonl` verification for `copilotcli`, durable `.disposed/` receipts, collision-free `worktree.rs` naming, and conservative `glade-board gc`.
- **[RFC 0003](0003-board-mediation-and-delegation.md):** Fenced leases (`epoch`, `token`), `replay: 'never'`, and immutable protocol frames as authority over Board task state.
- **[RFC 0005](0005-worktree-checkpoints.md):** Supervisor-owned bare cache clones, `.git`-free checkouts, and thin Git bundle checkpoints (whose per-attempt teardown wording RFC 0009 amends).
- **[RFC 0007](0007-read-to-settle-and-delegation-provenance.md):** Self-settling `board_inspect(role: 'owner')` consumption receipts (`glade.receipt@1`) that anchor the `60m` warm grace window.
- **[RFC 0008](0008-lease-bound-desktop-grants-and-human-handoff.md):** Attempt-scoped revocation barriers and `watchTaskCancellation` wiring in `worker.ts` / `supervisor.ts` that must remain strictly per-attempt even under warm session reuse.
- **Monotonic generation-checked lease transfers:** Standard distributed resource-ownership pattern preventing a stale settled owner from reaping a resource already transferred to a successor.

## Unresolved Questions

All four Stage 1 design questions were resolved during Design Steering (`1→2`) and folded into the specification above:

- **Claude per-session deletion:** Resolved in favor of scoped Rust `glade-worker claude dispose` (exact UUID `.jsonl` + `<uuid>/` subagent dir + empty `glade-board`-owned scratch/worktree project dir `rmdir`, guarded by dead-PID and user-turn-count/`mtime` checks so externally resumed sessions are never touched and readable history remains preserved in `runs/` and on the Board).
- **`board/local.db` retention and compaction:** Resolved as explicitly out of RFC 0009's SQL GC scope (`@vercel/board` owns `board_versions` / `a2_events` and any upstream compaction API), while codifying `glade-board`'s `claim ↔ release` write-hygiene invariant.
- **Checkpoint portability mechanism:** Resolved in favor of shared **multi-hop chain hydration** (extracting `checkpoint-cli.ts`'s existing chain resolver for both `fetch` and `executor.ts` cold materialization) paired with `refs/glade/checkpoints/*` pinning.
- **AHP `disposeSession` concurrent interactive client race:** Resolved as non-blocking for v1 (relying on positive local provenance, held cross-store locks, passive `listSessions`/`events.jsonl` verification, and quiescent boundaries, with an upstream AHP idle-precondition request tracked separately).

Stage 2 implementation status (PRs #45–#49):

- **All 5 Stage 2 slices shipped on `main`:** multi-hop checkpoint hydration & retention barrier (#45), explicit cold-start disposition & 4-backend fail-closed warm parity (#46), exhaustive `ProviderBackendAdapter` + `claude`/`codex`/`google` native dispose seams with temp-home integration tests (#47), `resources/` manifests, atomic generation-checked successor transfer, supervisor reaper, independent `tombstones/`, and bounded `runs/` (`30d` / `1 GiB`), `git-cache/` (`2 GiB`), and log rotation (`10 MiB × 3`) (#48), and race-safe `claimed`-task cancellation, `--owner` cancel, process-group termination, and cooperative `glade-worker action stop` (#49).
- **Stage 3 (`available → recommended`) observation items:** confirm the default `1 GiB` `runs/` and `2 GiB` `git-cache/` byte caps and live supervisor reaper cadence hold up across multi-day real-world dogfooding before freezing to Stage 4 and adding `amended_by: [0009]` to [RFC 0005](0005-worktree-checkpoints.md).

## Future Possibilities

- **Opt-in isolated VS Code Agent Host / profile tier:** For dedicated headless worker machines running high-concurrency AHP fleets without an interactive user, an opt-in `[ahp].isolated_profile` mode could layer cleanly on top of `ProviderBackendAdapter` without changing the lifecycle contract.
- **Fleet-wide storage and resource telemetry:** Projecting per-machine warm resource counts, disk usage (`runs/`, `git-cache/`, logs), and `partial_failure` / `unsupported` disposal counters onto `delegation/workers` presence so Workbench can surface storage pressure across macOS and Windows peers.
- **Upstream VS Code Agent Host reliability fixes:** Tracking upstream `microsoft/vscode` fixes for `onDidRootConfigChange` bursts and BYOK startup readiness hardening outside RFC 0009, complementing the host cleanliness delivered here.
