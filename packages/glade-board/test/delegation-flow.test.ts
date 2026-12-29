import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import {
  createAssignment,
  postVerdictAndHold,
  readCollaborationThread,
  stripProtocolBlocks,
} from '@gladeai/glade-board-protocol/collaboration'
import { board as createVercelBoard } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { isSafePrePromptAhpError } from '../src/ahp-runner.ts'
import {
  createVercelBoardHandle,
  ensureCollaborationSchemas,
} from '../src/index.ts'
import { runWorkerTask, type DelegationExecutor } from '../src/worker.ts'

async function makeUserHttpBoard() {
  const serverBoard = createVercelBoard({
    backend: local({ memory: true }),
    authenticate: async () => ({
      kind: 'person' as const,
      id: 'local:user:test-dev',
      handle: 'test-dev',
      name: 'Test Developer',
      email: 'test-dev@example.com',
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
    const webRes = await serverBoard.fetch(new Request(url, init))
    res.writeHead(webRes.status, Object.fromEntries(webRes.headers))
    res.end(Buffer.from(await webRes.arrayBuffer()))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const prevBoardUrl = process.env.BOARD_URL
  const prevBoardToken = process.env.BOARD_TOKEN
  process.env.BOARD_URL = `http://127.0.0.1:${port}/api/board`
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
    },
  }
}

test('assignment headlines stay short while the Board receives the complete brief', async (t) => {
  const srv = await makeUserHttpBoard()
  t.after(() => srv.close())
  const longLine = 'x'.repeat(5_500)
  for (const [id, summary, headline, expected] of [
    [
      'multiline',
      ` \r\n  Review the change  \r\n${longLine}`,
      undefined,
      'Review the change',
    ],
    ['single', longLine, undefined, longLine.slice(0, 240)],
    ['fenced', '```ts\nconst x = 1\n```', undefined, '\\```ts'],
    ['override', longLine, 'Custom heading', 'Custom heading'],
  ] as const) {
    const msg = await createAssignment(
      srv.handle,
      'delegation/sample',
      {
        assignmentId: `assign-${id}`,
        project: { name: 'sample' },
        target: { profile: 'worker-a', constraints: {} },
        guidance: { artifactDigest: 'local', revision: 'v1' },
        brief: { promptHash: 'sha256:brief', summary },
        reviewPolicy: 'independent_review',
      },
      { headline },
    )
    const thread = await srv.handle.readThread(msg.id)
    assert.equal(stripProtocolBlocks(thread.root.text), expected)
    assert.equal(
      readCollaborationThread(thread).assignments[0]?.data.brief.summary,
      summary,
    )
  }
})

test('readCollaborationThread preserves full verdict prose body beyond the 400-char block summary', async () => {
  const srv = await makeUserHttpBoard()
  try {
    const { handle } = srv
    const msg = await createAssignment(handle, 'delegation/sample', {
      assignmentId: 'assign-body-1',
      project: { name: 'example-org/sample', workspaceMode: 'none' },
      target: { profile: 'worker-a', constraints: { host: 'claude' } },
      guidance: { artifactDigest: 'local', revision: 'v1' },
      brief: { promptHash: 'sha256:body', summary: 'Write a long review' },
      reviewPolicy: 'independent_review',
    })

    const longReply = `${'Detailed finding paragraph. '.repeat(40)}END_MARKER`
    assert.ok(longReply.length > 800)

    const workerHandle = handle.as('worker-a')
    const claim = await workerHandle.tasks.claim(msg.id)
    await postVerdictAndHold(workerHandle, claim.held, msg.id, {
      assignmentId: 'assign-body-1',
      attemptId: 'att-body-1',
      contributionId: 'contrib-body-1',
      outcome: 'completed_turn',
      hasWrittenReply: true,
      summary: longReply,
    })

    const view = readCollaborationThread(await handle.readThread(msg.id))
    const verdict = view.verdicts.at(-1)
    assert.ok(verdict)
    assert.equal(verdict.data.summary.length, 400)
    assert.equal(verdict.body, longReply)
    assert.ok(verdict.body?.endsWith('END_MARKER'))
    assert.equal(
      stripProtocolBlocks('Hello\n\n```json#glade.verdict@1\n{}\n```'),
      'Hello',
    )
  } finally {
    await srv.close()
  }
})

test('runWorkerTask releases claim on missing workspace and parks on missing_workspace hold when no machine has it', async () => {
  const srv = await makeUserHttpBoard()
  try {
    const { handle } = srv
    const msg = await createAssignment(handle, 'delegation/sample', {
      assignmentId: 'assign-ws-miss-1',
      project: { name: 'example-org/mac-only' },
      target: { profile: 'worker-ws', constraints: { host: 'claude' } },
      guidance: { artifactDigest: 'local', revision: 'v1' },
      brief: { promptHash: 'sha256:ws', summary: 'Inspect repo' },
      reviewPolicy: 'independent_review',
    })

    const makeExecutor = (machine: string): DelegationExecutor => ({
      profile: 'worker-ws',
      attested: {
        host: 'claude',
        machine,
        accountPrincipal: 'test-user',
        model: 'claude-test',
        modelAttestation: 'per_turn',
        capabilities: {
          streaming: false,
          steering: false,
          liveSkillServing: false,
        },
      },
      async checkWorkspaceAvailability() {
        return {
          ok: false,
          reason: `No local workspace for example-org/mac-only on ${machine}.`,
          remediation: 'Run glade-board project add.',
        }
      },
      async executeTurn() {
        throw new Error('executeTurn must not run when workspace is missing')
      },
    })

    // First miss on win-1 releases the claim so another machine can pick it up.
    const first = await runWorkerTask({
      board: handle,
      taskId: msg.id,
      executor: makeExecutor('win:host-1'),
    })
    assert.equal(first.status, 'skipped_missing_workspace')

    // Second claim by the same machine parks the task on a durable missing_workspace hold.
    const second = await runWorkerTask({
      board: handle,
      taskId: msg.id,
      executor: makeExecutor('win:host-1'),
    })
    assert.equal(second.status, 'held_missing_workspace')

    const view = readCollaborationThread(await handle.readThread(msg.id))
    assert.equal(view.taskState?.state, 'blocked')
    assert.equal(view.taskState?.blockKind, 'missing_workspace')
    assert.equal(view.verdicts.length, 0)
  } finally {
    await srv.close()
  }
})

test('isSafePrePromptAhpError only matches proven-unsent transient session creation errors', () => {
  assert.equal(
    isSafePrePromptAhpError(
      'Session creation failed: the editor reported that its organization settings did not load in time. No prompt was sent.',
      'not-dispatched',
    ),
    true,
  )
  // Permanent session creation refusal must NOT be retried.
  assert.equal(
    isSafePrePromptAhpError(
      'Session creation failed: the editor refused the request. No prompt was sent.',
      'not-dispatched',
    ),
    false,
  )
  // Uncertain status must NOT be treated as proven-unsent.
  assert.equal(
    isSafePrePromptAhpError(
      'Session creation failed: the editor reported that its organization settings did not load in time. No prompt was sent.',
      'uncertain',
    ),
    false,
  )
  assert.equal(
    isSafePrePromptAhpError('Turn timed out after sending prompt.'),
    false,
  )
})

test('postVerdictAndHold repairs unclosed triple and quadruple fences and stripProtocolBlocks preserves quoted examples', async () => {
  const srv = await makeUserHttpBoard()
  try {
    const { handle } = srv
    const msg = await createAssignment(handle, 'delegation/sample', {
      assignmentId: 'assign-fence-1',
      project: { name: 'example-org/sample', workspaceMode: 'none' },
      target: { profile: 'worker-fence', constraints: { host: 'claude' } },
      guidance: { artifactDigest: 'local', revision: 'v1' },
      brief: { promptHash: 'sha256:fence', summary: 'Fence test' },
      reviewPolicy: 'independent_review',
    })

    // Reply containing an ordinary ```node@22 fence, a quoted 4-backtick
    // example of json#glade.verdict@1, and ending inside an unclosed ``` fence.
    const trickyReply = [
      'Example non-protocol block:',
      '```node@22',
      'console.log(1)',
      '```',
      '',
      'Indented 4-space literal fence example:',
      '    ```ts',
      '    const literal = true',
      '',
      'Quoted protocol example:',
      '````markdown',
      '```json#glade.verdict@1',
      '{"example":true}',
      '```',
      '````',
      '',
      'Unclosed trailing fence:',
      '```ts',
      'const x = 1',
    ].join('\n')

    const workerHandle = handle.as('worker-fence')
    const claim = await workerHandle.tasks.claim(msg.id)
    await postVerdictAndHold(workerHandle, claim.held, msg.id, {
      assignmentId: 'assign-fence-1',
      attemptId: 'att-fence-1',
      contributionId: 'contrib-fence-1',
      outcome: 'completed_turn',
      hasWrittenReply: true,
      summary: trickyReply,
    })

    const view = readCollaborationThread(await handle.readThread(msg.id))
    assert.equal(view.verdicts.length, 1)
    const body = view.verdicts[0]!.body ?? ''
    assert.ok(body.includes('```node@22'))
    assert.ok(body.includes('    ```ts'))
    assert.ok(body.includes('{"example":true}'))
    assert.ok(body.includes('const x = 1'))
  } finally {
    await srv.close()
  }
})

test('runWorkerTask parks requiresReconciliation outcomes on needs_reconciliation without posting a terminal verdict', async () => {
  const srv = await makeUserHttpBoard()
  try {
    const { handle } = srv
    const msg = await createAssignment(handle, 'delegation/sample', {
      assignmentId: 'assign-recon-1',
      project: { name: 'example-org/sample', workspaceMode: 'none' },
      target: { profile: 'worker-recon', constraints: { host: 'ahp' } },
      guidance: { artifactDigest: 'local', revision: 'v1' },
      brief: { promptHash: 'sha256:recon', summary: 'Uncertain AHP turn' },
      reviewPolicy: 'independent_review',
    })

    const executor: DelegationExecutor = {
      profile: 'worker-recon',
      attested: {
        host: 'ahp',
        machine: 'mac:a',
        accountPrincipal: 'test-user',
        model: 'ahp-test',
        modelAttestation: 'catalog',
        capabilities: {
          streaming: false,
          steering: false,
          liveSkillServing: true,
        },
      },
      async executeTurn() {
        return {
          kind: 'uncertain',
          outcome: 'interrupted',
          hasWrittenReply: false,
          summary: 'Detached AHP owner still running after poll deadline.',
          conversationRef: '{"threadKey":"t1","assignmentRef":{"id":"a1"}}',
        }
      },
    }

    const outcome = await runWorkerTask({
      board: handle,
      taskId: msg.id,
      executor,
    })
    assert.equal(outcome.status, 'needs_reconciliation')
    const view = readCollaborationThread(await handle.readThread(msg.id))
    assert.equal(view.taskState?.state, 'blocked')
    assert.equal(view.taskState?.blockKind, 'needs_reconciliation')
    assert.equal(view.verdicts.length, 0)
    assert.equal(view.deliveries.at(-1)?.data.transportState, 'sent_unanswered')
  } finally {
    await srv.close()
  }
})

test('runWorkerTask aborts before dispatch if lease expired during preflight', async () => {
  const srv = await makeUserHttpBoard()
  try {
    const { handle } = srv
    const msg = await createAssignment(handle, 'delegation/sample', {
      assignmentId: 'assign-preflight-lease-1',
      project: { name: 'example-org/sample' },
      target: { profile: 'worker-race', constraints: { host: 'claude' } },
      guidance: { artifactDigest: 'local', revision: 'v1' },
      brief: { promptHash: 'sha256:race', summary: 'Race test' },
      reviewPolicy: 'independent_review',
    })

    let executeCalled = false
    const workerHandle = handle.as('worker-race')
    const claim = await workerHandle.tasks.claim(msg.id)
    const executor: DelegationExecutor = {
      profile: 'worker-race',
      attested: {
        host: 'claude',
        machine: 'mac:a',
        accountPrincipal: 'test-user',
        model: 'claude-test',
        modelAttestation: 'per_turn',
        capabilities: {
          streaming: false,
          steering: false,
          liveSkillServing: false,
        },
      },
      async checkWorkspaceAvailability() {
        // Simulate losing the claim during preflight.
        await claim.held.release()
        return { ok: true as const }
      },
      async executeTurn() {
        executeCalled = true
        return {
          kind: 'terminal',
          outcome: 'completed_turn',
          hasWrittenReply: true,
          summary: 'should not run',
        }
      },
    }

    const outcome = await runWorkerTask({
      board: handle,
      taskId: msg.id,
      executor,
      existingClaim: claim,
    })
    assert.equal(outcome.status, 'lease_lost')
    assert.equal(executeCalled, false)
    const view = readCollaborationThread(await handle.readThread(msg.id))
    assert.equal(view.deliveries.length, 0)
  } finally {
    await srv.close()
  }
})
