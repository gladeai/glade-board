import { lstat, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Board } from '@vercel/board'
import type {
  BoardHandle,
  HeldBoardTask,
} from '@gladeai/glade-board-protocol/board'
import {
  postDelivery,
  postVerdictAndHold,
  readCollaborationThread,
  selectCurrentRound,
} from '@gladeai/glade-board-protocol/collaboration'
import { parseAhpActionResult, parseAhpConversationRef } from './ahp-runner.ts'
import { loadWarmWorktreeState, saveWarmWorktreeState } from './predecessor.ts'
import {
  listResourceManifests,
  loadResourceManifest,
  markResourceRetained,
  withResourceGcLock,
  type LocalResourceManifest,
} from './resources.ts'
import { runSubprocess, sanitizedEnv } from './subprocess.ts'
import { prepareTurnVerdict, recoverClaim, type ClaimStore } from './worker.ts'
import {
  exportWorktreeCheckpoint,
  resolveCacheClonePath,
  resolveWorktreeRoot,
} from './worktree.ts'

interface SweepOptions {
  board: BoardHandle
  rootDir: string
  binaryPath: string
  machineId: string
  channel: string
  profiles: ReadonlyMap<string, string>
  tasks: Board['tasks']
  claimStore: ClaimStore
  inFlight: Set<string>
  signal: AbortSignal
  isShuttingDown: () => boolean
  logError: (message: string) => void
}

async function retainedWorktree(
  opts: SweepOptions,
  manifest: LocalResourceManifest,
  conversationRef: string,
) {
  if (manifest.workspaceMode !== 'worktree') return null
  const state = await loadWarmWorktreeState(
    join(opts.rootDir, 'runs'),
    conversationRef,
  )
  if (
    !state ||
    state.failedExportTreeOid ||
    state.worktreeDir !== manifest.ownedPath ||
    dirname(state.worktreeDir) !== resolveWorktreeRoot(opts.rootDir) ||
    state.bareDir !==
      resolveCacheClonePath(opts.rootDir, manifest.projectName) ||
    state.baseOid !== manifest.lastBaseOid ||
    state.treeOid !== manifest.lastTreeOid ||
    state.pinnedRef !== manifest.pinnedCheckpointRef ||
    !(await lstat(state.worktreeDir)).isDirectory() ||
    !(await lstat(join(state.worktreeDir, '.git'))).isDirectory() ||
    !(await lstat(state.bareDir)).isDirectory()
  ) {
    throw new Error('Retained worktree does not match the local attempt.')
  }
  return state
}

