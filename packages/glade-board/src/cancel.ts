import { createHash } from 'node:crypto'
import type {
  BoardAuthor,
  BoardHandle,
} from '@gladeai/glade-board-protocol/board'
import {
  claimedNativeCancelReason,
  decideCancellation,
  GLADE_CANCEL_SCHEMA,
  GLADE_CANCEL_V2_SCHEMA,
  gladeCancelV1Schema,
  gladeCancelV2Schema,
  MAX_CANCEL_REASON,
  nativeCancelReason,
  readCollaborationThread,
  selectCurrentRound,
  type GladeCancelV1,
} from '@gladeai/glade-board-protocol/collaboration'
import { parseSchema } from '@gladeai/glade-board-protocol/board'

export interface CancelInput {
  readonly threadId: string
  readonly assignmentId: string
  readonly reason: string
  readonly originHost: string
  readonly originSessionId: string
}

export interface CancelResult {
  readonly status: 'canceled'
  readonly threadId: string
  readonly assignmentId: string
  readonly cancelMessageId: string
  readonly reason: string
}

export function cancellationOrigin(
  args: Record<string, unknown> = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const originHost =
    env.GLADE_ORIGIN_HOST ??
    (typeof args.originHost === 'string' ? args.originHost : '')
  const originSessionId =
    env.GLADE_ORIGIN_SESSION_ID ??
    env.ANTIGRAVITY_CONVERSATION_ID ??
    env.CODEX_THREAD_ID ??
    (typeof args.originSessionId === 'string' ? args.originSessionId : '')
  if (!originHost.trim() || !originSessionId.trim())
    throw new Error('Cancellation requires originHost and originSessionId.')
  return { originHost: originHost.trim().toLowerCase(), originSessionId }
}

export interface OwnerCancelInput {
  readonly threadId: string
  readonly reason: string
}

export interface OwnerCancelResult {
  readonly status: 'canceled'
  readonly threadId: string
  readonly reason: string
  readonly ownerCancel: true
}

/**
 * Direct Board-owner cancellation (`glade-board cancel <threadId> --owner --reason <text>`).
 * Cancels the task natively on the Board without relaxing coordinator provenance
 * on `glade.cancel@1`, yielding `canceled_externally`, aborting any active worker
 * via `watchTaskCancellation`, and triggering immediate settlement reaping.
 */
export async function cancelAsOwner(
  board: BoardHandle,
  input: OwnerCancelInput,
): Promise<OwnerCancelResult> {
  const threadId = input.threadId.trim()
  const reason = input.reason.trim()
  if (!threadId || !reason || reason.length > MAX_CANCEL_REASON) {
    throw new Error(
      `Owner cancellation requires threadId and a reason of 1–${MAX_CANCEL_REASON} characters.`,
    )
  }
  const thread = await board.readThread(threadId)
  const state = thread.task?.state
  if (state === 'canceled') {
    return { status: 'canceled', threadId, reason, ownerCancel: true }
  }
  if (state === 'completed' || state === 'failed') {
    throw new Error(`Cannot cancel a ${state} task.`)
  }
  await board.tasks.cancel(threadId, reason)
  return { status: 'canceled', threadId, reason, ownerCancel: true }
}

