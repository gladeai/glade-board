import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  BoardAttachment,
  BoardClaim,
  BoardClaimProof,
  BoardHandle,
} from '@gladeai/glade-board-protocol/board'
import {
  canDispatchAssignment,
  checkTargetConstraints,
  postDelivery,
  postVerdictAndHold,
  readCollaborationThread,
  settleConsumedThread,
  type AttestedWorker,
  type CollaborationThreadView,
  type GladeAssignmentV1,
  type GladeCheckpointRef,
  type GladeVerdictV1,
} from '@gladeai/glade-board-protocol/collaboration'
import type { ExportedCheckpoint } from './worktree.ts'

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
      const readiness = canDispatchAssignment(view, claim.assignmentId)
      if (!readiness.allowed && readiness.reason === 'already_settled') {
        await held
          .block('Recovered verdict after worker restart; ready for review.', {
            kind: 'awaiting_review',
          })
          .catch(() => undefined)
        // Write-then-read handshake (RFC 0007): check if a receipt already landed.
        const postHoldView = readCollaborationThread(
          await workerHandle.readThread(claim.taskId),
        )
        const assignment = postHoldView.assignments.find(
          (a) => a.data.assignmentId === claim.assignmentId,
        )?.data
        const verdict = [...postHoldView.verdicts]
          .reverse()
          .find((v) => v.data.assignmentId === claim.assignmentId)
        if (
          assignment?.reviewer === 'coordinator' &&
          verdict?.data.outcome === 'completed_turn' &&
          verdict.data.hasWrittenReply &&
          postHoldView.receipts.some(
            (r) =>
              r.data.assignmentId === claim.assignmentId &&
              r.data.verdictMessageId === verdict.messageId,
          )
        ) {
          const isClientPrincipal = Boolean(
            postHoldView.assignments
              .at(-1)
              ?.by.principal.startsWith('board:client'),
          )
          await settleConsumedThread(
            opts.board,
            claim.taskId,
            {
              assignmentId: claim.assignmentId,
              verdictMessageId: verdict.messageId,
            },
            {
              coordinatorProfile: isClientPrincipal ? undefined : 'coordinator',
            },
          ).catch(() => undefined)
        }
      } else if (
        !readiness.allowed &&
        readiness.reason === 'uncertain_delivery'
      ) {
        await held
          .block(
            'Worker restarted with uncertain delivery; requires explicit reconciliation.',
            { kind: 'needs_reconciliation' },
          )
          .catch(() => undefined)
      } else {
        await held.release().catch(() => undefined)
      }
    } catch {
      // ignore unreachable thread or expired lease
    }
    await opts.claimStore.remove(claim.taskId, claim.profile)
    swept += 1
  }
  return swept
}

export interface TurnExecutionResult {
  readonly outcome: 'completed_turn' | 'interrupted' | 'failed'
  readonly hasWrittenReply: boolean
  readonly summary: string
  readonly conversationRef?: string | undefined
  readonly artifactRefs?: readonly string[] | undefined
  readonly checkpointExport?: ExportedCheckpoint | undefined
  /**
   * When true, the underlying host action outcome is still unresolved (e.g.
   * an AHP detached owner did not reach a terminal result before polling
   * expired). `runWorkerTask` must record `sent_unanswered` and park on
   * `needs_reconciliation` rather than posting a terminal `answered` + verdict.
   */
  readonly requiresReconciliation?: boolean | undefined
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
    | 'needs_reconciliation'
    | 'constraint_mismatch'
    | 'project_denied'
    | 'skipped_uncertain'
    | 'skipped_settled'
    | 'skipped_wrong_machine'
    | 'skipped_missing_workspace'
    | 'held_missing_workspace'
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
      // Write-then-read handshake (RFC 0007): converge if a receipt already landed.
      try {
        const postHoldView = readCollaborationThread(
          await workerHandle.readThread(taskId),
        )
        const verdict = [...postHoldView.verdicts]
          .reverse()
          .find((v) => v.data.assignmentId === assignmentId)
        if (
          latestAssignment.reviewer === 'coordinator' &&
          verdict?.data.outcome === 'completed_turn' &&
          verdict.data.hasWrittenReply &&
          postHoldView.receipts.some(
            (r) =>
              r.data.assignmentId === assignmentId &&
              r.data.verdictMessageId === verdict.messageId,
          )
        ) {
          const isClientPrincipal = Boolean(
            postHoldView.assignments
              .at(-1)
              ?.by.principal.startsWith('board:client'),
          )
          await settleConsumedThread(
            board,
            taskId,
            { assignmentId, verdictMessageId: verdict.messageId },
            {
              coordinatorProfile: isClientPrincipal ? undefined : 'coordinator',
            },
          )
        }
      } catch {
        // Best-effort convergence; hold repair is already complete.
      }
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

  // Re-verify lease ownership and replay: 'never' readiness right at the
  // dispatch boundary (after async policy/workspace preflight) so a worker
  // whose lease expired during preflight can never double-dispatch after
  // another worker already claimed or completed the assignment.
  try {
    await held!.renew(options.leaseSeconds)
  } catch {
    await claimStore?.remove(taskId, executor.profile)
    return {
      taskId,
      assignmentId,
      attemptId,
      status: 'lease_lost',
    }
  }
  const freshView = readCollaborationThread(
    await workerHandle.readThread(taskId),
  )
  const freshReadiness = canDispatchAssignment(freshView, assignmentId)
  if (!freshReadiness.allowed) {
    await claimStore?.remove(taskId, executor.profile)
    return {
      taskId,
      assignmentId,
      attemptId: freshReadiness.attemptId,
      status:
        freshReadiness.reason === 'uncertain_delivery'
          ? 'skipped_uncertain'
          : 'skipped_settled',
    }
  }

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
  try {
    await held!.renew(options.leaseSeconds)
  } catch {
    await claimStore?.remove(taskId, executor.profile)
    return {
      taskId,
      assignmentId,
      attemptId,
      status: 'lease_lost',
    }
  }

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
      thread: view,
      threadId: taskId,
      assignment: latestAssignment,
      attemptId,
      downloadAttachment: workerHandle.download
        ? (attachmentId: string) => workerHandle.download!(attachmentId)
        : undefined,
      readThread: async (id: string) =>
        readCollaborationThread(await workerHandle.readThread(id)),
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
    if (result.requiresReconciliation) {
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
        result.summary.trim().slice(0, 977) ||
        'Host action outcome remains uncertain; requires explicit reconciliation.'
      await held!.block(reason, { kind: 'needs_reconciliation' })
      await claimStore?.remove(taskId, executor.profile)
      return {
        taskId,
        assignmentId,
        attemptId,
        status: 'needs_reconciliation',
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

    let checkpoint: GladeCheckpointRef | undefined
    let attachments: readonly BoardAttachment[] | undefined
    let summary = result.summary
    if (result.checkpointExport) {
      if (!workerHandle.upload) {
        throw new Error(
          'BoardHandle does not support upload(); cannot publish worktree checkpoint attachment.',
        )
      }
      const cp = result.checkpointExport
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
      artifactRefs: result.artifactRefs,
      ...(checkpoint ? { checkpoint } : {}),
      error: result.error,
    }
    const verdictMsg = await postVerdictAndHold(
      workerHandle,
      held!,
      taskId,
      verdict,
      attachments ? { attachments } : undefined,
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
