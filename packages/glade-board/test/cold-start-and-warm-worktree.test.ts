import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { describe, it } from 'node:test'
import { promisify } from 'node:util'
import { parseSchema } from '@gladeai/glade-board-protocol/board'
import {
  gladeAssignmentV1Schema,
  MAX_COLD_CONTEXT_DIGEST,
  readCollaborationThread,
  type GladeAssignmentV1,
} from '@gladeai/glade-board-protocol/collaboration'
import { createBoardCoordinator } from '../src/coordinator.ts'
import { createAgentDelegationExecutor } from '../src/executor.ts'
import {
  formatAssignmentPrompt,
  verifyColdStartPredecessor,
  verifyNativeWarmPredecessor,
} from '../src/predecessor.ts'
import type { ColleagueTarget } from '../src/targets.ts'
import { runWorkerTask } from '../src/worker.ts'
import { httpBoard } from './http-board.ts'

const execFile = promisify(execFileCb)

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFile('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
  return stdout.trim()
}

async function createSampleRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  await git(dir, 'init', '-b', 'main')
  await writeFile(join(dir, 'README.md'), '# Sample\n', 'utf8')
  await writeFile(join(dir, 'hello.txt'), 'line 1\n', 'utf8')
  await git(dir, 'add', '-A')
  await git(dir, 'commit', '-m', 'initial commit')
  return git(dir, 'rev-parse', 'HEAD')
}

async function makeFakeClaudeBinary(dir: string): Promise<string> {
  const scriptPath = join(dir, 'fake-glade-worker.mjs')
  const body = [
    `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'`,
    `import { join } from 'node:path'`,
    `const args = process.argv.slice(2)`,
    `const val = (flag) => { const i = args.indexOf(flag); return i === -1 ? undefined : args[i + 1] }`,
    `const taskPath = val('--task')`,
    `const runDir = val('--run-dir')`,
    `const resumeFrom = val('--resume-from')`,
    `const cwd = val('--cwd') || process.cwd()`,
    `mkdirSync(runDir, { recursive: true })`,
    `const prompt = taskPath ? readFileSync(taskPath, 'utf8') : ''`,
    `writeFileSync(join(runDir, 'invoked.json'), JSON.stringify({ cwd, resumeFrom: resumeFrom ?? null, prompt }), 'utf8')`,
    `if (prompt.includes('EDIT_ROUND_1')) {`,
    `  writeFileSync(join(cwd, 'hello.txt'), 'line 1\\nround 1 edit\\n', 'utf8')`,
    `} else if (prompt.includes('EDIT_ROUND_2')) {`,
    `  const prev = readFileSync(join(cwd, 'hello.txt'), 'utf8')`,
    `  writeFileSync(join(cwd, 'hello.txt'), prev + 'round 2 edit\\n', 'utf8')`,
    `}`,
    `writeFileSync(join(runDir, 'final.txt'), 'Done in ' + cwd + (resumeFrom ? ' (warm)' : ' (cold)'), 'utf8')`,
    `process.stdout.write('ok\\n')`,
  ].join('\n')
  if (process.platform === 'win32') {
    await writeFile(scriptPath, body + '\n', 'utf8')
    const cmdPath = join(dir, 'fake-glade-worker.cmd')
    await writeFile(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf8',
    )
    return cmdPath
  }
  await writeFile(scriptPath, `#!${process.execPath}\n${body}\n`, 'utf8')
  await chmod(scriptPath, 0o755)
  return scriptPath
}

