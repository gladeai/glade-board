import type { BoardAuthor } from './board.ts'
import type {
  CollaborationThreadView,
  GladeCancelV1,
  GladeVerdictV1,
  RecordedBlock,
} from './collaboration.ts'

// Leave room for the message id and protocol tag in Board's 1,000-character reason.
export const MAX_CANCEL_REASON = 900

function sameAuthor(a: BoardAuthor, b: BoardAuthor) {
  return Boolean(
    a.principal &&
    a.actor &&
    a.principal !== 'unknown' &&
    a.principal === b.principal &&
    a.actor === b.actor &&
    a.profile === b.profile,
  )
}

function matchesOrigin(
  origin:
    | { host?: string | undefined; sessionId?: string | undefined }
    | undefined,
  caller: GladeCancelV1['coordinator'],
) {
  return Boolean(
    caller.host.trim() &&
    caller.sessionId.trim() &&
    origin?.host?.toLowerCase() === caller.host.toLowerCase() &&
    origin.sessionId === caller.sessionId,
  )
}

/** Keep the immutable execution evidence independent of Board state and review. */
export function selectCurrentRound(view: CollaborationThreadView) {
  const assignment = view.assignments.at(-1)
  const current = (entry: { data: { assignmentId: string } }) =>
    entry.data.assignmentId === assignment?.data.assignmentId
  const deliveries = view.deliveries.filter(current)
  const verdicts = view.verdicts.filter(current)
  const verdict = verdicts.at(-1)
  const reviews = view.reviews.filter(current)
  const receipts = view.receipts.filter(current)
  const cancellations = view.cancellations.filter(current)
  const cancellation = cancellations.findLast(
    (c) =>
      assignment &&
      c.noSync &&
      (c.data.previousState === 'ready' || c.data.previousState === 'claimed'
        ? !c.data.previousBlockKind
        : Boolean(c.data.previousBlockKind)) &&
      sameAuthor(c.by, assignment.by) &&
      assignment.data.reviewer === 'coordinator' &&
      assignment.data.origin?.kind === 'agent' &&
      matchesOrigin(assignment.data.origin, c.data.coordinator) &&
      (c.data.previousState === 'claimed' ||
        (c.data.verdictMessageId === verdict?.messageId &&
          (!verdict ||
            (verdict.data.outcome === 'failed' &&
              c.data.attemptId === verdict.data.attemptId)))),
  )
  return {
    assignment,
    task: view.taskState,
    deliveries,
    verdicts,
    verdict,
    receipt: receipts.findLast(
      (r) => r.data.verdictMessageId === verdict?.messageId,
    ),
    review: reviews.findLast(
      (r) =>
        r.data.verdictMessageId === verdict?.messageId &&
        r.data.contributionId === verdict?.data.contributionId,
    ),
    hasDecisionEvidence: receipts.length > 0 || reviews.length > 0,
    cancellationReason:
      view.taskState?.state === 'canceled' &&
      (!cancellation ||
        !matchesNativeCancelReason(cancellation, view.taskState.reason))
        ? view.taskState.reason
        : (cancellation?.data.reason ??
          (view.taskState?.blockKind === 'cancel_pending'
            ? view.taskState.blockReason?.replace(
                /^\[cancel:[a-f0-9]{64}\] /,
                '',
              )
            : undefined)),
    cancellation,
    cancellations,
    malformed: view.diagnostics.some(
      (d) => d.code === 'invalid_block' || d.code === 'unsupported_version',
    ),
  }
}
export type CurrentRound = ReturnType<typeof selectCurrentRound>

export function decideDispatch(round: {
  verdict: RecordedBlock<GladeVerdictV1> | undefined
  deliveries: CollaborationThreadView['deliveries']
}):
  | { allowed: true }
  | {
      allowed: false
      reason: 'verdict_recorded' | 'uncertain_delivery'
      attemptId: string
    } {
  if (round.verdict)
    return {
      allowed: false,
      reason: 'verdict_recorded',
      attemptId: round.verdict.data.attemptId,
    }
  const attempts = new Map(
    round.deliveries.map((d) => [d.data.attemptId, d.data.transportState]),
  )
  for (const [attemptId, state] of attempts) {
    if (state !== 'not_sent')
      return { allowed: false, reason: 'uncertain_delivery', attemptId }
  }
  return { allowed: true }
}

export type RecoveryAction =
  | 'release'
  | 'needs_reconciliation'
  | 'awaiting_review'
  | 'complete'
  | 'fail'

/** A stale lease proof must never repair a different round. */
export function decideRecovery(
  round: CurrentRound,
  assignmentId: string,
): RecoveryAction {
  if (
    round.assignment?.data.assignmentId !== assignmentId ||
    round.cancellation
  )
    return 'release'
  const readiness = decideDispatch(round)
  if (readiness.allowed) return 'release'
  if (readiness.reason === 'uncertain_delivery') return 'needs_reconciliation'
  const verdict = round.verdict
  if (verdict?.data.outcome === 'constraint_mismatch') return 'fail'
  if (
    round.assignment.data.reviewPolicy === 'auto_complete' &&
    verdict?.data.outcome === 'completed_turn'
  )
    return 'complete'
  return 'awaiting_review'
}

export function decideConsumption(round: CurrentRound) {
  const { assignment, verdict, review, receipt, task } = round
  if (
    assignment?.data.reviewer !== 'coordinator' ||
    verdict?.data.outcome !== 'completed_turn' ||
    !verdict.data.hasWrittenReply ||
    review ||
    round.cancellation ||
    !(
      task?.state === 'ready' ||
      task?.state === 'claimed' ||
      (task?.state === 'blocked' && task.blockKind === 'awaiting_review')
    )
  )
    return 'ineligible'
  if (!receipt) return 'record'
  return task.state === 'claimed' ? 'wait' : 'converge'
}

