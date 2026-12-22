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
import { ensureCollaborationSchemas } from '../src/index.ts'
import {
  cleanAntigravityUserInput,
  createBoardSessionBridge,
  createClaudeCodeProvider,
  createCopilotProvider,
  createSessionRegistry,
  handlePendingSessionRpcRequests,
  IncrementalJsonlStore,
  inspectClaudeCodeTailStatus,
  inspectCopilotTailStatus,
  paginateLocalTranscriptTurns,
  parseAntigravityTranscriptJsonl,
  parseClaudeCodeJsonl,
  parseCodexRolloutJsonl,
  parseCopilotEventsJsonl,
  parseGitHubSlugFromOriginUrl,
  publishMachineSessionPresence,
  redactSessionSummaryForWire,
  scrubSecretsFromText,
  SESSIONS_PRESENCE_CHANNEL,
  SESSIONS_RPC_CHANNEL,
  type IndexedTurn,
  type SessionSummary,
} from '../src/sessions.ts'
import { loadTargetsConfig } from '../src/targets.ts'

describe('sessions providers and Board remoting', () => {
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

  it('parses Antigravity, Codex, and Copilot transcripts cleanly', () => {
    const ag = parseAntigravityTranscriptJsonl(
      [
        JSON.stringify({
          type: 'USER_INPUT',
          created_at: '2026-12-17T00:00:00Z',
          content: '<USER_REQUEST>\nHello\n</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-17T00:00:02Z',
          content: 'Hi there!',
        }),
      ].join('\n'),
    )
    assert.equal(ag.length, 2)
    assert.equal(ag[0]?.text, 'Hello')
    assert.equal(ag[1]?.text, 'Hi there!')

    const cx = parseCodexRolloutJsonl(
      [
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-17T00:00:00Z',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ text: '# AGENTS.md instructions\nignore me' }],
          },
        }),
        JSON.stringify({
          type: 'response_item',
          timestamp: '2026-12-17T00:00:01Z',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ text: 'Ship it' }],
          },
        }),
      ].join('\n'),
    )
    assert.equal(cx.length, 1)
    assert.equal(cx[0]?.text, 'Ship it')

    const cp = parseCopilotEventsJsonl(
      [
        JSON.stringify({
          type: 'user.message',
          id: 'u1',
          timestamp: '2026-12-17T00:00:00Z',
          data: { content: 'Fix the build' },
        }),
        JSON.stringify({
          type: 'tool.execution_start',
          timestamp: '2026-12-17T00:00:01Z',
          data: {
            toolCallId: 'c1',
            toolName: 'bash',
            arguments: { command: 'pnpm test', description: 'Run unit tests' },
          },
        }),
        JSON.stringify({
          type: 'tool.execution_complete',
          timestamp: '2026-12-17T00:00:02Z',
          data: { toolCallId: 'c1', success: true },
        }),
        JSON.stringify({
          type: 'assistant.message',
          timestamp: '2026-12-17T00:00:03Z',
          data: { messageId: 'a1', content: 'Tests are green.' },
        }),
      ].join('\n'),
    )
    assert.equal(cp.length, 3)
    assert.equal(cp[0]?.role, 'user')
    assert.equal(cp[1]?.role, 'work')
    assert.equal(cp[1]?.work?.steps[0]?.label, 'Run unit tests')
    assert.equal(cp[2]?.role, 'assistant')
  })

  it('discovers Copilot sessions from session-store.db and detects pending permission prompts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-copilot-test-'))
    try {
      const db = new DatabaseSync(join(dir, 'session-store.db'))
      db.exec(`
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
      const nowIso = new Date().toISOString()
      db.prepare(
        `INSERT INTO sessions (id, cwd, repository, branch, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'sess-1',
        '/tmp/demo',
        'gladeai/glade-board',
        'main',
        'Audit session provider',
        nowIso,
        nowIso,
      )
      db.close()

      const stateDir = join(dir, 'session-state', 'sess-1')
      mkdirSync(stateDir, { recursive: true })
      const eventsPath = join(stateDir, 'events.jsonl')
      writeFileSync(
        eventsPath,
        [
          JSON.stringify({
            type: 'user.message',
            id: 'u1',
            timestamp: nowIso,
            data: { content: 'Check deployment' },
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

      const tail = inspectCopilotTailStatus(eventsPath)
      assert.equal(tail.status, 'awaiting_input')
      assert.match(tail.statusDetail ?? '', /deployProd/)

      const provider = createCopilotProvider({ copilotDir: dir })
      const listed = await provider.listSessions()
      assert.equal(listed.length, 1)
      assert.equal(listed[0]?.host, 'copilot')
      assert.equal(listed[0]?.project, 'gladeai/glade-board')
      assert.equal(listed[0]?.status, 'awaiting_input')

      const page = await provider.readTranscript('sess-1')
      assert.equal(page.status, 'ok')
      assert.equal(page.page.turns[0]?.text, 'Check deployment')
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

  it('parses Claude Code JSONL transcripts including work blocks, AskUserQuestion answers, and error filtering', () => {
    const turns = parseClaudeCodeJsonl(
      [
        JSON.stringify({
          type: 'api-request-blob',
          timestamp: '2026-12-18T00:00:00Z',
          blob: 'x'.repeat(2048),
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u-meta',
          isMeta: true,
          timestamp: '2026-12-18T00:00:01Z',
          message: { role: 'user', content: 'Output token limit hit. Resume.' },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u-sidechain',
          isSidechain: true,
          timestamp: '2026-12-18T00:00:01Z',
          message: { role: 'user', content: 'Sidechain prompt' },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u-1',
          timestamp: '2026-12-18T00:00:02Z',
          message: {
            role: 'user',
            content:
              '<system-reminder>internal note</system-reminder>\nAdd session remoting tests',
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-1',
          timestamp: '2026-12-18T00:00:03Z',
          message: {
            role: 'assistant',
            model: 'claude-opus-5-5',
            content: [
              { type: 'thinking', thinking: 'Let me inspect the files' },
              { type: 'text', text: 'Checking the test suite first.' },
              {
                type: 'tool_use',
                id: 'tu-read',
                name: 'Read',
                input: { file_path: '/srv/demo/app/src/index.ts' },
              },
              {
                type: 'tool_use',
                id: 'tu-bash',
                name: 'Bash',
                input: {
                  command: 'pnpm test',
                  description: 'Run package tests',
                },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u-tr',
          timestamp: '2026-12-18T00:00:04Z',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'tu-read', content: 'ok' },
              { type: 'tool_result', tool_use_id: 'tu-bash', content: 'pass' },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-ask',
          timestamp: '2026-12-18T00:00:05Z',
          message: {
            role: 'assistant',
            model: 'claude-opus-5-5',
            content: [
              {
                type: 'tool_use',
                id: 'tu-ask',
                name: 'AskUserQuestion',
                input: {
                  questions: [
                    {
                      question:
                        'Which channel should carry remote transcripts?',
                      options: [
                        { label: 'sessions/rpc' },
                        { label: 'delegation/control' },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: 'u-ans',
          timestamp: '2026-12-18T00:00:06Z',
          message: {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu-ask',
                content: JSON.stringify({
                  answers: {
                    'Which channel should carry remote transcripts?':
                      'sessions/rpc',
                  },
                }),
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'assistant',
          uuid: 'a-final',
          timestamp: '2026-12-18T00:00:07Z',
          message: {
            role: 'assistant',
            model: 'claude-opus-5-5',
            content: [{ type: 'text', text: 'Done and verified.' }],
          },
        }),
      ].join('\n'),
    )

    assert.equal(turns.length, 5)
    assert.equal(turns[0]?.role, 'user')
    assert.equal(turns[0]?.text, 'Add session remoting tests')
    assert.equal(turns[1]?.role, 'assistant')
    assert.equal(turns[1]?.text, 'Checking the test suite first.')
    assert.equal(turns[2]?.role, 'work')
    assert.equal(turns[2]?.work?.stepCount, 2)
    assert.equal(turns[2]?.work?.steps[0]?.kind, 'read')
    assert.equal(turns[2]?.work?.steps[1]?.kind, 'command')
    assert.equal(turns[2]?.work?.steps[1]?.label, 'Run package tests')
    assert.equal(turns[3]?.role, 'question')
    assert.equal(turns[3]?.question?.pending, false)
    assert.equal(turns[3]?.question?.items[0]?.answer, 'sessions/rpc')
    assert.equal(turns[4]?.role, 'assistant')
    assert.equal(turns[4]?.text, 'Done and verified.')
  })

  it('discovers Claude Code sessions, inspects tail status, handles large files, and blocks traversal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-claude-test-'))
    try {
      const projDir = join(dir, 'projects', '-srv-demo-glade-board')
      mkdirSync(projDir, { recursive: true })
      const nowIso = new Date().toISOString()

      // 1. Large session (> 200 KiB telemetry blobs between head and tail) waiting on AskUserQuestion
      const askPath = join(projDir, 'sess-ask-1.jsonl')
      const bigBlob = JSON.stringify({
        type: 'api-request-blob',
        timestamp: nowIso,
        payload: 'b'.repeat(90_000),
      })
      writeFileSync(
        askPath,
        [
          JSON.stringify({
            type: 'user',
            uuid: 'u1',
            cwd: '/srv/demo/glade-board',
            timestamp: nowIso,
            message: { role: 'user', content: 'Refactor session discovery' },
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

      // 2. Failed session (API error at tail)
      const failPath = join(projDir, 'sess-fail-2.jsonl')
      writeFileSync(
        failPath,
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

      // 3. Noise: Board worker run directory + pure sidechain file + nested subagent file (all skipped)
      writeFileSync(
        join(projDir, 'sess-worker-noise.jsonl'),
        JSON.stringify({
          type: 'user',
          uuid: 'u-w',
          cwd: '/srv/home/.local/share/glade-board/runs/run-123',
          timestamp: nowIso,
          message: { role: 'user', content: 'Worker task' },
        }) + '\n',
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
      const subDir = join(projDir, 'sess-ask-1', 'subagents')
      mkdirSync(subDir, { recursive: true })
      writeFileSync(
        join(subDir, 'nested-agent.jsonl'),
        JSON.stringify({
          type: 'user',
          uuid: 'u-sub',
          cwd: '/srv/demo/glade-board',
          timestamp: nowIso,
          message: { role: 'user', content: 'Nested subagent' },
        }) + '\n',
      )

      const tail = inspectClaudeCodeTailStatus(askPath)
      assert.equal(tail.status, 'awaiting_input')
      assert.match(tail.statusDetail ?? '', /Proceed with migration/)

      const provider = createClaudeCodeProvider({
        claudeDir: dir,
        gitRepoResolver: (cwd) =>
          cwd.endsWith('glade-board') ? 'gladeai/glade-board' : undefined,
      })

      const listed = await provider.listSessions()
      assert.equal(listed.length, 2)
      const askSummary = listed.find((s) => s.nativeId === 'sess-ask-1')
      const failSummary = listed.find((s) => s.nativeId === 'sess-fail-2')
      assert.ok(askSummary)
      assert.equal(askSummary.host, 'claude-code')
      assert.equal(askSummary.project, 'gladeai/glade-board')
      assert.equal(askSummary.model, 'claude-opus-5-5')
      assert.equal(askSummary.status, 'awaiting_input')
      assert.equal(askSummary.title, 'Refactor session discovery')

      assert.ok(failSummary)
      assert.equal(failSummary.status, 'failed')
      assert.equal(failSummary.model, undefined)

      const page = await provider.readTranscript('sess-ask-1', { limit: 2 })
      assert.equal(page.status, 'ok')
      assert.equal(page.page.turns.length, 2)
      assert.equal(page.page.turns[1]?.role, 'question')
      assert.equal(page.page.turns[1]?.question?.pending, true)
      assert.equal(page.page.hasMore, true)
      assert.ok(page.page.nextCursor?.startsWith('byte:'))

      const older = await provider.readTranscript('sess-ask-1', {
        limit: 5,
        before: page.page.nextCursor,
      })
      assert.equal(older.status, 'ok')
      assert.equal(older.page.turns.length, 1)
      assert.equal(older.page.turns[0]?.text, 'Refactor session discovery')

      const traversal = await provider.readTranscript('../escape')
      assert.equal(traversal.status, 'not_found')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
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
        localProviders: [
          createClaudeCodeProvider({
            claudeDir: dir,
            gitRepoResolver: () => 'gladeai/glade-board',
          }),
        ],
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

  it('keeps parallel Antigravity turns with repeated step indices distinct across appends', () => {
    const entries = ['First', 'Second'].map((content) =>
      JSON.stringify({
        step_index: 7,
        type: 'PLANNER_RESPONSE',
        content,
        tool_calls: [{ name: 'read_file' }],
      }),
    )
    const initial = parseAntigravityTranscriptJsonl(entries[0]!)
    const turns = parseAntigravityTranscriptJsonl(entries.join('\n'))
    assert.equal(new Set(turns.map((turn) => turn.id)).size, 4)
    assert.deepEqual(turns.slice(0, initial.length), initial)
  })

  it('parses Antigravity work blocks, quotes, image uploads, errors, and ask_question turns', () => {
    const sample = [
      JSON.stringify({
        step_index: '1',
        type: 'USER_INPUT',
        created_at: '2026-12-16T20:00:00Z',
        content:
          '<USER_REQUEST>\nFix the bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: '2',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-16T20:00:05Z',
        content: '',
        tool_calls: [
          {
            name: 'update_focus',
            args: { focus: '"Fixing Specimen 4 topbar collision"' },
          },
          { name: 'read_file', args: { Path: '"/projects/example/foo.ts"' } },
        ],
      }),
      JSON.stringify({
        step_index: '3',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-16T20:00:10Z',
        content: 'Fixed it in **foo.ts**.',
      }),
      JSON.stringify({
        step_index: '4',
        type: 'ERROR_MESSAGE',
        created_at: '2026-12-16T20:00:15Z',
        error: 'timeout awaiting response headers',
      }),
    ].join('\n')

    const turns = parseAntigravityTranscriptJsonl(sample)
    assert.equal(turns.length, 4)
    assert.equal(turns[0]?.role, 'user')
    assert.equal(turns[0]?.text, 'Fix the bug')
    assert.equal(turns[1]?.role, 'work')
    assert.equal(turns[1]?.status, 'completed')
    assert.equal(turns[1]?.work?.headline, 'Fixing Specimen 4 topbar collision')
    assert.equal(turns[1]?.work?.steps.length, 2)
    assert.equal(turns[2]?.role, 'assistant')
    assert.equal(turns[2]?.text, 'Fixed it in **foo.ts**.')
    assert.equal(turns[3]?.role, 'system')
    assert.equal(turns[3]?.status, 'failed')

    // Trailing work block stays running when session is active
    const runningSample = [
      JSON.stringify({
        step_index: '1',
        type: 'USER_INPUT',
        created_at: '2026-12-16T20:00:00Z',
        content: '<USER_REQUEST>\nFix it before merging\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: '2',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-16T20:00:02Z',
        content: '',
        tool_calls: [
          {
            name: 'update_focus',
            args: { focus: '"Fixing topbar collision"' },
          },
        ],
      }),
    ].join('\n')
    const runningTurns = parseAntigravityTranscriptJsonl(runningSample, {
      isRunning: true,
    })
    assert.equal(runningTurns.length, 2)
    assert.equal(runningTurns[1]?.role, 'work')
    assert.equal(runningTurns[1]?.status, 'running')
    assert.equal(runningTurns[1]?.work?.endedAt, undefined)

    assert.equal(
      cleanAntigravityUserInput(
        '<USER_REQUEST></USER_REQUEST><ADDITIONAL_METADATA>The user has uploaded 2 image(s):</ADDITIONAL_METADATA>',
      ),
      '*[Uploaded 2 images]*',
    )

    // Preserves mid-message @[Quote] text blocks as structured segments
    const quotedSample = JSON.stringify({
      step_index: '9',
      type: 'USER_INPUT',
      created_at: '2026-12-16T20:05:00Z',
      content: `<USER_REQUEST>\nyeah that's fine. @[Quote] Why is describe a function?\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n@[Quote] is a [Text Block]:\ndescribe: () => string\n</ADDITIONAL_METADATA>`,
    })
    const quotedTurns = parseAntigravityTranscriptJsonl(quotedSample)
    assert.equal(quotedTurns.length, 1)
    assert.equal(quotedTurns[0]?.segments?.length, 2)
    assert.equal(quotedTurns[0]?.segments?.[0]?.text, "yeah that's fine.")
    assert.equal(quotedTurns[0]?.segments?.[1]?.quote, 'describe: () => string')
    assert.equal(
      quotedTurns[0]?.segments?.[1]?.text,
      'Why is describe a function?',
    )

    // Renders ask_question tool calls as structured question turns with answers (and pending when unanswered)
    const askSample = [
      JSON.stringify({
        step_index: '10',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-16T20:10:00Z',
        content: '',
        tool_calls: [
          {
            name: 'ask_question',
            args: {
              questions: JSON.stringify([
                {
                  question: 'How should we finalize Stage 0?',
                  options: ['(Recommended) Option A', 'Option B'],
                },
              ]),
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: '11',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-16T20:11:00Z',
        content: 'Created At: ...\nA1: (Recommended) Option A',
      }),
      JSON.stringify({
        step_index: '12',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-16T20:12:00Z',
        content: '',
        tool_calls: [
          {
            name: 'ask_question',
            args: {
              questions: JSON.stringify([
                {
                  question: 'Last steering check?',
                  options: ['Option 1', 'Option 2'],
                },
              ]),
            },
          },
        ],
      }),
    ].join('\n')

    const askTurns = parseAntigravityTranscriptJsonl(askSample, {
      isRunning: true,
    })
    assert.equal(askTurns.length, 2)
    assert.equal(askTurns[0]?.role, 'question')
    assert.equal(askTurns[0]?.question?.pending, false)
    assert.equal(
      askTurns[0]?.question?.items[0]?.answer,
      '(Recommended) Option A',
    )
    assert.equal(askTurns[1]?.role, 'question')
    assert.equal(askTurns[1]?.question?.pending, true)
    assert.equal(askTurns[1]?.question?.items[0]?.options.length, 2)
  })

  it('extracts GitHub owner/repo slugs from SSH and HTTPS origin URLs', () => {
    assert.equal(
      parseGitHubSlugFromOriginUrl('git@github.com:gladeai/agent-plugins.git'),
      'gladeai/agent-plugins',
    )
    assert.equal(
      parseGitHubSlugFromOriginUrl('https://github.com/vercel/ai-gateway.git'),
      'vercel/ai-gateway',
    )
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

    // Appending a new turn does not shift earlier cursors and is returned via `after: tailCursor`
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

    // Malformed cursor fails explicitly
    const bad = paginateLocalTranscriptTurns(
      'antigravity',
      'conv-1',
      all,
      '2026-12-16T20:00:04Z',
      { before: 'garbage' },
    )
    assert.equal(bad.status, 'error')
  })

  it('tails large JSONL files incrementally by byte offset without re-parsing prior bytes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-jsonl-tail-'))
    try {
      const filePath = join(dir, 'transcript.jsonl')
      let fedLines = 0
      const store = new IncrementalJsonlStore<{ turns: IndexedTurn[] }>(
        {
          createState: () => ({ turns: [] }),
          feedLine: (state, line, byteOffset) => {
            fedLines += 1
            const obj = JSON.parse(line) as { n: number }
            state.turns.push({
              byteOffset,
              turn: {
                id: `b-${byteOffset}`,
                role: 'assistant',
                author: 'Test',
                at: `2026-12-16T20:00:${String(obj.n).padStart(2, '0')}Z`,
                text: `msg ${obj.n}`,
              },
            })
          },
          snapshot: (state) => state.turns,
        },
        { initialTailBytes: 120 },
      )

      const mkLine = (n: number) => `${JSON.stringify({ n })}\n`
      writeFileSync(filePath, [1, 2, 3].map(mkLine).join(''))

      const p1 = store.readPage(filePath, 'antigravity', 'c1', true, {
        limit: 2,
      })
      assert.equal(p1.status, 'ok')
      assert.deepEqual(
        p1.page.turns.map((t) => t.text),
        ['msg 2', 'msg 3'],
      )
      assert.equal(p1.page.hasMore, true)
      assert.equal(fedLines, 3)

      // Appending a partial line without newline does not corrupt or consume it
      appendFileSync(filePath, '{"n":4')
      const pPartial = store.readPage(filePath, 'antigravity', 'c1', true, {
        limit: 2,
      })
      assert.equal(pPartial.status, 'ok')
      assert.deepEqual(
        pPartial.page.turns.map((t) => t.text),
        ['msg 2', 'msg 3'],
      )
      assert.equal(fedLines, 3)

      // Completing the line feeds ONLY the 1 new line (no re-parse of lines 1..3)
      appendFileSync(filePath, '}\n')
      const p2 = store.readPage(filePath, 'antigravity', 'c1', true, {
        limit: 2,
      })
      assert.equal(p2.status, 'ok')
      assert.deepEqual(
        p2.page.turns.map((t) => t.text),
        ['msg 3', 'msg 4'],
      )
      assert.equal(fedLines, 4)

      // Backward pagination from p1.nextCursor stays valid even after line 4 appended
      const pPrev = store.readPage(filePath, 'antigravity', 'c1', true, {
        limit: 2,
        before: p1.page.nextCursor,
      })
      assert.equal(pPrev.status, 'ok')
      assert.deepEqual(
        pPrev.page.turns.map((t) => t.text),
        ['msg 1'],
      )
      assert.equal(pPrev.page.hasMore, false)

      // Forward `after` from p1.tailCursor returns only line 4
      const pAfter = store.readPage(filePath, 'antigravity', 'c1', true, {
        limit: 10,
        after: p1.page.tailCursor,
      })
      assert.equal(pAfter.status, 'ok')
      assert.deepEqual(
        pAfter.page.turns.map((t) => t.text),
        ['msg 4'],
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
