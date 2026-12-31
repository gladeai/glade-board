# Board Mediation & Cross-Agent Delegation

Normative present-tense specification for `@gladeai/glade-board-protocol` (re-exported at `@gladeai/glade-board/protocol`), `@gladeai/glade-board`, and `glade-worker` inside [`gladeai/glade-board`](https://github.com/gladeai/glade-board).

---

## 1. Layer & Package Split

| Layer | Package / Binary | Responsibility |
| --- | --- | --- |
| **Pure protocol** | `@gladeai/glade-board-protocol` | Browser-safe, zero-Node.js contracts: `BoardHandle`, `defineProtocol` (see [Typed Board Protocols](board-protocols.md)), `gladeDelegationProtocol` (`glade.*@1`), `multiSeatPanelProtocol` (`panel@1`), `gladeDesktopProtocol` (`glade-desktop.*@1`), `sessions` schemas, and pure round decisions (`selectCurrentRound`, `decideDispatch`, `decideRecovery`, `decideConsumption`, `decideCancellation`, `deriveDisposition`). |
| **Board coordinator & supervisor** | `@gladeai/glade-board` | Node `>= 24` runtime projecting `BoardHandle` onto [`@vercel/board`](https://vercel.com/docs/board): schema registration, owner-verified record channels (`records.ts`), supervised worker loops, Board SSE `sessions/rpc` wakeups, `BoardCoordinator`, `listBoardThreads` summaries, desktop runtime host / stdio MCP shim / local handoff IPC & audit WAL (`desktop-runtime.ts`, `desktop-shim.ts`, `desktop-ipc.ts`, `desktop-wal.ts`), projected web inspector, CLI, and stdio MCP server (`glade-board mcp`). |
| **Optional browser broker** | `@gladeai/glade-board-desktop` | Dynamically loaded Node runtime (`packages/desktop`) owning dedicated Chrome profiles, browser-level CDP `Fetch` origin fencing, embedded `@playwright/mcp` tool/argument allowlisting, and blind human handoffs when `[desktop].mode != "off"`. See [Lease-Bound Desktop Grants & Human Handoff](desktop-grants.md). |
| **Native machine engine** | `glade-worker` (`crates/glade-worker`) | Authoritative Rust engine distributed via lockstep `@gladeai/glade-board-<os>-<arch>` packages. Sole parser and resolver for `targets.toml` (including `[desktop]` policy) and billing/project policies (`glade-worker config load\|resolve --json`), `doctor` probes (including desktop feature attestation), environment scrubbing, harness execution and per-attempt desktop MCP injection (VS Code AHP, Claude Code, Antigravity, Codex), and Git worktree checkpoints. |

`targets.toml` and billing policy resolution MUST NOT be duplicated in TypeScript. If `glade-worker` is unavailable, config loading and colleague resolution fail explicitly rather than falling back to a divergent implementation.

---

## 2. Protocol Frames & Authority

Author-immutable validated message blocks carry protocol authority. Message labels (e.g., `glade.decision`, `glade.machine`) are routing and indexing hints only and never override block state. `readCollaborationThread` records schema, version, dangling-review, and self-review anomalies as explicit `diagnostics`.

| Schema | Posted By | `noSync` | Idempotency Key | Authoritative Meaning |
| --- | --- | --- | --- | --- |
| `glade.assignment@1` | Coordinator (task root or round reply) | `false` | `<assignmentId>` (root) / `<assignmentId>:inplace` (in-place round) | Defines the round's task contract: project, workspace mode, target profile & constraints, provenance (`origin`), `reviewer`, `reviewPolicy`, `predecessor`, and `inputCheckpoint`. |
| `glade.delivery@1` | Worker (holding active claim) | `true` | `<assignmentId>:<attemptId>:delivery:<transportState>` | Attests transport progression (`started`, `not_sent`, `sent_unanswered`, `answered`) with machine, host, account, and model attestation. |
| `glade.verdict@1` | Worker (lease-fenced) | `false` | `<assignmentId>:<attemptId>:verdict:<contributionId>` | Records terminal worker outcome (`completed_turn`, `interrupted`, `failed`, `constraint_mismatch`), `contributionId`, `hasWrittenReply`, optional `checkpoint`, and optional `verdictAttachment`. |
| `glade.receipt@1` | Coordinator (read-to-settle) | `true` | `<assignmentId>:<verdictMessageId>:receipt` | Records that the owning coordinator read a `completed_turn` verdict with a written reply (`reviewer: 'coordinator'`). |
| `glade.review@1` | Reviewer (human or coordinator, never self) | `false` | `<assignmentId>:<verdictMessageId>:review` | Independent judgment (`accepted`, `rejected`, `needs_followup`) bound to `verdictMessageId` and `contributionId` (omitting `decision` so conflicting reviews collide). |
| `glade.steer@1` | Coordinator | `false` | Caller/round-scoped | In-flight or follow-up steering directive evaluated by `evaluateSteer`. |
| `glade.cancel@1` | Original coordinator author | `true` | `<threadId>:<assignmentId>:cancel` | Coordinator abandonment proof bound to `assignmentId`, `previousState`, `previousBlockKind`, optional `verdictMessageId`/`attemptId`, and coordinator `origin`. |

---

## 3. Task Lifecycle & Hold Authority

Board task state coordinates scheduling and mutual exclusion; protocol blocks record immutable execution and judgment evidence.

| Board State | `blockKind` | Who Enters | Fencing Required | Meaning & Allowed Next Transitions |
| --- | --- | --- | --- | --- |
| `ready` | — | Coordinator (`createAssignment`, `continueOnThread`, `unblock`) or Worker (`release`) | Claim release requires lease proof | Queued for an eligible worker to `claim`, or for the owning coordinator to reserve via `cancel_pending`. |
| `claimed` | — | Worker (`tasks.claim`) | Grants `{ epoch, token, expiresAt }` | Single active worker holds an exclusive lease. Worker renews from `expiresAt`; lease-fenced `block`/`complete`/`fail`/`release` required. |
| `blocked` | `awaiting_review` | Worker (`postVerdictAndHold` / `recoverClaim`) | Lease-fenced | Worker recorded a verdict (`completed_turn` or `failed`) and yielded to independent review, read-to-settle consumption, or cancellation (for `failed` verdicts only). |
| `blocked` | `needs_reconciliation` | Worker (on `uncertain` delivery or `replay: 'never'` recovery) | Lease-fenced | Blind re-dispatch is forbidden. The owning supervisor can harvest an exact retained AHP result; otherwise a human/coordinator must inspect or abandon via `glade.cancel@1`. |
| `blocked` | `missing_workspace` | Worker (when `workspaceMode: 'required'` and no local checkout) | Lease-fenced | Eligible worker has no local workspace path for the project; operator may configure workspace and `unblock`, or coordinator may cancel. |
| `blocked` | `cancel_pending` | Owning coordinator (Phase 1 of `cancelRound`) | Owner-level `tasks.block` | Atomically excludes workers from claiming a `ready` task while Phase 2 (`glade.cancel@1`) and Phase 3 (`tasks.cancel`) complete. `assertNotCanceling` forbids `unblock` or round mutations. |
| `completed` | — | Coordinator (`recordReviewAndSettle` on `accepted`, `settleConsumedThread` on `glade.receipt@1`) or Worker (`auto_complete`) | Lease-fenced | Task scheduling is closed. A post-read `glade.review@1` (`rejected` or `accepted`) MAY still be appended on a read-settled thread without mutating Board state. |
| `failed` | — | Coordinator (`recordReviewAndSettle` on `rejected`) or Worker (`constraint_mismatch`) | Lease-fenced | Terminal failure. Distinguished in projections by whether a `rejected` review exists (`rejected`) or not (`worker_failed`). |
| `canceled` | — | Coordinator (Phase 3 of `cancelRound`) or external Board operator | Owner-level `tasks.cancel` | Abandoned. Excluded from `active` and `open` queries; visible in `recent` and `canceled`. Never treated as a review decision. |

---

## 4. Replay & Fencing Invariants

1. **Explicit fencing proofs:** `tasks.claim` returns `{ taskId, epoch, token, expiresAt, held }`. Workers persist claim proofs on disk (`FileClaimStore`) before touching the thread and remove them only after convergence completes.
2. **Lease-fenced terminal writes:** Workers re-verify lease ownership (`held.renew`) immediately before publishing `answered` or `glade.verdict@1`. A lost lease aborts publication (`status: 'lease_lost'`) so an expired worker cannot overwrite a newer attempt.
3. **`replay: 'never'` enforcement (`decideDispatch`):** `selectCurrentRound(view)` scopes deliveries, verdicts, receipts, reviews, and cancellations to the latest `glade.assignment@1`. `decideDispatch(round)` allows execution ONLY when:
   - no `glade.verdict@1` exists for the current `assignmentId`, AND
   - every existing `glade.delivery@1` attempt for the current `assignmentId` settled in `transportState: 'not_sent'`.
   Any attempt remaining in `started`, `sent_unanswered`, or `answered` blocks re-dispatch with `reason: 'uncertain_delivery'`.
4. **Strict target, machine, workspace, and domain boundaries:** Workers release tasks pinned to another `machine`, enforce `[projects.*].allowed_domains` and `checkTargetConstraints` before invoking any harness, resolve workspaces strictly from `[projects.*].workspace` (never falling back to `$HOME`), scrub conflicting API-key and endpoint environment variables, and emit a `constraint_mismatch` verdict + `failed` task state on mismatch rather than silently substituting models, accounts, or workspaces.

---

## 5. Discriminated Runner Outcomes & Unified Partial-Write Recovery

All execution backends (`native-runner.ts`, `ahp-runner.ts`, `executor.ts`) return a discriminated `TurnExecutionResult` to `worker.ts` rather than encoding transport uncertainty in ad-hoc error strings:

| `kind` | Transport Meaning | Worker Action |
| --- | --- | --- |
| `'not_sent'` | Harness was never dispatched (spawn failure, pre-dispatch rejection, missing binary/auth, or `constraint_mismatch`). | Records `glade.delivery@1` (`transportState: 'not_sent'`). If `retryable: true`, releases the claim (`status: 'released_not_sent'`) so a healthy worker can cleanly claim and dispatch under `replay: 'never'`. Otherwise posts a `failed` or `constraint_mismatch` verdict and holds/fails. |
| `'uncertain'` | Request may have reached the remote harness (timeout, dropped connection, mid-turn process kill) and cannot be safely replayed. | Records `glade.delivery@1` (`transportState: 'sent_unanswered'`) and holds the task in `needs_reconciliation`. |
| `'terminal'` | Harness finished with a definitive result (`completed_turn`, `failed`, or `constraint_mismatch`). | Re-verifies lease, records `answered`, uploads any worktree checkpoint, and executes `postVerdictAndHold` (or `fail` for `constraint_mismatch`, `complete` for `auto_complete`). |

### Detached AHP colleagues

Polling stops after 15 minutes of inactivity or 60 minutes total. Override the budgets with positive integer milliseconds in `GLADE_AHP_INACTIVITY_MS` and `GLADE_AHP_HARD_CAP_MS`. Changes in submission, owner state, heartbeat (`owner.updatedAt`), resource reads, turn ID or `observation.lastChangedAt` refresh the inactivity budget. Repeated observations alone do not. An owner reporting `needs-recovery` triggers one final result check.

On startup and each supervisor reprobe, the owning machine checks retained local AHP attempts on `needs_reconciliation` holds using read-only `action result`. A definitive result for the same assignment, attempt and action allows the worker to reclaim the task, export any changed retained worktree, and publish the final delivery and verdict under the normal review policy. No prompt is replayed. Missing or conflicting evidence, cancellation, or an existing verdict prevents publication.

### Unified Post-Verdict & Partial-Write Recovery (`decideRecovery` + `recoverClaim`)

All four recovery paths in `worker.ts` — startup `sweepPersistedClaims`, stale persisted-proof takeover, `replay: 'never'` guard (`checkReplay`), and catch-block partial-write failures after dispatch — delegate to a single decision function `decideRecovery(round, assignmentId)` and executor `recoverClaim`:

| `decideRecovery` Action | Trigger Condition | `recoverClaim` Transition |
| --- | --- | --- |
| `'release'` | Stale proof (`round.assignmentId !== assignmentId`), `round.cancellation` exists, or `decideDispatch(round).allowed === true` (no prior sent attempt). | `held.release()` |
| `'needs_reconciliation'` | `decideDispatch` reports `uncertain_delivery` (`started` / `sent_unanswered` / `answered` without a verdict). | `held.block(..., { kind: 'needs_reconciliation' })` |
| `'fail'` | Current round has a `constraint_mismatch` verdict. | `held.fail(...)` |
| `'complete'` | `assignment.reviewPolicy === 'auto_complete'` and current round has a `completed_turn` verdict. | `held.complete(...)` |
| `'awaiting_review'` | Current round has a `completed_turn` or `failed` verdict requiring review or consumption. | `held.block(..., { kind: 'awaiting_review' })`, then checks `decideConsumption` to converge any already-recorded `glade.receipt@1`. |

---

## 6. Provenance, Read-to-Settle Consumption & Continuations

- **Provenance & caller resolution (`provenance.ts`):** `glade.assignment@1` records `origin` (`{ kind: 'human' | 'agent', host?, sessionId?, label? }`) and `reviewer` (`'human' | 'coordinator'`). Canonical host IDs match `SessionRef.host` (`antigravity`, `claude-code`, `codex`, `copilot`; `"claude"` aliases to `"claude-code"`), with `GLADE_ORIGIN_HOST` taking precedence over model or CLI flags. Both MCP `board_delegate` and agent CLI `glade-board delegate` require a single-line `originLabel` (max 140 chars); MCP always stamps `origin.kind = 'agent'`, while CLI resolves caller kind from evidence (`GLADE_ORIGIN_KIND`, `--origin-kind`, session/harness env vars, or both `stdin` and `stderr` TTYs) and fails closed (exit code 2) for unrecognized non-TTY callers. Human-reviewed threads stay in the human inbox until reviewed; coordinator-reviewed threads settle automatically when consumed by their owning coordinator.
- **Read-to-settle (`decideConsumption`):** MCP `board_inspect` requires a factual `role: 'owner' | 'observer'` (CLI `glade-board inspect` defaults to `--role observer`). When `BoardCoordinator.inspect({ settle: true, consumer })` reads a `reviewer: 'coordinator'` thread with a `completed_turn` verdict and `hasWrittenReply: true`, no existing `review`, no `cancellation`, and task state `ready`, `claimed`, or `blocked(awaiting_review)`:
  - Host and session mismatches (`origin.host` / `origin.sessionId` vs. `consumer`) skip settlement (`settlementSkipped: 'host_mismatch' | 'session_mismatch'`) so observer agents cannot prematurely close another session's delegation.
  - Matching consumers record `glade.receipt@1` and converge the Board task to `completed` (`result: 'Consumed via board_inspect'`).
  - If the task is still `claimed` while the receipt is written (`decideConsumption === 'wait'`), the worker's post-hold handshake (`postVerdictAndHold` / `recoverClaim` → `convergeAfterHold`) completes convergence once its hold lands.
  - Any MCP `board_inspect` (regardless of `role`) finishes convergence if a valid `glade.receipt@1` already exists while the task is still `blocked(awaiting_review)` or `ready` (CLI `glade-board inspect` converges only with `--role owner`).
- **Multi-round continuations:**
  - Active threads (`awaiting_review`) continue in place via `continueOnThread` (`needs_followup` review carrying `successorAssignmentId`, Round N `glade.assignment@1`, unset `glade.decision`, `unblock`).
  - Already-settled threads continue via `continueInLinkedTask`, stamping `glade.decision = 'needs_followup'` on Round 1 and creating a linked Round 2 task referencing `predecessor.threadId`. Resumable workers verify `predecessor.threadId` fail-closed against the predecessor's `successorAssignmentId`-bound review, and `fetchThreadCheckpoint` traverses ancestor threads when building bundle chains.
  - Both paths carry an explicit `predecessor.mode`: `'warm_resume'` (default, pinned to the predecessor machine, reusing the retained live host session and workspace across all four backends, failing closed with `predecessor_resource_reaped` if reaped) or `'cold_start'` (`--cold` / `--machine`, forbidden from carrying `conversationRef`, supplying a bounded `coldContextDigest` `<= 2,000` chars and hydrating the multi-hop checkpoint chain). See [Host-Session & Local Resource Lifecycle](resource-lifecycle.md).

---

## 7. `glade.cancel@1` Race-Safe Cancellation & Owner Cancel

`BoardCoordinator.cancel` and `cancelRound` abandon an outstanding coordinator-owned agent assignment across `ready`, `blocked`, and `claimed` states:

1. **Eligibility (`decideCancellation`):** Requires the exact original author (`sameAuthor`), `reviewer === 'coordinator'`, `origin.kind === 'agent'`, matching `origin.host` and `origin.sessionId`, latest `assignmentId`, a trimmed reason of 1–900 characters, no malformed blocks, no receipt/review, and no non-`failed` verdicts. `ready`, `claimed`, and eligible `blocked` holds (`cancel_pending`, `missing_workspace`, `needs_reconciliation`, or `awaiting_review` with a `failed` verdict) are eligible.
2. **Queued / held path (`ready` and `blocked`):**
   - **Phase 1 — Reserve (`ready` only):** `board.tasks.block(threadId, '[cancel:<sha256(assignmentId)>] <reason>', { kind: 'cancel_pending' })` atomically excludes racing worker claims before posting `glade.cancel@1`. A `ready -> claimed` reserve race or `claim-after-post` race fails closed.
   - **Phase 2 — Post frame:** Posts `noSync: true` `glade.cancel@1` with deterministic idempotency key `<threadId>:<assignmentId>:cancel`, capturing `previousState`, `previousBlockKind`, `verdictMessageId`, and `attemptId`.
   - **Phase 3 — Confirm native cancellation:** Verifies the persisted frame and hold, then calls `board.tasks.cancel(threadId, '[glade.cancel@1:<cancelMessageId>] <reason>')`.
3. **Active `claimed` path (`cancel_claimed` -> `post_claimed_audit`):**
   - **Step 1 — Fence lease first:** Calls `board.tasks.cancel(threadId, claimedNativeCancelReason(assignmentId, reason))` **before** posting any audit reply, immediately fencing the active worker's lease server-side and triggering `watchTaskCancellation` + process-group / cooperative AHP owner stop (see [resource-lifecycle.md](resource-lifecycle.md)).
   - **Step 2 — Post audit frame:** Appends `noSync: true` `glade.cancel@2` (`previousState: 'claimed'`, omitting `previousBlockKind`; `@2` avoids immutable legacy `glade.cancel@1` Board schema registrations while reducers accept both `@1` and `@2`). Retrying after a crash between steps converges idempotently to `canceled_by_coordinator`.
4. **Direct owner cancel (`--owner`):** Authenticated Board owners can invoke `coordinator.cancelAsOwner` (`glade-board cancel <threadId> --owner --reason <text>`) to cancel a task directly without relaxing coordinator provenance on `glade.cancel@1`, classifying as `canceled_externally` while still triggering worker abort and settlement reaping.
5. **Retry & safety:** Every phase re-reads the thread to verify persisted progress; a partial failure on queued/held tasks leaves `cancellation_pending` and retries idempotently with the same `assignmentId` and `reason`.

---

## 8. Strict Owner-Only Record Channels

Non-task operational records stored in Board channels are verified through a single shared reader (`packages/glade-board/src/records.ts`). Every accepted record MUST satisfy all of the following fail-closed invariants:

- `board.me()` resolves a non-empty, non-`'unknown'` `actor` and `principal` with `profile === null` (agent-profile handles cannot read or authorize owner records).
- `msg.by.actor === ownerActor && msg.by.profile === null` (rejects both foreign teammates on a shared Board and agent profiles impersonating the owner via `board.as(profile)`).
- `msg.deleted === false`, `msg.from === null` (rejects externally synced bridge messages), `msg.editedAt === null` (prevents post-hoc mutation), and `msg.re === null` for root channel records.

| Channel | Module | `requirePerson` | Purpose |
| --- | --- | --- | --- |
| `delegation/control` | `fleet.ts` | `true` | Owner-authenticated `glade.fleet-update@1` rollout directives and `glade.fleet-update-status@1` replies. |
| `desktop/control` | `desktop-wal.ts` / `desktop-ipc.ts` | `true` | Owner-authenticated `glade-desktop.*@1` lease-bound desktop request, local confirmation decision, grant start, and grant termination audit frames. See [desktop-grants.md](desktop-grants.md). |
| `delegation/workers` | `presence.ts` | `false` | TTL-bounded machine readiness snapshots (`GLADE_WORKER_PRESENCE_V1`). |
| `delegation/policies` | `policies.ts` | `false` | Account-wide `[projects.*]` billing policies (`GLADE_PROJECT_POLICY_V1`; machine-local `workspace` paths are never synced). |
| `sessions/presence`, `sessions/triage`, `sessions/rpc` | `sessions/registry.ts` | `true` on `sessions/rpc`; `false` on presence/triage | Cross-machine session discovery, triage records, and transcript RPCs. |

The supervisor drives `sessions/rpc` handling via `@vercel/board` SSE (`raw.events({ channel: 'sessions/rpc' })`) for sub-second wakeups on root `message.posted` events and stream `live` transitions, coalescing concurrent wakeups and keeping only a 60-second safety fallback timer (`SESSION_RPC_FALLBACK_INTERVAL_MS`).

---

## 9. Worktree Checkpoints & Large Verdict Attachments

- **Worktree checkpoints (`workspaceMode: 'worktree'`)** use `glade-worker worktree` for preparation, snapshotting, and bundle verification.
  - **Attempt repository.** Each materialized attempt has a standalone, remoteless `.git/` under `<glade-board-root>/worktrees/` (or `%LOCALAPPDATA%\gbw` on Windows). Its detached HEAD starts at the exact base OID, including the last materialized inbound checkpoint. Git scripts, linters, and IDEs can read and update the local repository. Its initial configuration sets `core.hooksPath=/dev/null` (`NUL` on Windows), `core.fsmonitor=false`, `core.longpaths=true`, `core.autocrlf=false`, `commit.gpgsign=false`, and `tag.gpgsign=false`.
  - **Object storage and retention.** The host keeps the per-project bare cache under `<glade-board-root>/git-cache/<slug>.git`, outside the writable sandbox. Caches up to and including 64 MiB supply a full object copy with `--no-hardlinks`. Larger caches supply a depth-one history with the exact base recorded in `.git/shallow`. The attempt shares no inodes with the cache and has no object alternates or pointers back to it. The host pins active synthetic commits under `refs/glade/checkpoints/*` until resource teardown. [Resource lifecycle](resource-lifecycle.md)
  - **Inbound & outbound bundles:** Inbound (`--dirty` / `dirty: true`, all tracked + non-ignored untracked files unless `--tracked-only` / `trackedOnly: true`) and outbound worker diffs are packaged via a host-owned temporary `GIT_INDEX_FILE` as thin Git bundles (`4 MiB` v1 limit), hard-refusing blocked secret paths (`.env`, `.env.*` except standard templates `.env.example`/`.sample`/`.template`/`.dist`/`.schema` and `.env.*.example`/`.sample`/`.template`, `id_rsa`, `id_ed25519`, `id_ecdsa`, `.pem`, `.p12`, `.pfx`, `.key`). Export refusals surface as a `failed` verdict (`error: 'checkpoint_export_failed'`) with the diagnostic and written reply. The worker retains the observed post-turn tree OID locally for warm drift verification without advancing the pinned base. A same-machine `needs_followup` can prune files and retry; cold continuations receive only uploaded checkpoints. Uploaded bundles are referenced by `GladeCheckpointRef` (`{ attachmentId, baseOid, commitOid, treeOid?, sha256, files, diffstat? }`) in `glade.assignment@1` (`project.inputCheckpoint`) or `glade.verdict@1` (`checkpoint`).
  - **Outbound snapshot.** The host seeds its temporary index from the attempt's base commit and runs `git --git-dir <bare> --work-tree <attempt> add -A`. Git skips the attempt's top-level `.git/`. If files changed, the host creates one snapshot with the base as its sole parent, regardless of local worker commits. The host rejects a gitlink (mode `160000`) at any path that was not already a submodule in the base tree.
  - **Fetch & explicit publication (`checkpoint-cli.ts`):** `glade-board fetch <threadId> [--round <n>] [--ref <name>]` and cold materialization hydrate full multi-hop ancestor chains across rounds and linked `predecessor.threadId` threads (`resolveCheckpointChain` + `--bundle-chain`), importing missing ancestors and writing the target commit into `refs/glade/<threadId>/r<n>` without touching the working tree. `glade-board publish <threadId> [--branch <name>] [--pr]` checks `[projects.*].publish` (`"never"` refuses; default `"on-request"`), refuses to overwrite an existing remote branch on `origin`, pushes the ref, and optionally opens a PR via `gh pr create`.
- **Large verdicts:** Replies exceeding 10,000 characters store an inline preview in `glade.verdict@1` and upload the full UTF-8 Markdown as `verdict.md` (up to `2 MiB`) referenced by `verdictAttachment: { id, name, size, sha256, totalChars }`. Inspection verifies attachment binding to the verdict message, content type (`text/markdown`), byte length, SHA-256 digest, UTF-8 validity, and character count before expanding; any verification error preserves the inline preview and emits `verdict_attachment_error`.

---

## 10. 5-Way Projection & `BoardThreadSummary` Disposition Semantics

Full thread inspection (`deriveDisposition(selectCurrentRound(view))`) and O(1) list views (`listBoardThreads` returning `BoardThreadSummary` from `board.tasks.list({ latest: true })` with zero N+1 `board.thread()` fetches) separate coordinator intent from Board task scheduling and worker outcome:

| `disposition` | `cancelOrigin` | Full-Thread / List-Summary Condition |
| --- | --- | --- |
| `canceled_by_coordinator` | `'coordinator'` | `state === 'canceled'` AND verified `noSync` `glade.cancel@1` by the original coordinator author/origin matching `task.reason` (either `[glade.cancel@1:<msgId>] <reason>` for queued/held cancels or `claimedNativeCancelReason(assignmentId, reason)` for `claimed` cancels). |
| `canceled_externally` | `'external'` | `state === 'canceled'` without a matching verified `glade.cancel@1` reason (e.g., manual Board cancellation or spoofed reason). |
| `cancellation_pending` | `'coordinator'` | `blockKind === 'cancel_pending'`, OR `state === 'blocked'` with a verified `glade.cancel@1` posted while awaiting Phase 3 `tasks.cancel`. |
| `rejected` | — | Latest review decision is `'rejected'` (takes precedence over both `state === 'failed'` and post-read `state === 'completed'`). |
| `worker_failed` | — | Not canceled or rejected, AND either `state === 'failed'` (e.g., `constraint_mismatch`) OR latest `glade.verdict@1` has `outcome` `'failed'` or `'constraint_mismatch'` (e.g., awaiting review after a failed turn). |
| `accepted` | — | Latest review decision is `'accepted'`. |
| `needs_followup` | — | Latest review decision is `'needs_followup'` (e.g., Round 1 settled and linked to Round 2). |
| `consumed` | — | Verified `glade.receipt@1` (or `state === 'completed'` with `result === 'Consumed via board_inspect'`) and no subsequent review. |
| `outstanding` | — | All other states (`ready`, `claimed`, `blocked` awaiting review with a `completed_turn` verdict, `missing_workspace`, or `needs_reconciliation`). |
