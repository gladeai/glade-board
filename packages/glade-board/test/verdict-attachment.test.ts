import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  postVerdictAndHold,
  readCollaborationThread,
} from '@gladeai/glade-board-protocol/collaboration'
import { createBoardCoordinator } from '../src/coordinator.ts'
import { runWorkerTask } from '../src/worker.ts'
import { httpBoard } from './http-board.ts'
import { handleBoardMcpToolCall } from '../src/mcp.ts'

test('inspect verifies the worker’s UTF-8 verdict alongside a checkpoint and rejects same-size corruption', async (t) => {
  const { handle, assign, corruptDownload } = await httpBoard(t)
  const { id } = await assign('large')
  const reply = `# Findings\n\n\`\`\`diff\n${'+ Résumé 📝\n'.repeat(7_000)}\`\`\`\nEND`
  const bundleBytes = new Uint8Array([1, 2, 3])
  const result = await runWorkerTask({
    board: handle,
    taskId: id,
    executor: {
      profile: 'worker',
      attested: {
        host: 'test',
        accountPrincipal: 'test',
        model: 'test',
        modelAttestation: 'per_turn',
        capabilities: {
          streaming: false,
          steering: false,
          liveSkillServing: false,
        },
      },
      async executeTurn() {
        return {
          kind: 'terminal',
          outcome: 'completed_turn',
          hasWrittenReply: true,
          summary: reply,
          checkpointExport: {
            baseOid: 'base',
            commitOid: 'commit',
            treeOid: 'tree',
            files: ['a.ts'],
            diffstat: '',
            bundleBytes,
            sha256: createHash('sha256').update(bundleBytes).digest('hex'),
          },
        }
      },
    },
  })
  assert.equal(result.status, 'verdict_posted')
  const thread = await handle.readThread(id)
  const message = thread.replies.find((m) => m.id === result.verdictMessageId)!
  assert.ok(message.text.length <= 10_000)
  assert.equal(message.attachments?.length, 2)
  const attachment = message.attachments?.find((a) => a.name === 'verdict.md')
  assert.equal(attachment?.contentType, 'text/markdown')
  const preview = readCollaborationThread(thread).verdicts[0]!
  assert.equal(preview.data.summary.length, 400)
  assert.match(preview.body!, /verdict\.md/)
  assert.ok(preview.body!.length < 2_000)
  assert.ok(
    message.attachments?.some(
      (a) => a.id === preview.data.checkpoint?.attachmentId,
    ),
  )
  const bytes = Buffer.from(await handle.download!(attachment.id))
  const full = bytes.toString('utf8')
  assert.ok(full.startsWith(reply))
  assert.match(full, /### Checkpoint/)
  assert.deepEqual(preview.data.verdictAttachment, {
    id: attachment.id,
    name: 'verdict.md',
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    totalChars: full.length,
  })

  const coordinator = createBoardCoordinator({
    configPath: 'missing-fixture.toml',
  })
  const normal = await coordinator.inspect(id)
  assert.equal(normal.verdicts[0]?.body?.length, 64_000)
  assert.match(normal.verdicts[0]!.body!, /full: true/)
  const limited = await coordinator.inspect(id, { maxVerdictChars: 10 })
  assert.equal(limited.verdicts[0]?.body, reply.slice(0, 10))
  const complete = await coordinator.inspect(id, {
    full: true,
    maxVerdictChars: 10,
  })
  assert.equal(complete.verdicts[0]?.body, full)
  assert.deepEqual(complete.verdicts[0]?.data, preview.data)
  const mcp = (await handleBoardMcpToolCall(
    'board_inspect',
    { threadId: id, role: 'observer', full: true },
    { configPath: 'missing-fixture.toml' },
  )) as typeof complete
  assert.equal(mcp.verdicts[0]?.body, full)
  corruptDownload(bytes)
  const corrupted = await coordinator.inspect(id, { full: true })
  assert.equal(corrupted.verdicts[0]?.body, preview.body)
  assert.equal(corrupted.diagnostics.at(-1)?.code, 'verdict_attachment_error')
})

test('Board delivery survives unavailable uploads and enforces both character and UTF-8 byte thresholds', async (t) => {
  const { handle, assign } = await httpBoard(t)
  const worker = handle.as('worker')
  let uploads = 0
  const unavailable = {
    ...worker,
    async upload() {
      uploads++
      throw new Error('offline')
    },
  }
  for (const [assignmentId, summary] of [
    ['inline', 'a'.repeat(10_000)],
    ['too-large', 'ü'.repeat(1_048_577)],
    ['offline', 'a'.repeat(10_001)],
  ] as const) {
    const { id } = await assign(assignmentId)
    const { held } = await worker.tasks.claim(id)
    const message = await postVerdictAndHold(unavailable, held, id, {
      assignmentId,
      attemptId: 'attempt',
      contributionId: 'contribution',
      outcome: 'completed_turn',
      hasWrittenReply: true,
      summary,
    })
    assert.ok(message.text.length <= 10_000)
    assert.equal(message.attachments, undefined)
    const view = readCollaborationThread(await handle.readThread(id))
    assert.equal(view.taskState?.blockKind, 'awaiting_review')
    assert.equal(view.verdicts[0]?.data.verdictAttachment, undefined)
    assert.match(view.verdicts[0]!.body!, /truncated/)
    assert.equal(uploads, assignmentId === 'offline' ? 1 : 0)
  }
})