export async function cancelRound(
  board: BoardHandle,
  author: BoardAuthor,
  input: CancelInput,
): Promise<CancelResult> {
  const threadId = input.threadId.trim()
  const assignmentId = input.assignmentId.trim()
  const reason = input.reason.trim()
  if (
    !threadId ||
    !assignmentId ||
    !reason ||
    reason.length > MAX_CANCEL_REASON
  )
    throw new Error(
      `Cancellation requires threadId, assignmentId and a reason of 1–${MAX_CANCEL_REASON} characters.`,
    )
  const coordinator = {
    host: input.originHost.toLowerCase(),
    sessionId: input.originSessionId,
  }
  const request = { assignmentId, reason, coordinator, author }
  const read = async () =>
    selectCurrentRound(
      readCollaborationThread(await board.readThread(threadId)),
    )
  const initial = await read()
  const reservation = `[cancel:${createHash('sha256').update(assignmentId).digest('hex')}] ${reason}`
  let round = initial
  let postedId = initial.cancellation?.messageId
  const phases = {
    reserve: 1,
    cancel_claimed: 1,
    post: 2,
    post_claimed_audit: 2,
    finish: 3,
  }
  let phase = 0
  let failure: unknown
  // Each write must advance the persisted state. A lost response or competing
  // identical writer is harmless only if the next read proves that progress.
  for (;;) {
    const decision = decideCancellation(round, request)
    if (decision.action === 'refuse') throw new Error(decision.reason)
    if (
      round.assignment?.messageId !== initial.assignment?.messageId ||
      (decision.action !== 'post_claimed_audit' &&
        decision.action !== 'done' &&
        round.verdict?.messageId !== initial.verdict?.messageId) ||
      (round.cancellation &&
        round.cancellation.data.previousState !== 'claimed' &&
        round.cancellation.data.attemptId !==
          (round.verdict?.data.attemptId ??
            round.deliveries.at(-1)?.data.attemptId)) ||
      (postedId && round.cancellation?.messageId !== postedId)
    )
      throw new Error('Cancellation evidence changed or was not persisted.')
    if (decision.action === 'done')
      return {
        status: 'canceled',
        threadId,
        assignmentId,
        cancelMessageId: decision.frame.messageId,
        reason,
      }
    if (phases[decision.action] <= phase)
      throw failure ?? new Error('Board did not confirm cancellation progress.')
    if (
      decision.action !== 'reserve' &&
      decision.action !== 'cancel_claimed' &&
      decision.action !== 'post_claimed_audit'
    ) {
      const wasReady =
        initial.task?.state === 'ready' ||
        initial.task?.blockKind === 'cancel_pending'
      if (
        wasReady
          ? round.task?.blockKind !== 'cancel_pending' ||
            round.task.blockReason !== reservation
          : round.task?.blockKind !== initial.task?.blockKind ||
            round.task?.blockReason !== initial.task?.blockReason
      )
        throw new Error('Conflicting cancellation reservation or changed hold.')
    }
    failure = undefined
    phase = phases[decision.action]
    try {
      if (decision.action === 'cancel_claimed') {
        // RFC 0009: for claimed tasks, cancel natively on the Board FIRST to
        // fence the worker's lease server-side before posting glade.cancel@1.
        const native = claimedNativeCancelReason(assignmentId, reason)
        if (native.length > 1000)
          throw new Error('Cancellation reason exceeds Board limit.')
        await board.tasks.cancel(threadId, native)
      } else if (decision.action === 'post_claimed_audit') {
        const frame: GladeCancelV1 = {
          assignmentId,
          reason,
          coordinator,
          requestedAt: new Date().toISOString(),
          previousState: 'claimed',
          attemptId: round.deliveries.at(-1)?.data.attemptId,
        }
        const posted = await board.reply(threadId, {
          text: board.block(
            GLADE_CANCEL_V2_SCHEMA,
            await parseSchema(gladeCancelV2Schema, frame),
          ),
          noSync: true,
          idempotencyKey: `${threadId}:${assignmentId}:cancel`,
        })
        postedId = posted.id
      } else if (decision.action === 'reserve') {
        // Native cancel can terminate an active claim. Only an owner block
        // atomically excludes claimants; never cancel directly from ready.
        await board.tasks.block(threadId, reservation, {
          kind: 'cancel_pending',
        })
      } else if (decision.action === 'post') {
        const frame: GladeCancelV1 = {
          assignmentId,
          reason,
          coordinator,
          requestedAt: new Date().toISOString(),
          previousState: decision.previousState,
          previousBlockKind: decision.previousBlockKind,
          verdictMessageId: round.verdict?.messageId,
          attemptId:
            round.verdict?.data.attemptId ??
            round.deliveries.at(-1)?.data.attemptId,
        }
        const posted = await board.reply(threadId, {
          text: board.block(
            GLADE_CANCEL_SCHEMA,
            await parseSchema(gladeCancelV1Schema, frame),
          ),
          noSync: true,
          idempotencyKey: `${threadId}:${assignmentId}:cancel`,
        })
        postedId = posted.id
      } else {
        const frame = round.cancellation!
        postedId = frame.messageId
        const native = nativeCancelReason(frame)
        if (native.length > 1000)
          throw new Error('Cancellation reason exceeds Board limit.')
        await board.tasks.cancel(threadId, native)
      }
    } catch (error) {
      failure = error
    }
    round = await read()
  }
}
