import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { board as createVercelBoard } from '@vercel/board'
import { createAgentDelegationExecutor } from '../src/executor.ts'
import { createVercelBoardHandle } from '../src/index.ts'
import { startLocalBoard, stopLocalBoard } from '../src/local.ts'
import { handleBoardMcpToolCall } from '../src/mcp.ts'
import { createFileClaimStore, runWorkerTask } from '../src/worker.ts'

describe('MCP caller + agent-delegation executor end-to-end on live vb serve', () => {
  it('delegates via MCP, runs a fake agent-delegation CLI via executor, inspects, and accepts via MCP', async () => {
    const tmpHome = await mkdtemp(join(tmpdir(), 'glade-board-mcp-'))
    const port = 4300 + Math.floor(Math.random() * 400)
    const prevBoardUrl = process.env.BOARD_URL
    delete process.env.BOARD_URL

    try {
      // Create a tiny executable mock of `agent-delegation claude run ...`
      const fakeScript = join(tmpHome, 'fake-agent-delegation.mjs')
      await writeFile(
        fakeScript,
        `#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const runDirIdx = args.indexOf('--run-dir');
const taskIdx = args.indexOf('--task');
const runDir = args[runDirIdx + 1];
const taskText = readFileSync(args[taskIdx + 1], 'utf8').trim();
mkdirSync(runDir, { recursive: true });
writeFileSync(join(runDir, 'final.txt'), 'Reviewed: ' + taskText + '\\n');
process.stdout.write('ok\\n');
`,
        { mode: 0o755 },
      )
      await chmod(fakeScript, 0o755)
      let fakeBin = fakeScript
      if (process.platform === 'win32') {
        fakeBin = join(tmpHome, 'fake-agent-delegation.cmd')
        await writeFile(
          fakeBin,
          `@echo off\r\n"${process.execPath}" "${fakeScript}" %*\r\n`,
        )
      }

      const configPath = join(tmpHome, 'targets.toml')
      await writeFile(
        configPath,
        `[targets.claude-reviewer]
backend = "claude"
model = "claude-opus-4-6"
account = "wycats"
projects = ["agent-plugins"]
`,
      )

      const state = await startLocalBoard({ rootDir: tmpHome, port })

      // 1. MCP list colleagues
      const listed = (await handleBoardMcpToolCall(
        'board_list_colleagues',
        {},
        { rootDir: tmpHome, configPath },
      )) as {
        boardStatus: { running: boolean }
        targets: { name: string }[]
      }
      assert.equal(listed.boardStatus.running, true)
      assert.equal(listed.targets.length, 1)
      assert.equal(listed.targets[0]?.name, 'claude-reviewer')

      // 2. MCP delegate
      const delegated = (await handleBoardMcpToolCall(
        'board_delegate',
        {
          project: 'agent-plugins',
          colleague: 'claude-reviewer',
          summary: 'Check MCP + worker wiring',
          host: 'claude',
          model: 'claude-opus-4-6',
        },
        { rootDir: tmpHome, configPath },
      )) as { threadId: string; assignmentId: string }
      assert.ok(delegated.threadId)

      // 2b. board_list_threads surfaces the active delegation on that project
      const listedThreads = (await handleBoardMcpToolCall(
        'board_list_threads',
        { project: 'agent-plugins', state: 'active' },
        { rootDir: tmpHome, configPath },
      )) as {
        count: number
        threads: {
          threadId: string
          project: string
          state: string
          reviewer?: string
          origin?: { kind: string }
        }[]
      }
      assert.equal(listedThreads.count, 1)
      assert.equal(listedThreads.threads[0]?.threadId, delegated.threadId)
      assert.equal(listedThreads.threads[0]?.state, 'ready')
      assert.equal(listedThreads.threads[0]?.reviewer, 'coordinator')
      assert.equal(listedThreads.threads[0]?.origin?.kind, 'agent')

      // 2c. A second delegation on the same project gets ambient activeOnProject notice
      const overlap = (await handleBoardMcpToolCall(
        'board_delegate',
        {
          project: 'agent-plugins',
          colleague: 'claude-reviewer',
          summary: 'Second concurrent check',
          host: 'claude',
          model: 'claude-opus-4-6',
        },
        { rootDir: tmpHome, configPath },
      )) as {
        threadId: string
        activeOnProject?: { threadId: string }[]
      }
      assert.ok(overlap.threadId)
      assert.equal(overlap.activeOnProject?.length, 1)
      assert.equal(overlap.activeOnProject?.[0]?.threadId, delegated.threadId)

      // 3. Worker claims and executes via createAgentDelegationExecutor
      process.env.BOARD_URL = state.url
      const handle = createVercelBoardHandle(createVercelBoard())
      const executor = createAgentDelegationExecutor({
        target: {
          kind: 'colleague',
          name: 'claude-reviewer',
          backend: 'claude',
          model: 'claude-opus-4-6',
          account: 'wycats',
          projects: ['agent-plugins'],
        },
        binaryPath: fakeBin,
        runsDir: join(tmpHome, 'runs'),
        configPath,
        defaultWorkspace: tmpHome,
      })

      const outcome = await runWorkerTask({
        board: handle,
        taskId: delegated.threadId,
        executor,
        claimStore: createFileClaimStore(join(tmpHome, 'claims')),
      })
      assert.equal(outcome.status, 'verdict_posted')
      assert.ok(outcome.verdictMessageId)

      // 4. MCP inspect
      const inspected = (await handleBoardMcpToolCall(
        'board_inspect',
        { threadId: delegated.threadId },
        { rootDir: tmpHome, configPath },
      )) as {
        taskState: { state: string; blockKind: string }
        verdicts: { data: { summary: string; hasWrittenReply: boolean } }[]
        diagnostics: unknown[]
      }
      assert.equal(inspected.taskState.state, 'blocked')
      assert.equal(inspected.taskState.blockKind, 'awaiting_review')
      assert.equal(inspected.verdicts[0]?.data.hasWrittenReply, true)
      assert.match(
        inspected.verdicts[0]?.data.summary ?? '',
        /Reviewed: Check MCP \+ worker wiring/,
      )
      assert.deepEqual(inspected.diagnostics, [])

      // 5. MCP review -> accepted
      const reviewed = (await handleBoardMcpToolCall(
        'board_review',
        {
          threadId: delegated.threadId,
          verdictMessageId: outcome.verdictMessageId,
          decision: 'accepted',
          notes: 'Verified end-to-end.',
        },
        { rootDir: tmpHome, configPath },
      )) as { status: string }
      assert.equal(reviewed.status, 'accepted')

      const after = (await handleBoardMcpToolCall(
        'board_inspect',
        { threadId: delegated.threadId },
        { rootDir: tmpHome, configPath },
      )) as { taskState: { state: string } }
      assert.equal(after.taskState.state, 'completed')
    } finally {
      await stopLocalBoard({ rootDir: tmpHome })
      if (prevBoardUrl === undefined) delete process.env.BOARD_URL
      else process.env.BOARD_URL = prevBoardUrl
      await rm(tmpHome, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      })
    }
  })
})
