# Host-Session & Local Resource Lifecycle

Normative present-tense specification for delegated host-session disposal, warm workspace retention, explicit cold-start continuation, `claimed`-task cancellation and slot reclaim, and bounded local storage GC across `@gladeai/glade-board-protocol`, `@gladeai/glade-board`, and `glade-worker`. Companion to [Board Mediation & Cross-Agent Delegation](board-mediation.md).

---

## 1. Three Independent Lifetimes

Delegated execution separates three resource lifetimes that previously conflicted:

1. **Interactive harness state** — session records inside VS Code's `agent-host.db` and `agentSessionData/`, `~/.copilot/`, `~/.claude/projects/`, `~/.codex/state_5.sqlite` and rollouts, and `~/.gemini/antigravity-cli/`. Delegated sessions remain in host storage only while the thread is active or warm for a follow-up, and are disposed automatically on settlement, consumption-grace expiry, or idle TTL.
2. **Durable readable archive** — `glade-board`'s audit artifacts under `~/.local/share/glade-board/runs/` (`record.json`, `events.jsonl`, `final.txt`), the Board thread, and uploaded `.bundle` checkpoints. Archives follow bounded retention (`30d` / `1 GiB` default) independently of host sessions. Compact ownership and tombstone records live outside `runs/` under `resources/` and `tombstones/` so pruning archives never resurfaces delegated sessions in interactive session listings.
3. **Continuation warmth** — the paired live host session and retained local workspace or scratch directory (`worktrees/<slug>` or `runs/.../scratch`). Warmth persists through settlement or TTL expiry, then transitions explicitly to a verified cold-start disposition backed by portable checkpoints.

---

## 2. Retention Barrier & Multi-Hop Checkpoint Portability

### Turn-Exit Retention Barrier (`worker.ts`, `executor.ts`, `ahp-runner.ts`)

`executor.ts` does not delete `workspaceMode: 'worktree'` directories inside `executeTurn()`'s `finally` block. Instead, every execution result (`terminal`, `uncertain`, `not_sent`) returns a `WorktreeRetentionHandle` and `ResourceLeaseRef` to `worker.ts`:

- `worker.ts` uploads the outbound `.bundle` checkpoint and publishes `glade.verdict@1` (or `needs_reconciliation` hold) **before** transitioning the resource manifest from `'active'` to `'retained'`.
- All `uncertain` return paths in `ahp-runner.ts` set `retainWorktree: true` so a checkout is never deleted out from under a potentially running detached `action owner`.
- Only disposable non-warm failures (`retain: false`) delete the worktree and unpin its ref after turn exit.

### Multi-Hop Checkpoint Chains & Bare-Cache Pinning (`checkpoint-chain.ts`, `worktree.rs`)

Because Round N+1 may export a thin incremental bundle whose base commit is Round N's synthetic checkpoint commit (which does not exist on `origin`), portable cold materialization requires the full ancestor chain:

- `resolveCheckpointChain()` (`packages/glade-board/src/checkpoint-chain.ts`) walks `project.inputCheckpoint` and predecessor `verdict.checkpoint` hops across both in-thread rounds and linked `predecessor.threadId` tasks in oldest-to-newest order, shared by `glade-board checkpoint fetch` and `executor.ts`.
- `glade-worker worktree materialize` accepts repeated `--bundle-chain <path>` flags to unbundle and apply ancestor commits in order before checking out the target tree, and `--pin-ref <refs/glade/checkpoints/<id>>` to protect synthetic checkpoint commits in `git-cache/<slug>.git` from `git gc`.
- `glade-worker worktree unpin` deletes the pinned ref during resource teardown. After a refused export, `lastBaseOid` and `lastTreeOid` still describe that pinned base; `failedExportTreeOid` separately identifies the local, unexported snapshot, if available.

---

## 3. Warm Reuse vs. Explicit Cold-Start Continuation

### Protocol Contract (`packages/protocol/src/collaboration.ts`)

