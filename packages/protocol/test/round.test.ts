import assert from 'node:assert/strict'
import test from 'node:test'
import type { BoardMessage, BoardTaskState } from '../src/board.ts'
import {
  decideCancellation,
  decideConsumption,
  decideDispatch,
  decideRecovery,
  deriveDisposition,
  readCollaborationThread,
  selectCurrentRound,
  type GladeAssignmentV1,
} from '../src/collaboration.ts'
import { claimedNativeCancelReason } from '../src/round.ts'

const author = { principal: 'person', actor: 'person' }
const coordinator = { host: 'editor', sessionId: 'session' }
const request = {
  assignmentId: 'new',
  author,
  coordinator,
  reason: 'superseded',
}
const assignment: GladeAssignmentV1 = {
  assignmentId: 'new',
  origin: { kind: 'agent', ...coordinator },
  reviewer: 'coordinator',
  project: { name: 'sample' },
  target: { profile: 'worker', constraints: {} },
  guidance: { revision: '1', artifactDigest: 'local' },
  brief: { summary: 'review', promptHash: 'hash' },
  reviewPolicy: 'independent_review',
}
const verdict = {
  assignmentId: 'new',
  attemptId: 't',
  contributionId: 'c',
  outcome: 'completed_turn',
  hasWrittenReply: true,
  summary: 'ok',
}
const receipt = {
  assignmentId: 'new',
  verdictMessageId: 'v',
  consumedAt: 'now',
}
const rejection = {
  assignmentId: 'new',
  verdictMessageId: 'v',
  contributionId: 'c',
  decision: 'rejected',
  notes: 'not suitable',
}
function message(id: string, kind: string, data: unknown): BoardMessage {
  return {
    id,
    channel: 'delegation/sample',
    re: null,
    text: '',
    by:
      kind === 'verdict'
        ? { principal: 'person', actor: 'person+worker' }
        : author,
    noSync: true,
    labels: {},
    blocks: [{ schema: `glade.${kind}`, version: 1, data }],
    createdAt: 'now',
  }
}
function round(
  replies: BoardMessage[],
  task: BoardTaskState = { id: 'root', state: 'ready' },
) {
  return selectCurrentRound(
    readCollaborationThread({
      root: message('root', 'assignment', assignment),
      replies,
      task,
    }),
  )
}

test('stale evidence and malformed frames cannot supply current execution, consumption or disposition', () => {
  const history = [
    message('v0', 'verdict', verdict),
    message('r0', 'receipt', { ...receipt, verdictMessageId: 'v0' }),
    message('rev0', 'review', { ...rejection, verdictMessageId: 'v0' }),
    message('a2', 'assignment', { ...assignment, assignmentId: 'next' }),
    message('bad', 'verdict', { assignmentId: 'next' }),
    message('bad2', 'cancel', { ...request, reason: ' ' }),
  ]
  const current = round(history)
  assert.equal(current.malformed, true)
  assert.equal(current.cancellation, undefined)
  assert.equal(current.verdict, undefined)
  assert.equal(decideDispatch(current).allowed, true)
  assert.equal(decideRecovery(current, 'new'), 'release')
  assert.equal(decideConsumption(current), 'ineligible')
  assert.equal(deriveDisposition(current), 'outstanding')
  assert.equal(decideCancellation(current, request).action, 'refuse')
})

test('consumption binds both IDs and post-read rejection supersedes consumption, not execution or Board state', () => {
  const replies = [
    message('v', 'verdict', verdict),
    message('other', 'receipt', { ...receipt, assignmentId: 'other' }),
    message('wrong', 'receipt', { ...receipt, verdictMessageId: 'old' }),
  ]
  assert.equal(decideConsumption(round(replies)), 'record')
  replies.push(message('receipt', 'receipt', receipt))
  assert.equal(decideConsumption(round(replies)), 'converge')
  assert.equal(
    decideConsumption(round(replies, { id: 'root', state: 'claimed' })),
    'wait',
  )
  assert.equal(deriveDisposition(round(replies)), 'consumed')
  const reviewed = round([...replies, message('review', 'review', rejection)], {
    id: 'root',
    state: 'completed',
  })
  assert.equal(deriveDisposition(reviewed), 'rejected')
  assert.equal(reviewed.verdict?.data.outcome, 'completed_turn')
  assert.equal(reviewed.task?.state, 'completed')
  assert.equal(decideConsumption(reviewed), 'ineligible')
})

test('uncertain delivery prevents replay without preventing abandonment of ready or reconciliation work', () => {
  const delivery = message('d', 'delivery', {
    assignmentId: 'new',
    attemptId: 't',
    transportState: 'sent_unanswered',
    observedAt: 'now',
    attested: {
      host: 'editor',
      accountPrincipal: 'owner',
      model: 'model',
      modelAttestation: 'catalog',
      capabilities: {
        steering: false,
        streaming: true,
        liveSkillServing: false,
      },
    },
  })
  const current = round([delivery])
  assert.equal(decideDispatch(current).allowed, false)
  assert.equal(decideRecovery(current, 'new'), 'needs_reconciliation')
  assert.equal(decideCancellation(current, request).action, 'reserve')
  for (const blockKind of ['missing_workspace', 'needs_reconciliation'])
    assert.equal(
      decideCancellation(
        round([delivery], { id: 'root', state: 'blocked', blockKind }),
        request,
      ).action,
      'post',
    )
})

