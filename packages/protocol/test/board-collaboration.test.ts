import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { formatBoardBlock } from '../src/board.ts'
import {
  canDispatchAssignment,
  checkTargetConstraints,
  evaluateSteer,
  gladeAssignmentV1Schema,
  gladeDeliveryV1Schema,
  gladeReviewV1Schema,
  gladeSteerV1Schema,
  gladeVerdictV1Schema,
  readCollaborationThread,
  type AttestedWorker,
  type GladeAssignmentV1,
} from '../src/collaboration.ts'

describe('@gladeai/glade-board-protocol/board', () => {
  it('formats versioned JSON data blocks', () => {
    const formatted = formatBoardBlock('glade.assignment@1', { id: 'a1' })
    assert.equal(formatted, '```json#glade.assignment@1\n{"id":"a1"}\n```')
  })
})

describe('@gladeai/glade-board-protocol/collaboration', () => {
  const validWorker: AttestedWorker = {
    host: 'ahp',
    accountPrincipal: 'wycats',
    model: 'gemini-2.5-pro',
    modelAttestation: 'catalog',
    reasoning: 'high',
    capabilities: {
      streaming: true,
      steering: false,
      liveSkillServing: true,
    },
  }

  it('validates all five glade.*@1 Standard Schemas', () => {
    const assignment: GladeAssignmentV1 = {
      assignmentId: 'assign-1',
      project: { name: 'agent-plugins' },
      target: {
        profile: 'analyst',
        constraints: { host: 'ahp', model: 'gemini-2.5-pro' },
      },
      guidance: { artifactDigest: 'sha256:abc', revision: 'v1' },
      brief: { promptHash: 'sha256:def', summary: 'Review RFC 0003' },
      reviewPolicy: 'independent_review',
    }
    const aRes = gladeAssignmentV1Schema['~standard'].validate(assignment)
    assert.ok(!('then' in aRes) && !aRes.issues)

    const badA = gladeAssignmentV1Schema['~standard'].validate({
      assignmentId: '',
    })
    assert.ok(!('then' in badA) && badA.issues && badA.issues.length > 0)

    const dRes = gladeDeliveryV1Schema['~standard'].validate({
      assignmentId: 'assign-1',
      attemptId: 'att-1',
      transportState: 'started',
      attested: validWorker,
      observedAt: '2026-12-11T22:00:00Z',
    })
    assert.ok(!('then' in dRes) && !dRes.issues)

    const vRes = gladeVerdictV1Schema['~standard'].validate({
      assignmentId: 'assign-1',
      attemptId: 'att-1',
      contributionId: 'c-1',
      outcome: 'completed_turn',
      hasWrittenReply: true,
      summary: 'Looks good',
    })
    assert.ok(!('then' in vRes) && !vRes.issues)

    const rRes = gladeReviewV1Schema['~standard'].validate({
      assignmentId: 'assign-1',
      contributionId: 'c-1',
      verdictMessageId: '7',
      decision: 'accepted',
      notes: 'Verified tests and diff',
    })
    assert.ok(!('then' in rRes) && !rRes.issues)

    const sRes = gladeSteerV1Schema['~standard'].validate({
      steerId: 'steer-1',
      payloadHash: 'sha256:s1',
      message: 'Focus on error handling',
    })
    assert.ok(!('then' in sRes) && !sRes.issues)
  })

  it('enforces pinned colleague constraints fail-closed', () => {
    assert.deepEqual(
      checkTargetConstraints(
        { host: 'ahp', model: 'gemini-2.5-pro', account: 'wycats' },
        validWorker,
      ),
      { ok: true },
    )

    const mismatch = checkTargetConstraints(
      { host: 'claude', model: 'claude-opus-4-6' },
      validWorker,
    )
    assert.equal(mismatch.ok, false)
    if (!mismatch.ok) {
      assert.deepEqual(
        mismatch.violations.map((v) => v.field),
        ['host', 'model'],
      )
    }
  })

  it('enforces idempotent steering and honest capability refusal', () => {
    const steer = {
      steerId: 'steer-1',
      payloadHash: 'sha256:aaa',
      message: 'Check edge cases',
    }
    assert.deepEqual(evaluateSteer(steer, [], validWorker), {
      status: 'unsupported_capability',
    })

    const steeringWorker: AttestedWorker = {
      ...validWorker,
      host: 'claude',
      capabilities: { ...validWorker.capabilities, steering: true },
    }
    assert.deepEqual(evaluateSteer(steer, [], steeringWorker), {
      status: 'new',
    })
    assert.deepEqual(
      evaluateSteer(steer, [{ messageId: '10', data: steer }], steeringWorker),
      { status: 'duplicate', existingMessageId: '10' },
    )
    assert.deepEqual(
      evaluateSteer(
        { ...steer, payloadHash: 'sha256:bbb', message: 'Different' },
        [{ messageId: '10', data: steer }],
        steeringWorker,
      ),
      { status: 'conflict', existingMessageId: '10' },
    )
  })

  it('refuses blind re-dispatch after started, sent_unanswered, or answered without verdict', () => {
    const mkMsg = (
      id: string,
      re: string | null,
      blocks: { schema: string; version: number; data: unknown }[],
    ) => ({
      id,
      channel: 'delegation/app',
      re,
      text: '',
      by: { actor: 'worker', principal: 'user:1' },
      noSync: true,
      labels: {},
      createdAt: '2026-12-14T00:01:00Z',
      blocks,
    })

    const baseView = readCollaborationThread({
      root: mkMsg('1', null, []),
      replies: [],
    })
    assert.deepEqual(canDispatchAssignment(baseView, 'assign-1'), {
      allowed: true,
    })

    for (const transportState of [
      'started',
      'sent_unanswered',
      'answered',
    ] as const) {
      const view = readCollaborationThread({
        root: mkMsg('1', null, []),
        replies: [
          mkMsg('2', '1', [
            {
              schema: 'glade.delivery',
              version: 1,
              data: {
                assignmentId: 'assign-1',
                attemptId: 'att-1',
                transportState,
                attested: validWorker,
                observedAt: '2026-12-14T00:01:00Z',
              },
            },
          ]),
        ],
      })
      assert.deepEqual(canDispatchAssignment(view, 'assign-1'), {
        allowed: false,
        reason: 'uncertain_delivery',
        attemptId: 'att-1',
      })
    }

    const notSentView = readCollaborationThread({
      root: mkMsg('1', null, []),
      replies: [
        mkMsg('2', '1', [
          {
            schema: 'glade.delivery',
            version: 1,
            data: {
              assignmentId: 'assign-1',
              attemptId: 'att-1',
              transportState: 'not_sent',
              attested: validWorker,
              observedAt: '2026-12-14T00:01:00Z',
            },
          },
        ]),
      ],
    })
    assert.deepEqual(canDispatchAssignment(notSentView, 'assign-1'), {
      allowed: true,
    })
  })
})
