import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  BoardAttachment,
  BoardClaim,
  BoardClaimProof,
  BoardHandle,
  HeldBoardTask,
} from '@gladeai/glade-board-protocol/board'
import {
  decideDispatch,
  decideRecovery,
  selectCurrentRound,
  checkTargetConstraints,
  postDelivery,
  postVerdictAndHold,
  readCollaborationThread,
  convergeAfterHold,
  type AttestedWorker,
  type CollaborationThreadView,
  type GladeAssignmentV1,
  type GladeCheckpointRef,
  type GladeVerdictV1,
  type RecoveryAction,
} from '@gladeai/glade-board-protocol/collaboration'
import {
  DesktopPreflightError,
  type DesktopMcpInjection,
  type WorkerDesktopAttemptHandle,
  type WorkerDesktopAttemptManager,
} from './desktop-runtime.ts'
import { PROVIDER_ADAPTERS } from './backend-adapters.ts'
import { loadResourceManifest, markResourceRetained } from './resources.ts'
import { unpinCheckpointRef, type ExportedCheckpoint } from './worktree.ts'

export interface PersistedClaim {
  readonly taskId: string
  readonly profile: string
  readonly epoch: number
  readonly token: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly claimedAt: string
}

export interface ClaimStore {
  save(claim: PersistedClaim): Promise<void>
  load(taskId: string, profile: string): Promise<PersistedClaim | null>
  list?(): Promise<readonly PersistedClaim[]>
  remove(taskId: string, profile: string): Promise<void>
}

export function createFileClaimStore(dir: string): ClaimStore {
  const fileFor = (taskId: string, profile: string) =>
    join(dir, `${profile.replace(/[^a-zA-Z0-9_-]/g, '_')}-${taskId}.json`)

  return {
    async save(claim: PersistedClaim): Promise<void> {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await writeFile(
        fileFor(claim.taskId, claim.profile),
        JSON.stringify(claim, null, 2) + '\n',
        { mode: 0o600 },
      )
    },
    async load(
      taskId: string,
      profile: string,
    ): Promise<PersistedClaim | null> {
      try {
        const raw = await readFile(fileFor(taskId, profile), 'utf8')
        return JSON.parse(raw) as PersistedClaim
      } catch {
        return null
      }
    },
    async list(): Promise<readonly PersistedClaim[]> {
      try {
        const entries = await readdir(dir)
        const claims: PersistedClaim[] = []
        for (const name of entries) {
          if (!name.endsWith('.json')) continue
          try {
            const raw = await readFile(join(dir, name), 'utf8')
            claims.push(JSON.parse(raw) as PersistedClaim)
          } catch {
            // ignore malformed claim file
          }
        }
        return claims
      } catch {
        return []
      }
    },
    async remove(taskId: string, profile: string): Promise<void> {
      await rm(fileFor(taskId, profile), { force: true })
    },
  }
}

