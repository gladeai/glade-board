import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { postVerdictAndHold } from '@gladeai/glade-board-protocol/collaboration'
import {
  createBoardCoordinator,
  type InspectedThreadView,
} from '../src/coordinator.ts'
import { cancelRound } from '../src/cancel.ts'
import { handleBoardMcpToolCall } from '../src/mcp.ts'
import { delegationProjector } from '../src/projector.ts'
import { httpBoard } from './http-board.ts'

const options = { configPath: 'missing-fixture.toml' }
const origin = { kind: 'agent', host: 'Test', sessionId: 'Session' } as const
const input = {
  assignmentId: 'a',
  reason: 'Moved to another task',
  originHost: 'TEST',
  originSessionId: 'Session',
}
const coordinator = createBoardCoordinator(options)

test('MCP binds host and session, cancels ready exactly once, keeps it out of open and active', async (t) => {
  const { assign, client } = await httpBoard(t)
  const { id: threadId } = await assign('a', origin)
  const args = { ...input, threadId }
  const cancel = (overrides: Record<string, unknown> = {}) =>
    handleBoardMcpToolCall('board_cancel', { ...args, ...overrides }, options)
  for (const name of [
    'GLADE_ORIGIN_HOST',
    'GLADE_ORIGIN_SESSION_ID',
    'ANTIGRAVITY_CONVERSATION_ID',
    'CODEX_THREAD_ID',
  ]) {
    const old = process.env[name]
    delete process.env[name]
    t.after(() => {
      if (old === undefined) delete process.env[name]
      else process.env[name] = old
    })
  }
  await assert.rejects(
    cancel({ originSessionId: undefined }),
    /originSessionId/,
  )
  await assert.rejects(cancel({ originHost: undefined }), /originHost/)
  await assert.rejects(cancel({ assignmentId: 'stale' }), /latest/)
  await assert.rejects(cancel({ force: true }), /force/)
  await assert.rejects(cancel({ reason: '   ' }), /reason/)
  await assert.rejects(cancel({ reason: 'x'.repeat(1000) }), /reason/)
  process.env.GLADE_ORIGIN_HOST = 'other'
  await assert.rejects(cancel(), /coordinator/)
  process.env.GLADE_ORIGIN_HOST = 'test'
  process.env.CODEX_THREAD_ID = 'session'
  await assert.rejects(cancel(), /coordinator/)
  process.env.ANTIGRAVITY_CONVERSATION_ID = 'Session'
  assert.equal((await coordinator.inspect(threadId)).taskState?.state, 'ready')
  const result = await cancel({
    originHost: 'other',
    originSessionId: 'other',
    reason: `  ${input.reason}  `,
  })
  assert.deepEqual(await cancel(), result)
  await assert.rejects(cancel({ reason: 'different' }), /Conflicting/)
  const view = (await handleBoardMcpToolCall(
    'board_inspect',
    { threadId, role: 'owner' },
    options,
  )) as InspectedThreadView
  assert.equal(view.cancellations.length, 1)
  const frame = view.cancellations[0]!
  assert.equal(frame.noSync, true)
  assert.equal(frame.data.previousState, 'ready')
  assert.equal(view.cancellationReason, input.reason)
  assert.equal(
    view.taskState?.reason,
    `[glade.cancel@1:${frame.messageId}] ${input.reason}`,
  )
  assert.equal(view.disposition, 'canceled_by_coordinator')
  assert.equal(view.receipts.length + view.reviews.length, 0)
  for (const state of ['open', 'active', 'recent', 'canceled'] as const) {
    const list = await coordinator.listThreads({ state })
    assert.equal(list.count, state === 'recent' || state === 'canceled' ? 1 : 0)
    assert.equal(list.threads[0]?.latestDecision, undefined)
  }
  const { message: root, replies } = await client.thread(threadId)
  assert.equal(
    delegationProjector({ root, replies })?.sections[0]?.status?.label,
    'Canceled by coordinator',
  )
})