`GladeAssignmentV1.predecessor` carries an explicit execution mode:

| Field | Values / Constraint | Meaning |
| --- | --- | --- |
| `predecessor.mode` | `'warm_resume'` \| `'cold_start'` (defaults to `'warm_resume'` when omitted) | Declares whether Round N+1 must resume the live host session in place or start a fresh session from durable context. |
| `predecessor.conversationRef` | Required for `'warm_resume'`; forbidden when `mode === 'cold_start'` | Live native session handle. Schema validation rejects contradictory `cold_start` + `conversationRef` payloads. |
| `predecessor.coldContextDigest` | Bounded UTF-8 string (`<= 2,000` chars) | Compact summary of prior rounds, verified verdict previews, and checkpoint context injected into a fresh cold-start prompt. |

### Four-Backend Fail-Closed Predecessor Parity (`predecessor.ts`, `coordinator.ts`)

- **Warm continuation (`mode: 'warm_resume'`):** `executor.ts` checks `worktree-state.json` / manifest ownership, verifies that the retained checkout still exists, and validates native predecessor presence across all four backends (`ahp`, `codex`, `claude`, `google`). `verifyWorktreeTree` checks against the checkpoint tree, or the local `failedExportTreeOid` after an export refusal on the same base. A changed base or subsequent edits to that snapshot fail closed with `worktree_drift_detected`. Missing or reaped warm sessions or worktrees fail closed with `error: 'predecessor_resource_reaped'` (`kind: 'not_sent'`, terminal `failed` verdict) rather than silently falling back to an unacknowledged cold prompt.
- **Explicit cold continuation (`mode: 'cold_start'`):** Requested via `glade-board review --cold` / `--machine <id>` or MCP `board_review({ cold: true, machine })`, or selected automatically when continuing after a warm resource has been reaped or across machines. `verifyColdStartPredecessor()` verifies provenance without requiring a live native session handle, hydrates the full multi-hop `inputCheckpoint` chain into a fresh worktree, and injects `coldContextDigest` into the turn brief.

---

## 4. Exhaustive `ProviderBackendAdapter` & Per-Backend Disposal Seams

`PROVIDER_ADAPTERS` (`packages/glade-board/src/backend-adapters.ts`) is compile-time exhaustive over `DelegationTarget['backend']` (`ahp`, `claude`, `codex`, `google`):

| Method | Return Contract | Responsibility |
| --- | --- | --- |
| `executeTurn(ctx)` | `Promise<TurnExecutionResult>` | Dispatches the backend turn and returns a discriminated `'terminal' \| 'uncertain' \| 'not_sent'` outcome. |
| `checkLiveness(handle, opts)` | `'alive' \| 'stopped' \| 'unverified'` | Tri-state liveness gate checked before any teardown. Only `'stopped'` permits reaping. |
| `disposeHostSession(handle, opts)` | `'eligible' \| 'disposed' \| 'not_found' \| 'still_active' \| 'unsupported' \| 'unverified' \| 'partial_failure'` | Scoped per-session disposal verified against positive local provenance; `saved_assignment` targets are always excluded (`'unsupported'`). |
| `stopAttempt?(handle, opts)` | `'stopped' \| 'not_running' \| 'unverified'` | Optional cooperative stop invoked on confirmed `task_canceled` (implemented by `ahpAdapter` via `glade-worker action stop`). |

### Native Rust Disposal Subcommands (`crates/glade-worker`)