describe('RFC 0009 Slice 2: explicit cold-start disposition & warm worktree reuse', () => {
  it('validates predecessor.mode and rejects contradictory cold_start + conversationRef or oversized digest', async () => {
    const base: GladeAssignmentV1 = {
      assignmentId: 'assign-cold-1',
      project: { name: 'acme/demo', workspaceMode: 'worktree' },
      target: { profile: 'personal-claude', constraints: {} },
      guidance: { artifactDigest: 'none', revision: 'none' },
      brief: { promptHash: 'sha256:abc', summary: 'Follow up' },
      predecessor: {
        threadId: 'thread-1',
        contributionId: 'contrib-1',
        mode: 'cold_start',
        coldContextDigest: 'Prior round updated hello.txt.',
      },
      reviewPolicy: 'independent_review',
    }
    const valid = await parseSchema(gladeAssignmentV1Schema, base)
    assert.equal(valid.predecessor?.mode, 'cold_start')

    // Contradictory cold_start + conversationRef MUST fail schema validation.
    await assert.rejects(
      () =>
        parseSchema(gladeAssignmentV1Schema, {
          ...base,
          predecessor: {
            ...base.predecessor!,
            conversationRef: 'glade-run-v1:a1/att1',
          },
        }),
      /Contradictory predecessor/,
    )

    // Oversized coldContextDigest (> 2,000 chars) MUST fail schema validation.
    await assert.rejects(
      () =>
        parseSchema(gladeAssignmentV1Schema, {
          ...base,
          predecessor: {
            ...base.predecessor!,
            coldContextDigest: 'x'.repeat(MAX_COLD_CONTEXT_DIGEST + 1),
          },
        }),
      new RegExp(`<= ${String(MAX_COLD_CONTEXT_DIGEST)}`),
    )
  })

  it('closes silent cold-start fallback for claude/google warm continuations and verifies cold-start lineage', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'glade-pred-parity-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const runsDir = join(root, 'runs')
    await mkdir(runsDir, { recursive: true })

    const worker = {
      host: 'claude',
      machine: 'mac:dev-a',
      accountPrincipal: 'test-user',
      model: 'claude-test',
      modelAttestation: 'per_turn' as const,
      capabilities: {
        streaming: false,
        steering: false,
        liveSkillServing: false,
      },
    }

    const baseAssignment: GladeAssignmentV1 = {
      assignmentId: 'assign-r2',
      project: { name: 'acme/demo', workspaceMode: 'worktree' },
      target: { profile: 'personal-claude', constraints: {} },
      guidance: { artifactDigest: 'none', revision: 'none' },
      brief: { promptHash: 'sha256:r2', summary: 'Follow up' },
      predecessor: {
        threadId: 'thread-1',
        contributionId: 'contrib-1',
        // Missing conversationRef without mode: 'cold_start'!
      },
      reviewPolicy: 'independent_review',
    }

    for (const backend of ['claude', 'google'] as const) {
      const check = await verifyNativeWarmPredecessor(
        {
          threadId: 'thread-2',
          attemptId: 'att-2',
          assignment: baseAssignment,
          signal: new AbortController().signal,
        },
        runsDir,
        worker,
        backend,
      )
      assert.equal(check.ok, false)
      assert.equal(check.code, 'missing_or_malformed_predecessor_ref')
    }

    // Explicit cold-start prompt formatting includes marker + digest.
    const prompt = formatAssignmentPrompt(
      {
        ...baseAssignment,
        predecessor: {
          threadId: 'thread-1',
          contributionId: 'contrib-1',
          mode: 'cold_start',
          coldContextDigest: 'Prior verdict: updated hello.txt',
        },
      },
      '',
    )
    assert.match(prompt, /Cold continuation of prior round/)
    assert.match(prompt, /Prior verdict: updated hello\.txt/)
    assert.match(prompt, /Follow up/)
    assert.doesNotMatch(prompt, /\[Browser access:/)

    // When glade-desktop MCP is attached, append explicit browser-tool guidance.
    const desktopPrompt = formatAssignmentPrompt(baseAssignment, '', {
      desktopMcpServerName: 'glade-desktop',
    })
    assert.match(desktopPrompt, /\[Browser access:.*`glade-desktop`/)
    assert.match(desktopPrompt, /desktop_request\(kind: "expand"/)
    assert.match(desktopPrompt, /Do not launch Chrome/)

    // verifyColdStartPredecessor rejects contradictory conversationRef fail-closed.
    const badCold = await verifyColdStartPredecessor({
      threadId: 'thread-2',
      attemptId: 'att-2',
      assignment: {
        ...baseAssignment,
        predecessor: {
          threadId: 'thread-1',
          contributionId: 'contrib-1',
          mode: 'cold_start',
          conversationRef: 'glade-run-v1:a1/att1',
        },
      },
      signal: new AbortController().signal,
    })
    assert.equal(badCold.ok, false)
    assert.equal(badCold.code, 'contradictory_cold_start_ref')
  })

  it('runs warm Round 2 in the exact retained worktree, detects drift/reaped worktrees fail-closed, and runs explicit --cold / cross-machine Round 3 cleanly', async (t) => {
    const srv = await httpBoard(t)
    const root = await mkdtemp(join(tmpdir(), 'glade-slice2-e2e-'))
    t.after(() => rm(root, { recursive: true, force: true }))

    const repoA = join(root, 'repo-machine-a')
    const repoB = join(root, 'repo-machine-b')
    const gladeA = join(root, 'glade-a')
    const gladeB = join(root, 'glade-b')
    const runsA = join(gladeA, 'runs')
    const runsB = join(gladeB, 'runs')
    const configPath = join(root, 'targets.toml')
    const fakeBin = await makeFakeClaudeBinary(root)

    const originOid = await createSampleRepo(repoA)
    await execFile('git', ['-c', 'core.autocrlf=false', 'clone', repoA, repoB])

    await writeFile(
      configPath,
      [
        '[targets.personal-claude]',
        'backend = "claude"',
        'domain = "personal"',
        'model = "claude-test"',
        '',
        '[projects."acme/demo"]',
        'allowed_domains = ["personal"]',
        'prefer_domain = "personal"',
        `workspace = ${JSON.stringify(repoA)}`,
        '',
      ].join('\n'),
      'utf8',
    )

    const target: ColleagueTarget = {
      name: 'personal-claude',
      kind: 'colleague',
      backend: 'claude',
      domain: 'personal',
      model: 'claude-test',
    }

    const executorA = createAgentDelegationExecutor({
      target,
      binaryPath: fakeBin,
      runsDir: runsA,
      gladeRootDir: gladeA,
      configPath,
      machineId: 'mac:dev-a',
      accountPrincipal: 'test-user',
      defaultWorkspace: repoA,
    })

    const coordinator = createBoardCoordinator({ configPath })

    // 1. Round 1 in workspaceMode: "worktree" on mac:dev-a.
    const delegated = await coordinator.delegate({
      project: 'acme/demo',
      colleague: 'personal-claude',
      summary: 'EDIT_ROUND_1 please update hello.txt',
      workspaceMode: 'worktree',
      revision: originOid,
    })
    assert.ok(!('status' in delegated))

    const r1Outcome = await runWorkerTask({
      board: srv.handle,
      taskId: delegated.threadId,
      executor: executorA,
    })
    assert.equal(r1Outcome.status, 'verdict_posted')
    assert.ok(r1Outcome.verdictMessageId)

    const t1View = readCollaborationThread(
      await srv.handle.readThread(delegated.threadId),
    )
    const r1Delivery = t1View.deliveries.find(
      (d) => d.data.transportState === 'answered',
    )
    assert.ok(r1Delivery?.data.conversationRef)
    const r1RunDir = join(
      runsA,
      r1Delivery.data.assignmentId,
      r1Delivery.data.attemptId,
      'runner',
    )
    const r1Invoked = JSON.parse(
      await readFile(join(r1RunDir, 'invoked.json'), 'utf8'),
    ) as { readonly cwd: string; readonly resumeFrom: string | null }
    assert.equal(r1Invoked.resumeFrom, null)
    const r1WorktreeDir = r1Invoked.cwd
    assert.equal(
      await readFile(join(r1WorktreeDir, 'hello.txt'), 'utf8'),
      'line 1\nround 1 edit\n',
    )

    // 2. Warm Round 2 (same machine, default warm_resume) reuses EXACT same worktreeDir!
    const r2Review = await coordinator.review({
      threadId: delegated.threadId,
      verdictMessageId: r1Outcome.verdictMessageId,
      decision: 'needs_followup',
      notes: 'Add round 2 edit',
      followUpSummary: 'EDIT_ROUND_2 add a second line',
    })
    assert.equal(r2Review.status, 'continued')

    const r2Outcome = await runWorkerTask({
      board: srv.handle,
      taskId: r2Review.nextThreadId,
      executor: executorA,
    })
    assert.equal(r2Outcome.status, 'verdict_posted')
    assert.ok(r2Outcome.verdictMessageId)

    const t2View = readCollaborationThread(
      await srv.handle.readThread(r2Review.nextThreadId),
    )
    const r2Delivery = t2View.deliveries.findLast(
      (d) => d.data.transportState === 'answered',
    )
    assert.ok(r2Delivery)
    const r2Invoked = JSON.parse(
      await readFile(
        join(
          runsA,
          r2Delivery.data.assignmentId,
          r2Delivery.data.attemptId,
          'runner',
          'invoked.json',
        ),
        'utf8',
      ),
    ) as { readonly cwd: string; readonly resumeFrom: string | null }
    assert.equal(
      await realpath(r2Invoked.cwd),
      await realpath(r1WorktreeDir),
      'Warm Round 2 must reuse Round 1 exact worktreeDir',
    )
    assert.equal(
      r2Invoked.resumeFrom ? basename(r2Invoked.resumeFrom) : null,
      'runner',
      'Warm Round 2 must pass --resume-from to runner',
    )
    assert.equal(
      await readFile(join(r1WorktreeDir, 'hello.txt'), 'utf8'),
      'line 1\nround 1 edit\nround 2 edit\n',
    )

    // 3. Explicit cold-start Round 3 routed to a DIFFERENT machine (win:peer-b)
    //    with a completely empty git-cache hydrates r1 -> r2 cleanly and injects digest!
    const r3Review = await coordinator.review({
      threadId: r2Review.nextThreadId,
      verdictMessageId: r2Outcome.verdictMessageId,
      decision: 'needs_followup',
      notes: 'Verify on Windows peer',
      followUpSummary: 'Inspect final hello.txt on peer B',
      cold: true,
      machine: 'win:peer-b',
    })
    assert.equal(r3Review.status, 'continued')

    const t3Before = readCollaborationThread(
      await srv.handle.readThread(r3Review.nextThreadId),
    )
    const r3Assign = t3Before.assignments.at(-1)?.data
    assert.ok(r3Assign)
    assert.equal(r3Assign.predecessor?.mode, 'cold_start')
    assert.equal(r3Assign.predecessor?.conversationRef, undefined)
    assert.equal(r3Assign.target.constraints.machine, 'win:peer-b')
    assert.ok(
      r3Assign.predecessor?.coldContextDigest?.includes('Prior verdict'),
    )

    const executorB = createAgentDelegationExecutor({
      target,
      binaryPath: fakeBin,
      runsDir: runsB,
      gladeRootDir: gladeB,
      machineId: 'win:peer-b',
      accountPrincipal: 'peer-b-user',
      defaultWorkspace: repoB,
    })

    const r3Outcome = await runWorkerTask({
      board: srv.handle,
      taskId: r3Review.nextThreadId,
      executor: executorB,
    })
    assert.equal(r3Outcome.status, 'verdict_posted')

    const t3After = readCollaborationThread(
      await srv.handle.readThread(r3Review.nextThreadId),
    )
    const r3Delivery = t3After.deliveries.findLast(
      (d) => d.data.transportState === 'answered',
    )
    assert.ok(r3Delivery)
    const r3Invoked = JSON.parse(
      await readFile(
        join(
          runsB,
          r3Delivery.data.assignmentId,
          r3Delivery.data.attemptId,
          'runner',
          'invoked.json',
        ),
        'utf8',
      ),
    ) as {
      readonly cwd: string
      readonly resumeFrom: string | null
      readonly prompt: string
    }
    assert.equal(
      r3Invoked.resumeFrom,
      null,
      'Cold Round 3 must NOT pass --resume-from',
    )
    assert.notEqual(r3Invoked.cwd, r1WorktreeDir)
    assert.match(r3Invoked.prompt, /Cold continuation of prior round/)
    assert.equal(
      await readFile(join(r3Invoked.cwd, 'hello.txt'), 'utf8'),
      'line 1\nround 1 edit\nround 2 edit\n',
      'Cold Round 3 on empty git-cache must hydrate r1 -> r2 chain cleanly',
    )

    // 4. Warm follow-up after local worktree was reaped MUST fail closed with
    //    `predecessor_resource_reaped` (never silently downgrading to cold start).
    await rm(r1WorktreeDir, { recursive: true, force: true })
    const reapedRes = await executorA.executeTurn({
      thread: t2View,
      threadId: r2Review.nextThreadId,
      attemptId: 'att-reaped-check',
      assignment: {
        ...t2View.assignments.at(-1)!.data,
        assignmentId: 'assign-reaped-check',
        predecessor: {
          threadId: r2Review.nextThreadId,
          contributionId: t2View.verdicts.at(-1)!.data.contributionId,
          conversationRef: r2Delivery.data.conversationRef,
        },
      },
      readThread: async (id) =>
        readCollaborationThread(await srv.handle.readThread(id)),
      signal: new AbortController().signal,
    })
    assert.equal(reapedRes.kind, 'not_sent')
    assert.equal(reapedRes.error, 'predecessor_resource_reaped')
  })
})
