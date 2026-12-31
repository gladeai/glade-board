import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
import {
  loadResourceManifest,
  registerProvisionalResource,
} from '../src/resources.ts'
import { listBoardThreads } from '../src/threads.ts'
import { runWorkerTask, type DelegationExecutor } from '../src/worker.ts'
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

test('RFC 0009 Slice 5: cancels claimed tasks race-safely (tasks.cancel before glade.cancel@1) and supports owner cancel', async (t) => {
  const { assign, handle, client } = await httpBoard(t)
  const worker = handle.as('worker')

  // 1. Coordinator cancels a claimed task: Board task is canceled FIRST (fencing
  //    worker lease), then glade.cancel@1 (previousState: 'claimed') is recorded.
  const { id: claimedId, by } = await assign('claimed-1', origin)
  const { held } = await worker.tasks.claim(claimedId)
  const order: string[] = []
  const trackedHandle = {
    ...handle,
    tasks: {
      ...handle.tasks,
      async cancel(id: string, reason?: string) {
        order.push('tasks.cancel')
        return handle.tasks.cancel(id, reason)
      },
    },
    async reply(id: string, msg: Parameters<typeof handle.reply>[1]) {
      order.push('reply:glade.cancel@1')
      return handle.reply(id, msg)
    },
  }
  const canceled = await cancelRound(trackedHandle, by, {
    ...input,
    threadId: claimedId,
    assignmentId: 'claimed-1',
    reason: 'Wedged turn',
  })
  assert.equal(canceled.status, 'canceled')
  assert.deepEqual(order, ['tasks.cancel', 'reply:glade.cancel@1'])

  // Worker's lease is now fenced server-side.
  await assert.rejects(held.renew())

  const view = await coordinator.inspect(claimedId)
  assert.equal(view.taskState?.state, 'canceled')
  assert.equal(view.cancellations.length, 1)
  assert.equal(view.cancellations[0]?.data.previousState, 'claimed')
  assert.equal(view.cancellations[0]?.data.previousBlockKind, undefined)
  const { message: root, replies } = await client.thread(claimedId)
  assert.equal(
    delegationProjector({ root, replies })?.sections[0]?.status?.label,
    'Canceled by coordinator',
  )

  // Retrying claimed cancel after completion is idempotent.
  const repeated = await cancelRound(handle, by, {
    ...input,
    threadId: claimedId,
    assignmentId: 'claimed-1',
    reason: 'Wedged turn',
  })
  assert.equal(repeated.cancelMessageId, canceled.cancelMessageId)

  // 2. Crash recovery when reply fails after tasks.cancel succeeded:
  //    retrying cancelRound posts the audit frame cleanly.
  const { id: crashId, by: crashBy } = await assign('claimed-crash', origin)
  await worker.tasks.claim(crashId)
  await assert.rejects(
    cancelRound(
      {
        ...handle,
        async reply() {
          throw new Error('reply lost')
        },
      },
      crashBy,
      {
        ...input,
        threadId: crashId,
        assignmentId: 'claimed-crash',
        reason: 'Wedged turn',
      },
    ),
    /reply lost/,
  )
  assert.equal((await handle.readThread(crashId)).task?.state, 'canceled')
  const recovered = await cancelRound(handle, crashBy, {
    ...input,
    threadId: crashId,
    assignmentId: 'claimed-crash',
    reason: 'Wedged turn',
  })
  assert.equal(recovered.status, 'canceled')

  // 3. Authenticated Board owner cancel (--owner) works directly without
  //    --assignment-id or agent origin headers.
  const { id: ownerId } = await assign('owner-cancel-1', origin)
  const { held: ownerHeld } = await worker.tasks.claim(ownerId)
  const ownerRes = await coordinator.cancelAsOwner({
    threadId: ownerId,
    reason: 'Human operator aborted wedged turn',
  })
  assert.equal(ownerRes.status, 'canceled')
  assert.equal(ownerRes.ownerCancel, true)
  assert.equal((await handle.readThread(ownerId)).task?.state, 'canceled')
  await assert.rejects(ownerHeld.renew())
})