async function harvest(
  opts: SweepOptions,
  manifest: LocalResourceManifest,
  profile: string,
) {
  const { owner, hostHandle, targetName } = manifest
  const { threadId, assignmentId, attemptId } = owner
  const { actionStore, actionRef, runDir } = hostHandle
  if (
    !actionStore ||
    !actionRef ||
    actionRef.key !== targetName ||
    !/^[a-f0-9]{64}$/.test(actionRef.operation)
  )
    return false
  const runsDir = join(opts.rootDir, 'runs')
  const board = opts.board.as(profile)
  const candidate = async (state: 'blocked' | 'claimed' | 'ready') => {
    const thread = await board.readThread(threadId)
    const round = selectCurrentRound(readCollaborationThread(thread))
    const assignment = round.assignment?.data
    const delivery = round.deliveries.findLast(
      (d) => d.data.transportState === 'sent_unanswered',
    )
    const last = round.deliveries.at(-1)
    const ref = parseAhpConversationRef(delivery?.data.conversationRef)
    const attempts = new Map(
      round.deliveries.map(({ data }) => [data.attemptId, data.transportState]),
    )
    for (const [id, transport] of attempts) {
      if (id !== attemptId && transport !== 'not_sent') return null
    }
    if (
      thread.root.id !== threadId ||
      round.task?.state !== state ||
      (state === 'blocked' &&
        round.task.blockKind !== 'needs_reconciliation') ||
      round.malformed ||
      round.verdict ||
      round.cancellations.length ||
      round.hasDecisionEvidence ||
      assignment?.assignmentId !== assignmentId ||
      assignment.target.profile !== profile ||
      (assignment.target.constraints.machine &&
        assignment.target.constraints.machine !== opts.machineId) ||
      assignment.project.name !== manifest.projectName ||
      (assignment.project.workspaceMode ?? 'required') !==
        manifest.workspaceMode ||
      !delivery ||
      !delivery.noSync ||
      delivery.by.profile !== profile ||
      (round.task.assignee && round.task.assignee !== delivery.by.actor) ||
      (state === 'claimed' && round.task.claimedBy !== delivery.by.actor) ||
      delivery.data.attemptId !== attemptId ||
      delivery.data.attested.host !== 'ahp' ||
      delivery.data.attested.machine !== opts.machineId ||
      !last ||
      last.data.attemptId !== attemptId ||
      last.by.actor !== delivery.by.actor ||
      !last.noSync ||
      last.data.conversationRef !== delivery.data.conversationRef ||
      !isDeepStrictEqual(last.data.attested, delivery.data.attested) ||
      !ref ||
      !/^[a-zA-Z0-9_-]+$/.test(ref.threadKey) ||
      join(runsDir, 'threads', ref.threadKey, 'ahp-action-store') !==
        actionStore ||
      !isDeepStrictEqual(ref.assignmentRef, actionRef)
    )
      return null
    return {
      delivery: delivery.data,
      last: last.data,
      actor: delivery.by.actor,
    }
  }

  const initial = await candidate('blocked')
  const conversationRef = initial?.delivery.conversationRef
  if (!initial || !conversationRef) return false
  // Only use the executor's original request and local paths, never a Board-supplied path.
  const request = join(runDir, 'result-req.json')
  if (
    !isDeepStrictEqual(JSON.parse(await readFile(request, 'utf8')), {
      assignment: actionRef,
    }) ||
    !(
      await lstat(join(actionStore, actionRef.operation, 'record.json'))
    ).isFile()
  )
    return false
  const res = await runSubprocess(
    opts.binaryPath,
    ['action', 'result', actionStore, request],
    {
      env: sanitizedEnv(),
      signal: AbortSignal.any([opts.signal, AbortSignal.timeout(10_000)]),
    },
  )
  if (res.code !== 0) return false
  const result = parseAhpActionResult(res.stdout, conversationRef)
  if (!result) return false
  const envelope = JSON.parse(res.stdout) as {
    assignment?: unknown
    action?: unknown
  }
  if (!isDeepStrictEqual(envelope.assignment ?? envelope.action, actionRef))
    return false
  const transportState = result.kind === 'not_sent' ? 'not_sent' : 'answered'
  if (
    initial.last.transportState !== 'sent_unanswered' &&
    initial.last.transportState !== transportState
  )
    return false

  const locked = await withResourceGcLock(opts.rootDir, async () => {
    if (
      !isDeepStrictEqual(
        await loadResourceManifest(opts.rootDir, manifest.resourceId),
        manifest,
      )
    )
      return false
    const state = await retainedWorktree(opts, manifest, conversationRef)
    // Unblock and claim are separate Board operations; a competing worker can win.
    if (
      opts.isShuttingDown() ||
      !isDeepStrictEqual(await candidate('blocked'), initial)
    )
      return false
    let held: HeldBoardTask | undefined
    let checkpoint
    try {
      await opts.board.tasks.unblock(threadId)
      const claim = await board.tasks.claim(threadId, { signal: opts.signal })
      held = claim.held
      await opts.claimStore.save({
        taskId: threadId,
        profile,
        assignmentId,
        attemptId,
        epoch: claim.epoch,
        token: claim.token,
        claimedAt: new Date().toISOString(),
      })
      if (!isDeepStrictEqual(await candidate('claimed'), initial))
        throw new Error('Round changed before reconciliation.')
      if (state) {
        checkpoint = await exportWorktreeCheckpoint({
          ...state,
          pinRef: state.pinnedRef,
          binaryPath: opts.binaryPath,
          message: `glade-board checkpoint ${assignmentId} (${attemptId})`,
          signal: opts.signal,
        })
        await held.renew()
      }
      const { verdict, attachments } = await prepareTurnVerdict(
        board,
        threadId,
        assignmentId,
        attemptId,
        result,
        checkpoint ?? undefined,
      )
      if (
        opts.signal.aborted ||
        !isDeepStrictEqual(await candidate('claimed'), initial)
      )
        throw new Error('Round changed during reconciliation.')
      await held.renew()
      if (initial.last.transportState === 'sent_unanswered') {
        const now = new Date().toISOString()
        await postDelivery(board, threadId, {
          ...initial.delivery,
          transportState,
          observedAt: now,
          lastChangedAt: now,
        })
        const updated = await candidate('claimed')
        if (!updated || updated.last.transportState !== transportState)
          throw new Error('Round changed before verdict.')
        await held.renew()
      }
      await postVerdictAndHold(
        board,
        held,
        threadId,
        verdict,
        attachments ? { attachments } : undefined,
      )
    } catch (err) {
      if (held) {
        const view = readCollaborationThread(await board.readThread(threadId))
        const round = selectCurrentRound(view)
        if (
          round.assignment?.data.assignmentId === assignmentId &&
          !round.verdict &&
          !round.cancellation
        ) {
          await held.block('AHP result publication interrupted.', {
            kind: 'needs_reconciliation',
          })
        } else {
          await recoverClaim(board, held, view, assignmentId)
        }
      } else if (await candidate('ready')) {
        await opts.board.tasks.block(
          threadId,
          'Could not reclaim AHP result.',
          {
            kind: 'needs_reconciliation',
          },
        )
      }
      if (held) await opts.claimStore.remove(threadId, profile)
      throw err
    }
    await opts.claimStore.remove(threadId, profile)
    if (checkpoint && state) {
      const pinnedRef = checkpoint.pinnedRef ?? state.pinnedRef
      await saveWarmWorktreeState([runDir, dirname(actionStore)], {
        ...state,
        baseOid: checkpoint.commitOid,
        treeOid: checkpoint.treeOid,
        pinnedRef,
      })
      await markResourceRetained(
        opts.rootDir,
        manifest.resourceId,
        owner.generation,
        {
          lastBaseOid: checkpoint.commitOid,
          lastTreeOid: checkpoint.treeOid,
          pinnedCheckpointRef: pinnedRef,
        },
      )
    }
    return true
  })
  return locked.acquired && locked.value
}