function truncateRecoveryReason(text: string, max = 980): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, max - 3)}...`
}

/**
 * Format a lease-renewal error with class name, HTTP status, and error code so
 * logs clearly distinguish transient transport failures (502/fetch failed)
 * from definitive claim loss (`409 claim_lost`).
 */
export function formatLeaseError(err: unknown): string {
  if (err && typeof err === 'object') {
    const rec = err as {
      readonly name?: unknown
      readonly status?: unknown
      readonly code?: unknown
      readonly message?: unknown
    }
    const name =
      typeof rec.name === 'string' && rec.name.length > 0 ? rec.name : 'Error'
    const meta: string[] = []
    if (typeof rec.status === 'number')
      meta.push(`status=${String(rec.status)}`)
    if (typeof rec.code === 'string' && rec.code.length > 0) {
      meta.push(`code=${rec.code}`)
    }
    const msg =
      typeof rec.message === 'string' && rec.message.length > 0
        ? rec.message
        : String(err)
    return meta.length > 0
      ? `${name}(${meta.join(', ')}): ${msg}`
      : `${name}: ${msg}`
  }
  return String(err)
}

/**
 * Distinguish definitive claim/lease loss (where another worker may own the
 * task and this worker MUST abort immediately) from transient transport / 5xx
 * / timeout errors (where the server-side lease is still valid until its
 * granted `expiresAt` and renewal should retry while safety margin remains).
 */
export function isDefinitiveLeaseLossError(err: unknown): boolean {
  if (err && typeof err === 'object') {
    const rec = err as {
      readonly status?: unknown
      readonly code?: unknown
      readonly message?: unknown
    }
    if (typeof rec.code === 'string') {
      const code = rec.code.toLowerCase()
      if (code === 'claim_lost' || code === 'not_found' || code === 'gone') {
        return true
      }
      if (
        code === 'unreachable' ||
        code === 'timeout' ||
        code === 'renew_timeout' ||
        code === 'rate_limited' ||
        code === 'econnreset' ||
        code === 'etimedout' ||
        code === 'enotfound' ||
        code === 'eai_again' ||
        code.startsWith('und_err_')
      ) {
        return false
      }
    }
    if (typeof rec.status === 'number') {
      if (
        rec.status === 409 ||
        rec.status === 404 ||
        rec.status === 410 ||
        rec.status === 401 ||
        rec.status === 403
      ) {
        return true
      }
      if (rec.status >= 500 || rec.status === 429 || rec.status === 408) {
        return false
      }
    }
    if (typeof rec.message === 'string') {
      if (
        /\bclaim_lost\b|lease\s+(?:expired|lost|not\s+held)|claim\s+(?:expired|lost|conflict)/i.test(
          rec.message,
        )
      ) {
        return true
      }
    }
  }
  return false
}

export interface LeaseRenewalTimings {
  readonly renewIntervalMs?: number | undefined
  readonly safetyMarginMs?: number | undefined
  readonly renewTimeoutMs?: number | undefined
  readonly retryInitialMs?: number | undefined
  readonly retryMaxMs?: number | undefined
  readonly boundaryRetryMaxMs?: number | undefined
}

/**
 * Unified claim recovery driven strictly by `selectCurrentRound` and
 * `decideRecovery` in `@gladeai/glade-board-protocol/round`.
 *
 * Used by every recovery path in `worker.ts`:
 * 1. Startup sweep of persisted claims (`sweepPersistedClaims`)
 * 2. Stale persisted proof for a superseded round
 * 3. Preflight and dispatch-boundary replay guards (`checkReplay`)
 * 4. Post-dispatch partial-write failure recovery
 */
export async function recoverClaim(
  board: BoardHandle,
  held: HeldBoardTask,
  view: CollaborationThreadView,
  assignmentId: string,
): Promise<RecoveryAction> {
  const round = selectCurrentRound(view)
  const action = decideRecovery(round, assignmentId)
  if (action === 'release') {
    await held.release()
    return action
  }
  if (action === 'fail') {
    const verdict = round.verdict?.data
    const reason = truncateRecoveryReason(
      verdict?.error ??
        `Constraint mismatch: ${verdict?.summary || 'recovered failed verdict'}`,
    )
    await held.fail(reason)
    return action
  }
  if (action === 'complete') {
    const reason = truncateRecoveryReason(
      round.verdict?.data.summary || 'Recovered auto-complete verdict.',
    )
    await held.complete(reason)
    return action
  }
  const reason =
    action === 'awaiting_review'
      ? 'Recovered verdict; ready for independent review.'
      : 'Previous attempt left uncertain delivery; requires explicit reconciliation.'
  await held.block(reason, { kind: action })
  if (action === 'awaiting_review') {
    await convergeAfterHold(board, view.threadId, assignmentId)
  }
  return action
}

/**
 * Reconcile any persisted claims left on disk after a previous worker crash.
 * If the previous lease is still valid on the Board, repairs missing holds
 * (`awaiting_review` when a verdict already exists, `needs_reconciliation`
 * when delivery was left uncertain) and cleans up the claim file.
 */
export async function sweepPersistedClaims(opts: {
  readonly board: BoardHandle
  readonly claimStore: ClaimStore
}): Promise<number> {
  if (!opts.claimStore.list) return 0
  const claims = await opts.claimStore.list()
  let swept = 0
  for (const claim of claims) {
    const workerHandle =
      opts.board.profile === claim.profile
        ? opts.board
        : opts.board.as(claim.profile)
    const held = workerHandle.tasks.held(claim.taskId, {
      epoch: claim.epoch,
      token: claim.token,
    })
    try {
      const thread = await workerHandle.readThread(claim.taskId)
      const view = readCollaborationThread(thread)
      await recoverClaim(opts.board, held, view, claim.assignmentId)
    } catch {
      // ignore unreachable thread or expired lease
    }
    await opts.claimStore.remove(claim.taskId, claim.profile)
    swept += 1
  }
  return swept
}

export interface WorktreeRetentionHandle {
  readonly bareDir: string
  readonly worktreeDir: string
  readonly baseOid: string
  readonly treeOid: string
  readonly failedExportTreeOid?: string | undefined
  readonly pinnedRef?: string | undefined
  /**
   * When true, keep `worktreeDir` and `pinnedRef` intact after verdict/hold
   * publication (warm retention for follow-ups and active/uncertain turns).
   * When false (pre-dispatch `not_sent` or confirmed-stopped aborted turn),
   * `runWorkerTask` removes the unused directory and unpins the ref only after
   * Board publication completes.
   */
  readonly retain: boolean
}

async function releaseUnusedWorktree(
  handle: WorktreeRetentionHandle | undefined,
): Promise<void> {
  if (!handle || handle.retain) return
  await rm(handle.worktreeDir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  }).catch(() => undefined)
  if (handle.pinnedRef) {
    await unpinCheckpointRef({
      bareDir: handle.bareDir,
      refName: handle.pinnedRef,
    }).catch(() => undefined)
  }
}

export interface ResourceLeaseRef {
  readonly rootDir: string
  readonly resourceId: string
  readonly generation: number
  readonly binaryPath?: string | undefined
}

async function transitionResourceToRetained(
  ref: ResourceLeaseRef | undefined,
): Promise<void> {
  if (!ref) return
  await markResourceRetained(ref.rootDir, ref.resourceId, ref.generation).catch(
    () => undefined,
  )
}

async function stopCanceledAttempt(
  ref: ResourceLeaseRef | undefined,
): Promise<void> {
  if (!ref) return
  const manifest = await loadResourceManifest(
    ref.rootDir,
    ref.resourceId,
  ).catch(() => null)
  if (!manifest) return
  const adapter = PROVIDER_ADAPTERS[manifest.backend]
  if (!adapter.stopAttempt) return
  await adapter
    .stopAttempt(
      {
        backend: manifest.backend,
        targetKind: manifest.targetKind,
        nativeSessionId: manifest.hostHandle.nativeSessionId,
        actionStore: manifest.hostHandle.actionStore,
        actionRef: manifest.hostHandle.actionRef,
        runDir: manifest.hostHandle.runDir,
        codexHome: manifest.hostHandle.codexHome,
        claudeDir: manifest.hostHandle.claudeDir,
      },
      { binaryPath: ref.binaryPath },
    )
    .catch(() => undefined)
}

export interface TerminalTurnExecutionResult {
  readonly kind: 'terminal'
  readonly outcome: 'completed_turn' | 'interrupted' | 'failed'
  readonly hasWrittenReply: boolean
  readonly summary: string
  readonly conversationRef?: string | undefined
  readonly artifactRefs?: readonly string[] | undefined
  readonly checkpointExport?: ExportedCheckpoint | undefined
  readonly worktree?: WorktreeRetentionHandle | undefined
  readonly resource?: ResourceLeaseRef | undefined
  readonly error?: string | undefined
}

export interface UncertainTurnExecutionResult {
  readonly kind: 'uncertain'
  readonly outcome: 'interrupted' | 'failed'
  readonly hasWrittenReply: false
  readonly summary: string
  readonly conversationRef?: string | undefined
  readonly error?: string | undefined
  /**
   * When true (e.g. a detached AHP owner process is still running after the
   * caller aborted or timed out), the executor must retain the materialized
   * attempt worktree instead of deleting it out from under the live process.
   */
  readonly retainWorktree?: boolean | undefined
  readonly worktree?: WorktreeRetentionHandle | undefined
  readonly resource?: ResourceLeaseRef | undefined
}

export interface NotSentTurnExecutionResult {
  readonly kind: 'not_sent'
  readonly outcome: 'failed' | 'interrupted'
  readonly hasWrittenReply: false
  readonly summary: string
  readonly error?: string | undefined
  readonly worktree?: WorktreeRetentionHandle | undefined
  readonly resource?: ResourceLeaseRef | undefined
  /**
   * When true (e.g. worker aborted/drained before any prompt was sent),
   * `runWorkerTask` records `transportState: 'not_sent'` and releases the
   * claim so another worker can safely execute the assignment under
   * `replay: 'never'`. When false/omitted (permanent pre-send failure such as
   * malformed predecessor ref or missing model), `runWorkerTask` records
   * `transportState: 'not_sent'` and posts a terminal `failed` verdict.
   */
  readonly retryable?: boolean | undefined
}

export type TurnExecutionResult =
  | TerminalTurnExecutionResult
  | UncertainTurnExecutionResult
  | NotSentTurnExecutionResult

export async function prepareTurnVerdict(
  workerHandle: BoardHandle,
  taskId: string,
  assignmentId: string,
  attemptId: string,
  result: TerminalTurnExecutionResult | NotSentTurnExecutionResult,
  checkpointExport?: ExportedCheckpoint,
) {
  let checkpoint: GladeCheckpointRef | undefined
  let attachments: readonly BoardAttachment[] | undefined
  let summary = result.summary
  if (checkpointExport) {
    if (!workerHandle.upload) {
      throw new Error(
        'BoardHandle does not support upload(); cannot publish worktree checkpoint attachment.',
      )
    }
    const cp = checkpointExport
    const uploaded = await workerHandle.upload({
      name: `checkpoint-${attemptId}.bundle`,
      data: cp.bundleBytes,
      contentType: 'application/octet-stream',
    })
    attachments = [uploaded]
    checkpoint = {
      attachmentId: uploaded.id,
      baseOid: cp.baseOid,
      commitOid: cp.commitOid,
      treeOid: cp.treeOid,
      sha256: cp.sha256,
      files: cp.files,
      diffstat: cp.diffstat,
    }
    const manifestBlock = [
      '',
      '### Checkpoint',
      `- Commit: \`${cp.commitOid}\` (base \`${cp.baseOid}\`)`,
      `- Files (${String(cp.files.length)}): ${cp.files.slice(0, 20).join(', ')}${cp.files.length > 20 ? `, ... (+${String(cp.files.length - 20)} more)` : ''}`,
      cp.diffstat ? `\n\`\`\`\n${cp.diffstat}\n\`\`\`` : '',
      `- Fetch locally: \`glade-board fetch ${taskId}\``,
    ]
      .filter((line) => line.length > 0)
      .join('\n')
    summary = `${summary.trimEnd()}\n${manifestBlock}`
  }

  const verdict: GladeVerdictV1 = {
    assignmentId,
    attemptId,
    contributionId: `contrib-${attemptId}`,
    outcome: result.outcome,
    hasWrittenReply: result.hasWrittenReply,
    summary,
    artifactRefs: result.kind === 'terminal' ? result.artifactRefs : undefined,
    ...(checkpoint ? { checkpoint } : {}),
    error: result.error,
  }
  return { verdict, attachments }
}

