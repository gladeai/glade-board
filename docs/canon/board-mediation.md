# Board Mediation & Cross-Agent Delegation

Present-tense reference for `@gladeai/agent-plugins/board`, `@gladeai/agent-plugins/collaboration`, and `@gladeai/agent-plugins-board`.

## Package Split

- **`@gladeai/agent-plugins/board`** (browser-safe, `node=[]`): static channel-access requirements (`Board.channel`, `Board.read`, `boardAccessOf`), versioned block formatting (`formatBoardBlock`), read-only `BoardReads`, and the runtime-portable `BoardHandle` / `BoardClaimProof` / `HeldBoardTask` contract.
- **`@gladeai/agent-plugins/collaboration`** (browser-safe, `node=[]`): single-source `StandardSchemaV1 & StandardJSONSchemaV1` schemas and Board JSON Schema registrations (`COLLABORATION_BOARD_SCHEMAS`) for `glade.assignment@1`, `glade.delivery@1`, `glade.verdict@1`, `glade.review@1`, and `glade.steer@1`; fail-closed constraint/steering/dispatch guards (`checkTargetConstraints`, `evaluateSteer`, `canDispatchAssignment`); idempotent thread operations (`createAssignment`, `postDelivery`, `postVerdictAndHold`, `recordReviewAndSettle`, `continueOnThread`); and a diagnostic thread reader (`readCollaborationThread`).
- **`@gladeai/agent-plugins-board`** (Node >= 24, peer `@vercel/board >= 0.71.0`): projects `BoardHandle` onto `@vercel/board` (`createVercelBoardHandle`, `ensureCollaborationSchemas`), manages the singleton personal local Board (`glade-board up | status | logs | stop`), parses machine-local `targets.toml` (`loadTargetsToml`), runs fail-closed local workers (`runWorkerTask`, `createAgentDelegationExecutor`, `glade-board worker`), and exposes a stdio MCP caller surface (`glade-board mcp`).

## Core Invariants

1. **Author-immutable blocks carry authority; labels are routing hints only.** All protocol state (`assignment`, `delivery`, `verdict`, `review`, `steer`) is read strictly from validated message blocks. `readCollaborationThread` surfaces schema/version/dangling-review/self-review anomalies as explicit `diagnostics`.
2. **Explicit fencing proofs across restarts.** `tasks.claim` returns `{ taskId, epoch, token, held }`, and `tasks.held(taskId, { epoch, token })` rehydrates a fenced `HeldBoardTask` after a worker restart without an in-memory claim map.
3. **Idempotent writes and `replay: 'never'` enforcement.** All five protocol block writes supply deterministic `idempotencyKey`s. `canDispatchAssignment` refuses re-dispatch whenever an existing attempt for the same `assignmentId` is `sent_unanswered` or already settled.
4. **Worker completion is distinct from independent review.** Workers post `glade.verdict@1` and place the task in `blocked` (`kind: 'awaiting_review'`). Coordinators verify the verdict outcome directly from the thread's immutable block before settling (`assign → unblock → claim → complete/fail`), and active multi-round reviews stay on one thread via `continueOnThread` (`needs_followup` + Round N `glade.assignment@1` + `unblock`).
5. **Fail-closed target and project boundaries.** `runWorkerTask` enforces `allowedProjects` and `checkTargetConstraints` before invoking any harness, strips conflicting API-key/endpoint env vars from child processes, and fails the task with `constraint_mismatch` rather than silently substituting models, accounts, or workspaces.