export async function sweepAhpReconciliation(
  opts: SweepOptions,
): Promise<number> {
  if (!opts.profiles.size) return 0
  const manifests = (await listResourceManifests(opts.rootDir)).filter(
    (m) =>
      m.backend === 'ahp' &&
      m.targetKind === 'colleague' &&
      m.owner.leaseState === 'retained' &&
      opts.profiles.has(m.targetName),
  )
  if (!manifests.length) return 0
  // Avoid reading the full thread for every retained (usually settled) attempt.
  const blocked = new Set<string>()
  let after: string | undefined
  try {
    while (!opts.isShuttingDown()) {
      const page = await opts.tasks.list({
        channel: opts.channel,
        state: 'blocked',
        limit: 50,
        ...(after ? { after } : {}),
      })
      for (const { message } of page.tasks) {
        if (message.task?.blocked?.kind === 'needs_reconciliation')
          blocked.add(message.id)
      }
      if (page.tasks.length < 50 || !page.cursor || page.cursor === after) break
      after = page.cursor
    }
  } catch (err) {
    opts.logError(
      `[glade-board] AHP hold scan deferred: ${err instanceof Error ? err.message : String(err)}`,
    )
    return 0
  }
  let harvested = 0
  for (const manifest of manifests) {
    if (opts.isShuttingDown()) break
    const { threadId } = manifest.owner
    const profile = opts.profiles.get(manifest.targetName)
    if (!profile || !blocked.has(threadId) || opts.inFlight.has(threadId))
      continue
    opts.inFlight.add(threadId)
    try {
      if (await harvest(opts, manifest, profile)) harvested++
    } catch (err) {
      opts.logError(
        `[glade-board] AHP reconciliation for ${threadId} deferred: ${err instanceof Error ? err.message : String(err)}`,
      )
    } finally {
      opts.inFlight.delete(threadId)
    }
  }
  return harvested
}
