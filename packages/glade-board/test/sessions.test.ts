import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import type { Board as VercelBoard } from '@vercel/board'
import {
  createCopilotProvider,
  createSessionRegistry,
  handlePendingSessionRpcRequests,
  inspectCopilotTailStatus,
  parseAntigravityTranscriptJsonl,
  parseCodexRolloutJsonl,
  parseCopilotEventsJsonl,
  publishMachineSessionPresence,
  scrubSecretsFromText,
  SESSIONS_PRESENCE_CHANNEL,
  SESSIONS_RPC_CHANNEL,
} from '../src/sessions.ts'
import { parseTargetsConfig } from '../src/targets.ts'

describe('sessions providers and Board remoting', () => {
  it('parses [sessions].share in targets.toml', () => {
    const cfg = parseTargetsConfig(`
[sessions]
share = "transcripts"
`)
    assert.equal(cfg.sessions?.share, 'transcripts')
    assert.throws(
      () => parseTargetsConfig(`[sessions]\nshare = "everything"\n`),
      /Invalid \[sessions\]\.share/,
    )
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
        return { principal: 'user:owner', kind: 'person' }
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
                  by: { principal: 'user:owner', profile: 'work-astra' },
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
                  by: { principal: 'user:owner', profile: null },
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
                local: { cwd: '/Users/private/repo' },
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
    assert.doesNotMatch(posted[0]?.text ?? '', /\/Users\/private\/repo/)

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
})
