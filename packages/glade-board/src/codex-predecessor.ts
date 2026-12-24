import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import {
  checkTargetConstraints,
  type AttestedWorker,
} from '@gladeai/glade-board-protocol/collaboration'
import type { DelegationExecutor } from './worker.ts'

export type TurnRequest = Parameters<DelegationExecutor['executeTurn']>[0]

export class CodexPredecessorReapedError extends Error {
  readonly code = 'predecessor_resource_reaped' as const
  constructor(message: string) {
    super(message)
    this.name = 'CodexPredecessorReapedError'
  }
}

export interface CodexResume {
  readonly directory: string
  readonly reviewedFailure: boolean
}

/**
 * Verify a Codex continuation predecessor against the Board thread's immutable
 * assignment, delivery, verdict, and review blocks before resuming its local
 * runner directory.
 */
export async function resolveCodexPredecessor(
  request: TurnRequest,
  runsRoot: string,
  worker: AttestedWorker,
): Promise<CodexResume> {
  const { thread, threadId, assignment } = request
  const previous = assignment.predecessor
  const match = /^glade-run-v1:([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)$/.exec(
    previous?.conversationRef ?? '',
  )
  if (!match || match[0] !== previous?.conversationRef) {
    throw new Error(
      'Expected an opaque glade-run-v1 assignment/attempt reference.',
    )
  }
  const [, assignmentId, attemptId] = match
  if (
    !previous ||
    assignmentId === assignment.assignmentId ||
    !worker.machine ||
    assignment.target.constraints.machine !== worker.machine
  ) {
    throw new Error(
      'Codex continuation requires a valid predecessor and pinned machine.',
    )
  }

  const isCrossThread = previous.threadId !== threadId
  let predecessorThread = thread
  if (isCrossThread) {
    if (!request.readThread) {
      throw new Error(
        'Cross-thread Codex continuation requires readThread to verify predecessor thread.',
      )
    }
    predecessorThread = await request.readThread(previous.threadId)
  }
  if (!predecessorThread || predecessorThread.threadId !== previous.threadId) {
    throw new Error(
      'Codex continuation requires the original Board thread and pinned machine.',
    )
  }

  const assignments = predecessorThread.assignments.filter(
    (a) => a.data.assignmentId === assignmentId,
  )
  const verdicts = predecessorThread.verdicts.filter(
    (v) =>
      v.data.assignmentId === assignmentId && v.data.attemptId === attemptId,
  )
  const deliveries = predecessorThread.deliveries.filter(
    (d) =>
      d.data.assignmentId === assignmentId &&
      d.data.attemptId === attemptId &&
      d.data.transportState === 'answered',
  )
  if (
    assignments.length !== 1 ||
    verdicts.length !== 1 ||
    deliveries.length !== 1
  ) {
    throw new Error(
      'Missing or ambiguous Codex predecessor assignment, verdict, or delivery.',
    )
  }
  const prior = assignments[0]!.data
  const verdict = verdicts[0]!
  const delivery = deliveries[0]!.data
  if (
    !verdict.data.hasWrittenReply ||
    (verdict.data.outcome !== 'completed_turn' &&
      verdict.data.outcome !== 'failed') ||
    verdict.data.contributionId !== previous.contributionId ||
    delivery.conversationRef !== previous.conversationRef ||
    prior.project.name !== assignment.project.name ||
    prior.project.workspaceMode !== assignment.project.workspaceMode ||
    prior.project.workspace !== assignment.project.workspace ||
    prior.target.profile !== assignment.target.profile
  ) {
    throw new Error(
      'Codex predecessor does not match the completed Board contribution, project, and profile.',
    )
  }
  const reviewedFailure = verdict.data.outcome === 'failed'
  if (isCrossThread) {
    const hasBoundReview = predecessorThread.reviews.some(
      ({ data }) =>
        data.decision === 'needs_followup' &&
        data.verdictMessageId === verdict.messageId &&
        data.assignmentId === assignmentId &&
        data.contributionId === previous.contributionId &&
        data.successorAssignmentId === assignment.assignmentId,
    )
    if (!hasBoundReview) {
      throw new Error(
        'Cross-thread Codex continuation requires a needs_followup review on the predecessor thread bound to this successorAssignmentId.',
      )
    }
  } else if (
    reviewedFailure &&
    !predecessorThread.reviews.some(
      ({ data }) =>
        data.decision === 'needs_followup' &&
        data.verdictMessageId === verdict.messageId &&
        data.assignmentId === assignmentId &&
        data.contributionId === previous.contributionId,
    )
  ) {
    throw new Error(
      'Continuing a failed Codex contribution requires a needs_followup review of that verdict.',
    )
  }
  const original = delivery.attested
  if (
    original.machine !== worker.machine ||
    original.host !== worker.host ||
    original.accountPrincipal !== worker.accountPrincipal ||
    original.model !== worker.model ||
    original.reasoning !== worker.reasoning ||
    !checkTargetConstraints(assignment.target.constraints, worker).ok
  ) {
    throw new Error(
      'Codex worker does not match predecessor attestation or target constraints.',
    )
  }
  const dir = join(runsRoot, prior.assignmentId, delivery.attemptId, 'runner')
  if (!existsSync(dir)) {
    throw new CodexPredecessorReapedError(
      'Codex warm predecessor directory is no longer present on disk (reaped or expired). Re-run review with --cold to continue in a fresh session.',
    )
  }
  if ((await realpath(dir)) !== dir)
    throw new Error('Codex predecessor directory contains a symlink.')
  return { directory: dir, reviewedFailure }
}
