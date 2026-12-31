import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  board as createVercelBoard,
  type Board as VercelBoard,
} from '@vercel/board'
import { local as localBoardBackend } from '@vercel/board/backend-local'
import {
  gladeAssignmentV1Schema,
  gladeReviewV1Schema,
  MAX_TAINT_SOURCES,
} from '@gladeai/glade-board-protocol/collaboration'
import {
  SESSION_READER_PROFILE,
  type SessionEndingProjection,
  type SessionRegistry,
} from '@gladeai/glade-board-protocol/sessions'
import { ensureCollaborationSchemas } from '../src/index.ts'
import {
  detectDelegatedWorkerFence,
  handleBoardMcpToolCall,
  hardenMcpTranscriptPage,
  isDelegatedWorkerCwd,
  isDelegatedWorkerProcessLine,
  listBoardMcpTools,
  MAX_MCP_RESPONSE_CHARS,
  MAX_MCP_TURN_CHARS,
  McpSessionTaintTracker,
} from '../src/mcp.ts'
import { isOwnerProfileRecord } from '../src/records.ts'
import {
  createBoardSessionBridge,
  handlePendingSessionRpcRequests,
  publishMachineSessionPresence,
  SESSIONS_RPC_CHANNEL,
} from '../src/sessions.ts'
import { loadTargetsConfig } from '../src/targets.ts'
import { listBoardThreads } from '../src/threads.ts'