| Backend | Command | Scoped Cleanup & Safety Guards |
| --- | --- | --- |
| `ahp` | `glade-worker action dispose <store> <req.json>` | Holds action reservation lock, verifies positive local provenance, checks live cache + passive `listSessions` / `~/.copilot/session-state/<uuid>/events.jsonl` turn-count and `session.shutdown` evidence, invokes AHP `disposeSession`, and writes durable `.disposed/` receipts. |
| `claude` | `glade-worker claude dispose <req.json>` | Deletes only the exact delegated `<uuid>.jsonl` and `<uuid>/` subagent dir under `~/.claude/projects/<encoded-cwd>/`, plus `rmdir` on empty `glade-board`-owned scratch/worktree project dirs; guards with dead-PID and user-turn-count/`mtime` checks so interactive siblings and externally resumed sessions are never touched. |
| `codex` | `glade-worker codex dispose <req.json>` | Verifies stopped execution and provenance, deletes the delegated `source='exec'` thread from `~/.codex/` (via CLI / SQLite + rollout cleanup) without touching interactive threads. |
| `google` | `glade-worker google dispose <req.json>` | Verifies `owner.json` absence (stopped lineage) and provenance, then disposes the delegated Antigravity conversation ID while leaving `runs/` archives intact. |

---

## 5. Resource Manifests, Atomic Transfer & Supervisor Reaper

### Manifests & Generation-Checked CAS (`packages/glade-board/src/resources.ts`)

Every delegated colleague attempt registers a JSON manifest under `~/.local/share/glade-board/resources/<resourceId>.json` in two phases (provisional registration before harness spawn, finalized with resolved `hostHandle` and `pinnedCheckpointRef` on turn exit):

- **States (`owner.leaseState`):** `'active'` -> `'retained'` -> `'transfer_pending'` (when a bound warm `needs_followup` successor review is observed) -> `'active'` (after atomic generation-incremented transfer to Round N+1) or `'reaping'` -> deleted + tombstoned.
- **Generation fencing:** Every mutation uses generation-checked compare-and-swap (`owner.generation + 1`). A settled ancestor round cannot overwrite or reap a resource whose generation has already transferred to a successor.
- **Shared advisory lock:** Automatic reaping and manual `glade-board gc` serialize via `~/.local/share/glade-board/resources/.gc.lock`.

### Supervisor Reaper (`supervisor.ts` + `resources.ts`)

`runSupervisedWorkers()` runs `reapResources()` at startup (with `startupRecovery: true` to recover crashed `'active'` or interrupted `'reaping'` manifests) and every `5m` (`DEFAULT_REAP_INTERVAL_MS`):

1. **Eligibility (fail-closed when Board is unreachable):**
   - `targetKind !== 'saved_assignment'`
   - Immediate teardown on explicit final settlement (`accepted`, `rejected`, `canceled_by_coordinator`, `canceled_externally`), unless a pending warm `needs_followup` successor transitions the manifest to `'transfer_pending'`.
   - `consumed` (`glade.receipt@1`) after `60m` grace (`DEFAULT_CONSUMPTION_GRACE_MS`).
   - Unsettled retained resources or orphaned `'transfer_pending'` manifests after `24h` (`DEFAULT_IDLE_TTL_MS` / `DEFAULT_TRANSFER_PENDING_TTL_MS`).
2. **Strict Host-First Teardown Ordering:**
   - **Step A (Liveness gate):** `adapter.checkLiveness()` must return `'stopped'`; CAS manifest to `'reaping'`.
   - **Step B (Host session first):** `adapter.disposeHostSession()` runs **before** deleting any workspace directory so orphaned MCP child processes exit cleanly (avoiding Windows `EBUSY`/`EPERM` and VS Code `ENOENT` storms). `'partial_failure'` backs off exponentially up to `MAX_REAP_RETRY_ATTEMPTS = 5`; `'still_active'` / `'unverified'` aborts teardown.
   - **Step C (Owned filesystem & pinned ref):** Removes `ownedPath` (never for `workspaceMode: 'required'`), `auxiliaryPaths`, and `pinnedCheckpointRef` from `git-cache/<slug>.git`. Protected parent archive directories under `runs/` are never deleted here.
   - **Step D (Independent tombstone):** Appends a compact record (`{ version: 1, backend, nativeSessionId?, resourceId, threadId, disposedAt, hostDisposed }`) to `~/.local/share/glade-board/tombstones/index.jsonl` and deletes the manifest.

