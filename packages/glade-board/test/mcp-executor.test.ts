import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { board as createVercelBoard } from '@vercel/board'
import { createAgentDelegationExecutor } from '../src/executor.ts'
import { createVercelBoardHandle } from '../src/index.ts'
import {
  connectBoardAtUrl,
  startLocalBoard,
  stopLocalBoard,
} from '../src/local.ts'
import { handleBoardMcpToolCall, listBoardMcpTools } from '../src/mcp.ts'
import { publishWorkerPresence } from '../src/presence.ts'
import { createSessionRegistry } from '../src/sessions.ts'
import { createFileClaimStore, runWorkerTask } from '../src/worker.ts'

describe('MCP caller + agent-delegation executor end-to-end on live vb serve', () => {
  it('delegates via MCP, runs a fake agent-delegation CLI via executor, inspects, and accepts via MCP', async () => {
    const tmpHome = await mkdtemp(join(tmpdir(), 'glade-board-mcp-'))
    const port = 4300 + Math.floor(Math.random() * 400)
    const prevBoardUrl = process.env.BOARD_URL
    const harnessEnvKeys = [
      'AI_AGENT',
      'COPILOT_CLI',
      'GITHUB_COPILOT_CLI',
      'COPILOT_AGENT_SESSION_ID',
      'ANTIGRAVITY_AGENT',
      'ANTIGRAVITY_CONVERSATION_ID',
      'CLAUDECODE',
      'CLAUDE_CODE_ENTRYPOINT',
      'CODEX_THREAD_ID',
    ] as const
    const savedHarnessEnv = new Map<string, string | undefined>()
    for (const k of harnessEnvKeys) {
      savedHarnessEnv.set(k, process.env[k])
      delete process.env[k]
    }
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

      // 1b. MCP delegate refuses missing originLabel (RFC 0007 strict enforcement)
      const refusedMissingLabel = (await handleBoardMcpToolCall(
        'board_delegate',
        {
          project: 'agent-plugins',
          colleague: 'claude-reviewer',
          summary: 'Missing provenance label',
        },
        { rootDir: tmpHome, configPath },
      )) as { status?: string; code?: string }
      assert.equal(refusedMissingLabel.status, 'refused')
      assert.equal(refusedMissingLabel.code, 'missing_origin_label')

      // 2. MCP delegate with explicit provenance (GLADE_ORIGIN_HOST wins over model arg; raw origin spoof ignored; label normalized)
      const prevOriginHost = process.env.GLADE_ORIGIN_HOST
      process.env.GLADE_ORIGIN_HOST = 'antigravity'
      let delegated: { threadId: string; assignmentId: string }
      try {
        delegated = (await handleBoardMcpToolCall(
          'board_delegate',
          {
            project: 'agent-plugins',
            colleague: 'claude-reviewer',
            summary: 'Check MCP + worker wiring',
            originLabel: '  Testing   MCP +\nworker wiring  ',
            originHost: 'spoofed-host',
            originSessionId: 'conv-mcp-1',
            origin: { kind: 'human', host: 'spoofed' },
            host: 'claude',
            model: 'claude-opus-4-6',
          },
          { rootDir: tmpHome, configPath },
        )) as { threadId: string; assignmentId: string }
      } finally {
        if (prevOriginHost === undefined) delete process.env.GLADE_ORIGIN_HOST
        else process.env.GLADE_ORIGIN_HOST = prevOriginHost
      }
      assert.ok(delegated.threadId)

      // 2b. board_list_threads surfaces the active delegation on that project with verified provenance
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
          origin?: {
            kind: string
            host?: string
            sessionId?: string
            label?: string
          }
        }[]
      }
      assert.equal(listedThreads.count, 1)
      assert.equal(listedThreads.threads[0]?.threadId, delegated.threadId)
      assert.equal(listedThreads.threads[0]?.state, 'ready')
      assert.equal(listedThreads.threads[0]?.reviewer, 'coordinator')
      assert.equal(listedThreads.threads[0]?.origin?.kind, 'agent')
      assert.equal(listedThreads.threads[0]?.origin?.host, 'antigravity')
      assert.equal(listedThreads.threads[0]?.origin?.sessionId, 'conv-mcp-1')
      assert.equal(
        listedThreads.threads[0]?.origin?.label,
        'Testing MCP + worker wiring',
      )

      // 2c. A second delegation on the same project gets ambient activeOnProject notice
      const overlap = (await handleBoardMcpToolCall(
        'board_delegate',
        {
          project: 'agent-plugins',
          colleague: 'claude-reviewer',
          summary: 'Second concurrent check',
          originLabel: 'Second concurrent check',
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

      // 4a. MCP inspect refuses missing/invalid role
      const invalidRole = (await handleBoardMcpToolCall(
        'board_inspect',
        { threadId: delegated.threadId },
        { rootDir: tmpHome, configPath },
      )) as { status?: string; code?: string }
      assert.equal(invalidRole.status, 'refused')
      assert.equal(invalidRole.code, 'invalid_role')

      // 4b. MCP inspect with role: 'observer' does NOT settle or record a receipt
      const observed = (await handleBoardMcpToolCall(
        'board_inspect',
        { threadId: delegated.threadId, role: 'observer' },
        { rootDir: tmpHome, configPath },
      )) as {
        taskState: { state: string; blockKind: string }
        receipts: unknown[]
        settledOnRead?: boolean
      }
      assert.equal(observed.taskState.state, 'blocked')
      assert.equal(observed.taskState.blockKind, 'awaiting_review')
      assert.equal(observed.receipts.length, 0)
      assert.equal(observed.settledOnRead, undefined)

      // 4c. MCP inspect with role: 'owner' from a mismatched host returns settlementSkipped: 'host_mismatch'
      process.env.GLADE_ORIGIN_HOST = 'codex'
      try {
        const hostMismatch = (await handleBoardMcpToolCall(
          'board_inspect',
          { threadId: delegated.threadId, role: 'owner' },
          { rootDir: tmpHome, configPath },
        )) as {
          taskState: { state: string }
          receipts: unknown[]
          settlementSkipped?: string
        }
        assert.equal(hostMismatch.taskState.state, 'blocked')
        assert.equal(hostMismatch.receipts.length, 0)
        assert.equal(hostMismatch.settlementSkipped, 'host_mismatch')
      } finally {
        if (prevOriginHost === undefined) delete process.env.GLADE_ORIGIN_HOST
        else process.env.GLADE_ORIGIN_HOST = prevOriginHost
      }

      // 4d. MCP inspect from a mismatched sessionId returns settlementSkipped: 'session_mismatch'
      const mismatched = (await handleBoardMcpToolCall(
        'board_inspect',
        {
          threadId: delegated.threadId,
          role: 'owner',
          sessionId: 'other-session-id',
        },
        { rootDir: tmpHome, configPath },
      )) as {
        taskState: { state: string; blockKind: string }
        receipts: unknown[]
        settlementSkipped?: string
      }
      assert.equal(mismatched.taskState.state, 'blocked')
      assert.equal(mismatched.receipts.length, 0)
      assert.equal(mismatched.settlementSkipped, 'session_mismatch')

      // 4e. MCP inspect by owner records glade.receipt@1 and settles to completed
      const inspected = (await handleBoardMcpToolCall(
        'board_inspect',
        {
          threadId: delegated.threadId,
          role: 'owner',
          sessionId: 'conv-mcp-1',
        },
        { rootDir: tmpHome, configPath },
      )) as {
        taskState: { state: string; blockKind?: string }
        verdicts: { data: { summary: string; hasWrittenReply: boolean } }[]
        receipts: { data: { verdictMessageId: string } }[]
        settledOnRead?: boolean
        diagnostics: unknown[]
      }
      assert.equal(inspected.taskState.state, 'completed')
      assert.equal(inspected.settledOnRead, true)
      assert.equal(inspected.receipts.length, 1)
      assert.equal(
        inspected.receipts[0]?.data.verdictMessageId,
        outcome.verdictMessageId,
      )
      assert.equal(inspected.verdicts[0]?.data.hasWrittenReply, true)
      assert.match(
        inspected.verdicts[0]?.data.summary ?? '',
        /Reviewed: Check MCP \+ worker wiring/,
      )
      assert.deepEqual(inspected.diagnostics, [])

      // 5. Cross-host MCP review -> needs_followup on a read-settled completed thread creates a linked Round 2 task
      //    without forging Round 1's antigravity sessionId onto a codex host, and stamps glade.decision=needs_followup on Round 1.
      process.env.GLADE_ORIGIN_HOST = 'codex'
      let followUp: {
        status: string
        nextThreadId: string
        nextAssignmentId: string
      }
      try {
        followUp = (await handleBoardMcpToolCall(
          'board_review',
          {
            threadId: delegated.threadId,
            verdictMessageId: outcome.verdictMessageId,
            decision: 'needs_followup',
            notes: 'Dig deeper on edge cases.',
            followUpSummary: 'Check Round 2 linked follow-up behavior.',
          },
          { rootDir: tmpHome, configPath },
        )) as {
          status: string
          nextThreadId: string
          nextAssignmentId: string
        }
      } finally {
        if (prevOriginHost === undefined) delete process.env.GLADE_ORIGIN_HOST
        else process.env.GLADE_ORIGIN_HOST = prevOriginHost
      }
      assert.equal(followUp.status, 'continued')
      assert.ok(followUp.nextThreadId)
      assert.notEqual(followUp.nextThreadId, delegated.threadId)

      // 5b. Retrying with a different followUpSummary refuses the fork
      await assert.rejects(
        () =>
          handleBoardMcpToolCall(
            'board_review',
            {
              threadId: delegated.threadId,
              verdictMessageId: outcome.verdictMessageId,
              decision: 'needs_followup',
              notes: 'Fork attempt',
              followUpSummary: 'A totally different Round 2 prompt.',
            },
            { rootDir: tmpHome, configPath },
          ),
        /refusing forked assignment/i,
      )

      // 5c. Linked Round 2 inherits label, drops mismatched cross-host sessionId, exposes predecessorThreadId,
      //     and Round 1 retains latestDecision: 'needs_followup' despite the cross-link reply.
      const openAfterFollowUp = (await handleBoardMcpToolCall(
        'board_list_threads',
        { project: 'agent-plugins', state: 'open' },
        { rootDir: tmpHome, configPath },
      )) as {
        threads: {
          threadId: string
          predecessorThreadId?: string
          origin?: { host?: string; label?: string; sessionId?: string }
        }[]
      }
      const round2Row = openAfterFollowUp.threads.find(
        (t) => t.threadId === followUp.nextThreadId,
      )
      assert.equal(round2Row?.predecessorThreadId, delegated.threadId)
      assert.equal(round2Row?.origin?.host, 'codex')
      assert.equal(round2Row?.origin?.label, 'Testing MCP + worker wiring')
      assert.equal(round2Row?.origin?.sessionId, undefined)

      // 6. Second thread: settle on read, then post-read explicit rejection stamps glade.decision=rejected
      const outcome2 = await runWorkerTask({
        board: handle,
        taskId: overlap.threadId,
        executor,
        claimStore: createFileClaimStore(join(tmpHome, 'claims')),
      })
      assert.equal(outcome2.status, 'verdict_posted')
      const inspected2 = (await handleBoardMcpToolCall(
        'board_inspect',
        { threadId: overlap.threadId, role: 'owner' },
        { rootDir: tmpHome, configPath },
      )) as { taskState: { state: string }; settledOnRead?: boolean }
      assert.equal(inspected2.taskState.state, 'completed')
      assert.equal(inspected2.settledOnRead, true)

      const rejected = (await handleBoardMcpToolCall(
        'board_review',
        {
          threadId: overlap.threadId,
          verdictMessageId: outcome2.verdictMessageId,
          decision: 'rejected',
          notes: 'Audit-only post-read rejection.',
        },
        { rootDir: tmpHome, configPath },
      )) as { status: string }
      assert.equal(rejected.status, 'rejected')

      const completedThreads = (await handleBoardMcpToolCall(
        'board_list_threads',
        { project: 'agent-plugins', state: 'completed' },
        { rootDir: tmpHome, configPath },
      )) as {
        threads: { threadId: string; latestDecision?: string }[]
      }
      const r1CompletedRow = completedThreads.threads.find(
        (t) => t.threadId === delegated.threadId,
      )
      assert.equal(r1CompletedRow?.latestDecision, 'needs_followup')
      const rejectedRow = completedThreads.threads.find(
        (t) => t.threadId === overlap.threadId,
      )
      assert.equal(rejectedRow?.latestDecision, 'rejected')
    } finally {
      await stopLocalBoard({ rootDir: tmpHome })
      if (prevBoardUrl === undefined) delete process.env.BOARD_URL
      else process.env.BOARD_URL = prevBoardUrl
      for (const [k, v] of savedHarnessEnv.entries()) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      await rm(tmpHome, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      })
    }
  })

  it('refuses invalid or unknown colleagues fail-closed while allowing live remote targets', async () => {
    const tmpHome = await mkdtemp(
      join(tmpdir(), 'glade-board-unknown-colleague-'),
    )
    const port = 4700 + Math.floor(Math.random() * 400)
    const prevBoardUrl = process.env.BOARD_URL
    delete process.env.BOARD_URL

    try {
      const configPath = join(tmpHome, 'targets.toml')
      await writeFile(
        configPath,
        `[targets.local-claude]
backend = "claude"
domain = "personal"
model = "claude-test"
`,
      )

      const state = await startLocalBoard({ rootDir: tmpHome, port })
      const raw = connectBoardAtUrl(state.url).raw

      // 1. Repo slug or whitespace passed as colleague is refused unconditionally,
      //    even before any live worker presence is published.
      const refusedSlug = (await handleBoardMcpToolCall(
        'board_delegate',
        {
          project: 'example-org/sample',
          colleague: 'example-org/sample',
          summary: 'Accidental repo slug as colleague',
          originLabel: 'Testing invalid colleague slug guard',
        },
        { rootDir: tmpHome, configPath },
      )) as { status?: string; code?: string }
      assert.equal(refusedSlug.status, 'refused')
      assert.equal(refusedSlug.code, 'unknown_colleague')

      // Publish live worker presence advertising local-claude + a remote-only target.
      await publishWorkerPresence(raw, {
        schemaVersion: 1,
        machineId: 'win:REMOTE-BOX',
        platform: 'win32',
        updatedAt: new Date().toISOString(),
        targets: [
          {
            name: 'remote-astra',
            backend: 'codex',
            ready: true,
            status: 'ready',
            model: 'gpt-test',
          },
        ],
      })

      // 2. Typo / unconfigured target not present in local targets.toml OR live presence is refused.
      const refusedTypo = (await handleBoardMcpToolCall(
        'board_delegate',
        {
          project: 'example-org/sample',
          colleague: 'nonexistent-colleague',
          summary: 'Typo target should be refused',
          originLabel: 'Testing unknown colleague presence guard',
        },
        { rootDir: tmpHome, configPath },
      )) as { status?: string; code?: string; remediation?: string }
      assert.equal(refusedTypo.status, 'refused')
      assert.equal(refusedTypo.code, 'unknown_colleague')
      assert.match(refusedTypo.remediation ?? '', /local-claude/)
      assert.match(refusedTypo.remediation ?? '', /remote-astra/)

      // 3. Explicit remote-only target advertised by a live worker still succeeds.
      const delegatedRemote = (await handleBoardMcpToolCall(
        'board_delegate',
        {
          project: 'example-org/sample',
          colleague: 'remote-astra',
          summary: 'Delegate to remote-only worker target',
          originLabel: 'Testing live remote-only target',
        },
        { rootDir: tmpHome, configPath },
      )) as { threadId?: string; colleague?: string }
      assert.ok(delegatedRemote.threadId)
      assert.equal(delegatedRemote.colleague, 'remote-astra')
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

  it('exposes read-only session_list and session_read to interactive leads and fences delegated workers fail-closed', async () => {
    const nowIso = new Date().toISOString()
    const registry = createSessionRegistry({
      machineId: 'mac:Local',
      localProviders: [
        {
          host: 'vscode-copilot',
          hostLabel: 'VS Code Copilot',
          capabilities: {
            transcript: true,
            stream: false,
            reply: false,
            approvals: false,
          },
          async listSessions() {
            return [
              {
                host: 'vscode-copilot',
                nativeId: 'vsc-1',
                hostLabel: 'VS Code Copilot',
                title: 'Mode 1 sprint',
                project: 'gladeai/glade-board',
                status: 'running',
                updatedAt: nowIso,
                capabilities: {
                  transcript: true,
                  stream: false,
                  reply: false,
                  approvals: false,
                },
              },
            ]
          },
          async readTranscript(nativeId) {
            if (nativeId !== 'vsc-1') return { status: 'not_found' }
            return {
              status: 'ok',
              page: {
                host: 'vscode-copilot',
                nativeId: 'vsc-1',
                turns: [
                  {
                    id: 't1',
                    role: 'user',
                    author: 'You',
                    at: nowIso,
                    text: 'Ship Phase A',
                  },
                ],
                hasMore: false,
                updatedAt: nowIso,
              },
            }
          },
        },
        {
          host: 'antigravity',
          hostLabel: 'Antigravity',
          capabilities: {
            transcript: true,
            stream: false,
            reply: false,
            approvals: false,
          },
          async listSessions() {
            return [
              {
                host: 'antigravity',
                nativeId: 'agy-1',
                hostLabel: 'Antigravity',
                title: 'Other project',
                project: 'gladeai/workbench',
                status: 'idle',
                updatedAt: nowIso,
                capabilities: {
                  transcript: true,
                  stream: false,
                  reply: false,
                  approvals: false,
                },
              },
            ]
          },
          async readTranscript() {
            return { status: 'not_found' }
          },
        },
      ],
    })

    // Interactive lead sees session_list & session_read
    const interactive = { env: {}, cwd: '/tmp/interactive-project' }
    const interactiveToolNames = listBoardMcpTools(interactive).map(
      (t) => t.name,
    )
    assert.ok(interactiveToolNames.includes('session_list'))
    assert.ok(interactiveToolNames.includes('session_read'))

    // Delegated worker hides session tools from tools/list and refuses calls fail-closed
    const workerEnv = { GLADE_DELEGATED_WORKER: '1' }
    const workerToolNames = listBoardMcpTools({ env: workerEnv }).map(
      (t) => t.name,
    )
    assert.equal(workerToolNames.includes('session_list'), false)
    assert.equal(workerToolNames.includes('session_read'), false)

    const refusedList = (await handleBoardMcpToolCall(
      'session_list',
      {},
      { sessionRegistry: registry, machineId: 'mac:Local', env: workerEnv },
    )) as { status?: string; code?: string }
    assert.equal(refusedList.status, 'refused')
    assert.equal(refusedList.code, 'delegated_worker_fenced')

    const refusedRead = (await handleBoardMcpToolCall(
      'session_read',
      { host: 'vscode-copilot', nativeId: 'vsc-1' },
      { sessionRegistry: registry, machineId: 'mac:Local', env: workerEnv },
    )) as { status?: string; code?: string }
    assert.equal(refusedRead.status, 'refused')
    assert.equal(refusedRead.code, 'delegated_worker_fenced')

    // Interactive lead filters by host/project and reads bounded transcript
    const listed = (await handleBoardMcpToolCall(
      'session_list',
      { host: 'vscode-copilot', project: 'glade-board', status: 'running' },
      { sessionRegistry: registry, machineId: 'mac:Local', ...interactive },
    )) as {
      localMachineId: string
      count: number
      sessions: { ref: { host: string; nativeId: string } }[]
    }
    assert.equal(listed.localMachineId, 'mac:Local')
    assert.equal(listed.count, 1)
    assert.equal(listed.sessions[0]?.ref.host, 'vscode-copilot')
    assert.equal(listed.sessions[0]?.ref.nativeId, 'vsc-1')

    const page = (await handleBoardMcpToolCall(
      'session_read',
      { host: 'vscode-copilot', nativeId: 'vsc-1', limit: 10 },
      { sessionRegistry: registry, machineId: 'mac:Local', ...interactive },
    )) as {
      status: string
      mode?: string
      untrusted?: boolean
      source?: { machineId: string; host: string; nativeId: string }
      tail?: { text: string }[]
    }
    assert.equal(page.status, 'ok')
    assert.equal(page.mode, 'orient')
    assert.equal(page.untrusted, true)
    assert.equal(page.source?.host, 'vscode-copilot')
    assert.equal(page.source?.nativeId, 'vsc-1')
    assert.equal(page.tail?.[0]?.text, 'Ship Phase A')
  })
})