async function startHttpBoard(ownerPrincipal = 'vercel:user:owner') {
  const serverBoard = createVercelBoard({
    backend: localBoardBackend({ memory: true }),
    authenticate: async () => ({
      kind: 'person' as const,
      id: ownerPrincipal,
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
  const prevUrl = process.env.BOARD_URL
  const prevToken = process.env.BOARD_TOKEN
  process.env.BOARD_URL = `http://127.0.0.1:${port}/api/board`
  process.env.BOARD_TOKEN = 'test-token'
  const client = createVercelBoard()
  await ensureCollaborationSchemas(client)
  return {
    board: client,
    boardUrl: `http://127.0.0.1:${port}/api/board`,
    async close() {
      if (prevUrl === undefined) delete process.env.BOARD_URL
      else process.env.BOARD_URL = prevUrl
      if (prevToken === undefined) delete process.env.BOARD_TOKEN
      else process.env.BOARD_TOKEN = prevToken
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe('RFC 0010: Agent-Facing MCP Session Tools', () => {
  it('parses [sessions].agent_reads in targets.toml with default "off" and fail-closed validation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'glade-rfc0010-toml-'))
    try {
      const defPath = join(dir, 'default.toml')
      writeFileSync(defPath, '[sessions]\nshare = "transcripts"\n')
      const defCfg = await loadTargetsConfig(defPath)
      assert.equal(defCfg.sessions?.share, 'transcripts')
      assert.equal(defCfg.sessions?.agentReads, 'off')

      const okPath = join(dir, 'ok.toml')
      writeFileSync(
        okPath,
        '[sessions]\nshare = "transcripts"\nagent_reads = "summaries"\n',
      )
      const okCfg = await loadTargetsConfig(okPath)
      assert.equal(okCfg.sessions?.agentReads, 'summaries')

      const badPath = join(dir, 'bad.toml')
      writeFileSync(
        badPath,
        '[sessions]\nshare = "transcripts"\nagent_reads = "all"\n',
      )
      await assert.rejects(
        () => loadTargetsConfig(badPath),
        /Invalid \[sessions\]\.agent_reads/,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('separates session-reader profile from human owner on sessions/rpc, enforces agent_reads, and rate-limits', async () => {
    const srv = await startHttpBoard()
    try {
      const nowIso = new Date().toISOString()
      const baseCap = {
        transcript: true,
        stream: false,
        reply: false,
        approvals: false,
      }
      const fakeRegistry: SessionRegistry = {
        machineId: 'win:Desktop',
        async listSessions() {
          return {
            sessions: [
              {
                ref: {
                  machineId: 'win:Desktop',
                  host: 'claude-code',
                  nativeId: 'sess-win-1',
                },
                hostLabel: 'Claude Code',
                title: 'Debug linker failure',
                project: 'example/app',
                status: 'idle',
                summary: 'Free-text prompt summary',
                statusDetail: 'Waiting on prompt',
                updatedAt: nowIso,
                capabilities: baseCap,
                local: { cwd: 'C:\\src\\app' },
              },
            ],
            diagnostics: [],
          }
        },
        async readTranscript(_refOrHost, _nidOrOpts, maybeOpts) {
          const opts = typeof _nidOrOpts === 'object' ? _nidOrOpts : maybeOpts
          const turns = [
            {
              id: 't1',
              role: 'user' as const,
              author: 'User',
              at: nowIso,
              text: 'Check build',
            },
            ...(opts?.includeActivity !== false
              ? [
                  {
                    id: 't2',
                    role: 'work' as const,
                    author: 'Claude Code',
                    at: nowIso,
                    text: 'Ran cargo build',
                  },
                ]
              : []),
            {
              id: 't3',
              role: 'assistant' as const,
              author: 'Claude Code',
              at: nowIso,
              text: 'Missing linker flag.',
            },
          ]
          return {
            status: 'ok',
            page: {
              ref: {
                machineId: 'win:Desktop',
                host: 'claude-code',
                nativeId: 'sess-win-1',
              },
              turns,
              hasMore: false,
              updatedAt: nowIso,
            },
          }
        },
      }

      const listed = await fakeRegistry.listSessions()

      // 1. share="transcripts", agentReads="off" -> human Workbench sees peer, agent MCP hides peer & RPC refuses with agent_reads_disabled
      await publishMachineSessionPresence(srv.board, {
        machineId: 'win:Desktop',
        sessions: listed.sessions,
        share: 'transcripts',
        agentReads: 'off',
      })

      const humanBridge = createBoardSessionBridge(srv.board, {
        rpcTimeoutMs: 2_000,
        pollIntervalMs: 20,
      })
      const agentBridge = createBoardSessionBridge(srv.board, {
        rpcTimeoutMs: 2_000,
        pollIntervalMs: 20,
        requestProfile: SESSION_READER_PROFILE,
        requestedBy: {
          kind: 'agent',
          host: 'codex',
          machineId: 'mac:Laptop',
          sessionId: 'lead-1',
        },
      })

      const humanPeers = await humanBridge.listRemoteSessions({
        localMachineId: 'mac:Laptop',
      })
      assert.equal(humanPeers.sessions.length, 1)

      const agentPeersOff = await agentBridge.listRemoteSessions({
        localMachineId: 'mac:Laptop',
      })
      assert.equal(agentPeersOff.sessions.length, 0)

      const answered = new Set<string>()
      let currentAgentReads: 'off' | 'summaries' | 'transcripts' = 'off'
      let rateLimit = 20
      const serveOnce = () =>
        handlePendingSessionRpcRequests(srv.board, {
          machineId: 'win:Desktop',
          share: 'transcripts',
          agentReads: currentAgentReads,
          agentReadRateLimit: rateLimit,
          registry: fakeRegistry,
          answeredRequestIds: answered,
        })
      const runWithServer = async <T>(call: Promise<T>): Promise<T> => {
        let done = false
        const poller = (async () => {
          while (!done) {
            await serveOnce()
            if (!done) await new Promise((r) => setTimeout(r, 15))
          }
        })()
        try {
          return await call
        } finally {
          done = true
          await poller
        }
      }

      // Human read succeeds even when agentReads="off"
      const humanRead = await runWithServer(
        humanBridge.readRemoteTranscript({
          machineId: 'win:Desktop',
          host: 'claude-code',
          nativeId: 'sess-win-1',
        }),
      )
      assert.equal(humanRead.status, 'ok')
      assert.equal(humanRead.page.turns.length, 3)

      // Agent read is refused with agent_reads_disabled
      const agentRefused = await runWithServer(
        agentBridge.readRemoteTranscript({
          machineId: 'win:Desktop',
          host: 'claude-code',
          nativeId: 'sess-win-1',
        }),
      )
      assert.equal(agentRefused.status, 'refused')
      assert.equal(agentRefused.reason, 'agent_reads_disabled')

      // 2. agentReads="summaries" -> agent sees peer with summaries-tier redaction, RPC still refuses
      currentAgentReads = 'summaries'
      await publishMachineSessionPresence(srv.board, {
        machineId: 'win:Desktop',
        sessions: listed.sessions,
        share: 'transcripts',
        agentReads: 'summaries',
      })
      const agentPeersSummaries = await agentBridge.listRemoteSessions({
        localMachineId: 'mac:Laptop',
      })
      assert.equal(agentPeersSummaries.sessions.length, 1)
      assert.equal(agentPeersSummaries.sessions[0]!.summary, undefined)
      assert.equal(agentPeersSummaries.sessions[0]!.statusDetail, undefined)

      // 3. agentReads="transcripts" + tight rate limit (2) -> 2 succeed, 3rd returns rate_limited
      currentAgentReads = 'transcripts'
      rateLimit = 2
      const r1 = await runWithServer(
        agentBridge.readRemoteTranscript(
          {
            machineId: 'win:Desktop',
            host: 'claude-code',
            nativeId: 'sess-win-1',
          },
          { includeActivity: false },
        ),
      )
      assert.equal(r1.status, 'ok')
      assert.equal(r1.page.turns.length, 2)
      assert.ok(r1.page.turns.every((t) => t.role !== 'work'))

      const r2 = await runWithServer(
        agentBridge.readRemoteTranscript({
          machineId: 'win:Desktop',
          host: 'claude-code',
          nativeId: 'sess-win-1',
        }),
      )
      assert.equal(r2.status, 'ok')

      const r3 = await runWithServer(
        agentBridge.readRemoteTranscript({
          machineId: 'win:Desktop',
          host: 'claude-code',
          nativeId: 'sess-win-1',
        }),
      )
      assert.equal(r3.status, 'refused')
      assert.equal(r3.reason, 'rate_limited')

      // Verify sessions/rpc carries server-stamped by.profile === 'session-reader' and requestedBy
      const rpcMsgs = await srv.board
        .channel(SESSIONS_RPC_CHANNEL)
        .messages({ limit: 20 })
      const agentReq = rpcMsgs.messages.find(
        (m) => m.by?.profile === SESSION_READER_PROFILE,
      )
      assert.ok(agentReq, 'expected session-reader profile stamped on Board')

      // isOwnerProfileRecord rejects other profiles and foreign principals
      const owner = {
        actor: 'vercel:user:owner',
        principal: 'vercel:user:owner',
        kind: 'person',
      }
      assert.equal(
        isOwnerProfileRecord(
          {
            id: 'm1',
            re: null,
            editedAt: null,
            deleted: false,
            from: null,
            by: {
              actor: 'vercel:user:owner+session-reader',
              principal: 'vercel:user:owner',
              profile: 'session-reader',
            },
          },
          owner,
          'session-reader',
        ),
        true,
      )
      assert.equal(
        isOwnerProfileRecord(
          {
            id: 'm2',
            re: null,
            editedAt: null,
            deleted: false,
            from: null,
            by: {
              actor: 'vercel:user:owner+work-astra',
              principal: 'vercel:user:owner',
              profile: 'work-astra',
            },
          },
          owner,
          'session-reader',
        ),
        false,
      )
    } finally {
      await srv.close()
    }
  })

  it('hardens MCP session_list & session_read payloads (strip local, omit work, 4k/32k caps, provenance envelope, drop after)', async () => {
    const nowIso = new Date().toISOString()
    const hugeText = 'X'.repeat(MAX_MCP_TURN_CHARS + 1_500)
    const manyTurns = Array.from({ length: 14 }, (_, i) => ({
      id: `t-${i}`,
      role: i % 3 === 0 ? ('work' as const) : ('assistant' as const),
      author: 'Claude Code',
      at: nowIso,
      text:
        i === 13
          ? `Key ghp_1234567890abcdefghij1234567890 ${hugeText}`
          : `Turn ${i} ${'Y'.repeat(3_800)}`,
    }))

    const fakeRegistry: SessionRegistry = {
      machineId: 'mac:Local',
      async listSessions() {
        return {
          sessions: [
            {
              ref: {
                machineId: 'mac:Local',
                host: 'claude-code',
                nativeId: 'sess-local-probe',
              },
              hostLabel: 'Claude Code',
              title: 'Headless probe',
              nonInteractive: true,
              status: 'failed',
              updatedAt: nowIso,
              capabilities: {
                transcript: true,
                stream: false,
                reply: false,
                approvals: false,
              },
              local: { cwd: '/srv/private/secret-checkout' },
            },
            {
              ref: {
                machineId: 'mac:Local',
                host: 'claude-code',
                nativeId: 'sess-local-1',
              },
              hostLabel: 'Claude Code',
              title: 'Secret key AKIAIOSFODNN7EXAMPLE in title',
              project: 'example/app',
              status: 'idle',
              ending: {
                activity: 'ended',
                lastTurnOutcome: 'failed',
                evidence: {
                  source: 'claude_jsonl',
                  recordedAt: nowIso,
                  supersedesPriorTurns: true,
                },
                blocker: {
                  kind: 'retry_loop',
                  summary: 'AKIAIOSFODNN7EXAMPLE at /srv/private/repo',
                  retryCount: 3,
                },
              },
              updatedAt: nowIso,
              capabilities: {
                transcript: true,
                stream: false,
                reply: false,
                approvals: false,
              },
              local: {
                cwd: '/srv/private/secret-checkout',
                workspacePaths: [
                  '/srv/private/secret-checkout',
                  '/srv/private/secondary-root',
                ],
                workspaceFile: '/srv/private/stack.code-workspace',
                nativeHref: 'claude://local',
              },
              projects: ['example/app', 'example/exo3'],
            },
          ],
          diagnostics: [],
        }
      },
      async readTranscript() {
        return {
          status: 'ok',
          page: {
            ref: {
              machineId: 'mac:Local',
              host: 'claude-code',
              nativeId: 'sess-local-1',
            },
            turns: manyTurns,
            hasMore: true,
            nextCursor: 'byte:42',
            updatedAt: nowIso,
          },
        }
      },
    }

    // 1. session_list matches internal local.cwd on project filter, then strips local & scrubs title
    const listed = (await handleBoardMcpToolCall(
      'session_list',
      { project: 'secret-checkout', status: 'failed' },
      {
        allowSessionTools: true,
        machineId: 'mac:Local',
        sessionRegistry: fakeRegistry,
      },
    )) as {
      count: number
      sessions: {
        title: string
        local?: unknown
        ending?: SessionEndingProjection
      }[]
    }
    assert.equal(listed.count, 1)
    assert.equal(listed.sessions[0]!.local, undefined)
    assert.equal(listed.sessions[0]!.ending?.lastTurnOutcome, 'failed')

    // Secondary workspace root & wire-safe projects[] both match project filter while keeping local stripped
    const bySecondaryRoot = (await handleBoardMcpToolCall(
      'session_list',
      { project: 'secondary-root' },
      {
        allowSessionTools: true,
        machineId: 'mac:Local',
        sessionRegistry: fakeRegistry,
      },
    )) as {
      count: number
      sessions: { local?: unknown; projects?: readonly string[] }[]
    }
    assert.equal(bySecondaryRoot.count, 1)
    assert.equal(bySecondaryRoot.sessions[0]!.local, undefined)
    assert.deepEqual(bySecondaryRoot.sessions[0]!.projects, [
      'example/app',
      'example/exo3',
    ])

    const bySecondarySlug = (await handleBoardMcpToolCall(
      'session_list',
      { project: 'example/exo3' },
      {
        allowSessionTools: true,
        machineId: 'mac:Local',
        sessionRegistry: fakeRegistry,
      },
    )) as { count: number }
    assert.equal(bySecondarySlug.count, 1)
    assert.equal(listed.sessions[0]!.ending?.blocker?.retryCount, 3)
    assert.doesNotMatch(JSON.stringify(listed), /AKIAIOSFODNN7EXAMPLE|private/)

    // 2. session_read rejects deprecated "after" cursor
    const badAfter = (await handleBoardMcpToolCall(
      'session_read',
      { host: 'claude-code', nativeId: 'sess-local-1', after: 'byte:10' },
      {
        allowSessionTools: true,
        machineId: 'mac:Local',
        sessionRegistry: fakeRegistry,
      },
    )) as { status: string; code: string }
    assert.equal(badAfter.status, 'refused')
    assert.equal(badAfter.code, 'invalid_arguments')

    // 3. session_read omits work by default, scrubs secrets, enforces 4k/turn and 32k/response caps, and wraps untrusted envelope
    const tracker = new McpSessionTaintTracker()
    const readRes = (await handleBoardMcpToolCall(
      'session_read',
      { host: 'claude-code', nativeId: 'sess-local-1' },
      {
        allowSessionTools: true,
        machineId: 'mac:Local',
        sessionRegistry: fakeRegistry,
        taintTracker: tracker,
      },
    )) as ReturnType<typeof hardenMcpTranscriptPage>
    assert.equal(readRes.status, 'ok')
    assert.equal(readRes.untrusted, true)
    assert.equal(readRes.includeActivity, false)
    assert.equal(readRes.truncated, true)
    // Dropping older turns for MAX_MCP_RESPONSE_CHARS must mark hasMore=true and omit stale nextCursor
    assert.equal(readRes.hasMore, true)
    assert.equal(readRes.nextCursor, undefined)
    assert.deepEqual(readRes.source, {
      machineId: 'mac:Local',
      host: 'claude-code',
      nativeId: 'sess-local-1',
    })
    assert.ok(readRes.turns.every((t) => t.role !== 'work'))
    assert.ok(readRes.turns.every((t) => t.text.length <= MAX_MCP_TURN_CHARS))
    assert.ok(JSON.stringify(readRes.turns).length <= MAX_MCP_RESPONSE_CHARS)
    const newest = readRes.turns.at(-1)!
    assert.doesNotMatch(newest.text, /ghp_123456/)
    assert.match(newest.text, /\[REDACTED\]/)

    // Question turns and work checklist titles are also bounded within MAX_MCP_TURN_CHARS
    const oversizedQuestion = hardenMcpTranscriptPage(
      {
        ref: {
          machineId: 'mac:Local',
          host: 'claude-code',
          nativeId: 'sess-q',
        },
        turns: [
          {
            id: 'q1',
            role: 'question',
            author: 'Agent',
            at: nowIso,
            text: 'Pick one',
            question: {
              pending: false,
              items: Array.from({ length: 10 }, (_, idx) => ({
                question: `Q${idx}: ${'q'.repeat(1500)}`,
                options: ['a'.repeat(500), 'b'.repeat(500)],
                answer: 'c'.repeat(1500),
              })),
            },
          },
        ],
        hasMore: false,
        updatedAt: nowIso,
      },
      false,
    )
    assert.equal(oversizedQuestion.truncated, true)
    assert.ok(
      JSON.stringify(oversizedQuestion.turns[0]!.question).length <=
        MAX_MCP_TURN_CHARS + 1024,
    )

    // Taint tracker recorded foreign session (and caps at MAX_TAINT_SOURCES)
    for (let i = 0; i < MAX_TAINT_SOURCES + 3; i++) {
      tracker.record({
        machineId: 'win:Desktop',
        host: 'codex',
        nativeId: `foreign-${i}`,
      })
    }
    const snap = tracker.snapshot()
    assert.ok(snap)
    assert.equal(snap.ingestedForeignTranscript, true)
    assert.equal(snap.sources.length, MAX_TAINT_SOURCES)
    assert.equal(snap.omittedSources, 4)

    // Reading own session when bound via GLADE_ORIGIN_HOST + GLADE_ORIGIN_SESSION_ID does NOT taint
    const selfTracker = new McpSessionTaintTracker()
    selfTracker.record(
      { machineId: 'mac:Local', host: 'codex', nativeId: 'my-own-chat' },
      { machineId: 'mac:Local', host: 'codex', sessionId: 'my-own-chat' },
    )
    assert.equal(selfTracker.snapshot(), undefined)
  })

  it('validates TranscriptTaintV1 on glade.assignment@1 & glade.review@1 and projects it onto listBoardThreads', async () => {
    const taint = {
      ingestedForeignTranscript: true as const,
      sources: [
        {
          machineId: 'win:Desktop',
          host: 'claude-code',
          nativeId: 'sess-win-1',
        },
      ],
    }

    const assignCheck = gladeAssignmentV1Schema['~standard'].validate({
      assignmentId: 'assign-taint-1',
      origin: { kind: 'agent', host: 'codex', label: 'Fix build' },
      reviewer: 'coordinator',
      transcriptTaint: taint,
      project: { name: 'example/app' },
      target: { profile: 'worker-a', constraints: {} },
      guidance: { artifactDigest: 'local', revision: 'v1' },
      brief: { promptHash: 'sha256:abc', summary: 'Fix build' },
      reviewPolicy: 'independent_review',
    })
    assert.ok(!('issues' in assignCheck) || !assignCheck.issues)

    // Empty transcriptTaint.sources must fail schema validation (minItems: 1)
    const emptyTaintCheck = gladeAssignmentV1Schema['~standard'].validate({
      assignmentId: 'assign-taint-empty',
      origin: { kind: 'agent', host: 'codex', label: 'Fix build' },
      reviewer: 'coordinator',
      transcriptTaint: { ingestedForeignTranscript: true, sources: [] },
      project: { name: 'example/app' },
      target: { profile: 'worker-a', constraints: {} },
      guidance: { artifactDigest: 'local', revision: 'v1' },
      brief: { promptHash: 'sha256:abc', summary: 'Fix build' },
      reviewPolicy: 'independent_review',
    })
    assert.ok('issues' in emptyTaintCheck && emptyTaintCheck.issues?.length)

    const reviewCheck = gladeReviewV1Schema['~standard'].validate({
      assignmentId: 'assign-taint-1',
      contributionId: 'c1',
      verdictMessageId: 'v1',
      decision: 'accepted',
      notes: 'Looks good',
      transcriptTaint: taint,
    })
    assert.ok(!('issues' in reviewCheck) || !reviewCheck.issues)

    // Verify listBoardThreads projects transcriptTaint cleanly
    const mockBoard = {
      tasks: {
        async list() {
          return {
            tasks: [
              {
                message: {
                  id: 'thr-taint-1',
                  channel: 'delegation/example-app',
                  text: 'Fix build',
                  createdAt: '2026-12-25T00:00:00.000Z',
                  task: { state: 'ready', for: 'worker-a' },
                  blocks: [
                    {
                      schema: 'glade.assignment',
                      version: 1,
                      data: {
                        assignmentId: 'assign-taint-1',
                        origin: { kind: 'agent', host: 'codex', label: 'Fix' },
                        reviewer: 'coordinator',
                        transcriptTaint: taint,
                        project: { name: 'example/app' },
                        target: { profile: 'worker-a', constraints: {} },
                      },
                    },
                  ],
                },
                replies: 0,
                last: null,
              },
            ],
          }
        },
      },
    } as unknown as VercelBoard

    const threads = await listBoardThreads(mockBoard, { state: 'open' })
    assert.equal(threads.length, 1)
    assert.deepEqual(threads[0]!.transcriptTaint, taint)
    // Reviewer stays 'coordinator' (factual provenance only, never forced to 'human')
    assert.equal(threads[0]!.reviewer, 'coordinator')
  })

  it('enforces multi-signal delegated-worker fencing (env, cwd, ancestor)', async () => {
    // Clean interactive lead -> tools exposed
    const clean = detectDelegatedWorkerFence({
      env: {},
      cwd: '/tmp/interactive-project',
      hasGladeWorkerAncestor: false,
    })
    assert.equal(clean.fenced, false)
    assert.ok(
      listBoardMcpTools({
        env: {},
        cwd: '/tmp/interactive-project',
        hasGladeWorkerAncestor: false,
      }).some((t) => t.name === 'session_read'),
    )

    // Env signal
    const envFenced = detectDelegatedWorkerFence({
      env: { GLADE_DELEGATED_WORKER: '1' },
      cwd: '/tmp/interactive-project',
      hasGladeWorkerAncestor: false,
    })
    assert.equal(envFenced.fenced, true)
    assert.deepEqual(envFenced.signals, ['env'])

    // Cwd signal (even when Codex stripped env vars)
    assert.equal(
      isDelegatedWorkerCwd('/var/data/glade-board/worktrees/assign-123', {}),
      true,
    )
    assert.equal(
      isDelegatedWorkerCwd('/custom/board-root/runs/assign-456', {
        GLADE_BOARD_HOME: '/custom/board-root',
      }),
      true,
    )
    const cwdFenced = detectDelegatedWorkerFence({
      env: {},
      cwd: '/var/data/glade-board/worktrees/assign-123',
      hasGladeWorkerAncestor: false,
    })
    assert.equal(cwdFenced.fenced, true)
    assert.deepEqual(cwdFenced.signals, ['cwd'])
    assert.ok(
      !listBoardMcpTools({
        env: {},
        cwd: '/var/data/glade-board/worktrees/assign-123',
        hasGladeWorkerAncestor: false,
      }).some((t) => t.name === 'session_read'),
    )

    // Ancestor process line matching covers both glade-worker and managed glade-board runner subcommands
    assert.equal(
      isDelegatedWorkerProcessLine('/opt/bin/glade-worker codex run'),
      true,
    )
    assert.equal(
      isDelegatedWorkerProcessLine(
        '/opt/bin/glade-board codex run --task t.md',
      ),
      true,
    )
    assert.equal(
      isDelegatedWorkerProcessLine(
        '/opt/bin/glade-board claude run --task t.md',
      ),
      true,
    )
    assert.equal(
      isDelegatedWorkerProcessLine('/opt/bin/glade-board mcp'),
      false,
    )
    assert.equal(
      isDelegatedWorkerProcessLine(
        '/bin/bash -c "GLADE_WORKER_BIN=/opt/bin/glade-worker node --test"',
      ),
      false,
    )
    assert.equal(isDelegatedWorkerProcessLine('node /app/server.js'), false)

    // Ancestor process signal (even when both env and cwd are neutral)
    const ancestorFenced = detectDelegatedWorkerFence({
      env: {},
      cwd: '/tmp/interactive-project',
      hasGladeWorkerAncestor: true,
    })
    assert.equal(ancestorFenced.fenced, true)
    assert.deepEqual(ancestorFenced.signals, ['ancestor'])

    const refused = (await handleBoardMcpToolCall(
      'session_list',
      {},
      {
        env: {},
        cwd: '/tmp/interactive-project',
        hasGladeWorkerAncestor: true,
      },
    )) as { status: string; code: string }
    assert.equal(refused.status, 'refused')
    assert.equal(refused.code, 'delegated_worker_fenced')

    // Fail-closed when requestProfile is configured on a Board client lacking raw.as()
    const noAsBridge = createBoardSessionBridge(
      {
        async post() {
          throw new Error('must not post on unprofiled raw owner handle')
        },
        async read() {
          return { messages: [] }
        },
      } as unknown as VercelBoard,
      {
        requestProfile: SESSION_READER_PROFILE,
      },
    )
    const noAsRes = await noAsBridge.readRemoteTranscript({
      machineId: 'win:Desktop',
      host: 'claude-code',
      nativeId: 'sess-1',
    })
    assert.equal(noAsRes.status, 'error')
    assert.match(noAsRes.reason, /scoped profile/)
  })
})
