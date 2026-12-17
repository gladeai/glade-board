import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'
import { board as createVercelBoard } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import {
  canDispatchAssignment,
  checkTargetConstraints,
  continueOnThread,
  createAssignment,
  evaluateSteer,
  postDelivery,
  postVerdictAndHold,
  readCollaborationThread,
  recordReviewAndSettle,
  type AttestedWorker,
  type GladeAssignmentV1,
} from '@gladeai/glade-board-protocol/collaboration'
import {
  createVercelBoardHandle,
  ensureCollaborationSchemas,
} from '../src/index.ts'

/**
 * Spin up an in-memory HTTP `@vercel/board` with a real authenticated user
 * principal (`local:user:wycats`), exercising real `for: <principal>+<profile>`,
 * `owns`, `claimable`, and `tasks.held` enforcement without any `board:client`
 * shortcut.
 */
async function makeUserHttpBoard() {
  const serverBoard = createVercelBoard({
    backend: local({ memory: true }),
    authenticate: async () => ({
      kind: 'person' as const,
      id: 'local:user:wycats',
      handle: 'wycats',
      name: 'Yehuda Katz',
      email: 'wycats@vercel.com',
    }),
  })
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    const url = `http://127.0.0.1${req.url ?? '/'}`
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers.set(k, v)
      else if (Array.isArray(v)) headers.set(k, v.join(', '))
    }
    const method = req.method ?? 'GET'
    const init: RequestInit =
      method === 'GET' || method === 'HEAD'
        ? { method, headers }
        : { method, headers, body: Buffer.concat(chunks) }
    const webReq = new Request(url, init)
    const webRes = await serverBoard.fetch(webReq)
    res.writeHead(webRes.status, Object.fromEntries(webRes.headers))
    res.end(Buffer.from(await webRes.arrayBuffer()))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const boardUrl = `http://127.0.0.1:${port}/api/board`
  const prevBoardUrl = process.env.BOARD_URL
  const prevBoardToken = process.env.BOARD_TOKEN
  process.env.BOARD_URL = boardUrl
  process.env.BOARD_TOKEN = 'test-token'
  const client = createVercelBoard()
  await ensureCollaborationSchemas(client)
  const handle = createVercelBoardHandle(client)

  return {
    handle,
    async close() {
      if (prevBoardUrl === undefined) delete process.env.BOARD_URL
      else process.env.BOARD_URL = prevBoardUrl
      if (prevBoardToken === undefined) delete process.env.BOARD_TOKEN
      else process.env.BOARD_TOKEN = prevBoardToken
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await (serverBoard as { close?: () => Promise<void> }).close?.()
    },
  }
}

const analystWorker: AttestedWorker = {
  host: 'ahp',
  accountPrincipal: 'wycats',
  model: 'gemini-2.5-pro',
  modelAttestation: 'catalog',
  capabilities: {
    streaming: true,
    steering: false,
    liveSkillServing: true,
  },
}