test('RFC 0009 Slice 5: runWorkerTask stops detached AHP owner on task_canceled but leaves it intact on supervisor drain', async (t) => {
  const { assign, handle } = await httpBoard(t)
  const dir = await mkdtemp(join(tmpdir(), 'glade-slice5-worker-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const markerPath = join(dir, 'stop-called.txt')
  const scriptPath = join(dir, 'fake-worker.mjs')
  const body = [
    `import { writeFileSync } from 'node:fs'`,
    `const args = process.argv.slice(2)`,
    `if (args[0] === 'action' && args[1] === 'stop') {`,
    `  writeFileSync(${JSON.stringify(markerPath)}, 'stopped', 'utf8')`,
    `  process.stdout.write(JSON.stringify({ status: 'stopped', cooperative: true }) + '\\n')`,
    `}`,
  ].join('\n')
  let fakeBin = scriptPath
  if (process.platform === 'win32') {
    await writeFile(scriptPath, body + '\n', 'utf8')
    fakeBin = join(dir, 'fake-worker.cmd')
    await writeFile(
      fakeBin,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf8',
    )
  } else {
    await writeFile(scriptPath, `#!${process.execPath}\n${body}\n`, 'utf8')
    await chmod(scriptPath, 0o755)
  }

  const op = 'c'.repeat(64)

  // Case 1: explicit task_canceled triggers `action stop` and retains manifest.
  const { id: cancelTaskId } = await assign('cancel-slot-1', origin)
  const cancelManifest = await registerProvisionalResource(dir, {
    backend: 'ahp',
    targetKind: 'colleague',
    targetName: 'worker',
    projectName: 'demo',
    workspaceMode: 'none',
    referencedRunDirs: [join(dir, 'runs', '1')],
    hostHandle: {
      runDir: join(dir, 'runs', '1'),
      actionStore: dir,
      actionRef: { version: 1, operation: op, key: 'k1', kind: 'start' },
    },
    threadId: cancelTaskId,
    assignmentId: 'cancel-slot-1',
    attemptId: 'att-1',
  })

  const attested = {
    host: 'ahp',
    machine: 'mac:test',
    accountPrincipal: 'test@example.com',
    model: 'test-model',
    modelAttestation: 'per_turn' as const,
    capabilities: {
      streaming: true,
      steering: false,
      liveSkillServing: false,
    },
  }

  let fireCancel: (() => void) | undefined
  const cancelExecutor: DelegationExecutor = {
    profile: 'worker',
    attested,
    async executeTurn({ signal }) {
      queueMicrotask(() => fireCancel?.())
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => resolve(), { once: true })
      })
      return {
        kind: 'uncertain',
        outcome: 'interrupted',
        hasWrittenReply: false,
        summary: 'Aborted on cancel',
        retainWorktree: true,
        resource: {
          rootDir: dir,
          resourceId: cancelManifest.resourceId,
          generation: cancelManifest.owner.generation,
          binaryPath: fakeBin,
        },
      }
    },
  }
  const cancelOutcome = await runWorkerTask({
    board: handle,
    taskId: cancelTaskId,
    executor: cancelExecutor,
    watchTaskCancellation: ({ onCanceled }) => {
      fireCancel = onCanceled
    },
  })
  assert.equal(cancelOutcome.status, 'lease_lost')
  assert.equal(cancelOutcome.leaseLossReason, 'task_canceled')
  assert.equal(existsSync(markerPath), true)
  const retainedAfterCancel = await loadResourceManifest(
    dir,
    cancelManifest.resourceId,
  )
  assert.equal(retainedAfterCancel?.owner.leaseState, 'retained')

  // Case 2: supervisor drain abort must NOT call `action stop`.
  await rm(markerPath)
  const { id: drainTaskId } = await assign('drain-slot-1', origin)
  const drainManifest = await registerProvisionalResource(dir, {
    backend: 'ahp',
    targetKind: 'colleague',
    targetName: 'worker',
    projectName: 'demo',
    workspaceMode: 'none',
    referencedRunDirs: [join(dir, 'runs', '2')],
    hostHandle: {
      runDir: join(dir, 'runs', '2'),
      actionStore: dir,
      actionRef: { version: 1, operation: op, key: 'k2', kind: 'start' },
    },
    threadId: drainTaskId,
    assignmentId: 'drain-slot-1',
    attemptId: 'att-2',
  })
  const drainCtrl = new AbortController()
  const drainExecutor: DelegationExecutor = {
    profile: 'worker',
    attested,
    async executeTurn({ signal }) {
      queueMicrotask(() => drainCtrl.abort())
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => resolve(), { once: true })
      })
      return {
        kind: 'uncertain',
        outcome: 'interrupted',
        hasWrittenReply: false,
        summary: 'Drained by supervisor',
        retainWorktree: true,
        resource: {
          rootDir: dir,
          resourceId: drainManifest.resourceId,
          generation: drainManifest.owner.generation,
          binaryPath: fakeBin,
        },
      }
    },
  }
  const drainOutcome = await runWorkerTask({
    board: handle,
    taskId: drainTaskId,
    executor: drainExecutor,
    signal: drainCtrl.signal,
  })
  assert.equal(drainOutcome.status, 'lease_lost')
  assert.equal(existsSync(markerPath), false)
})