test('cancellation excludes reviews, receipts, foreign authors, protected outcomes and unrelated scheduling states', () => {
  const failed = message('v', 'verdict', { ...verdict, outcome: 'failed' })
  assert.equal(decideCancellation(round([failed]), request).action, 'reserve')
  assert.equal(decideConsumption(round([failed])), 'ineligible')
  assert.equal(decideRecovery(round([failed]), 'new'), 'awaiting_review')
  for (const state of ['waiting', 'completed', 'failed', 'canceled'] as const)
    assert.equal(
      decideCancellation(round([], { id: 'root', state }), request).action,
      'refuse',
    )
  // RFC 0009 Slice 5: `claimed` tasks cancel Board-first, then record glade.cancel@1 audit.
  assert.equal(
    decideCancellation(round([], { id: 'root', state: 'claimed' }), request)
      .action,
    'cancel_claimed',
  )
  const nativeClaimedReason = claimedNativeCancelReason(
    request.assignmentId,
    request.reason,
  )
  assert.equal(
    decideCancellation(
      round([], {
        id: 'root',
        state: 'canceled',
        reason: nativeClaimedReason,
      }),
      request,
    ).action,
    'post_claimed_audit',
  )
  const claimedCancelFrame = message('cancel-claimed', 'cancel', {
    assignmentId: request.assignmentId,
    reason: request.reason,
    coordinator,
    previousState: 'claimed',
    requestedAt: 'now',
  })
  const settledClaimed = round([claimedCancelFrame], {
    id: 'root',
    state: 'canceled',
    reason: nativeClaimedReason,
  })
  assert.equal(decideCancellation(settledClaimed, request).action, 'done')
  assert.equal(deriveDisposition(settledClaimed), 'canceled_by_coordinator')
  for (const blockKind of ['unrelated', 'awaiting_review'])
    assert.equal(
      decideCancellation(
        round([], { id: 'root', state: 'blocked', blockKind }),
        request,
      ).action,
      'refuse',
    )
  for (const outcome of [
    'completed_turn',
    'interrupted',
    'constraint_mismatch',
  ])
    assert.equal(
      decideCancellation(
        round([message('v', 'verdict', { ...verdict, outcome })]),
        request,
      ).action,
      'refuse',
    )
  for (const frame of [
    message('receipt', 'receipt', receipt),
    message('review', 'review', rejection),
    message('next', 'review', {
      ...rejection,
      decision: 'needs_followup',
      successorAssignmentId: 'next',
    }),
  ])
    assert.equal(
      decideCancellation(round([failed, frame]), request).action,
      'refuse',
    )
  for (const changes of [
    { reviewer: 'human' },
    { origin: { kind: 'human', ...coordinator } },
    { origin: { kind: 'agent', host: 'editor' } },
  ])
    assert.equal(
      decideCancellation(
        round([message('new', 'assignment', { ...assignment, ...changes })]),
        request,
      ).action,
      'refuse',
    )
  assert.equal(
    decideCancellation(round([]), {
      ...request,
      author: { ...author, actor: 'person+worker' },
    }).action,
    'refuse',
  )
})

test('decideRecovery returns all 5 recovery actions consistently across verdict outcomes and reviewPolicy', () => {
  const notSent = message('d-ns', 'delivery', {
    assignmentId: 'new',
    attemptId: 't0',
    transportState: 'not_sent',
    observedAt: 'now',
    attested: {
      host: 'editor',
      accountPrincipal: 'owner',
      model: 'model',
      modelAttestation: 'catalog',
      capabilities: {
        steering: false,
        streaming: true,
        liveSkillServing: false,
      },
    },
  })
  assert.equal(decideRecovery(round([notSent]), 'new'), 'release')

  const mismatch = message('v-mm', 'verdict', {
    ...verdict,
    outcome: 'constraint_mismatch',
    hasWrittenReply: false,
  })
  assert.equal(decideRecovery(round([mismatch]), 'new'), 'fail')

  const autoRound = selectCurrentRound(
    readCollaborationThread({
      root: message('root', 'assignment', {
        ...assignment,
        reviewPolicy: 'auto_complete',
      }),
      replies: [message('v-ok', 'verdict', verdict)],
      task: { id: 'root', state: 'claimed' },
    }),
  )
  assert.equal(decideRecovery(autoRound, 'new'), 'complete')

  const autoFailedRound = selectCurrentRound(
    readCollaborationThread({
      root: message('root', 'assignment', {
        ...assignment,
        reviewPolicy: 'auto_complete',
      }),
      replies: [
        message('v-fail', 'verdict', {
          ...verdict,
          outcome: 'failed',
          hasWrittenReply: false,
        }),
      ],
      task: { id: 'root', state: 'claimed' },
    }),
  )
  assert.equal(decideRecovery(autoFailedRound, 'new'), 'awaiting_review')
})
