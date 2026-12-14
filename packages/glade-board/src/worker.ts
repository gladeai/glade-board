import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  BoardClaim,
  BoardClaimProof,
  BoardHandle,
} from '@gladeai/agent-plugins/board'
import {
  canDispatchAssignment,
  checkTargetConstraints,
  postDelivery,
  postVerdictAndHold,
  readCollaborationThread,
  type AttestedWorker,
  type GladeAssignmentV1,
  type GladeVerdictV1,
} from '@gladeai/agent-plugins/collaboration'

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
    async remove(taskId: string, profile: string): Promise<void> {
      await rm(fileFor(taskId, profile), { force: true })
    },
  }
}

export interface TurnExecutionResult {
  readonly outcome: 'completed_turn' | 'interrupted' | 'failed'
  readonly hasWrittenReply: boolean
  readonly summary: string
  readonly conversationRef?: string | undefined
  readonly artifactRefs?: readonly string[] | undefined
  readonly error?: string | undefined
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
  executeTurn(request: {
    readonly threadId: string
    readonly assignment: GladeAssignmentV1
    readonly attemptId: string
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
}

export interface RunWorkerTaskOutcome {
  readonly taskId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly status:
    | 'verdict_posted'
    | 'constraint_mismatch'
    | 'project_denied'
    | 'skipped_uncertain'
    | 'skipped_settled'
    | 'lease_lost'
  readonly verdictMessageId?: string | undefined
}

/**
 * Claim and execute a single delegated Board task fail-closed:
 * 1. Claim under a fenced lease and persist `{ epoch, token }` if a ClaimStore is supplied.
 * 2. Read the latest `glade.assignment@1` block and enforce `replay: 'never'` (`canDispatchAssignment`).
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
  const latestAssignment = view.assignments.at(-1)?.data
  if (!latestAssignment) {
    await held!.release()
    await claimStore?.remove(taskId, executor.profile)
    throw new Error(`Task "${taskId}" has no valid glade.assignment@1 block.`)
  }

  const assignmentId = latestAssignment.assignmentId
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
  const readiness = canDispatchAssignment(view, assignmentId)
  if (!readiness.allowed) {
    if (readiness.reason === 'already_settled') {
      // Repair missing hold if a previous worker posted the verdict then crashed
      // before calling held.block(), preventing a claim -> release -> reclaim loop.
      await held!
        .block('Verdict already posted; holding for independent review.', {
          kind: 'awaiting_review',
        })
        .catch(() => held!.release().catch(() => undefined))
    } else {
      await held!
        .block(
          'Previous attempt left uncertain delivery; requires explicit reconciliation.',
          { kind: 'needs_reconciliation' },
        )
        .catch(() => held!.release().catch(() => undefined))
    }
    await claimStore?.remove(taskId, executor.profile)
    return {
      taskId,
      assignmentId,
      attemptId: readiness.attemptId,
      status:
        readiness.reason === 'uncertain_delivery'
          ? 'skipped_uncertain'
          : 'skipped_settled',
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

  // Record delivery start before invoking harness.
  await postDelivery(workerHandle, taskId, {
    assignmentId,
    attemptId,
    transportState: 'started',
    attested: executor.attested,
    observedAt: new Date().toISOString(),
  })

  // Renew lease periodically using the actual granted expiry (hosted Board caps
  // leases at 5 minutes even when a longer leaseSeconds is requested). Track
  // lease loss explicitly so an obsolete worker NEVER posts an unfenced verdict.
  let leaseLost = false
  const grantedMs = grantedExpiresAt
    ? Date.parse(grantedExpiresAt) - Date.now()
    : Number.NaN
  const effectiveLeaseMs =
    Number.isFinite(grantedMs) && grantedMs > 5_000
      ? grantedMs
      : (options.leaseSeconds ?? 300) * 1000
  const renewIntervalMs = Math.max(
    5_000,
    Math.min(60_000, Math.floor(effectiveLeaseMs / 3)),
  )
  let renewInFlight = false
  const renewTimer = setInterval(() => {
    if (renewInFlight || leaseLost) return
    renewInFlight = true
    void held!
      .renew(options.leaseSeconds)
      .catch(() => {
        leaseLost = true
        controller.abort(new Error('Lease renewal failed (claim_lost).'))
      })
      .finally(() => {
        renewInFlight = false
      })
  }, renewIntervalMs)

  let result: TurnExecutionResult
  try {
    result = await executor.executeTurn({
      threadId: taskId,
      assignment: latestAssignment,
      attemptId,
      signal: controller.signal,
    })
  } catch (err) {
    clearInterval(renewTimer)
    if (!leaseLost) {
      await postDelivery(workerHandle, taskId, {
        assignmentId,
        attemptId,
        transportState: 'sent_unanswered',
        attested: executor.attested,
        observedAt: new Date().toISOString(),
      })
    }
    await claimStore?.remove(taskId, executor.profile)
    throw err
  }

  // Verify lease ownership before publishing any terminal delivery or verdict.
  if (leaseLost) {
    clearInterval(renewTimer)
    await claimStore?.remove(taskId, executor.profile)
    return {
      taskId,
      assignmentId,
      attemptId,
      status: 'lease_lost',
    }
  }
  try {
    await held!.renew(options.leaseSeconds)
  } catch {
    clearInterval(renewTimer)
    await claimStore?.remove(taskId, executor.profile)
    return {
      taskId,
      assignmentId,
      attemptId,
      status: 'lease_lost',
    }
  }

  try {
    await postDelivery(workerHandle, taskId, {
      assignmentId,
      attemptId,
      transportState: 'answered',
      attested: executor.attested,
      conversationRef: result.conversationRef,
      observedAt: new Date().toISOString(),
      lastChangedAt: new Date().toISOString(),
    })

    const verdict: GladeVerdictV1 = {
      assignmentId,
      attemptId,
      contributionId: `contrib-${attemptId}`,
      outcome: result.outcome,
      hasWrittenReply: result.hasWrittenReply,
      summary: result.summary,
      artifactRefs: result.artifactRefs,
      error: result.error,
    }
    const verdictMsg = await postVerdictAndHold(
      workerHandle,
      held!,
      taskId,
      verdict,
    )
    await claimStore?.remove(taskId, executor.profile)

    return {
      taskId,
      assignmentId,
      attemptId,
      status: 'verdict_posted',
      verdictMessageId: verdictMsg.id,
    }
  } finally {
    clearInterval(renewTimer)
  }
}