### Independent Session-Listing Filtering (`crates/glade-worker/src/sessions/`)

`sessions/paths.rs`, `sessions/copilot.rs`, and `sessions/claude_code.rs` load delegated session IDs from active `resources/*.json` manifests and `tombstones/index.jsonl` alongside legacy `runs/` evidence and `is_noise_cwd`, ensuring pruned `runs/` archives never resurface delegated worker turns in interactive session views.

---

## 6. `claimed`-Task Cancellation & Worker-Slot Reclaim

- **Coordinator cancellation (`packages/protocol/src/round.ts`, `packages/glade-board/src/cancel.ts`):** `GladeCancelV1.previousState` accepts `'ready' | 'claimed' | 'blocked'`. For `claimed` tasks, `cancelRound()` executes `cancel_claimed` first — calling `board.tasks.cancel(threadId, claimedNativeCancelReason(assignmentId, reason))` to fence the worker's lease server-side — and then `post_claimed_audit` to append the `noSync` `glade.cancel@2` frame (`previousState: 'claimed'`; reducers accept both `@1` and `@2`). Retries converge idempotently and classify as `canceled_by_coordinator`. Reserve races (`ready -> claimed` mid-reserve and `claim-after-post`) remain fail-closed.
- **Direct owner cancellation (`--owner`):** `glade-board cancel <threadId> --owner --reason <text>` (`coordinator.cancelAsOwner`) cancels directly as the authenticated Board owner without relaxing coordinator provenance on `glade.cancel@1`, classifying as `canceled_externally` and triggering immediate worker abort and settlement reaping.
- **Process-group termination (`subprocess.ts`):** `runSubprocess()` spawns Unix children in their own process group (`detached: true`) and sends `SIGTERM` to `-pid` on `AbortSignal`, escalating to `SIGKILL` after 3s (and `taskkill /T /F /PID` on Windows).
- **Cooperative AHP detached-owner stop (`action/runtime.rs`, `worker.ts`):** `glade-worker action stop <store> <req.json>` probes `owner-*.lock` first (returning `not-running` when unheld to avoid OS PID-reuse kills), writes a `.stop` sentinel polled by `runtime::serve()` for cooperative exit, and falls back to verified-PID termination only if the lock remains held past `grace_ms`. `worker.ts` invokes `adapter.stopAttempt()` **only** when cancellation is confirmed (`task_canceled`), leaving detached owners alive on supervisor drain/shutdown for crash-recovery reconciliation.

---

## 7. Bounded Local Storage GC & Write Hygiene

`pruneLocalStorage()` (`packages/glade-board/src/resources.ts`) runs alongside the periodic supervisor reaper:

| Store | Default Limit | Policy |
| --- | --- | --- |
| `runs/` | `30d` (`DEFAULT_RUNS_RETENTION_MS`) and `1 GiB` cap | Prunes oldest settled run directories while strictly protecting every directory listed in any live manifest's `referencedRunDirs` or `actionStore`. |
| `git-cache/` | `2 GiB` cap | Runs `git gc --prune=now` on unpinned objects (preserving `refs/glade/checkpoints/*`) and evicts LRU bare clones for inactive projects when over cap. |
| Logs (`supervisor.stdout.log`, `supervisor.stderr.log`, `board.log`, `supervisor.log`) | `10 MiB` × 3 rotations (`DEFAULT_MAX_LOG_BYTES`, `DEFAULT_LOG_ROTATIONS`) | Rotates via FD-safe `copytruncate` in `resources.ts` (for launchd-redirected stdout/stderr and `board.log`) and in-process rotation in `crates/glade-worker/src/service/supervisor.rs` (for `supervisor.log`). |
| `board/local.db` | Owned by `@vercel/board` | `glade-board` never runs raw SQL `DELETE` statements against `@vercel/board`'s internal SQLite schema; workers preserve bounded hold/backoff semantics (`missing_workspace`, `constraint_mismatch`) so no failure mode can tight-loop `claim <-> release` writes. |