export interface DelegationExecutor {
  readonly profile: string
  readonly attested: AttestedWorker
  readonly allowedProjects?: readonly string[] | undefined
  readonly checkProjectPolicy?:
    | ((
        projectName: string,
      ) => Promise<
        | { readonly allowed: true }
        | { readonly allowed: false; readonly reason: string }
      >)
    | undefined
  /**
   * Optional pre-dispatch workspace check run after policy and machine
   * constraints pass, before `glade.delivery@1` (`started`). When a machine
   * does not have a local checkout for the assignment's project (and
   * `workspaceMode !== 'none'`), returning `{ ok: false }` lets `runWorkerTask`
   * release the claim cleanly or park on a `missing_workspace` hold instead of
   * killing the task with a terminal failure verdict.
   */
  readonly checkWorkspaceAvailability?:
    | ((assignment: GladeAssignmentV1) => Promise<
        | { readonly ok: true }
        | {
            readonly ok: false
            readonly reason: string
            readonly remediation: string
          }
      >)
    | undefined
  executeTurn(request: {
    readonly thread?: CollaborationThreadView | undefined
    readonly threadId: string
    readonly assignment: GladeAssignmentV1
    readonly attemptId: string
    readonly downloadAttachment?:
      | ((attachmentId: string) => Promise<Uint8Array>)
      | undefined
    readonly readThread?:
      | ((threadId: string) => Promise<CollaborationThreadView>)
      | undefined
    readonly desktopMcp?: DesktopMcpInjection | undefined
    readonly signal: AbortSignal
  }): Promise<TurnExecutionResult>
}

export interface RunWorkerTaskOptions {
  readonly board: BoardHandle
  readonly taskId: string
  readonly executor: DelegationExecutor
  readonly existingClaim?: BoardClaim | undefined
  readonly claimStore?: ClaimStore | undefined
  readonly attemptId?: string | undefined
  readonly leaseSeconds?: number | undefined
  readonly signal?: AbortSignal | undefined
  /** Let the supervisor pause new claims even when the lease keeper retries locally. */
  readonly onRenewError?: (err: unknown) => void
  /** Optional timing overrides for deterministic lease-renewal tests. */
  readonly leaseTimings?: LeaseRenewalTimings | undefined
  /** Optional supervisor-hosted desktop broker manager for RFC 0008 grants. */
  readonly desktopManager?: WorkerDesktopAttemptManager | undefined
  /**
   * Optional event subscription hook notifying the worker promptly when an
   * operator externally cancels the claimed task (`board.tasks.cancel`), so
   * desktop grants revoke immediately rather than waiting for `renewIntervalMs`.
   */
  readonly watchTaskCancellation?:
    | ((opts: {
        readonly taskId: string
        readonly signal: AbortSignal
        readonly onCanceled: () => void
      }) => void)
    | undefined
}

