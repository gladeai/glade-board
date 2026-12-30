import assert from 'node:assert/strict'
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import {
  board as createVercelBoard,
  type Board as VercelBoard,
} from '@vercel/board'
import { local as localBoardBackend } from '@vercel/board/backend-local'
import { formatBoardBlock } from '@gladeai/glade-board-protocol/board'
import { ensureCollaborationSchemas } from '../src/index.ts'
import {
  createBoardSessionBridge,
  createSessionRegistry,
  handlePendingSessionRpcRequests,
  paginateLocalTranscriptTurns,
  publishMachineSessionPresence,
  publishSessionPresenceTombstone,
  redactSessionSummaryForWire,
  scrubSecretsFromText,
  scrubTranscriptPage,
  SESSION_READER_PROFILE,
  SESSIONS_PRESENCE_CHANNEL,
  SESSIONS_RPC_CHANNEL,
  SESSIONS_TRIAGE_CHANNEL,
  watchSessions,
  type SessionSummary,
  type SessionWatchEvent,
} from '../src/sessions.ts'
import { isDelegatedWorkerEnv } from '../src/mcp.ts'
import { gzipSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { runSupervisedWorkers } from '../src/supervisor.ts'
import { loadTargetsConfig } from '../src/targets.ts'

describe('sessions providers, Rust watch engine, and Board remoting', () => {
  it('parses [sessions].share in targets.toml', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'glade-sessions-toml-'))
    try {
      const okPath = join(dir, 'ok.toml')
      writeFileSync(okPath, '[sessions]\nshare = "transcripts"\n')
      const cfg = await loadTargetsConfig(okPath)
      assert.equal(cfg.sessions?.share, 'transcripts')

      const badPath = join(dir, 'bad.toml')
      writeFileSync(badPath, '[sessions]\nshare = "everything"\n')
      await assert.rejects(
        () => loadTargetsConfig(badPath),
        /Invalid \[sessions\]\.share/,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('discovers and reads Antigravity, Codex, Copilot, and Claude Code sessions via glade-worker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-rust-sessions-all-'))
    try {
      const nowIso = new Date().toISOString()
      const nowSec = Math.floor(Date.now() / 1000)

      // 1. Antigravity fixture (SQLite + brain transcript with work blocks, quotes, ask_question, error)
      const agDbPath = join(dir, 'conversation_summaries.db')
      const agBrainDir = join(dir, 'brain')
      const agDb = new DatabaseSync(agDbPath)
      agDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          preview TEXT,
          status TEXT,
          workspace_uris TEXT,
          last_modified_time TEXT,
          parent_conversation_id TEXT,
          agent_name TEXT,
          nesting_depth INTEGER,
          killed INTEGER,
          source TEXT
        );
      `)
      agDb
        .prepare(
          `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, '', '', 0, 0, 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT')`,
        )
        .run(
          'conv-ag-1',
          'Antigravity Rust Audit',
          'Audit preview',
          'CASCADE_RUN_STATUS_RUNNING',
          JSON.stringify(['/srv/demo/agent-plugins']),
          nowIso,
        )
      agDb.close()

      const agLogDir = join(
        agBrainDir,
        'conv-ag-1',
        '.system_generated',
        'logs',
      )
      mkdirSync(agLogDir, { recursive: true })
      writeFileSync(
        join(agLogDir, 'transcript.jsonl'),
        [
          JSON.stringify({
            step_index: '1',
            type: 'USER_INPUT',
            created_at: nowIso,
            content:
              '<USER_REQUEST>\nyeah that is fine. @[Quote] Why is describe a function?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n@[Quote] is a [Text Block]:\ndescribe: () => string\n</ADDITIONAL_METADATA>',
          }),
          JSON.stringify({
            step_index: '2',
            type: 'PLANNER_RESPONSE',
            created_at: nowIso,
            content: '',
            tool_calls: [
              {
                name: 'update_focus',
                args: { focus: '"Fixing topbar collision"' },
              },
              { name: 'read_file', args: { Path: '"/srv/demo/foo.ts"' } },
            ],
          }),
          JSON.stringify({
            step_index: '3',
            type: 'PLANNER_RESPONSE',
            created_at: nowIso,
            content: 'Fixed it in **foo.ts**.',
          }),
          JSON.stringify({
            step_index: '4',
            type: 'PLANNER_RESPONSE',
            created_at: nowIso,
            content: '',
            tool_calls: [
              {
                name: 'ask_question',
                args: {
                  questions: JSON.stringify([
                    {
                      question: 'Ship this release?',
                      options: ['Yes', 'Hold'],
                    },
                  ]),
                },
              },
            ],
          }),
        ].join('\n') + '\n',
      )

      // 2. Codex fixture (state_5.sqlite + rollout JSONL filtering preambles)
      const codexDir = join(dir, 'codex')
      const codexSessionsDir = join(codexDir, 'sessions')
      mkdirSync(codexSessionsDir, { recursive: true })
      const rolloutPath = join(codexSessionsDir, 'rollout-1.jsonl')
      writeFileSync(
        rolloutPath,
        [
          JSON.stringify({
            type: 'response_item',
            timestamp: nowIso,
            payload: {
              type: 'message',
              role: 'user',
              content: [{ text: '# AGENTS.md instructions\nignore me' }],
            },
          }),
          JSON.stringify({
            type: 'response_item',
            timestamp: nowIso,
            payload: {
              type: 'message',
              role: 'user',
              content: [{ text: 'Ship it' }],
            },
          }),
        ].join('\n') + '\n',
      )
      const cxDb = new DatabaseSync(join(codexDir, 'state_5.sqlite'))
      cxDb.exec(`
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          title TEXT,
          name TEXT,
          preview TEXT,
          source TEXT,
          cwd TEXT,
          git_origin_url TEXT,
          updated_at INTEGER,
          created_at INTEGER,
          archived INTEGER,
          rollout_path TEXT
        );
      `)
      cxDb
        .prepare(
          `INSERT INTO threads VALUES (?, ?, '', '', 'vscode', ?, ?, ?, ?, 0, ?)`,
        )
        .run(
          'cx-thread-1',
          'Codex Thread',
          '/srv/demo/codex-app',
          'git@github.com:gladeai/agent-plugins.git',
          nowSec,
          nowSec - 60,
          rolloutPath,
        )
      cxDb.close()

      // 3. Copilot fixture (session-store.db + events.jsonl with pending permission)
      const copilotDir = join(dir, 'copilot')
      mkdirSync(copilotDir, { recursive: true })
      const cpDb = new DatabaseSync(join(copilotDir, 'session-store.db'))
      cpDb.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          cwd TEXT,
          repository TEXT,
          host_type TEXT,
          branch TEXT,
          summary TEXT,
          created_at TEXT,
          updated_at TEXT
        );
      `)
      cpDb
        .prepare(
          `INSERT INTO sessions (id, cwd, repository, branch, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'cp-sess-1',
          '/srv/demo',
          'gladeai/glade-board',
          'main',
          'Audit session provider',
          nowIso,
          nowIso,
        )
      cpDb.close()

      const cpStateDir = join(copilotDir, 'session-state', 'cp-sess-1')
      mkdirSync(cpStateDir, { recursive: true })
      writeFileSync(
        join(cpStateDir, 'events.jsonl'),
        [
          JSON.stringify({
            type: 'user.message',
            id: 'u1',
            timestamp: nowIso,
            data: { content: 'Check deployment' },
          }),
          JSON.stringify({
            type: 'tool.execution_start',
            timestamp: nowIso,
            data: {
              toolCallId: 'c1',
              toolName: 'bash',
              arguments: {
                command: 'pnpm test',
                description: 'Run unit tests',
              },
            },
          }),
          JSON.stringify({
            type: 'tool.execution_complete',
            timestamp: nowIso,
            data: { toolCallId: 'c1', success: true },
          }),
          JSON.stringify({
            type: 'permission.requested',
            timestamp: nowIso,
            data: {
              requestId: 'perm-1',
              permissionRequest: { toolName: 'deployProd' },
            },
          }),
        ].join('\n') + '\n',
      )

      // 4. Claude Code fixture (large telemetry blobs, AskUserQuestion, noise filtering)
      const claudeDir = join(dir, 'claude')
      const projDir = join(claudeDir, 'projects', '-srv-demo-glade-board')
      mkdirSync(projDir, { recursive: true })
      const bigBlob = JSON.stringify({
        type: 'api-request-blob',
        timestamp: nowIso,
        payload: 'b'.repeat(90_000),
      })
      writeFileSync(
        join(projDir, 'sess-ask-1.jsonl'),
        [
          JSON.stringify({
            type: 'user',
            uuid: 'u1',
            cwd: '/srv/demo/glade-board',
            timestamp: nowIso,
            message: {
              role: 'user',
              content:
                '<system-reminder>internal note</system-reminder>\nRefactor session discovery',
            },
          }),
          JSON.stringify({
            type: 'assistant',
            uuid: 'a0',
            cwd: '/srv/demo/glade-board',
            timestamp: nowIso,
            message: {
              role: 'assistant',
              model: '<synthetic>',
              content: [{ type: 'text', text: 'Synthetic notice' }],
            },
          }),
          bigBlob,
          bigBlob,
          bigBlob,
          JSON.stringify({
            type: 'assistant',
            uuid: 'a1',
            cwd: '/srv/demo/glade-board',
            timestamp: nowIso,
            message: {
              role: 'assistant',
              model: 'claude-opus-5-5',
              content: [
                {
                  type: 'tool_use',
                  id: 'ask-99',
                  name: 'AskUserQuestion',
                  input: {
                    questions: [
                      {
                        question: 'Proceed with migration?',
                        options: [{ label: 'Yes' }, { label: 'No' }],
                      },
                    ],
                  },
                },
              ],
            },
          }),
        ].join('\n') + '\n',
      )
      writeFileSync(
        join(projDir, 'sess-fail-2.jsonl'),
        [
          JSON.stringify({
            type: 'user',
            uuid: 'u-fail',
            cwd: '/srv/demo/glade-board',
            timestamp: nowIso,
            message: { role: 'user', content: 'Run check' },
          }),
          JSON.stringify({
            type: 'assistant',
            uuid: 'a-fail',
            cwd: '/srv/demo/glade-board',
            isApiErrorMessage: true,
            error: 'authentication_failed',
            timestamp: nowIso,
            message: {
              role: 'assistant',
              model: '<synthetic>',
              content: [{ type: 'text', text: 'Not logged in' }],
            },
          }),
        ].join('\n') + '\n',
      )
      writeFileSync(
        join(projDir, 'sess-sidechain.jsonl'),
        JSON.stringify({
          type: 'user',
          uuid: 'u-sc',
          isSidechain: true,
          cwd: '/srv/demo/glade-board',
          timestamp: nowIso,
          message: { role: 'user', content: 'Subagent sidechain' },
        }) + '\n',
      )

      const registry = createSessionRegistry({
        machineId: 'mac:Test',
        antigravityDbPath: agDbPath,
        antigravityBrainDir: agBrainDir,
        claudeDir,
        codexDir,
        copilotDir,
      })

      const { sessions, diagnostics } = await registry.listSessions()
      assert.deepEqual(diagnostics, [])
      assert.equal(sessions.length, 5)

      const ag = sessions.find((s) => s.ref.host === 'antigravity')
      assert.ok(ag)
      assert.equal(ag.status, 'awaiting_input')

      const cx = sessions.find((s) => s.ref.host === 'codex')
      assert.ok(cx)
      assert.equal(cx.project, 'gladeai/agent-plugins')

      const cp = sessions.find((s) => s.ref.host === 'copilot')
      assert.ok(cp)
      assert.equal(cp.project, 'gladeai/glade-board')
      assert.equal(cp.status, 'awaiting_input')
      assert.match(cp.statusDetail ?? '', /deployProd/)

      const ccAsk = sessions.find((s) => s.ref.nativeId === 'sess-ask-1')
      assert.ok(ccAsk)
      assert.equal(ccAsk.hostLabel, 'Claude Code')
      assert.equal(ccAsk.model, 'claude-opus-5-5')
      assert.equal(ccAsk.status, 'awaiting_input')

      const ccFail = sessions.find((s) => s.ref.nativeId === 'sess-fail-2')
      assert.ok(ccFail)
      assert.equal(ccFail.status, 'failed')
      assert.equal(ccFail.model, undefined)

      // Antigravity transcript check (quotes, work block, pending question)
      const agPage = await registry.readTranscript('antigravity', 'conv-ag-1')
      assert.equal(agPage.status, 'ok')
      assert.equal(agPage.page.turns.length, 4)
      assert.equal(agPage.page.turns[0]?.segments?.length, 2)
      assert.equal(
        agPage.page.turns[0]?.segments?.[1]?.quote,
        'describe: () => string',
      )
      assert.equal(agPage.page.turns[1]?.role, 'work')
      assert.equal(
        agPage.page.turns[1]?.work?.headline,
        'Fixing topbar collision',
      )
      assert.equal(agPage.page.turns[3]?.role, 'question')
      assert.equal(agPage.page.turns[3]?.question?.pending, true)

      // Codex transcript check (preamble filtered)
      const cxPage = await registry.readTranscript('codex', 'cx-thread-1')
      assert.equal(cxPage.status, 'ok')
      assert.equal(cxPage.page.turns.length, 1)
      assert.equal(cxPage.page.turns[0]?.text, 'Ship it')

      // Copilot transcript check (work step + user turn)
      const cpPage = await registry.readTranscript('copilot', 'cp-sess-1')
      assert.equal(cpPage.status, 'ok')
      assert.equal(cpPage.page.turns[0]?.text, 'Check deployment')
      assert.equal(cpPage.page.turns[1]?.role, 'work')
      assert.equal(
        cpPage.page.turns[1]?.work?.steps[0]?.label,
        'Run unit tests',
      )

      // Claude Code byte-cursor backward pagination + traversal blocking
      const ccPage = await registry.readTranscript(
        'claude-code',
        'sess-ask-1',
        {
          limit: 2,
        },
      )
      assert.equal(ccPage.status, 'ok')
      assert.equal(ccPage.page.turns.length, 2)
      assert.equal(ccPage.page.turns[1]?.role, 'question')
      assert.equal(ccPage.page.hasMore, true)
      assert.ok(ccPage.page.nextCursor?.startsWith('byte:'))

      const ccOlder = await registry.readTranscript(
        'claude-code',
        'sess-ask-1',
        { limit: 5, before: ccPage.page.nextCursor },
      )
      assert.equal(ccOlder.status, 'ok')
      assert.equal(ccOlder.page.turns.length, 1)
      assert.equal(ccOlder.page.turns[0]?.text, 'Refactor session discovery')

      const traversal = await registry.readTranscript(
        'claude-code',
        '../escape',
      )
      assert.equal(traversal.status, 'not_found')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('streams snapshot bootstrap, live notify append deltas, and --since catch-up via watchSessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-watch-sessions-'))
    try {
      const claudeDir = join(dir, 'claude')
      const projDir = join(claudeDir, 'projects', 'demo')
      mkdirSync(projDir, { recursive: true })
      const nowIso = new Date().toISOString()
      const sessionFile = join(projDir, 'live-1.jsonl')
      writeFileSync(
        sessionFile,
        JSON.stringify({
          type: 'user',
          uuid: 'u1',
          cwd: '/srv/demo',
          timestamp: nowIso,
          message: { role: 'user', content: 'Watch this session' },
        }) + '\n',
      )

      const controller = new AbortController()
      const seen: SessionWatchEvent[] = []
      let cursorAfterInitial: string | undefined
      let appendedTriggered = false

      for await (const ev of watchSessions({
        machineId: 'mac:WatchTest',
        providers: ['claude-code'],
        claudeDir,
        debounceMs: 50,
        rescanMs: 500,
        signal: controller.signal,
      })) {
        seen.push(ev)
        if (ev.type === 'cursor' && !appendedTriggered) {
          cursorAfterInitial = ev.cursor
          appendedTriggered = true
          // Trigger a live append to be picked up by notify watcher
          appendFileSync(
            sessionFile,
            JSON.stringify({
              type: 'assistant',
              uuid: 'a1',
              cwd: '/srv/demo',
              timestamp: new Date().toISOString(),
              message: {
                role: 'assistant',
                model: 'claude-opus-5-5',
                stop_reason: 'end_turn',
                content: [{ type: 'text', text: 'Live streamed turn' }],
              },
            }) + '\n',
          )
        } else if (ev.type === 'transcript_appended') {
          controller.abort()
          break
        }
      }

      assert.ok(cursorAfterInitial, 'expected initial cursor event')
      assert.ok(
        seen.some(
          (e) =>
            e.type === 'session_upserted' &&
            e.session.ref.nativeId === 'live-1',
        ),
      )
      const liveDelta = seen.find((e) => e.type === 'transcript_appended')
      assert.ok(liveDelta && liveDelta.type === 'transcript_appended')
      assert.equal(liveDelta.turns.length, 1)
      assert.equal(liveDelta.turns[0]?.text, 'Live streamed turn')
      assert.equal(liveDelta.truncated, undefined)

      // Catch-up from cursorAfterInitial in a brand new watcher receives ONLY the appended turn
      const catchupController = new AbortController()
      const catchupEvents: SessionWatchEvent[] = []
      for await (const ev of watchSessions({
        machineId: 'mac:WatchTest',
        providers: ['claude-code'],
        claudeDir,
        since: cursorAfterInitial,
        debounceMs: 50,
        rescanMs: 500,
        signal: catchupController.signal,
      })) {
        catchupEvents.push(ev)
        if (ev.type === 'cursor') {
          catchupController.abort()
          break
        }
      }
      const caught = catchupEvents.find((e) => e.type === 'transcript_appended')
      assert.ok(caught && caught.type === 'transcript_appended')
      assert.equal(caught.turns.length, 1)
      assert.equal(caught.turns[0]?.text, 'Live streamed turn')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('scrubs common secret formats before remote transcript delivery', () => {
    const scrubbed = scrubSecretsFromText(
      'Authorization: Bearer abc123secret token=ghp_1234567890abcdefghij1234567890',
    )
    assert.doesNotMatch(scrubbed, /abc123secret/)
    assert.doesNotMatch(scrubbed, /ghp_123456/)
    assert.match(scrubbed, /\[REDACTED\]/)
  })

  it('enforces owner-principal-only authorization on sessions/rpc and strips local paths on presence', async () => {
    const posted: { channel: string; text: string }[] = []
    const replies: { id: string; text: string }[] = []
    const nowIso = new Date().toISOString()

    const mockBoard = {
      async me() {
        return {
          actor: 'user:owner',
          principal: 'user:owner',
          kind: 'person',
          profile: null,
        }
      },
      async post(channel: string, input: { text: string }) {
        posted.push({ channel, text: input.text })
        return { id: 'msg_1' }
      },
      async reply(id: string, input: { text: string }) {
        replies.push({ id, text: input.text })
        return { id: 'reply_1' }
      },
      channel(channel: string) {
        return {
          async messages() {
            if (channel !== SESSIONS_RPC_CHANNEL) return { messages: [] }
            return {
              messages: [
                // Unauthorized: agent profile attached
                {
                  id: 'm_agent',
                  createdAt: nowIso,
                  editedAt: null,
                  from: null,
                  by: {
                    actor: 'user:owner+work-astra',
                    principal: 'user:owner',
                    profile: 'work-astra',
                  },
                  blocks: [
                    {
                      schema: 'glade.session-transcript-request',
                      version: 1,
                      data: {
                        requestId: 'req-agent',
                        targetMachineId: 'mac:Local',
                        host: 'fake',
                        nativeId: 's1',
                        limit: 20,
                        requestedAt: nowIso,
                      },
                    },
                  ],
                },
                // Authorized owner request
                {
                  id: 'm_owner',
                  createdAt: nowIso,
                  editedAt: null,
                  from: null,
                  by: {
                    actor: 'user:owner',
                    principal: 'user:owner',
                    profile: null,
                  },
                  blocks: [
                    {
                      schema: 'glade.session-transcript-request',
                      version: 1,
                      data: {
                        requestId: 'req-owner',
                        targetMachineId: 'mac:Local',
                        host: 'fake',
                        nativeId: 's1',
                        limit: 20,
                        requestedAt: nowIso,
                      },
                    },
                  ],
                },
              ],
            }
          },
        }
      },
    } as unknown as VercelBoard

    const registry = createSessionRegistry({
      machineId: 'mac:Local',
      localProviders: [
        {
          host: 'fake',
          hostLabel: 'Fake',
          capabilities: {
            transcript: true,
            stream: false,
            reply: false,
            approvals: false,
            archive: false,
          },
          async listSessions() {
            return [
              {
                host: 'fake',
                nativeId: 's1',
                hostLabel: 'Fake',
                title: 'Demo',
                project: 'gladeai/glade-board',
                status: 'idle',
                updatedAt: nowIso,
                capabilities: {
                  transcript: true,
                  stream: false,
                  reply: false,
                  approvals: false,
                  archive: false,
                },
                local: { cwd: '/srv/private/repo' },
              },
            ]
          },
          async readTranscript() {
            return {
              status: 'ok',
              page: {
                host: 'fake',
                nativeId: 's1',
                turns: [
                  {
                    id: 't1',
                    role: 'assistant',
                    author: 'Fake',
                    at: nowIso,
                    text: 'Using key vck_secret1234567890abcdef',
                  },
                ],
                hasMore: false,
                updatedAt: nowIso,
              },
            }
          },
        },
      ],
    })

    const { sessions } = await registry.listSessions()
    const pub = await publishMachineSessionPresence(mockBoard, {
      machineId: 'mac:Local',
      sessions,
    })
    assert.equal(pub.published, true)
    assert.equal(posted[0]?.channel, SESSIONS_PRESENCE_CHANNEL)
    assert.doesNotMatch(posted[0]?.text ?? '', /\/srv\/private\/repo/)

    const answered = new Set<string>()
    const count = await handlePendingSessionRpcRequests(mockBoard, {
      machineId: 'mac:Local',
      share: 'transcripts',
      registry,
      answeredRequestIds: answered,
    })
    assert.equal(count, 1)
    assert.equal(replies.length, 1)
    assert.equal(replies[0]?.id, 'm_owner')
    assert.doesNotMatch(replies[0]?.text ?? '', /vck_secret123456/)
  })

  it('remotes Claude Code sessions across machines over a real @vercel/board instance (inline and gzip attachment)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-claude-remote-'))
    const serverBoard = createVercelBoard({
      backend: localBoardBackend({ memory: true }),
      authenticate: async () => ({
        kind: 'person' as const,
        id: 'local:user:owner',
        handle: 'owner',
        name: 'Owner',
        email: 'owner@example.com',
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
    const board = createVercelBoard()
    try {
      await ensureCollaborationSchemas(board)

      const projDir = join(dir, 'projects', '-srv-win-demo')
      mkdirSync(projDir, { recursive: true })
      const nowIso = new Date().toISOString()

      // Small session -> inline RPC page
      writeFileSync(
        join(projDir, 'win-inline.jsonl'),
        [
          JSON.stringify({
            type: 'user',
            uuid: 'u1',
            cwd: '/srv/win/demo',
            timestamp: nowIso,
            message: { role: 'user', content: 'Check Windows build' },
          }),
          JSON.stringify({
            type: 'assistant',
            uuid: 'a1',
            cwd: '/srv/win/demo',
            timestamp: nowIso,
            message: {
              role: 'assistant',
              model: 'claude-opus-5-5',
              content: [
                {
                  type: 'text',
                  text: 'Build green; token ghp_1234567890abcdefghij1234567890 redacted.',
                },
              ],
            },
          }),
        ].join('\n') + '\n',
      )

      // Large session (> 6 KiB serialized page) -> gzip attachment path
      writeFileSync(
        join(projDir, 'win-large.jsonl'),
        [
          JSON.stringify({
            type: 'user',
            uuid: 'u-big',
            cwd: '/srv/win/demo',
            timestamp: nowIso,
            message: { role: 'user', content: 'Dump large report' },
          }),
          JSON.stringify({
            type: 'assistant',
            uuid: 'a-big',
            cwd: '/srv/win/demo',
            timestamp: nowIso,
            message: {
              role: 'assistant',
              model: 'claude-opus-5-5',
              content: [{ type: 'text', text: 'Report line.\n'.repeat(800) }],
            },
          }),
        ].join('\n') + '\n',
      )

      const winRegistry = createSessionRegistry({
        machineId: 'win:Studio',
        providers: ['claude-code'],
        claudeDir: dir,
      })
      const macRegistry = createSessionRegistry({
        machineId: 'mac:Laptop',
        localProviders: [],
        remoteBridge: createBoardSessionBridge(board, {
          rpcTimeoutMs: 5_000,
          pollIntervalMs: 25,
        }),
      })

      const listedOnWin = await winRegistry.listSessions()
      assert.equal(listedOnWin.sessions.length, 2)
      const pub = await publishMachineSessionPresence(board, {
        machineId: 'win:Studio',
        sessions: listedOnWin.sessions,
      })
      assert.equal(pub.published, true)

      const listedOnMac = await macRegistry.listSessions()
      assert.equal(listedOnMac.sessions.length, 2)
      for (const s of listedOnMac.sessions) {
        assert.equal(s.ref.machineId, 'win:Studio')
        assert.equal(s.ref.host, 'claude-code')
        assert.equal(s.local, undefined)
      }

      const answered = new Set<string>()
      let stopServe = false
      const serveLoop = (async () => {
        while (!stopServe) {
          await handlePendingSessionRpcRequests(board, {
            machineId: 'win:Studio',
            share: 'transcripts',
            registry: winRegistry,
            answeredRequestIds: answered,
          })
          if (!stopServe) {
            await new Promise((r) => setTimeout(r, 20))
          }
        }
      })()

      try {
        const inlineRes = await macRegistry.readTranscript({
          machineId: 'win:Studio',
          host: 'claude-code',
          nativeId: 'win-inline',
        })
        assert.equal(inlineRes.status, 'ok')
        assert.equal(inlineRes.page.turns.length, 2)
        assert.doesNotMatch(inlineRes.page.turns[1]?.text ?? '', /ghp_123456/)
        assert.match(inlineRes.page.turns[1]?.text ?? '', /\[REDACTED\]/)

        const largeRes = await macRegistry.readTranscript({
          machineId: 'win:Studio',
          host: 'claude-code',
          nativeId: 'win-large',
        })
        assert.equal(largeRes.status, 'ok')
        assert.equal(largeRes.page.turns.length, 2)
        assert.ok((largeRes.page.turns[1]?.text.length ?? 0) > 8_000)

        // Verify presence trims cleanly below Board's 10,000-char message limit
        const manySessions = Array.from({ length: 40 }, (_, i) => ({
          ref: {
            machineId: 'win:Studio',
            host: 'claude-code',
            nativeId: `sess-${String(i).padStart(2, '0')}`,
          },
          hostLabel: 'Claude Code',
          title: `Long session title number ${String(i)} ${'x'.repeat(80)}`,
          summary: `Long summary ${'y'.repeat(140)}`,
          project: 'gladeai/glade-board',
          status: 'idle' as const,
          updatedAt: nowIso,
          capabilities: {
            transcript: true,
            stream: false,
            reply: false,
            approvals: false,
            archive: false,
          },
        }))
        const bigPub = await publishMachineSessionPresence(board, {
          machineId: 'win:Studio',
          sessions: manySessions,
        })
        assert.equal(bigPub.published, true)
      } finally {
        stopServe = true
        await serveLoop
      }
    } finally {
      if (prevBoardUrl === undefined) delete process.env.BOARD_URL
      else process.env.BOARD_URL = prevBoardUrl
      if (prevBoardToken === undefined) delete process.env.BOARD_TOKEN
      else process.env.BOARD_TOKEN = prevBoardToken
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('strips local metadata before wire publishing', () => {
    const summary: SessionSummary = {
      ref: { machineId: 'mac:Test', host: 'antigravity', nativeId: 'conv-1' },
      hostLabel: 'Antigravity',
      title: 'Refactor',
      project: 'gladeai/agent-plugins',
      status: 'running',
      updatedAt: '2026-12-16T20:00:00.000Z',
      capabilities: {
        transcript: true,
        stream: false,
        reply: false,
        approvals: false,
      },
      local: {
        cwd: '/projects/secret/agent-plugins',
        workspacePaths: ['/projects/secret/agent-plugins'],
      },
    }
    const wire = redactSessionSummaryForWire(summary)
    assert.equal('local' in wire, false)
    assert.equal(wire.project, 'gladeai/agent-plugins')
  })

  it('paginates backward with stable start-anchored cursors and supports forward after refresh', () => {
    const all = Array.from({ length: 5 }, (_, i) => ({
      id: `t-${i}`,
      role: 'assistant' as const,
      author: 'Antigravity',
      at: `2026-12-16T20:00:0${i}Z`,
      text: `turn ${i}`,
    }))

    const res1 = paginateLocalTranscriptTurns(
      'antigravity',
      'conv-1',
      all,
      '2026-12-16T20:00:04Z',
      { limit: 2 },
    )
    assert.equal(res1.status, 'ok')
    assert.deepEqual(
      res1.page.turns.map((t) => t.id),
      ['t-3', 't-4'],
    )
    assert.equal(res1.page.hasMore, true)
    assert.equal(res1.page.nextCursor, 'idx:3')
    assert.equal(res1.page.tailCursor, 'idx:5')

    const res2 = paginateLocalTranscriptTurns(
      'antigravity',
      'conv-1',
      all,
      '2026-12-16T20:00:04Z',
      { limit: 2, before: res1.page.nextCursor },
    )
    assert.equal(res2.status, 'ok')
    assert.deepEqual(
      res2.page.turns.map((t) => t.id),
      ['t-1', 't-2'],
    )
    assert.equal(res2.page.hasMore, true)
    assert.equal(res2.page.nextCursor, 'idx:1')

    const res3 = paginateLocalTranscriptTurns(
      'antigravity',
      'conv-1',
      all,
      '2026-12-16T20:00:04Z',
      { limit: 2, before: res2.page.nextCursor },
    )
    assert.equal(res3.status, 'ok')
    assert.deepEqual(
      res3.page.turns.map((t) => t.id),
      ['t-0'],
    )
    assert.equal(res3.page.hasMore, false)
    assert.equal(res3.page.nextCursor, undefined)

    const extended = [
      ...all,
      {
        id: 't-5',
        role: 'assistant' as const,
        author: 'Antigravity',
        at: '2026-12-16T20:00:09Z',
        text: 'turn 5',
      },
    ]
    const resAfter = paginateLocalTranscriptTurns(
      'antigravity',
      'conv-1',
      extended,
      '2026-12-16T20:00:09Z',
      { limit: 10, after: res1.page.tailCursor },
    )
    assert.equal(resAfter.status, 'ok')
    assert.deepEqual(
      resAfter.page.turns.map((t) => t.id),
      ['t-5'],
    )
    assert.equal(resAfter.page.tailCursor, 'idx:6')

    const bad = paginateLocalTranscriptTurns(
      'antigravity',
      'conv-1',
      all,
      '2026-12-16T20:00:04Z',
      { before: 'garbage' },
    )
    assert.equal(bad.status, 'error')
  })

  it('publishes @2 alongside a strict v0.7.0 registration and reads mixed-version presence', async () => {
    const board = createVercelBoard({
      backend: localBoardBackend({ memory: true }),
    })
    const legacySchema = {
      type: 'object',
      additionalProperties: false,
      required: ['machineId', 'publishedAt', 'ttlMs', 'sessions'],
      properties: {
        machineId: { type: 'string', minLength: 1, maxLength: 128 },
        publishedAt: { type: 'string', minLength: 10, maxLength: 64 },
        ttlMs: { type: 'integer', minimum: 1000, maximum: 86_400_000 },
        sessions: { type: 'array', maxItems: 60, items: { type: 'object' } },
      },
    }
    await board.createSchema({
      name: 'glade.sessions',
      version: 1,
      schema: legacySchema,
    })
    await ensureCollaborationSchemas(board)
    const schemas = await board.schemas()
    assert.deepEqual(
      schemas.find((s) => s.id === 'glade.sessions@1')?.schema,
      legacySchema,
    )
    assert.ok(schemas.some((s) => s.id === 'glade.sessions@2'))

    const now = new Date().toISOString()
    const summary = (machineId: string): SessionSummary => ({
      ref: { machineId, host: 'codex', nativeId: 'session' },
      hostLabel: 'Codex',
      title: 'Check build',
      status: 'idle',
      updatedAt: now,
      capabilities: {
        transcript: true,
        stream: false,
        reply: false,
        approvals: false,
      },
    })
    const legacy = {
      machineId: 'legacy',
      publishedAt: now,
      ttlMs: 60_000,
      sessions: [summary('legacy')],
    }
    await assert.rejects(
      board.post(SESSIONS_PRESENCE_CHANNEL, {
        text: formatBoardBlock('glade.sessions@1', {
          ...legacy,
          agentReads: 'off',
        }),
        noSync: true,
      }),
      { code: 'invalid_block' },
    )
    await board.post(SESSIONS_PRESENCE_CHANNEL, {
      text: formatBoardBlock('glade.sessions@1', legacy),
      noSync: true,
    })
    await publishMachineSessionPresence(board, {
      machineId: 'upgraded',
      sessions: [summary('upgraded')],
      agentReads: 'transcripts',
    })
    // Both the snapshot and its individual summaries can grow on an existing Board.
    await board.post(SESSIONS_PRESENCE_CHANNEL, {
      text: formatBoardBlock('glade.sessions@2', {
        machineId: 'future',
        publishedAt: now,
        ttlMs: 60_000,
        futureTag: true,
        sessions: [{ ...summary('future'), futureMetric: 3 }],
      }),
      noSync: true,
    })
    const owner = createBoardSessionBridge(board)
    const agent = createBoardSessionBridge(board, {
      requestProfile: SESSION_READER_PROFILE,
    })
    const remote = await owner.listRemoteSessions()
    assert.deepEqual(remote.sessions.map((s) => s.ref.machineId).sort(), [
      'future',
      'legacy',
      'upgraded',
    ])
    const visible = await agent.listRemoteSessions()
    assert.deepEqual(
      visible.sessions.map((s) => s.ref.machineId),
      ['upgraded'],
    )
  })

  it('scrubs @2 ending projections on publish and receive and rejects malformed peer evidence', async () => {
    const board = createVercelBoard({
      backend: localBoardBackend({ memory: true }),
    })
    const now = new Date().toISOString()
    const token = 'ghp_1234567890abcdefghij1234567890'
    const ending = {
      activity: 'idle',
      lastTurnOutcome: 'unknown',
      evidence: {
        source: 'codex_rollout',
        turnId: token,
        recordedAt: now,
        supersedesPriorTurns: true,
      },
      pendingPrompt: {
        kind: 'permission',
        title: 'Allow access to /srv/private/repo?',
        options: ['Yes', 'No', `Key ${token}`, 'C:\\private\\repo'],
        toolCallId: 'call-2',
        multiSelect: false,
        raisedAt: now,
      },
      blocker: {
        kind: 'prompt',
        summary: `Review ${token} at file:///private/repo`,
      },
    } as const
    const summary = (machineId: string): SessionSummary => ({
      ref: { machineId, host: 'codex', nativeId: 'c1' },
      hostLabel: 'Codex',
      title: 'Check build',
      status: 'awaiting_input',
      statusDetail: ending.pendingPrompt.title,
      ending,
      updatedAt: now,
      capabilities: {
        transcript: true,
        stream: false,
        reply: false,
        approvals: false,
      },
    })
    await publishMachineSessionPresence(board, {
      machineId: 'local',
      sessions: [summary('local')],
      agentReads: 'summaries',
    })
    const { messages } = await board
      .channel(SESSIONS_PRESENCE_CHANNEL)
      .messages()
    assert.doesNotMatch(JSON.stringify(messages[0]?.blocks), /ghp_|private/)
    for (const machineId of ['peer', 'invalid', 'legacy']) {
      const session = summary(machineId)
      const projection =
        machineId === 'invalid'
          ? { ...ending, evidence: {} }
          : machineId === 'legacy'
            ? undefined
            : ending
      await board.post(SESSIONS_PRESENCE_CHANNEL, {
        text: formatBoardBlock('glade.sessions@2', {
          machineId,
          publishedAt: now,
          ttlMs: 60_000,
          sessions: [{ ...session, ending: projection }],
        }),
        noSync: true,
      })
    }
    const { sessions } =
      await createBoardSessionBridge(board).listRemoteSessions()
    assert.deepEqual(sessions.map((s) => s.ref.machineId).sort(), [
      'legacy',
      'local',
      'peer',
    ])
    assert.doesNotMatch(JSON.stringify(sessions), /ghp_|private/)
    assert.equal(
      sessions.find((s) => s.ref.machineId === 'legacy')?.ending,
      undefined,
    )
    const published = sessions.find((s) => s.ref.machineId === 'local')?.ending
    assert.deepEqual(
      published,
      sessions.find((s) => s.ref.machineId === 'peer')?.ending,
    )
    assert.equal(published?.evidence.turnId, undefined)
    assert.equal(published?.pendingPrompt?.toolCallId, 'call-2')
    assert.deepEqual(published?.pendingPrompt?.options, [
      'Yes',
      'No',
      'Key [REDACTED]',
      '[REDACTED_PATH]',
    ])
    const agent = createBoardSessionBridge(board, {
      requestProfile: SESSION_READER_PROFILE,
    })
    const restricted = (await agent.listRemoteSessions()).sessions[0]?.ending
    assert.equal(restricted?.pendingPrompt?.kind, 'permission')
    assert.equal(restricted?.pendingPrompt?.options, undefined)
    assert.doesNotMatch(JSON.stringify(restricted), /Allow access|Review/)
  })

  it('self-registers only presence @2 for a missing snapshot or tombstone schema', async () => {
    for (const tombstone of [false, true]) {
      const board = createVercelBoard({
        backend: localBoardBackend({ memory: true }),
      })
      const machineId = 'mac:Local'
      if (tombstone) {
        await publishSessionPresenceTombstone(board, { machineId })
      } else {
        await publishMachineSessionPresence(board, { machineId, sessions: [] })
      }
      const schemas = await board.schemas()
      assert.deepEqual(
        schemas.filter((s) => s.name.startsWith('glade.')).map((s) => s.id),
        ['glade.sessions@2'],
      )
      const { messages } = await board
        .channel(SESSIONS_PRESENCE_CHANNEL)
        .messages()
      assert.equal(messages.length, 1)
      assert.equal(messages[0]?.noSync, true)
      assert.equal(messages[0]?.blocks[0]?.version, 2)
    }
  })

  it('throttles bursty presence publishes and preserves remote peers beyond 50 local frames', async () => {
    const posted: { channel: string; text: string }[] = []
    const nowMs = Date.parse('2026-12-23T21:00:00.000Z')
    const nowIso = new Date(nowMs).toISOString()

    // Simulate 80 recent local Mac presence frames ahead of 1 quiet remote WINBOX frame
    const channelMessages = [
      ...Array.from({ length: 80 }, (_, idx) => ({
        id: `m_mac_${idx}`,
        createdAt: new Date(nowMs - idx * 1_000).toISOString(),
        editedAt: null,
        from: null,
        by: { actor: 'user:owner', principal: 'user:owner', profile: null },
        blocks: [
          {
            schema: 'glade.sessions',
            version: 1,
            data: {
              machineId: 'mac:Local',
              publishedAt: new Date(nowMs - idx * 1_000).toISOString(),
              ttlMs: 300_000,
              sessions: [],
            },
          },
        ],
      })),
      {
        id: 'm_win_1',
        createdAt: new Date(nowMs - 120_000).toISOString(),
        editedAt: null,
        from: null,
        by: { actor: 'user:owner', principal: 'user:owner', profile: null },
        blocks: [
          {
            schema: 'glade.sessions',
            version: 1,
            data: {
              machineId: 'win:WINBOX',
              publishedAt: new Date(nowMs - 120_000).toISOString(),
              ttlMs: 300_000,
              sessions: [
                {
                  ref: {
                    machineId: 'win:WINBOX',
                    host: 'vscode-copilot',
                    nativeId: 'win-vsc-1',
                  },
                  hostLabel: 'VS Code Copilot',
                  title: 'Remote VS Code chat',
                  project: 'gladeai/glade-board',
                  status: 'idle',
                  updatedAt: nowIso,
                  capabilities: {
                    transcript: true,
                    stream: false,
                    reply: false,
                    approvals: false,
                  },
                },
              ],
            },
          },
        ],
      },
    ]

    let requestedLimit = 0
    const mockBoard = {
      async me() {
        return {
          actor: 'user:owner',
          principal: 'user:owner',
          kind: 'person',
          profile: null,
        }
      },
      async post(channel: string, input: { text: string }) {
        posted.push({ channel, text: input.text })
        return { id: `m_pub_${posted.length}` }
      },
      channel() {
        return {
          async messages(opts?: { limit?: number }) {
            requestedLimit = opts?.limit ?? 0
            return { messages: channelMessages.slice(0, requestedLimit) }
          },
        }
      },
    } as unknown as VercelBoard

    const bridge = createBoardSessionBridge(mockBoard)
    const remote = await bridge.listRemoteSessions({
      localMachineId: 'mac:Local',
      nowMs,
    })
    assert.ok(requestedLimit >= 200)
    assert.equal(remote.sessions.length, 1)
    assert.equal(remote.sessions[0]?.ref.machineId, 'win:WINBOX')
    assert.equal(remote.sessions[0]?.ref.host, 'vscode-copilot')

    // Publishing within minPublishIntervalMs defers instead of flooding the channel
    const first = await publishMachineSessionPresence(mockBoard, {
      machineId: 'mac:Local',
      sessions: [],
      minPublishIntervalMs: 15_000,
      nowMs,
    })
    assert.equal(first.published, true)
    assert.equal(posted.length, 1)

    const burst = await publishMachineSessionPresence(mockBoard, {
      machineId: 'mac:Local',
      sessions: [
        {
          ref: {
            machineId: 'mac:Local',
            host: 'vscode-copilot',
            nativeId: 'vsc-burst',
          },
          hostLabel: 'VS Code Copilot',
          title: 'Active turn',
          status: 'running',
          updatedAt: nowIso,
          capabilities: {
            transcript: true,
            stream: false,
            reply: false,
            approvals: false,
          },
        },
      ],
      lastDigest: first.digest,
      lastPublishedAtMs: first.publishedAtMs,
      minPublishIntervalMs: 15_000,
      nowMs: nowMs + 3_000,
    })
    assert.equal(burst.published, false)
    assert.equal(burst.deferredMs, 12_000)
    assert.equal(posted.length, 1)

    const flushed = await publishMachineSessionPresence(mockBoard, {
      machineId: 'mac:Local',
      sessions: [
        {
          ref: {
            machineId: 'mac:Local',
            host: 'vscode-copilot',
            nativeId: 'vsc-burst',
          },
          hostLabel: 'VS Code Copilot',
          title: 'Active turn',
          status: 'running',
          updatedAt: nowIso,
          capabilities: {
            transcript: true,
            stream: false,
            reply: false,
            approvals: false,
          },
        },
      ],
      lastDigest: burst.digest,
      lastPublishedAtMs: burst.publishedAtMs,
      minPublishIntervalMs: 15_000,
      nowMs: nowMs + 15_000,
    })
    assert.equal(flushed.published, true)
    assert.equal(posted.length, 2)
  })

  it('drives supervisor session presence from watchSessions() snapshot + live deltas when sessionRegistry is omitted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-sup-watch-'))
    const configPath = join(dir, 'targets.toml')
    writeFileSync(configPath, '[sessions]\nshare = "summaries"\n')

    const serverBoard = createVercelBoard({
      backend: localBoardBackend({ memory: true }),
      authenticate: async () => ({
        kind: 'person' as const,
        id: 'local:user:owner',
        handle: 'owner',
        name: 'Owner',
        email: 'owner@example.com',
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
    const boardUrl = `http://127.0.0.1:${port}/api/board`
    const prevBoardUrl = process.env.BOARD_URL
    const prevBoardToken = process.env.BOARD_TOKEN
    process.env.BOARD_URL = boardUrl
    process.env.BOARD_TOKEN = 'test-token'

    try {
      const clientBoard = createVercelBoard()
      await ensureCollaborationSchemas(clientBoard)

      const nowIso = new Date().toISOString()
      const watchCalls: Array<{ readonly since?: string | undefined }> = []
      const ac = new AbortController()

      async function* fakeWatch(opts: {
        readonly machineId?: string | undefined
        readonly since?: string | undefined
        readonly signal?: AbortSignal | undefined
      }): AsyncIterable<SessionWatchEvent> {
        watchCalls.push({ since: opts.since })
        const mid = opts.machineId ?? 'mac:Test'
        const s1: SessionSummary = {
          ref: { machineId: mid, host: 'codex', nativeId: 'sess-1' },
          hostLabel: 'Codex',
          title: 'Initial snapshot session',
          project: 'gladeai/glade-board',
          status: 'running',
          updatedAt: nowIso,
          capabilities: {
            transcript: true,
            stream: true,
            reply: false,
            approvals: false,
          },
        }
        yield { type: 'session_upserted', session: s1 }
        yield { type: 'cursor', cursor: 'cur-1', at: nowIso }

        await new Promise((r) => setTimeout(r, 80))
        if (opts.signal?.aborted) return

        const s2: SessionSummary = {
          ref: { machineId: mid, host: 'claude-code', nativeId: 'sess-2' },
          hostLabel: 'Claude Code',
          title: 'Live delta session',
          project: 'gladeai/glade-board',
          status: 'idle',
          updatedAt: nowIso,
          capabilities: {
            transcript: true,
            stream: true,
            reply: false,
            approvals: false,
          },
        }
        yield { type: 'session_upserted', session: s2 }
        yield { type: 'session_removed', ref: s1.ref }
        yield { type: 'cursor', cursor: 'cur-2', at: nowIso }

        await new Promise<void>((resolve) => {
          if (opts.signal?.aborted) {
            resolve()
            return
          }
          opts.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          })
        })
      }

      const supPromise = runSupervisedWorkers({
        boardUrl,
        rootDir: dir,
        configPath,
        binaryPath: '/nonexistent',
        channel: 'delegation/',
        skipDoctor: true,
        disableFleetUpdate: true,
        reprobeIntervalMs: 60_000,
        sessionPresenceMinPublishIntervalMs: 0,
        signal: ac.signal,
        watchSessions: fakeWatch,
      })

      const remoteBridge = createBoardSessionBridge(clientBoard)
      const deadline = Date.now() + 5_000
      let sawLiveDelta = false
      while (Date.now() < deadline) {
        const listed = await remoteBridge.listRemoteSessions({
          localMachineId: 'other:observer',
        })
        const ids = listed.sessions.map((s) => s.ref.nativeId)
        if (ids.includes('sess-2') && !ids.includes('sess-1')) {
          sawLiveDelta = true
          break
        }
        await new Promise((r) => setTimeout(r, 40))
      }

      ac.abort()
      await supPromise

      assert.equal(watchCalls.length, 1)
      assert.equal(
        sawLiveDelta,
        true,
        'supervisor must publish snapshot and apply session_upserted + session_removed deltas from watchSessions()',
      )
    } finally {
      if (prevBoardUrl === undefined) delete process.env.BOARD_URL
      else process.env.BOARD_URL = prevBoardUrl
      if (prevBoardToken === undefined) delete process.env.BOARD_TOKEN
      else process.env.BOARD_TOKEN = prevBoardToken
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('hardens TS backstop scrubbing, tiered presence + tombstone, schema validation, bounded gunzip, and RPC error/idempotency', async () => {
    // 1. Expanded TS scrubber (A1-A3): PKCS#8 + unterminated PEM, cloud/provider tokens, nested turn fields
    const pkcs8 =
      '-----BEGIN PRIVATE KEY-----\nMIIEvgIBADAN\n-----END PRIVATE KEY-----'
    const unterminated = '-----BEGIN PRIVATE KEY-----\nMIIEvgTRUNCATED'
    assert.equal(scrubSecretsFromText(pkcs8), '[REDACTED_PRIVATE_KEY]')
    assert.equal(scrubSecretsFromText(unterminated), '[REDACTED_PRIVATE_KEY]')
    const multi = scrubSecretsFromText(
      [
        'AKIAIOSFODNN7EXAMPLE',
        'postgres://u:supersecret@db.example.com/app',
        'github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz0123456789',
        'sk_live_51H7xYz1234567890abcdef',
        '{"authorization": "Bearer secret-bearer-val-12345"}',
      ].join('\n'),
    )
    assert.doesNotMatch(
      multi,
      /AKIAIOSFODNN7EXAMPLE|supersecret|github_pat_11|sk_live_51H7|secret-bearer-val/,
    )
    assert.match(multi, /postgres:\/\/u:\[REDACTED\]@db\.example\.com\/app/)

    const scrubbedPage = scrubTranscriptPage({
      ref: { machineId: 'mac:A', host: 'claude-code', nativeId: 's1' },
      turns: [
        {
          id: 't1',
          role: 'work',
          author: 'Claude',
          at: '2026-12-24T00:00:00.000Z',
          text: 'ok',
          work: {
            headline: 'Key AKIAIOSFODNN7EXAMPLE',
            startedAt: '2026-12-24T00:00:00.000Z',
            stepCount: 1,
            steps: [
              {
                id: 's1',
                kind: 'command',
                label: 'curl sk-proj-1234567890abcdef1234567890',
                detail: 'postgres://u:pwsecret@host/db',
                at: '2026-12-24T00:00:00.000Z',
              },
            ],
          },
          question: {
            pending: false,
            items: [
              {
                question: 'Use AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGqeQe?',
                options: ['Yes'],
                answer: 'glpat-abcdefghijklmnopqrstuvwx',
              },
            ],
          },
          meta: { command: 'export api_key=mysecretvalue123456' },
        },
      ],
      hasMore: false,
      updatedAt: '2026-12-24T00:00:00.000Z',
    })
    const serializedPage = JSON.stringify(scrubbedPage)
    assert.doesNotMatch(
      serializedPage,
      /AKIAIOSFODNN7EXAMPLE|sk-proj-1234|pwsecret|AIzaSyDaGm|glpat-abc|mysecretvalue123456/,
    )

    // 2. Tiered presence (A4), updatedAt desc sort before 40-cap, and tombstone (A9)
    const posted: { channel: string; text: string }[] = []
    const nowMs = Date.parse('2026-12-24T20:00:00.000Z')
    const nowIso = new Date(nowMs).toISOString()
    const baseCap = {
      transcript: true,
      stream: false,
      reply: false,
      approvals: false,
    }
    const unsortedSessions: SessionSummary[] = Array.from(
      { length: 45 },
      (_, i) => ({
        ref: {
          machineId: 'mac:Local',
          host: 'claude-code',
          nativeId: `s-${String(i).padStart(2, '0')}`,
        },
        hostLabel: 'Claude Code',
        title: `Title ${i} AKIAIOSFODNN7EXAMPLE`,
        summary: 'Sensitive prompt summary',
        statusDetail: 'Sensitive AskUserQuestion',
        project: i === 44 ? 'gladeai/glade-board' : 'acme-merger-dd',
        status: 'idle',
        updatedAt: new Date(nowMs - (45 - i) * 1_000).toISOString(),
        capabilities: baseCap,
      }),
    )
    const presenceBoard = {
      async post(channel: string, input: { text: string }) {
        posted.push({ channel, text: input.text })
        return { id: `m_${posted.length}` }
      },
    } as unknown as VercelBoard

    await publishMachineSessionPresence(presenceBoard, {
      machineId: 'mac:Local',
      sessions: unsortedSessions,
      share: 'summaries',
      nowMs,
    })
    assert.equal(posted.length, 1)
    assert.doesNotMatch(posted[0]!.text, /AKIAIOSFODNN7EXAMPLE/)
    assert.doesNotMatch(posted[0]!.text, /Sensitive prompt summary/)
    assert.doesNotMatch(posted[0]!.text, /Sensitive AskUserQuestion/)
    assert.doesNotMatch(posted[0]!.text, /acme-merger-dd/)
    // Newest session (s-44, canonical org/repo slug) must survive the 40-cap
    assert.match(posted[0]!.text, /s-44/)
    assert.match(posted[0]!.text, /gladeai\/glade-board/)

    await publishSessionPresenceTombstone(presenceBoard, {
      machineId: 'mac:Local',
      nowMs,
    })
    assert.equal(posted.length, 2)
    assert.match(posted[1]!.text, /"ttlMs":\s*1000/)
    assert.match(posted[1]!.text, /"sessions":\s*\[\]/)

    // 3. Remote presence validation: rejects future-dated pinning, unknown versions, and ref.machineId mismatch (A5, C3)
    const evilBoard = {
      async me() {
        return {
          actor: 'user:owner',
          principal: 'user:owner',
          kind: 'person',
          profile: null,
        }
      },
      channel(ch: string) {
        return {
          async messages() {
            if (ch === SESSIONS_PRESENCE_CHANNEL) {
              return {
                messages: [
                  // Future server createdAt (>60s) -> rejected
                  {
                    id: 'm_future',
                    createdAt: '9999-01-01T00:00:00.000Z',
                    editedAt: null,
                    from: null,
                    by: {
                      actor: 'user:owner',
                      principal: 'user:owner',
                      profile: null,
                    },
                    blocks: [
                      {
                        schema: 'glade.sessions',
                        version: 1,
                        data: {
                          machineId: 'win:Peer',
                          publishedAt: '9999-01-01T00:00:00.000Z',
                          ttlMs: 300_000,
                          sessions: [],
                        },
                      },
                    ],
                  },
                  // Wrong schema version (v3) -> rejected
                  {
                    id: 'm_v3',
                    createdAt: nowIso,
                    editedAt: null,
                    from: null,
                    by: {
                      actor: 'user:owner',
                      principal: 'user:owner',
                      profile: null,
                    },
                    blocks: [
                      {
                        schema: 'glade.sessions',
                        version: 3,
                        data: {
                          machineId: 'win:Peer',
                          publishedAt: nowIso,
                          ttlMs: 300_000,
                          sessions: [],
                        },
                      },
                    ],
                  },
                  // Valid frame whose client publishedAt is fake 9999 but server createdAt is valid
                  {
                    id: 'm_valid',
                    createdAt: nowIso,
                    editedAt: null,
                    from: null,
                    by: {
                      actor: 'user:owner',
                      principal: 'user:owner',
                      profile: null,
                    },
                    blocks: [
                      {
                        schema: 'glade.sessions',
                        version: 1,
                        data: {
                          machineId: 'win:Peer',
                          publishedAt: nowIso,
                          ttlMs: 300_000,
                          sessions: [
                            {
                              ref: {
                                machineId: 'win:Peer',
                                host: 'codex',
                                nativeId: 'ok-1',
                              },
                              hostLabel: 'Codex',
                              title: 'Peer title with AKIAIOSFODNN7EXAMPLE',
                              status: 'idle',
                              updatedAt: nowIso,
                              capabilities: baseCap,
                            },
                          ],
                        },
                      },
                    ],
                  },
                  // Mismatched ref.machineId -> rejected by schema
                  {
                    id: 'm_mismatch',
                    createdAt: nowIso,
                    editedAt: null,
                    from: null,
                    by: {
                      actor: 'user:owner',
                      principal: 'user:owner',
                      profile: null,
                    },
                    blocks: [
                      {
                        schema: 'glade.sessions',
                        version: 1,
                        data: {
                          machineId: 'win:Other',
                          publishedAt: nowIso,
                          ttlMs: 300_000,
                          sessions: [
                            {
                              ref: {
                                machineId: 'win:Spoofed',
                                host: 'codex',
                                nativeId: 'bad-1',
                              },
                              hostLabel: 'Codex',
                              title: 'Bad',
                              status: 'idle',
                              updatedAt: nowIso,
                              capabilities: baseCap,
                            },
                          ],
                        },
                      },
                    ],
                  },
                ],
              }
            }
            if (ch === SESSIONS_TRIAGE_CHANNEL) {
              return {
                messages: [
                  {
                    id: 't_1',
                    createdAt: new Date(nowMs - 5_000).toISOString(),
                    editedAt: null,
                    from: null,
                    by: {
                      actor: 'user:owner',
                      principal: 'user:owner',
                      profile: null,
                    },
                    blocks: [
                      {
                        schema: 'glade.session-triage',
                        version: 1,
                        data: {
                          ref: {
                            machineId: 'mac:A',
                            host: 'codex',
                            nativeId: 'same-id',
                          },
                          archived: true,
                          archivedAtUpdatedAt: nowIso,
                          recordedAt: '9999-01-01T00:00:00.000Z',
                        },
                      },
                    ],
                  },
                  {
                    id: 't_2',
                    createdAt: nowIso,
                    editedAt: null,
                    from: null,
                    by: {
                      actor: 'user:owner',
                      principal: 'user:owner',
                      profile: null,
                    },
                    blocks: [
                      {
                        schema: 'glade.session-triage',
                        version: 1,
                        data: {
                          ref: {
                            machineId: 'mac:A',
                            host: 'codex',
                            nativeId: 'same-id',
                          },
                          archived: false,
                          archivedAtUpdatedAt: nowIso,
                          recordedAt: nowIso,
                        },
                      },
                    ],
                  },
                  {
                    id: 't_3',
                    createdAt: nowIso,
                    editedAt: null,
                    from: null,
                    by: {
                      actor: 'user:owner',
                      principal: 'user:owner',
                      profile: null,
                    },
                    blocks: [
                      {
                        schema: 'glade.session-triage',
                        version: 1,
                        data: {
                          ref: {
                            machineId: 'win:B',
                            host: 'codex',
                            nativeId: 'same-id',
                          },
                          archived: true,
                          archivedAtUpdatedAt: nowIso,
                          recordedAt: nowIso,
                        },
                      },
                    ],
                  },
                ],
              }
            }
            return { messages: [] }
          },
        }
      },
    } as unknown as VercelBoard

    const bridge = createBoardSessionBridge(evilBoard)
    const remote = await bridge.listRemoteSessions({
      localMachineId: 'mac:Local',
      nowMs,
    })
    assert.equal(remote.sessions.length, 1)
    assert.equal(remote.sessions[0]!.ref.nativeId, 'ok-1')
    // Receive-side backstop scrubbing
    assert.doesNotMatch(remote.sessions[0]!.title, /AKIAIOSFODNN7EXAMPLE/)

    // Triage keyed by machineId:host:nativeId and ordered by server createdAt (not fake 9999 recordedAt)
    const triage = await bridge.readTriageMap!()
    assert.equal(triage.size, 2)
    assert.equal(triage.get('mac:A:codex:same-id')?.archived, false)
    assert.equal(triage.get('win:B:codex:same-id')?.archived, true)

    // 4. Bounded gunzip rejects decompression bomb where actual uncompressed exceeds declared/cap (A6)
    const bombPlain = Buffer.alloc(64 * 1024, 'A')
    const bombGz = gzipSync(bombPlain)
    const bombSha = createHash('sha256').update(bombGz).digest('hex')
    let lastReqId = ''
    const bombBoard = {
      async me() {
        return {
          actor: 'user:owner',
          principal: 'user:owner',
          kind: 'person',
          profile: null,
        }
      },
      async post(_ch: string, input: { text: string }) {
        const m = input.text.match(/"requestId":"([^"]+)"/)
        lastReqId = m?.[1] ?? ''
        return { id: 'thr_bomb' }
      },
      async thread() {
        return {
          replies: [
            {
              id: 'rep_bomb',
              re: 'thr_bomb',
              createdAt: nowIso,
              editedAt: null,
              from: null,
              by: {
                actor: 'user:owner',
                principal: 'user:owner',
                profile: null,
              },
              blocks: [
                {
                  schema: 'glade.session-transcript-page',
                  version: 1,
                  data: {
                    requestId: lastReqId,
                    machineId: 'win:Peer',
                    status: 'ok',
                    attachment: {
                      id: 'att_bomb',
                      encoding: 'gzip+json',
                      sha256: bombSha,
                      compressedBytes: bombGz.byteLength,
                      // Lies about uncompressedBytes (declares 100 bytes, expands to 64 KiB)
                      uncompressedBytes: 100,
                    },
                    respondedAt: nowIso,
                  },
                },
              ],
            },
          ],
        }
      },
      async download() {
        return new Response(bombGz, { status: 200 })
      },
    } as unknown as VercelBoard

    const bombBridge = createBoardSessionBridge(bombBoard, {
      rpcTimeoutMs: 1_000,
      pollIntervalMs: 10,
    })
    const bombRes = await bombBridge.readRemoteTranscript({
      machineId: 'win:Peer',
      host: 'codex',
      nativeId: 's-1',
    })
    assert.equal(bombRes.status, 'error')
    assert.match(bombRes.reason, /decompression failed|size/i)

    // 5. RPC serving: fixed error code (never leaks raw stderr) + Board-backed idempotency + fail-closed missing createdAt (A7)
    const rpcReplies: { id: string; text: string }[] = []
    const rpcBoard = {
      async me() {
        return {
          actor: 'user:owner',
          principal: 'user:owner',
          kind: 'person',
          profile: null,
        }
      },
      async reply(id: string, input: { text: string }) {
        rpcReplies.push({ id, text: input.text })
        return { id: `rep_${rpcReplies.length}` }
      },
      async thread(id: string) {
        if (id === 'm_already_replied') {
          return {
            replies: [
              {
                id: 'rep_prev',
                re: 'm_already_replied',
                createdAt: nowIso,
                editedAt: null,
                from: null,
                by: {
                  actor: 'user:owner',
                  principal: 'user:owner',
                  profile: null,
                },
                blocks: [
                  {
                    schema: 'glade.session-transcript-page',
                    version: 1,
                    data: {
                      requestId: 'req-dup',
                      machineId: 'mac:Local',
                      status: 'not_found',
                      respondedAt: nowIso,
                    },
                  },
                ],
              },
            ],
          }
        }
        return { replies: [] }
      },
      channel() {
        return {
          async messages() {
            return {
              messages: [
                // Missing server createdAt -> must fail closed even though requestedAt is fresh
                {
                  id: 'm_no_created',
                  editedAt: null,
                  from: null,
                  by: {
                    actor: 'user:owner',
                    principal: 'user:owner',
                    profile: null,
                  },
                  blocks: [
                    {
                      schema: 'glade.session-transcript-request',
                      version: 1,
                      data: {
                        requestId: 'req-no-created',
                        targetMachineId: 'mac:Local',
                        host: 'fake',
                        nativeId: 's1',
                        limit: 10,
                        requestedAt: nowIso,
                      },
                    },
                  ],
                },
                // Already answered on Board thread (simulating restart with fresh Set)
                {
                  id: 'm_already_replied',
                  createdAt: nowIso,
                  editedAt: null,
                  from: null,
                  by: {
                    actor: 'user:owner',
                    principal: 'user:owner',
                    profile: null,
                  },
                  blocks: [
                    {
                      schema: 'glade.session-transcript-request',
                      version: 1,
                      data: {
                        requestId: 'req-dup',
                        targetMachineId: 'mac:Local',
                        host: 'fake',
                        nativeId: 's1',
                        limit: 10,
                        requestedAt: nowIso,
                      },
                    },
                  ],
                },
                // Triggers local error with sensitive stderr -> must map to fixed 'read_failed'
                {
                  id: 'm_err',
                  createdAt: nowIso,
                  editedAt: null,
                  from: null,
                  by: {
                    actor: 'user:owner',
                    principal: 'user:owner',
                    profile: null,
                  },
                  blocks: [
                    {
                      schema: 'glade.session-transcript-request',
                      version: 1,
                      data: {
                        requestId: 'req-err',
                        targetMachineId: 'mac:Local',
                        host: 'fake',
                        nativeId: 's1',
                        limit: 10,
                        requestedAt: nowIso,
                      },
                    },
                  ],
                },
              ],
            }
          },
        }
      },
    } as unknown as VercelBoard

    const failingRegistry = createSessionRegistry({
      machineId: 'mac:Local',
      localProviders: [
        {
          host: 'fake',
          hostLabel: 'Fake',
          capabilities: baseCap,
          async listSessions() {
            return []
          },
          async readTranscript() {
            return {
              status: 'error',
              reason: 'rusqlite panic at /private/secret/db.sqlite',
            }
          },
        },
      ],
    })

    const answered = new Set<string>()
    const handled = await handlePendingSessionRpcRequests(rpcBoard, {
      machineId: 'mac:Local',
      share: 'transcripts',
      registry: failingRegistry,
      answeredRequestIds: answered,
      nowMs,
    })
    assert.equal(handled, 1)
    assert.equal(rpcReplies.length, 1)
    assert.equal(rpcReplies[0]!.id, 'm_err')
    assert.match(rpcReplies[0]!.text, /"error":\s*"read_failed"/)
    assert.doesNotMatch(rpcReplies[0]!.text, /\/private\/secret\/db\.sqlite/)

    // 6. Delegated worker env check recognizes GLADE_DESKTOP_SHIM_SOCKET
    assert.equal(
      isDelegatedWorkerEnv({ GLADE_DESKTOP_SHIM_SOCKET: '/tmp/shim.sock' }),
      true,
    )
    assert.equal(isDelegatedWorkerEnv({}), false)
  })

  it('publishes and reads owner-scoped glade.focus-deck@1 snapshots with revision precedence', async () => {
    const messages: Array<{
      id: string
      createdAt: string
      editedAt: null
      from: null
      by: { actor: string; principal: string; profile: null }
      blocks: Array<{ schema: string; version: number; data: unknown }>
    }> = []
    const postedChannels: string[] = []
    const mockBoard = {
      async me() {
        return {
          actor: 'user:owner',
          principal: 'user:owner',
          kind: 'person',
          profile: null,
        }
      },
      async post(channel: string, input: { text: string; noSync?: boolean }) {
        assert.equal(input.noSync, true)
        postedChannels.push(channel)
        const match = input.text.match(/```[^\n]*\n([\s\S]+?)\n```/)
        const data = JSON.parse(match![1]!) as unknown
        messages.unshift({
          id: `m_fd_${messages.length + 1}`,
          createdAt: new Date(
            Date.now() + messages.length * 1000,
          ).toISOString(),
          editedAt: null,
          from: null,
          by: { actor: 'user:owner', principal: 'user:owner', profile: null },
          blocks: [{ schema: 'glade.focus-deck', version: 1, data }],
        })
        return { id: messages[0]!.id }
      },
      channel() {
        return {
          async messages() {
            return { messages }
          },
        }
      },
    } as unknown as VercelBoard

    const bridge = createBoardSessionBridge(mockBoard)
    assert.equal(await bridge.readFocusDeck!(), null)

    await bridge.publishFocusDeck!({
      revision: 2,
      visions: [{ id: 'v1', title: 'Unified Console' }],
      clusters: [
        {
          id: 'c1',
          title: 'Console & Broker',
          cognitiveFrame: 'Keep scanning calm.',
          visionIds: ['v1'],
          projectKeys: ['gladeai/glade-board', 'gladeai/workbench'],
          domain: 'personal',
          state: 'active',
          lastActiveAt: '2026-12-27T18:00:00.000Z',
          updatedAt: '2026-12-27T18:00:00.000Z',
        },
      ],
      clusterAssignments: { 'vscode-copilot:s1': 'c1' },
      watchpoints: [],
      updatedAt: '2026-12-27T18:00:00.000Z',
      updatedByMachineId: 'mac:Local',
    })

    // Older revision posted afterwards must not overwrite higher revision.
    await bridge.publishFocusDeck!({
      revision: 1,
      visions: [],
      clusters: [],
      clusterAssignments: {},
      watchpoints: [],
      updatedAt: '2026-12-27T17:00:00.000Z',
      updatedByMachineId: 'win:Desktop',
    })

    assert.deepEqual(postedChannels, [
      'sessions/focus-deck',
      'sessions/focus-deck',
    ])
    const latest = await bridge.readFocusDeck!()
    assert.equal(latest?.revision, 2)
    assert.equal(latest?.clusters[0]?.id, 'c1')
    assert.equal(latest?.clusterAssignments['vscode-copilot:s1'], 'c1')
  })
})
