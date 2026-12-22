import assert from 'node:assert/strict'
import {
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import type {
  CollaborationThreadView,
  GladeAssignmentV1,
} from '@gladeai/glade-board-protocol/collaboration'
import { createAgentDelegationExecutor } from '../src/executor.ts'

it('resumes only the pinned Board contribution and writes a fresh attempt', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'glade-codex-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const runsDir = join(dir, 'runs')
  const script = join(dir, 'fake.mjs')
  const log = join(dir, 'calls')
  await writeFile(
    script,
    `#!/usr/bin/env node
import {appendFileSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
const args = process.argv.slice(2)
const option = name => args[args.indexOf(name) + 1]
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n')
const out = option('--run-dir')
mkdirSync(out)
const prompt = readFileSync(option('--task'), 'utf8')
writeFileSync(join(out, 'final.txt'), prompt)
if (prompt.startsWith('refuse')) {
  process.stderr.write('unverified predecessor')
  process.exitCode = 1
}
`,
    { mode: 0o755 },
  )
  let binaryPath = script
  if (process.platform === 'win32') {
    binaryPath = join(dir, 'fake.cmd')
    await writeFile(
      binaryPath,
      `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`,
    )
  }
  const machine = 'mac:test'
  const executor = createAgentDelegationExecutor({
    target: {
      kind: 'colleague',
      name: 'astra',
      backend: 'codex',
      model: 'astra-model',
      codexHome: dir,
      account: 'personal',
    },
    runsDir,
    binaryPath,
    machineId: machine,
  })
  const threadId = 'board-thread'
  const req = { threadId, signal: new AbortController().signal }
  const first: GladeAssignmentV1 = {
    assignmentId: 'a1',
    project: { name: 'org/repo', workspace: dir },
    target: { profile: 'astra', constraints: {} },
    guidance: { artifactDigest: 'test', revision: 'v1' },
    brief: { promptHash: 'hash1', summary: 'original' },
    reviewPolicy: 'independent_review',
  }
  const start = await executor.executeTurn({
    ...req,
    attemptId: 't1',
    assignment: first,
  })
  const ref = 'glade-run-v1:a1/t1'
  assert.equal(start.kind, 'terminal')
  if (start.kind === 'terminal') {
    assert.equal(start.conversationRef, ref)
  }
  const record = {
    messageId: 'msg',
    by: { actor: 'astra', principal: 'agent' },
    noSync: false,
  }
  const delivery = {
    assignmentId: 'a1',
    attemptId: 't1',
    transportState: 'answered' as const,
    observedAt: '',
    attested: executor.attested,
    conversationRef: ref,
  }
  const thread: CollaborationThreadView = {
    threadId,
    taskState: undefined,
    assignments: [{ ...record, data: first }],
    verdicts: [
      {
        ...record,
        data: {
          assignmentId: 'a1',
          attemptId: 't1',
          contributionId: 'c1',
          outcome: 'completed_turn',
          hasWrittenReply: true,
          summary: 'original',
        },
      },
    ],
    deliveries: [{ ...record, data: delivery }],
    receipts: [],
    reviews: [],
    cancellations: [],
    steers: [],
    diagnostics: [],
  }
  const predecessor = { threadId, contributionId: 'c1', conversationRef: ref }
  const next: GladeAssignmentV1 = {
    ...first,
    assignmentId: 'a2',
    target: { profile: 'astra', constraints: { machine } },
    brief: { promptHash: 'hash2', summary: 'follow up' },
    predecessor,
  }
  const followUp = (assignment = next, history = thread, attemptId = 't2') =>
    executor.executeTurn({ ...req, assignment, thread: history, attemptId })
  const result = await followUp()
  assert.equal(result.kind, 'terminal')
  if (result.kind === 'terminal') {
    assert.equal(result.outcome, 'completed_turn')
    assert.equal(result.summary, 'follow up')
    assert.equal(result.conversationRef, 'glade-run-v1:a2/t2')
  }
  const calls = async () =>
    (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[])
  const prior = join(runsDir, 'a1', 't1', 'runner')
  assert.deepEqual((await calls())[1], [
    'codex',
    'run',
    '--resume-from',
    prior,
    '--model',
    'astra-model',
    '--codex-home',
    dir,
    '--cwd',
    dir,
    '--task',
    join(runsDir, 'a2', 't2', 'task.txt'),
    '--run-dir',
    join(runsDir, 'a2', 't2', 'runner'),
  ])
  assert.equal((await followUp()).outcome, 'failed')
  for (const conversationRef of [
    undefined,
    '',
    prior,
    'glade-run-v1:../t1',
    ref + '/extra',
    'glade-run-v1:a1/t2',
  ]) {
    assert.equal(
      (
        await followUp(
          { ...next, predecessor: { ...predecessor, conversationRef } },
          thread,
          'unused',
        )
      ).outcome,
      'failed',
    )
  }
  for (const change of [
    { predecessor: { ...predecessor, threadId: 'foreign' } },
    { predecessor: { ...predecessor, contributionId: 'c2' } },
    { project: { ...next.project, name: 'other' } },
    { target: { profile: 'astra', constraints: {} } },
    { target: { profile: 'astra', constraints: { machine: 'foreign' } } },
  ])
    assert.equal(
      (await followUp({ ...next, ...change }, thread, 'unused')).outcome,
      'failed',
    )
  for (const change of [
    { machine: 'foreign' },
    { model: 'other' },
    { accountPrincipal: 'work' },
  ]) {
    const history = {
      ...thread,
      deliveries: [
        {
          ...record,
          data: { ...delivery, attested: { ...delivery.attested, ...change } },
        },
      ],
    }
    assert.equal((await followUp(next, history, 'unused')).outcome, 'failed')
  }
  assert.equal(
    (await followUp(next, { ...thread, deliveries: [] }, 'unused')).outcome,
    'failed',
  )
  assert.equal((await calls()).length, 2)
  const failed = await followUp(
    { ...next, brief: { promptHash: 'hash3', summary: 'refuse' } },
    thread,
    't3',
  )
  assert.equal(failed.outcome, 'failed')
  if (failed.kind === 'terminal') {
    assert.equal(failed.hasWrittenReply, false)
    assert.equal(failed.conversationRef, undefined)
  }
  assert.match(failed.summary, /unverified predecessor/)
  const reviewedVerdict = {
    ...thread.verdicts[0]!,
    data: { ...thread.verdicts[0]!.data, outcome: 'failed' as const },
  }
  const failedHistory = { ...thread, verdicts: [reviewedVerdict] }
  assert.equal(
    (await followUp(next, failedHistory, 'failed-1')).outcome,
    'failed',
  )
  const reviewedHistory = {
    ...failedHistory,
    reviews: [
      {
        ...record,
        data: {
          assignmentId: 'a1',
          contributionId: 'c1',
          verdictMessageId: reviewedVerdict.messageId,
          decision: 'needs_followup' as const,
          notes: 'inspect the written answer',
        },
      },
    ],
  }
  for (const change of [
    { verdictMessageId: 'other-verdict' },
    { assignmentId: 'other-assignment' },
    { contributionId: 'other-contribution' },
    { decision: 'accepted' as const },
  ]) {
    const review = reviewedHistory.reviews[0]!
    const history = {
      ...failedHistory,
      reviews: [{ ...review, data: { ...review.data, ...change } }],
    }
    assert.equal((await followUp(next, history, 'reviewed')).outcome, 'failed')
  }
  assert.equal(
    (await followUp(next, reviewedHistory, 'reviewed')).outcome,
    'completed_turn',
  )
  assert.ok((await calls()).at(-1)?.includes('--reviewed-tool-failure'))
  if (process.platform !== 'win32') {
    const moved = join(dir, 'elsewhere')
    await rename(prior, moved)
    await symlink(moved, prior)
    assert.equal((await followUp(next, thread, 'unused')).outcome, 'failed')
    assert.equal((await calls()).length, 4)
  }
})