test('canceling a claimed task succeeds via glade.cancel@2 on a Board with an immutable legacy glade.cancel@1 schema', async (t) => {
  // Simulate a pre-RFC-0009 hosted Board where immutable glade.cancel@1 only
  // allows previousState: 'ready' | 'blocked'.
  const { assign, handle, client } = await httpBoard(
    t,
    undefined,
    async (raw) => {
      await raw.createSchema({
        name: 'glade.cancel',
        version: 1,
        description: 'Legacy glade.cancel@1 restricting previousState',
        schema: {
          type: 'object',
          additionalProperties: false,
          required: [
            'assignmentId',
            'reason',
            'requestedAt',
            'coordinator',
            'previousState',
          ],
          properties: {
            assignmentId: { type: 'string', minLength: 1 },
            reason: { type: 'string', minLength: 1, maxLength: 500 },
            requestedAt: { type: 'string', minLength: 1 },
            coordinator: {
              type: 'object',
              additionalProperties: false,
              required: ['host', 'sessionId'],
              properties: {
                host: { type: 'string', minLength: 1 },
                sessionId: { type: 'string', minLength: 1 },
              },
            },
            previousState: { type: 'string', enum: ['ready', 'blocked'] },
            previousBlockKind: {
              type: 'string',
              enum: [
                'missing_workspace',
                'needs_reconciliation',
                'awaiting_review',
              ],
            },
            verdictMessageId: { type: 'string', minLength: 1 },
            attemptId: { type: 'string', minLength: 1 },
          },
        },
      })
    },
  )

  const { id: claimedId, by } = await assign('legacy-claimed-1', origin)
  const { held } = await handle.as('worker').tasks.claim(claimedId)

  const canceled = await cancelRound(handle, by, {
    ...input,
    threadId: claimedId,
    assignmentId: 'legacy-claimed-1',
    reason: 'Rate-limited worker crashed',
  })
  assert.equal(canceled.status, 'canceled')
  await assert.rejects(held.renew())

  const view = await coordinator.inspect(claimedId)
  assert.equal(view.taskState?.state, 'canceled')
  assert.equal(view.disposition, 'canceled_by_coordinator')
  assert.equal(view.cancellations.length, 1)
  assert.equal(view.cancellations[0]?.data.previousState, 'claimed')

  const { message: root, replies } = await client.thread(claimedId)
  const cancelReply = replies.find((r) =>
    r.blocks?.some((b) => b.schema === 'glade.cancel'),
  )
  assert.equal(
    cancelReply?.blocks?.find((b) => b.schema === 'glade.cancel')?.version,
    2,
  )
  assert.equal(
    delegationProjector({ root, replies })?.sections[0]?.status?.label,
    'Canceled by coordinator',
  )

  const listed = await listBoardThreads(client, { state: 'all' })
  const summary = listed.find((entry) => entry.threadId === claimedId)
  assert.equal(summary?.disposition, 'canceled_by_coordinator')
  assert.equal(summary?.cancelOrigin, 'coordinator')
})