describe('@gladeai/agent-plugins-board on real user-principal HTTP board', () => {
  it('enforces --for isolation, cross-process tasks.held, single-thread continuation, and race-free settlement', async () => {
    const { handle, close } = await makeUserHttpBoard()
    try {
      const coordinator = handle
      const analyst = handle.as('analyst')
      const architect = handle.as('architect')

      const round1: GladeAssignmentV1 = {
        assignmentId: 'assign-r1',
        project: { name: 'agent-plugins' },
        target: {
          profile: 'analyst',
          constraints: { host: 'ahp', model: 'gemini-2.5-pro' },
        },
        guidance: { artifactDigest: 'sha256:g1', revision: 'v1' },
        brief: {
          promptHash: 'sha256:p1',
          summary: 'Review RFC 0003 board capability',
        },
        reviewPolicy: 'independent_review',
      }

      const taskMsg = await createAssignment(
        coordinator,
        'delegation/agent-plugins',
        round1,
        { labels: { step: 'review' } },
      )

      // Real --for enforcement: architect MUST be rejected when trying to claim analyst's task
      await assert.rejects(() => architect.tasks.claim(taskMsg.id), /assigned/i)

      // Neon claims and gets an explicit { epoch, token } proof
      const claim1 = await analyst.tasks.claim(taskMsg.id)
      assert.equal(claim1.taskId, taskMsg.id)
      assert.ok(claim1.token.length > 0)
      assert.deepEqual(
        checkTargetConstraints(round1.target.constraints, analystWorker),
        { ok: true },
      )

      // Simulate a restarted/separate worker process rehydrating the claim via tasks.held
      const analystRestarted = handle.as('analyst')
      const held1 = analystRestarted.tasks.held(taskMsg.id, {
        epoch: claim1.epoch,
        token: claim1.token,
      })

      const delivery1 = await postDelivery(analystRestarted, taskMsg.id, {
        assignmentId: 'assign-r1',
        attemptId: 'att-1',
        transportState: 'started',
        attested: analystWorker,
        conversationRef: 'ahp://session/analyst-1',
        observedAt: '2026-12-11T22:00:00Z',
      })
      assert.equal(delivery1.noSync, true)

      const verdict1 = await postVerdictAndHold(
        analystRestarted,
        held1,
        taskMsg.id,
        {
          assignmentId: 'assign-r1',
          attemptId: 'att-1',
          contributionId: 'contrib-1',
          outcome: 'completed_turn',
          hasWrittenReply: true,
          summary: 'Clarify lazy vb serve port-conflict behavior.',
        },
      )

      const afterR1 = readCollaborationThread(
        await coordinator.readThread(taskMsg.id),
      )
      assert.equal(afterR1.taskState?.state, 'blocked')
      assert.equal(afterR1.taskState?.blockKind, 'awaiting_review')
      assert.deepEqual(afterR1.diagnostics, [])

      // Coordinator continues on the SAME thread
      const round2: GladeAssignmentV1 = {
        ...round1,
        assignmentId: 'assign-r2',
        brief: {
          promptHash: 'sha256:p2',
          summary: 'Discuss explicit glade board up vs lazy vb serve',
        },
        predecessor: {
          threadId: taskMsg.id,
          contributionId: 'contrib-1',
          conversationRef: 'ahp://session/analyst-1',
        },
      }
      await continueOnThread(
        coordinator,
        taskMsg.id,
        {
          assignmentId: 'assign-r1',
          contributionId: 'contrib-1',
          verdictMessageId: verdict1.id,
          decision: 'needs_followup',
          notes: 'Good catch — let us settle the local daemon lifecycle.',
        },
        round2,
      )

      // Neon claims Round 2 on the same thread, posts verdict & holds
      const claim2 = await analyst.tasks.claim(taskMsg.id)
      await postDelivery(analyst, taskMsg.id, {
        assignmentId: 'assign-r2',
        attemptId: 'att-2',
        transportState: 'answered',
        attested: analystWorker,
        conversationRef: 'ahp://session/analyst-1',
        observedAt: '2026-12-11T22:05:00Z',
      })
      const verdict2 = await postVerdictAndHold(
        analyst,
        claim2.held,
        taskMsg.id,
        {
          assignmentId: 'assign-r2',
          attemptId: 'att-2',
          contributionId: 'contrib-2',
          outcome: 'completed_turn',
          hasWrittenReply: true,
          summary: 'Use explicit glade board up + observable glade worker.',
        },
      )

      // Coordinator independently reviews and settles race-free via coordinatorProfile
      await recordReviewAndSettle(
        coordinator,
        taskMsg.id,
        {
          assignmentId: 'assign-r2',
          contributionId: 'contrib-2',
          verdictMessageId: verdict2.id,
          decision: 'accepted',
          notes: 'Verified in design review and RFC 0003.',
        },
        { coordinatorProfile: 'coordinator' },
      )

      const finalView = readCollaborationThread(
        await coordinator.readThread(taskMsg.id),
      )
      assert.equal(finalView.taskState?.state, 'completed')
      assert.equal(finalView.assignments.length, 2)
      assert.equal(finalView.deliveries.length, 2)
      assert.equal(finalView.verdicts.length, 2)
      assert.equal(finalView.reviews.length, 2)
      assert.deepEqual(finalView.diagnostics, [])
    } finally {
      await close()
    }
  })

  it('enforces fail-closed constraint_mismatch, replay: never on sent_unanswered, and rejects accepting failed verdicts', async () => {
    const { handle, close } = await makeUserHttpBoard()
    try {
      const coordinator = handle
      const analyst = handle.as('analyst')

      const assignment: GladeAssignmentV1 = {
        assignmentId: 'assign-strict',
        project: { name: 'agent-plugins' },
        target: {
          profile: 'analyst',
          constraints: { host: 'claude', model: 'claude-opus-4-6' },
        },
        guidance: { artifactDigest: 'sha256:g1', revision: 'v1' },
        brief: { promptHash: 'sha256:p3', summary: 'Strict Claude review' },
        reviewPolicy: 'independent_review',
      }

      const taskMsg = await createAssignment(
        coordinator,
        'delegation/agent-plugins',
        assignment,
      )

      const claim = await analyst.tasks.claim(taskMsg.id)
      await postDelivery(analyst, taskMsg.id, {
        assignmentId: 'assign-strict',
        attemptId: 'att-uncertain',
        transportState: 'sent_unanswered',
        attested: analystWorker,
        observedAt: '2026-12-11T22:01:00Z',
      })

      // replay: 'never' refuses re-dispatch while sent_unanswered is open
      const uncertainView = readCollaborationThread(
        await coordinator.readThread(taskMsg.id),
      )
      assert.deepEqual(canDispatchAssignment(uncertainView, 'assign-strict'), {
        allowed: false,
        reason: 'uncertain_delivery',
        attemptId: 'att-uncertain',
      })

      const verdict = await postVerdictAndHold(
        analyst,
        claim.held,
        taskMsg.id,
        {
          assignmentId: 'assign-strict',
          attemptId: 'att-uncertain',
          contributionId: 'contrib-strict',
          outcome: 'constraint_mismatch',
          hasWrittenReply: false,
          summary: 'Pinned host/model did not match worker.',
          error: 'Expected claude/claude-opus-4-6, got ahp/gemini-2.5-pro',
        },
      )

      const failedView = readCollaborationThread(
        await coordinator.readThread(taskMsg.id),
      )
      assert.equal(failedView.taskState?.state, 'failed')

      // recordReviewAndSettle verifies outcome directly from the thread's verdict block
      await assert.rejects(
        () =>
          recordReviewAndSettle(coordinator, taskMsg.id, {
            assignmentId: 'assign-strict',
            contributionId: 'contrib-strict',
            verdictMessageId: verdict.id,
            decision: 'accepted',
            notes: 'Should never succeed',
          }),
        /Cannot accept a verdict with outcome "constraint_mismatch"/,
      )
    } finally {
      await close()
    }
  })

  it('tracks idempotent glade.steer@1 blocks and honest capability refusal', async () => {
    const { handle, close } = await makeUserHttpBoard()
    try {
      const taskMsg = await createAssignment(
        handle,
        'delegation/agent-plugins',
        {
          assignmentId: 'assign-steer',
          project: { name: 'agent-plugins' },
          target: { profile: 'claude', constraints: { host: 'claude' } },
          guidance: { artifactDigest: 'sha256:g1', revision: 'v1' },
          brief: { promptHash: 'sha256:p4', summary: 'Steerable turn' },
          reviewPolicy: 'independent_review',
        },
      )

      const steer1 = {
        steerId: 'steer-uuid-1',
        payloadHash: 'sha256:s1',
        message: 'Focus on fail-closed auth.',
      }
      await handle.reply(taskMsg.id, {
        text: handle.block('glade.steer@1', steer1),
        noSync: true,
      })

      const view = readCollaborationThread(await handle.readThread(taskMsg.id))
      assert.equal(view.steers.length, 1)

      const claudeWorker: AttestedWorker = {
        ...analystWorker,
        host: 'claude',
        capabilities: { ...analystWorker.capabilities, steering: true },
      }
      assert.equal(
        evaluateSteer(steer1, view.steers, claudeWorker).status,
        'duplicate',
      )
      assert.equal(
        evaluateSteer(
          { ...steer1, payloadHash: 'sha256:other', message: 'Mutated' },
          view.steers,
          claudeWorker,
        ).status,
        'conflict',
      )
      assert.equal(
        evaluateSteer(steer1, view.steers, analystWorker).status,
        'unsupported_capability',
      )
    } finally {
      await close()
    }
  })

  it('succeeds idempotently when an older glade.assignment@1 schema is already registered on the Board', async () => {
    const serverBoard = createVercelBoard({
      backend: local({ memory: true }),
    })
    // Simulate a hosted Board that registered an earlier @1 schema before
    // additive optional fields like `machine` existed.
    await serverBoard.createSchema({
      name: 'glade.assignment',
      version: 1,
      description: 'Legacy glade.assignment@1 without machine field',
      schema: {
        type: 'object',
        required: [
          'assignmentId',
          'project',
          'target',
          'guidance',
          'brief',
          'reviewPolicy',
        ],
        properties: {
          assignmentId: { type: 'string' },
          project: { type: 'object' },
          target: { type: 'object' },
          guidance: { type: 'object' },
          brief: { type: 'object' },
          reviewPolicy: { type: 'string' },
        },
      },
    })

    // Upgrading glade-board setup must not fail on the pre-existing @1 schema.
    await ensureCollaborationSchemas(serverBoard)
    const schemas = await serverBoard.schemas()
    const names = schemas.map((s) => `${s.name}@${String(s.version)}`)
    assert.ok(names.includes('glade.assignment@1'))
    assert.ok(names.includes('glade.delivery@1'))
    assert.ok(names.includes('glade.verdict@1'))
  })

  it('uploads, attaches to tasks/replies, reads back, and downloads binary attachments', async () => {
    const { handle, close } = await makeUserHttpBoard()
    try {
      const payload = new Uint8Array([0, 1, 2, 3, 255, 42, 99])
      const uploaded = await handle.upload!({
        name: 'checkpoint.bundle',
        contentType: 'application/octet-stream',
        data: payload,
      })
      assert.ok(uploaded.id)
      assert.equal(uploaded.name, 'checkpoint.bundle')
      assert.equal(uploaded.size, payload.byteLength)

      const root = await handle.tasks.create('delegation/attach-test', {
        text: 'Task with input checkpoint',
        noSync: true,
        attachments: [uploaded],
      })
      assert.equal(root.attachments?.length, 1)
      assert.equal(root.attachments?.[0]?.id, uploaded.id)

      const reply = await handle.reply(root.id, {
        text: 'Verdict with output checkpoint',
        noSync: true,
        attachments: [uploaded],
      })
      assert.equal(reply.attachments?.[0]?.id, uploaded.id)

      const thread = await handle.readThread(root.id)
      assert.equal(thread.root.attachments?.[0]?.id, uploaded.id)
      assert.equal(thread.replies[0]?.attachments?.[0]?.id, uploaded.id)

      const downloaded = await handle.download!(uploaded.id)
      assert.deepEqual(downloaded, payload)
    } finally {
      await close()
    }
  })
})