export interface RunWorkerTaskOutcome {
  readonly taskId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly status:
    | 'verdict_posted'
    | 'needs_reconciliation'
    | 'released_not_sent'
    | 'constraint_mismatch'
    | 'project_denied'
    | 'skipped_uncertain'
    | 'skipped_settled'
    | 'skipped_wrong_machine'
    | 'skipped_missing_workspace'
    | 'held_missing_workspace'
    | 'lease_lost'
  readonly verdictMessageId?: string | undefined
  readonly leaseLossReason?: string | undefined
}

/**
 * Claim and execute a single delegated Board task fail-closed:
 * 1. Claim under a fenced lease and persist `{ epoch, token }` if a ClaimStore is supplied.
 * 2. Read the latest `glade.assignment@1` block and enforce `replay: 'never'` (`decideDispatch`).
 * 3. Check `allowedProjects` and `checkTargetConstraints` fail-closed before dispatching.
 * 4. Post `--no-sync` `glade.delivery@1` (`started` -> `answered` or `sent_unanswered`),
 *    renew the lease while running, post immutable `glade.verdict@1`, and hold (`awaiting_review`).
 */
export async function runWorkerTask(
  options: RunWorkerTaskOptions,
): Promise<RunWorkerTaskOutcome> {
  const { board, taskId, executor, claimStore } = options
  const workerHandle =
    board.profile === executor.profile ? board : board.as(executor.profile)
  const controller = new AbortController()
  if (options.signal) {
    if (options.signal.aborted) controller.abort(options.signal.reason)
    else {
      options.signal.addEventListener(
        'abort',
        () => controller.abort(options.signal?.reason),
        { once: true },
      )
    }
  }

  // Use a caller-provided claim, rehydrate a persisted claim, or claim fresh.
  const persistedProof =
    !options.existingClaim && claimStore
      ? await claimStore.load(taskId, executor.profile)
      : null
  let proof: BoardClaimProof
  let held = options.existingClaim?.held
  let grantedExpiresAt = options.existingClaim?.expiresAt
  if (options.existingClaim) {
    proof = {
      epoch: options.existingClaim.epoch,
      token: options.existingClaim.token,
    }
  } else if (persistedProof) {
    proof = { epoch: persistedProof.epoch, token: persistedProof.token }
    held = workerHandle.tasks.held(taskId, proof)
  } else {
    const claim = await workerHandle.tasks.claim(taskId, {
      leaseSeconds: options.leaseSeconds,
      signal: controller.signal,
    })
    proof = { epoch: claim.epoch, token: claim.token }
    held = claim.held
    grantedExpiresAt = claim.expiresAt
  }

  const thread = await workerHandle.readThread(taskId)
  const view = readCollaborationThread(thread)
  const round = selectCurrentRound(view)
  const latestAssignment = round.assignment?.data
  if (!latestAssignment) {
    await held!.release()
    await claimStore?.remove(taskId, executor.profile)
    throw new Error(`Task "${taskId}" has no valid glade.assignment@1 block.`)
  }

  const assignmentId = latestAssignment.assignmentId
  if (persistedProof && persistedProof.assignmentId !== assignmentId) {
    await recoverClaim(board, held!, view, persistedProof.assignmentId).catch(
      () => undefined,
    )
    await claimStore?.remove(taskId, executor.profile)
    return {
      taskId,
      assignmentId,
      attemptId: persistedProof.attemptId,
      status: 'lease_lost',
    }
  }
  const attemptId =
    persistedProof?.attemptId ??
    options.attemptId ??
    `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

  if (!persistedProof && claimStore) {
    await claimStore.save({
      taskId,
      profile: executor.profile,
      epoch: proof.epoch,
      token: proof.token,
      assignmentId,
      attemptId,
      claimedAt: new Date().toISOString(),
    })
  }

  // Enforce replay: 'never' before invoking any harness.
  const checkReplay = async (
    snapshot: CollaborationThreadView,
  ): Promise<RunWorkerTaskOutcome | undefined> => {
    const current = selectCurrentRound(snapshot)
    const readiness = decideDispatch(current)
    if (
      current.assignment?.data.assignmentId === assignmentId &&
      !current.cancellation &&
      readiness.allowed
    )
      return
    await recoverClaim(board, held!, snapshot, assignmentId).catch(() =>
      held!.release().catch(() => undefined),
    )
    await claimStore?.remove(taskId, executor.profile)
    return {
      taskId,
      assignmentId,
      attemptId: readiness.allowed ? attemptId : readiness.attemptId,
      status:
        !readiness.allowed && readiness.reason === 'uncertain_delivery'
          ? 'skipped_uncertain'
          : 'skipped_settled',
    }
  }
  const skipped = await checkReplay(view)
  if (skipped) return skipped

  // If the assignment explicitly pins another machine (e.g. Round 2 continuation
  // affinity or explicit cross-machine targeting), release the claim cleanly
  // without failing the task so the intended machine can claim it.
  if (
    latestAssignment.target.constraints.machine !== undefined &&
    executor.attested.machine !== undefined &&
    latestAssignment.target.constraints.machine !== executor.attested.machine
  ) {
    await held!.release()
    await claimStore?.remove(taskId, executor.profile)
    return {
      taskId,
      assignmentId,
      attemptId,
      status: 'skipped_wrong_machine',
    }
  }

  // Enforce explicit project allowlist + worker-side [projects.*] domain policy fail-closed.
  const policyResult = executor.checkProjectPolicy
    ? await executor.checkProjectPolicy(latestAssignment.project.name)
    : { allowed: true as const }
  if (
    !policyResult.allowed ||
    (executor.allowedProjects &&
      executor.allowedProjects.length > 0 &&
      !executor.allowedProjects.includes(latestAssignment.project.name))
  ) {
    const reason = !policyResult.allowed
      ? policyResult.reason
      : `Project "${latestAssignment.project.name}" is not authorized for worker "${executor.profile}".`
    const verdictMsg = await postVerdictAndHold(workerHandle, held!, taskId, {
      assignmentId,
      attemptId,
      contributionId: `contrib-${attemptId}`,
      outcome: 'constraint_mismatch',
      hasWrittenReply: false,
      summary: reason,
      error: reason,
    })
    await claimStore?.remove(taskId, executor.profile)
    return {
      taskId,
      assignmentId,
      attemptId,
      status: 'project_denied',
      verdictMessageId: verdictMsg.id,
    }
  }

  // Enforce pinned colleague constraints fail-closed.
  const constraintCheck = checkTargetConstraints(
    latestAssignment.target.constraints,
    executor.attested,
  )
  if (!constraintCheck.ok) {
    const detail = constraintCheck.violations
      .map((v) => `${v.field}: expected "${v.expected}", got "${v.actual}"`)
      .join('; ')
    const verdictMsg = await postVerdictAndHold(workerHandle, held!, taskId, {
      assignmentId,
      attemptId,
      contributionId: `contrib-${attemptId}`,
      outcome: 'constraint_mismatch',
      hasWrittenReply: false,
      summary: `Pinned colleague constraints did not match worker "${executor.profile}".`,
      error: detail,
    })
    await claimStore?.remove(taskId, executor.profile)
    return {
      taskId,
      assignmentId,
      attemptId,
      status: 'constraint_mismatch',
      verdictMessageId: verdictMsg.id,
    }
  }

  // Check local workspace availability before posting delivery=started.
  // If this machine lacks the project checkout:
  // - Park immediately on a `missing_workspace` hold when this machine was
  //   explicitly pinned OR when this machine already recorded a miss (or 3+
  //   distinct machines recorded misses), preventing an infinite claim/release spin.
  // - Otherwise record a noSync `not_sent` delivery for this machine and release
  //   the claim so another machine with the checkout can pick it up.
  if (
    latestAssignment.project.workspaceMode !== 'none' &&
    executor.checkWorkspaceAvailability
  ) {
    const wsCheck = await executor.checkWorkspaceAvailability(latestAssignment)
    if (!wsCheck.ok) {
      const priorMissMachines = new Set(
        view.deliveries
          .filter(
            (d) =>
              d.data.assignmentId === assignmentId &&
              d.data.transportState === 'not_sent',
          )
          .map((d) => d.data.attested.machine ?? d.by.profile ?? d.by.actor),
      )
      const myMachine = executor.attested.machine ?? executor.profile
      const isPinnedToMe =
        latestAssignment.target.constraints.machine !== undefined &&
        latestAssignment.target.constraints.machine ===
          executor.attested.machine
      const alreadyMissedHere = priorMissMachines.has(myMachine)
      if (!alreadyMissedHere) {
        await postDelivery(workerHandle, taskId, {
          assignmentId,
          attemptId,
          transportState: 'not_sent',
          attested: executor.attested,
          observedAt: new Date().toISOString(),
        })
      }
      if (isPinnedToMe || alreadyMissedHere || priorMissMachines.size >= 2) {
        const rawReason = `${wsCheck.reason} ${wsCheck.remediation}`.trim()
        const boundedReason =
          rawReason.length > 980 ? `${rawReason.slice(0, 977)}...` : rawReason
        await held!.block(boundedReason, { kind: 'missing_workspace' })
        await claimStore?.remove(taskId, executor.profile)
        return {
          taskId,
          assignmentId,
          attemptId,
          status: 'held_missing_workspace',
        }
      }
      await held!.release()
      await claimStore?.remove(taskId, executor.profile)
      return {
        taskId,
        assignmentId,
        attemptId,
        status: 'skipped_missing_workspace',
      }
    }
  }

  // Track monotonic lease expiry from the actual granted `expiresAt` (hosted
  // Board caps leases even when a longer `leaseSeconds` is requested) so
  // transient transport/5xx errors retry while valid lease margin remains,
  // while definitive `409 claim_lost` or monotonic deadline expiry (even if
  // `held.renew()` hangs) aborts immediately and never posts an unfenced verdict.
  const timings = options.leaseTimings
  const fallbackLeaseMs = Math.max(100, (options.leaseSeconds ?? 300) * 1000)
  const computeRemainingMs = (expiresAtIso: string | undefined): number => {
    if (!expiresAtIso) return fallbackLeaseMs
    const parsed = Date.parse(expiresAtIso)
    if (!Number.isFinite(parsed)) return fallbackLeaseMs
    return Math.max(0, parsed - Date.now())
  }
  const initialRemainingMs = computeRemainingMs(grantedExpiresAt)
  const effectiveLeaseMs =
    initialRemainingMs > 0 ? initialRemainingMs : fallbackLeaseMs
  const safetyMarginMs =
    timings?.safetyMarginMs ??
    Math.min(30_000, Math.max(50, Math.floor(effectiveLeaseMs * 0.15)))
  const renewIntervalMs =
    timings?.renewIntervalMs ??
    Math.max(5_000, Math.min(60_000, Math.floor(effectiveLeaseMs / 3)))
  const renewTimeoutMs =
    timings?.renewTimeoutMs ??
    Math.min(20_000, Math.max(50, Math.floor(effectiveLeaseMs / 3)))
  const retryInitialMs = timings?.retryInitialMs ?? 1_000
  const retryMaxMs = timings?.retryMaxMs ?? 15_000
  const boundaryRetryMaxMs = timings?.boundaryRetryMaxMs ?? 30_000

  let leaseDeadlineMs = performance.now() + initialRemainingMs
  let leaseLost = false
  let leaseLossReason: string | undefined
  let taskCanceled = false
  let desktopAttempt: WorkerDesktopAttemptHandle | null = null
  let cancelWatchCtrl: AbortController | null = null
  let keeperStopped = false
  let backgroundRenewStopped = false
  let renewInFlight = false
  let renewAttemptTimer: ReturnType<typeof setTimeout> | undefined
  let fenceTimer: ReturnType<typeof setTimeout> | undefined

  const resolveDesktopEndReason = (
    fallback: 'turn_ended' | 'worker_aborted',
  ) =>
    taskCanceled
      ? ('task_canceled' as const)
      : leaseLost
        ? ('lease_lost' as const)
        : controller.signal.aborted
          ? ('worker_aborted' as const)
          : fallback

  const stopCancelWatch = () => {
    if (cancelWatchCtrl) {
      cancelWatchCtrl.abort()
      cancelWatchCtrl = null
    }
  }

  const logWorkerWarn = (msg: string) => {
    console.error(
      `${new Date().toISOString()} [glade-board worker:${executor.profile}] ${msg}`,
    )
  }

  const updateLeaseDeadline = (renewed: BoardClaim | undefined) => {
    const nextRemainingMs = renewed?.expiresAt
      ? computeRemainingMs(renewed.expiresAt)
      : effectiveLeaseMs
    leaseDeadlineMs = performance.now() + nextRemainingMs
    if (!keeperStopped && fenceTimer !== undefined) {
      armFenceTimer()
    }
  }

  const stopBackgroundRenewals = () => {
    backgroundRenewStopped = true
    if (renewAttemptTimer !== undefined) {
      clearTimeout(renewAttemptTimer)
      renewAttemptTimer = undefined
    }
  }

  const stopLeaseKeeper = () => {
    keeperStopped = true
    stopBackgroundRenewals()
    if (fenceTimer !== undefined) {
      clearTimeout(fenceTimer)
      fenceTimer = undefined
    }
  }

  const markLeaseLost = (reason: string) => {
    if (leaseLost) return
    leaseLost = true
    leaseLossReason = reason
    desktopAttempt?.fenceSync(taskCanceled ? 'task_canceled' : 'lease_lost')
    stopLeaseKeeper()
    stopCancelWatch()
    logWorkerWarn(`lease lost on task #${taskId}: ${reason}`)
    controller.abort(new Error(`Lease renewal failed: ${reason}`))
  }

  const armFenceTimer = () => {
    if (fenceTimer !== undefined) {
      clearTimeout(fenceTimer)
      fenceTimer = undefined
    }
    if (keeperStopped || leaseLost) return
    const untilFenceMs = Math.max(
      0,
      Math.floor(leaseDeadlineMs - safetyMarginMs - performance.now()),
    )
    fenceTimer = setTimeout(() => {
      if (keeperStopped || leaseLost) return
      markLeaseLost(
        `monotonic lease safety fence reached (margin ${String(safetyMarginMs)}ms; renewInFlight=${String(renewInFlight)})`,
      )
    }, untilFenceMs)
  }

  const renewOnceWithTimeout = async (): Promise<BoardClaim> => {
    if (controller.signal.aborted) {
      throw new Error('Lease renewal aborted.')
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    try {
      return await Promise.race([
        held!.renew(options.leaseSeconds).catch((err: unknown) => {
          options.onRenewError?.(err)
          throw err
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(
              `held.renew() timed out after ${String(renewTimeoutMs)}ms`,
            ) as Error & { code?: string }
            err.code = 'renew_timeout'
            reject(err)
          }, renewTimeoutMs)
          onAbort = () => {
            reject(new Error('Lease renewal aborted.'))
          }
          controller.signal.addEventListener('abort', onAbort, { once: true })
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort !== undefined) {
        controller.signal.removeEventListener('abort', onAbort)
      }
    }
  }

  const sleepBrief = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (controller.signal.aborted) {
        resolve()
        return
      }
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(
        () => {
          controller.signal.removeEventListener('abort', onAbort)
          resolve()
        },
        Math.max(0, ms),
      )
      controller.signal.addEventListener('abort', onAbort, { once: true })
    })

  const renewAtBoundary = async (phase: string): Promise<boolean> => {
    const windowEnd = performance.now() + boundaryRetryMaxMs
    let backoffMs = retryInitialMs
    for (;;) {
      if (leaseLost) return false
      try {
        const renewed = await renewOnceWithTimeout()
        if (leaseLost) return false
        updateLeaseDeadline(renewed)
        return true
      } catch (err) {
        if (leaseLost) return false
        const detail = formatLeaseError(err)
        const now = performance.now()
        const remainingBeforeFenceMs = leaseDeadlineMs - safetyMarginMs - now
        if (
          isDefinitiveLeaseLossError(err) ||
          remainingBeforeFenceMs <= 0 ||
          now >= windowEnd ||
          controller.signal.aborted
        ) {
          leaseLost = true
          leaseLossReason = `${phase}: ${detail}`
          logWorkerWarn(
            `lease lost during ${phase} on task #${taskId}: ${detail}`,
          )
          return false
        }
        const waitMs = Math.min(
          backoffMs,
          Math.max(10, Math.floor(remainingBeforeFenceMs)),
          Math.max(10, Math.floor(windowEnd - now)),
        )
        logWorkerWarn(
          `transient renew error during ${phase} on task #${taskId} (retrying in ${String(waitMs)}ms; ~${String(Math.max(0, Math.round((leaseDeadlineMs - now) / 1000)))}s lease left): ${detail}`,
        )
        await sleepBrief(waitMs)
        backoffMs = Math.min(backoffMs * 2, retryMaxMs)
      }
    }
  }

  // Re-verify lease ownership and replay: 'never' readiness right at the
  // dispatch boundary (after async policy/workspace preflight) so a worker
  // whose lease expired during preflight can never double-dispatch after
  // another worker already claimed or completed the assignment.
  if (!(await renewAtBoundary('pre-dispatch'))) {
    await claimStore?.remove(taskId, executor.profile)
    return {
      taskId,
      assignmentId,
      attemptId,
      status: 'lease_lost',
      leaseLossReason,
    }
  }
  const freshView = readCollaborationThread(
    await workerHandle.readThread(taskId),
  )
  const freshSkipped = await checkReplay(freshView)
  if (freshSkipped) return freshSkipped

  // Record delivery start before invoking harness, then re-verify lease
  // ownership immediately after the write so a lease that expired during
  // `readThread` or `postDelivery` never invokes the harness.
  await postDelivery(workerHandle, taskId, {
    assignmentId,
    attemptId,
    transportState: 'started',
    attested: executor.attested,
    observedAt: new Date().toISOString(),
  })
  if (!(await renewAtBoundary('post-started'))) {
    await claimStore?.remove(taskId, executor.profile)
    return {
      taskId,
      assignmentId,
      attemptId,
      status: 'lease_lost',
      leaseLossReason,
    }
  }

  // Start periodic lease renewal + monotonic safety fence while the turn runs.
  let backgroundBackoffMs = retryInitialMs
  const scheduleNextRenew = (delayMs: number) => {
    if (keeperStopped || backgroundRenewStopped || leaseLost) return
    if (renewAttemptTimer !== undefined) {
      clearTimeout(renewAttemptTimer)
    }
    const cappedDelayMs = Math.max(
      10,
      Math.min(
        delayMs,
        Math.max(
          10,
          Math.floor(leaseDeadlineMs - safetyMarginMs - performance.now()),
        ),
      ),
    )
    renewAttemptTimer = setTimeout(() => {
      renewAttemptTimer = undefined
      if (
        keeperStopped ||
        backgroundRenewStopped ||
        leaseLost ||
        renewInFlight
      ) {
        return
      }
      renewInFlight = true
      void renewOnceWithTimeout()
        .then((renewed) => {
          renewInFlight = false
          if (keeperStopped || leaseLost) return
          backgroundBackoffMs = retryInitialMs
          updateLeaseDeadline(renewed)
          if (!backgroundRenewStopped) {
            scheduleNextRenew(renewIntervalMs)
          }
        })
        .catch((err: unknown) => {
          renewInFlight = false
          if (keeperStopped || backgroundRenewStopped || leaseLost) return
          const detail = formatLeaseError(err)
          const now = performance.now()
          const remainingBeforeFenceMs = leaseDeadlineMs - safetyMarginMs - now
          if (isDefinitiveLeaseLossError(err) || remainingBeforeFenceMs <= 0) {
            markLeaseLost(detail)
            return
          }
          const retryInMs = Math.min(
            backgroundBackoffMs,
            Math.max(10, Math.floor(remainingBeforeFenceMs)),
          )
          logWorkerWarn(
            `transient lease renew error on task #${taskId} (retrying in ${String(retryInMs)}ms; ~${String(Math.max(0, Math.round((leaseDeadlineMs - now) / 1000)))}s lease left): ${detail}`,
          )
          backgroundBackoffMs = Math.min(backgroundBackoffMs * 2, retryMaxMs)
          scheduleNextRenew(retryInMs)
        })
    }, cappedDelayMs)
  }
  armFenceTimer()
  scheduleNextRenew(renewIntervalMs)

  const recoverAfterPartialWrite = async () => {
    try {
      const latestView = readCollaborationThread(
        await workerHandle.readThread(taskId),
      )
      await recoverClaim(board, held!, latestView, assignmentId)
    } catch {
      // Best-effort recovery; lease expiry or next sweep will reconcile.
    }
  }

  if (options.desktopManager) {
    try {
      desktopAttempt = await options.desktopManager.prepareAttempt({
        taskId,
        threadId: taskId,
        assignmentId,
        attemptId,
        leaseEpoch: proof.epoch,
        project: latestAssignment.project.name,
        colleague: executor.profile,
        heldRenew: async () => {
          const renewed = await renewOnceWithTimeout()
          updateLeaseDeadline(renewed)
        },
      })
    } catch (err) {
      stopLeaseKeeper()
      if (err instanceof DesktopPreflightError) {
        const verdictMsg = await postVerdictAndHold(
          workerHandle,
          held!,
          taskId,
          {
            assignmentId,
            attemptId,
            contributionId: `contrib-${attemptId}`,
            outcome: 'constraint_mismatch',
            hasWrittenReply: false,
            summary: err.message,
            error: err.code,
          },
        )
        await claimStore?.remove(taskId, executor.profile)
        return {
          taskId,
          assignmentId,
          attemptId,
          status: 'constraint_mismatch',
          verdictMessageId: verdictMsg.id,
        }
      }
      await recoverAfterPartialWrite()
      await claimStore?.remove(taskId, executor.profile)
      throw err
    }
  }

  if (options.watchTaskCancellation) {
    const watchCtrl = new AbortController()
    cancelWatchCtrl = watchCtrl
    options.watchTaskCancellation({
      taskId,
      signal: watchCtrl.signal,
      onCanceled: () => {
        if (taskCanceled || leaseLost) return
        taskCanceled = true
        desktopAttempt?.fenceSync('task_canceled')
        stopLeaseKeeper()
        stopCancelWatch()
        logWorkerWarn(`task #${taskId} was canceled externally`)
        controller.abort(new Error('Task canceled externally.'))
      },
    })
  }

  let result: TurnExecutionResult
  try {
    result = await executor.executeTurn({
      thread: view,
      threadId: taskId,
      assignment: latestAssignment,
      attemptId,
      downloadAttachment: workerHandle.download
        ? (attachmentId: string) => workerHandle.download!(attachmentId)
        : undefined,
      readThread: async (id: string) =>
        readCollaborationThread(await workerHandle.readThread(id)),
      desktopMcp: desktopAttempt?.mcpInjection,
      signal: controller.signal,
    })
    // RFC 0008 turn-exit revocation barrier: synchronously fence admission and
    // await BrowserContext close + grant-end publication BEFORE verdict or
    // checkpoint upload runs (covers terminal, uncertain, and not_sent).
    if (desktopAttempt) {
      const endReason = resolveDesktopEndReason('turn_ended')
      desktopAttempt.fenceSync(endReason)
      await desktopAttempt.revoke(endReason)
    }
  } catch (err) {
    stopLeaseKeeper()
    stopCancelWatch()
    if (desktopAttempt) {
      const endReason = resolveDesktopEndReason('worker_aborted')
      desktopAttempt.fenceSync(endReason)
      await desktopAttempt.revoke(endReason).catch(() => undefined)
    }
    if (!leaseLost && !taskCanceled) {
      await postDelivery(workerHandle, taskId, {
        assignmentId,
        attemptId,
        transportState: 'sent_unanswered',
        attested: executor.attested,
        observedAt: new Date().toISOString(),
      }).catch(() => undefined)
      await recoverAfterPartialWrite()
    }
    await claimStore?.remove(taskId, executor.profile)
    throw err
  }

  // Verify lease ownership before publishing any terminal delivery or verdict.
  stopBackgroundRenewals()
  stopCancelWatch()
  const confirmAndStopCanceledAttempt = async (
    resource: ResourceLeaseRef | undefined,
  ) => {
    if (!resource) return
    let confirmedCanceled = taskCanceled
    if (!confirmedCanceled) {
      try {
        const latest = await workerHandle.readThread(taskId)
        if (latest.task?.state === 'canceled') {
          confirmedCanceled = true
        }
      } catch {
        // Leave confirmedCanceled false on transient read failure.
      }
    }
    if (confirmedCanceled) {
      await stopCanceledAttempt(resource)
    }
  }
  if (leaseLost || taskCanceled) {
    stopLeaseKeeper()
    if (desktopAttempt) {
      const endReason = resolveDesktopEndReason('worker_aborted')
      desktopAttempt.fenceSync(endReason)
      await desktopAttempt.revoke(endReason).catch(() => undefined)
    }
    // Only explicit `task_canceled` stops detached external owners (such as
    // AHP's detached `action owner`). Supervisor shutdown/drain leaves healthy
    // detached owners alive for crash-recovery reconciliation.
    await confirmAndStopCanceledAttempt(result.resource)
    await claimStore?.remove(taskId, executor.profile)
    await releaseUnusedWorktree(result.worktree)
    await transitionResourceToRetained(result.resource)
    return {
      taskId,
      assignmentId,
      attemptId,
      status: 'lease_lost',
      leaseLossReason:
        leaseLossReason ?? (taskCanceled ? 'task_canceled' : undefined),
    }
  }
  if (!(await renewAtBoundary('pre-verdict'))) {
    stopLeaseKeeper()
    await confirmAndStopCanceledAttempt(result.resource)
    await claimStore?.remove(taskId, executor.profile)
    await releaseUnusedWorktree(result.worktree)
    await transitionResourceToRetained(result.resource)
    return {
      taskId,
      assignmentId,
      attemptId,
      status: 'lease_lost',
      leaseLossReason,
    }
  }

  try {
    if (result.kind === 'uncertain') {
      await postDelivery(workerHandle, taskId, {
        assignmentId,
        attemptId,
        transportState: 'sent_unanswered',
        attested: executor.attested,
        conversationRef: result.conversationRef,
        observedAt: new Date().toISOString(),
        lastChangedAt: new Date().toISOString(),
      })
      const reason =
        truncateRecoveryReason(result.summary) ||
        'Host action outcome remains uncertain; requires explicit reconciliation.'
      await held!.block(reason, { kind: 'needs_reconciliation' })
      await claimStore?.remove(taskId, executor.profile)
      await releaseUnusedWorktree(result.worktree)
      await transitionResourceToRetained(result.resource)
      return {
        taskId,
        assignmentId,
        attemptId,
        status: 'needs_reconciliation',
      }
    }

    if (result.kind === 'not_sent') {
      await postDelivery(workerHandle, taskId, {
        assignmentId,
        attemptId,
        transportState: 'not_sent',
        attested: executor.attested,
        observedAt: new Date().toISOString(),
        lastChangedAt: new Date().toISOString(),
      })
      if (result.retryable) {
        await held!.release()
        await claimStore?.remove(taskId, executor.profile)
        await releaseUnusedWorktree(result.worktree)
        await transitionResourceToRetained(result.resource)
        return {
          taskId,
          assignmentId,
          attemptId,
          status: 'released_not_sent',
        }
      }
      const verdict: GladeVerdictV1 = {
        assignmentId,
        attemptId,
        contributionId: `contrib-${attemptId}`,
        outcome: result.outcome,
        hasWrittenReply: false,
        summary: result.summary,
        error: result.error,
      }
      const verdictMsg = await postVerdictAndHold(
        workerHandle,
        held!,
        taskId,
        verdict,
      )
      await claimStore?.remove(taskId, executor.profile)
      await releaseUnusedWorktree(result.worktree)
      await transitionResourceToRetained(result.resource)
      return {
        taskId,
        assignmentId,
        attemptId,
        status: 'verdict_posted',
        verdictMessageId: verdictMsg.id,
      }
    }

    await postDelivery(workerHandle, taskId, {
      assignmentId,
      attemptId,
      transportState: 'answered',
      attested: executor.attested,
      conversationRef: result.conversationRef,
      observedAt: new Date().toISOString(),
      lastChangedAt: new Date().toISOString(),
    })

    const { verdict, attachments } = await prepareTurnVerdict(
      workerHandle,
      taskId,
      assignmentId,
      attemptId,
      result,
      result.checkpointExport,
    )
    const verdictMsg = await postVerdictAndHold(
      workerHandle,
      held!,
      taskId,
      verdict,
      attachments ? { attachments } : undefined,
    )
    await claimStore?.remove(taskId, executor.profile)
    await releaseUnusedWorktree(result.worktree)
    await transitionResourceToRetained(result.resource)

    return {
      taskId,
      assignmentId,
      attemptId,
      status: 'verdict_posted',
      verdictMessageId: verdictMsg.id,
    }
  } catch (err) {
    if (!leaseLost) {
      await recoverAfterPartialWrite()
    }
    await claimStore?.remove(taskId, executor.profile)
    throw err
  } finally {
    stopLeaseKeeper()
    stopCancelWatch()
    if (desktopAttempt) {
      const endReason = resolveDesktopEndReason('worker_aborted')
      desktopAttempt.fenceSync(endReason)
      await desktopAttempt.revoke(endReason).catch(() => undefined)
    }
  }
}