export function nativeCancelReason(frame: RecordedBlock<GladeCancelV1>) {
  return `[glade.cancel@1:${frame.messageId}] ${frame.data.reason}`
}

export function claimedNativeCancelReason(
  assignmentId: string,
  reason: string,
) {
  return `[glade.cancel@1:claimed:${assignmentId}] ${reason}`
}

export function matchesNativeCancelReason(
  frame: RecordedBlock<GladeCancelV1>,
  taskReason: string | undefined,
): boolean {
  if (!taskReason) return false
  if (nativeCancelReason(frame) === taskReason) return true
  return (
    frame.data.previousState === 'claimed' &&
    claimedNativeCancelReason(frame.data.assignmentId, frame.data.reason) ===
      taskReason
  )
}

export function deriveDisposition(round: CurrentRound) {
  const { task, cancellation, review, receipt, verdict } = round
  if (task?.state === 'canceled')
    return cancellation && matchesNativeCancelReason(cancellation, task.reason)
      ? 'canceled_by_coordinator'
      : 'canceled_externally'
  if (task?.blockKind === 'cancel_pending' || cancellation)
    return 'cancellation_pending'
  if (review) return review.data.decision
  if (
    receipt &&
    round.assignment?.data.reviewer === 'coordinator' &&
    verdict?.data.outcome === 'completed_turn' &&
    verdict.data.hasWrittenReply
  )
    return 'consumed'
  return 'outstanding'
}

export function assertNotCanceling(view: CollaborationThreadView) {
  const round = selectCurrentRound(view)
  if (
    round.task?.state === 'canceled' ||
    deriveDisposition(round) === 'cancellation_pending'
  )
    throw new Error(
      'Task is canceled or cancellation pending; refusing to change the round or lift its hold.',
    )
}

export interface CancellationRequest {
  readonly assignmentId: string
  readonly coordinator: GladeCancelV1['coordinator']
  readonly author: BoardAuthor
  readonly reason: string
}

type CancellationDecision =
  | { action: 'refuse'; reason: string }
  | { action: 'done'; frame: RecordedBlock<GladeCancelV1> }
  | {
      action:
        | 'reserve'
        | 'post'
        | 'finish'
        | 'cancel_claimed'
        | 'post_claimed_audit'
      previousState: GladeCancelV1['previousState']
      previousBlockKind?: GladeCancelV1['previousBlockKind']
    }

export function decideCancellation(
  round: CurrentRound,
  request: CancellationRequest,
): CancellationDecision {
  const { assignment, task, verdict, cancellation } = round
  const refuse = (reason: string): CancellationDecision => ({
    action: 'refuse',
    reason,
  })
  if (
    !request.reason ||
    request.reason.trim() !== request.reason ||
    request.reason.length > MAX_CANCEL_REASON
  )
    return refuse('Invalid cancellation reason.')
  if (!assignment || assignment.data.assignmentId !== request.assignmentId)
    return refuse('Not the latest assignment.')
  if (
    !sameAuthor(assignment.by, request.author) ||
    assignment.data.reviewer !== 'coordinator' ||
    assignment.data.origin?.kind !== 'agent' ||
    !matchesOrigin(assignment.data.origin, request.coordinator)
  )
    return refuse(
      'Cancellation requires the original coordinator author, host and session.',
    )
  const expectedClaimedReason = claimedNativeCancelReason(
    request.assignmentId,
    request.reason,
  )
  const isClaimedCancelAlreadyOnTask =
    task?.state === 'canceled' && task.reason === expectedClaimedReason
  if (
    round.malformed ||
    round.hasDecisionEvidence ||
    (!isClaimedCancelAlreadyOnTask &&
      round.verdicts.some((v) => v.data.outcome !== 'failed'))
  )
    return refuse(
      'Malformed evidence, receipt, review or non-failed verdict prevents cancellation.',
    )
  if (
    round.cancellations.length &&
    (!cancellation ||
      round.cancellations.length !== 1 ||
      cancellation.data.reason !== request.reason)
  )
    return refuse('Conflicting or unauthorized cancellation.')
  if (
    task?.state === 'canceled' &&
    cancellation &&
    matchesNativeCancelReason(cancellation, task.reason)
  )
    return { action: 'done', frame: cancellation }
  if (isClaimedCancelAlreadyOnTask && !cancellation)
    return { action: 'post_claimed_audit', previousState: 'claimed' }
  if (task?.state === 'claimed' && !cancellation)
    return { action: 'cancel_claimed', previousState: 'claimed' }
  if (task?.state === 'ready' && !cancellation)
    return { action: 'reserve', previousState: 'ready' }
  if (task?.state !== 'blocked')
    return refuse(`Cannot cancel a ${task?.state ?? 'missing'} task.`)
  const kind = task.blockKind
  const action = cancellation ? 'finish' : 'post'
  if (
    kind === 'cancel_pending' &&
    (!cancellation || cancellation.data.previousState === 'ready')
  )
    return { action, previousState: 'ready' }
  if (
    (kind === 'missing_workspace' ||
      kind === 'needs_reconciliation' ||
      (kind === 'awaiting_review' && verdict)) &&
    (!cancellation ||
      (cancellation.data.previousState === 'blocked' &&
        cancellation.data.previousBlockKind === kind))
  )
    return { action, previousState: 'blocked', previousBlockKind: kind }
  return refuse(`Cannot cancel this hold (${kind ?? 'unknown'}).`)
}