test('a failed worker remains visible through a pending cancellation, convergence and CLI retry', async (t) => {
  const { assign, handle, client } = await httpBoard(t)
  const { id: threadId, by } = await assign('a', origin)
  const worker = handle.as('worker')
  const { held } = await worker.tasks.claim(threadId)
  const request = { ...input, threadId }
  await assert.rejects(coordinator.cancel(request), /claimed/)
  const verdict = await postVerdictAndHold(worker, held, threadId, {
    assignmentId: 'a',
    attemptId: 'attempt',
    contributionId: 'contribution',
    outcome: 'failed',
    hasWrittenReply: false,
    summary: 'Failure',
    error: 'Worker error',
  })
  const project = async () => {
    const { message: root, replies } = await client.thread(threadId)
    return delegationProjector({ root, replies })!
  }
  assert.equal((await project()).sections[0]?.status?.label, 'Worker failed')
  const offline = {
    ...handle,
    tasks: {
      ...handle.tasks,
      async cancel() {
        throw new Error('offline')
      },
    },
  }
  await assert.rejects(cancelRound(offline, by, request), /offline/)
  const pending = await coordinator.inspect(threadId, { settle: true })
  assert.equal(pending.diagnostics.at(-1)?.code, 'cancellation_pending')
  assert.equal(pending.cancellations[0]?.data.verdictMessageId, verdict.id)
  assert.equal(
    pending.cancellations[0]?.data.previousBlockKind,
    'awaiting_review',
  )
  assert.equal(
    (await project()).sections[0]?.status?.label,
    'Cancellation pending',
  )
  await assert.rejects(handle.tasks.unblock(threadId), /pending/)
  for (const decision of ['rejected', 'needs_followup'] as const)
    await assert.rejects(
      coordinator.review({
        threadId,
        decision,
        verdictMessageId: verdict.id,
        notes: 'review',
        followUpSummary: 'new round',
      }),
      /pending/,
    )
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      fileURLToPath(new URL('../src/cli.ts', import.meta.url)),
      'cancel',
      threadId,
      '--assignment-id',
      'a',
      '--reason',
      input.reason,
      '--json',
      '--config',
      options.configPath,
    ],
    {
      env: {
        ...process.env,
        GLADE_ORIGIN_HOST: 'test',
        GLADE_ORIGIN_SESSION_ID: 'Session',
      },
    },
  )
  assert.equal(JSON.parse(stdout).status, 'canceled')
  const vm = await project()
  assert.equal(vm.sections[0]?.status?.label, 'Canceled by coordinator')
  assert.equal(vm.diagnostics?.[0]?.detail, 'Worker error')
})

test('claim winning reservation stays live; interrupted reservation can only resume with the same reason', async (t) => {
  const { assign, handle, client } = await httpBoard(t)
  const { id: threadId, by } = await assign('a', origin)
  const request = { ...input, threadId }
  const racing = {
    ...handle,
    tasks: {
      ...handle.tasks,
      async block(id: string, reason: string) {
        await handle.as('worker').tasks.claim(id)
        await handle.tasks.block(id, reason, { kind: 'cancel_pending' })
      },
    },
  }
  await assert.rejects(cancelRound(racing, by, request), /claimed/)
  const view = await coordinator.inspect(threadId)
  assert.equal(view.taskState?.state, 'claimed')
  assert.equal(view.cancellations.length, 0)
  const other = await assign('b', origin)
  const req = { ...request, assignmentId: 'b', threadId: other.id }
  await assert.rejects(
    cancelRound(
      {
        ...handle,
        async reply() {
          throw new Error('lost')
        },
      },
      by,
      req,
    ),
    /lost/,
  )
  const pending = await coordinator.inspect(other.id)
  assert.equal(pending.taskState?.blockKind, 'cancel_pending')
  assert.equal(pending.cancellationReason, input.reason)
  await assert.rejects(handle.tasks.unblock(other.id), /pending/)
  await assert.rejects(
    coordinator.cancel({ ...req, reason: 'changed' }),
    /Conflicting/,
  )
  await Promise.all([coordinator.cancel(req), coordinator.cancel(req)])
  assert.equal((await coordinator.inspect(other.id)).cancellations.length, 1)
  const external = await assign('c', origin)
  await handle.tasks.cancel(external.id, 'Manual cancellation')
  const { message: root, replies } = await client.thread(external.id)
  assert.equal(
    delegationProjector({ root, replies })?.sections[0]?.status?.label,
    'Canceled externally',
  )
})

test('cancellation verifies the persisted author and rechecks the hold after posting', async (t) => {
  const { assign, handle, client } = await httpBoard(t)
  for (const assignmentId of [
    'wrong-author',
    'claim-after-post',
    'lost-response',
  ]) {
    const { id: threadId, by } = await assign(assignmentId, origin)
    await handle.tasks.block(threadId, 'missing', { kind: 'missing_workspace' })
    const race = cancelRound(
      {
        ...handle,
        async reply(id, message) {
          if (assignmentId === 'wrong-author')
            return handle.as('worker').reply(id, message)
          const posted = await handle.reply(id, message)
          if (assignmentId === 'lost-response') throw new Error('lost reply')
          await client.tasks.unblock(id)
          await handle.as('worker').tasks.claim(id)
          return posted
        },
      },
      by,
      { ...input, threadId, assignmentId },
    )
    if (assignmentId === 'lost-response') {
      assert.equal((await race).status, 'canceled')
      assert.equal(
        (await coordinator.inspect(threadId)).cancellations[0]?.data
          .previousBlockKind,
        'missing_workspace',
      )
    } else {
      await assert.rejects(race, /unauthorized|claimed/)
      assert.equal(
        (await handle.readThread(threadId)).task?.state,
        assignmentId === 'wrong-author' ? 'blocked' : 'claimed',
      )
    }
  }
})
