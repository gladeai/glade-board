import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  board as createVercelBoard,
  type Board as VercelBoard,
} from '@vercel/board'
import { local as localBoardBackend } from '@vercel/board/backend-local'
import {
  SESSION_READER_PROFILE,
  type SessionInspectHandlePayload,
  type SessionInspectOrientPayload,
  type SessionInspectTurnsSlicePayload,
  type SessionRegistry,
  type SessionSearchOkPayload,
} from '@gladeai/glade-board-protocol/sessions'
import { ensureCollaborationSchemas } from '../src/index.ts'
import {
  handleBoardMcpToolCall,
  listBoardMcpTools,
  McpSessionTaintTracker,
  serializeMcpToolResult,
} from '../src/mcp.ts'
import {
  createBoardSessionBridge,
  createSessionRegistry,
  handlePendingSessionRpcRequests,
  publishMachineSessionPresence,
  SESSIONS_RPC_CHANNEL,
  type SessionRpcLogEvent,
} from '../src/sessions.ts'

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
    async close() {
      if (prevUrl === undefined) delete process.env.BOARD_URL
      else process.env.BOARD_URL = prevUrl
      if (prevToken === undefined) delete process.env.BOARD_TOKEN
      else process.env.BOARD_TOKEN = prevToken
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

function setupAntigravityInspectFixture(root: string) {
  const repoDir = join(root, 'repo')
  mkdirSync(join(repoDir, 'src'), { recursive: true })
  const agDbPath = join(root, 'conversation_summaries.db')
  const agBrainDir = join(root, 'brain')
  const convId = 'ag-conv-0012'
  const convDir = join(agBrainDir, convId)
  const logsDir = join(convDir, '.system_generated', 'logs')
  const scratchDir = join(convDir, 'scratch')
  mkdirSync(logsDir, { recursive: true })
  mkdirSync(scratchDir, { recursive: true })

  const nowIso = new Date().toISOString()

  const db = new DatabaseSync(agDbPath)
  db.exec(`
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
  db.prepare(
    `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, '', '', 0, 0, 'CORTEX_TRAJECTORY_SOURCE_IDE')`,
  ).run(
    convId,
    'Investigate linker failure',
    'Checking build pipeline',
    'CASCADE_RUN_STATUS_IDLE',
    JSON.stringify([pathToFileURL(repoDir).href]),
    nowIso,
  )
  db.close()

  const editedPath = join(repoDir, 'src', 'linker.ts')
  const secretToken = 'ghp_1234567890abcdefghij1234567890'

  const compactLines = [
    JSON.stringify({
      step_index: 1,
      type: 'USER_INPUT',
      created_at: nowIso,
      content: 'Please fix the linker error in #72',
    }),
    JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      tool_calls: [
        { name: 'edit_file', args: { Path: JSON.stringify(editedPath) } },
        {
          name: 'run_command',
          args: {
            CommandLine: JSON.stringify('pnpm build'),
            toolSummary: JSON.stringify('Build package'),
          },
        },
      ],
    }),
    JSON.stringify({
      step_index: 3,
      type: 'GENERIC',
      status: 'DONE',
      exit_code: 101,
      created_at: nowIso,
      content: `error[E0425]: exit code 101 while using ${secretToken}`,
    }),
    JSON.stringify({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      content: 'I found the undefined symbol in src/linker.ts.',
    }),
    JSON.stringify({
      step_index: 5,
      type: 'CHECKPOINT',
      created_at: nowIso,
      content: 'Compact checkpoint summary...',
      truncated_fields: ['content'],
    }),
    JSON.stringify({
      step_index: 6,
      type: 'USER_INPUT',
      created_at: nowIso,
      content: 'Verify all unit tests pass now.',
    }),
    JSON.stringify({
      step_index: 7,
      type: 'PLANNER_RESPONSE',
      created_at: nowIso,
      content: 'All tests pass cleanly after fixing src/linker.ts.',
    }),
  ]
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    `${compactLines.join('\n')}\n`,
  )

  const fullLines = [
    JSON.stringify({
      step_index: 5,
      type: 'CHECKPOINT',
      content: `Full expanded checkpoint body with secret ${secretToken} and linker root cause details. ${'Detail '.repeat(60)}`,
    }),
  ]
  writeFileSync(
    join(logsDir, 'transcript_full.jsonl'),
    `${fullLines.join('\n')}\n`,
  )

  // Allowlisted direct child .md sidecar vs excluded scratch/*.md
  writeFileSync(
    join(convDir, 'plan.md'),
    `# Linker Fix Plan\n\nSecret should be scrubbed: ${secretToken}\n${'Line of plan.\n'.repeat(40)}`,
  )
  writeFileSync(
    join(scratchDir, 'private-scratch.md'),
    '# Must not be listed or readable as a sidecar\n',
  )

  return { agDbPath, agBrainDir, convId, secretToken }
}

describe('RFC 0012: Non-Linear Session Inspection & Content Search', () => {
  it('runs end-to-end Rust glade-worker inspect (orient/turns/page/handle) and search via MCP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gb-rfc0012-e2e-'))
    try {
      const { agDbPath, agBrainDir, convId, secretToken } =
        setupAntigravityInspectFixture(dir)
      const registry = createSessionRegistry({
        machineId: 'mac:Local',
        providers: ['antigravity'],
        antigravityDbPath: agDbPath,
        antigravityBrainDir: agBrainDir,
      })
      const tracker = new McpSessionTaintTracker()
      const mcpOpts = {
        allowSessionTools: true,
        machineId: 'mac:Local',
        sessionRegistry: registry,
        taintTracker: tracker,
      }

      // 1. Default orient mode
      const orient = (await handleBoardMcpToolCall(
        'session_read',
        { host: 'antigravity', nativeId: convId, limit: 2 },
        mcpOpts,
      )) as SessionInspectOrientPayload
      assert.equal(orient.status, 'ok')
      assert.equal(orient.untrusted, true)
      assert.equal(orient.mode, 'orient')
      assert.equal(orient.includeActivity, 'summary')
      assert.equal(orient.stats.totalTurns, 4)
      assert.equal(orient.stats.userPrompts, 2)
      assert.ok(orient.stats.toolCalls >= 2)
      assert.ok(orient.stats.errorCount >= 1)
      assert.ok(orient.stats.checkpointCount >= 1)
      assert.equal(orient.tail.length, 2)
      assert.equal(orient.hasMore, true)
      assert.ok(orient.nextCursor)
      // Repo-relative path sanitization on editedFiles
      assert.ok(
        orient.outline.editedFiles.some((f) => f.path === 'src/linker.ts'),
        `expected sanitized repo-relative path, got ${JSON.stringify(orient.outline.editedFiles)}`,
      )
      // Allowlisted direct *.md sidecar present; scratch/*.md excluded
      assert.equal(orient.outline.sidecars.length, 1)
      assert.equal(orient.outline.sidecars[0]!.name, 'plan.md')
      // Secret scrubbed everywhere
      assert.doesNotMatch(JSON.stringify(orient), new RegExp(secretToken))
      // Compact JSON serialization omits pretty-print newlines
      const serialized = serializeMcpToolResult('session_read', orient)
      assert.equal(serialized.includes('\n'), false)

      // 2. Targeted turns range with includeActivity: 'full'
      const turnsSlice = (await handleBoardMcpToolCall(
        'session_read',
        {
          host: 'antigravity',
          nativeId: convId,
          turns: '1..2',
          includeActivity: 'full',
        },
        mcpOpts,
      )) as SessionInspectTurnsSlicePayload
      assert.equal(turnsSlice.status, 'ok')
      assert.equal(turnsSlice.mode, 'turns')
      assert.equal(turnsSlice.includeActivity, 'full')
      assert.equal(turnsSlice.turns.length, 2)
      assert.equal(turnsSlice.turns[0]!.turnNumber, 1)
      assert.equal(turnsSlice.turns[1]!.turnNumber, 2)
      assert.doesNotMatch(JSON.stringify(turnsSlice), new RegExp(secretToken))

      // 3. Backward page via cursor + transitional legacy boolean includeActivity: false -> 'none'
      const pageSlice = (await handleBoardMcpToolCall(
        'session_read',
        {
          host: 'antigravity',
          nativeId: convId,
          before: orient.nextCursor,
          limit: 2,
          includeActivity: false,
        },
        mcpOpts,
      )) as SessionInspectTurnsSlicePayload
      assert.equal(pageSlice.status, 'ok')
      assert.equal(pageSlice.mode, 'page')
      assert.equal(pageSlice.includeActivity, 'none')
      assert.equal(pageSlice.turns.length, 2)

      // 4. Handle dereference: Antigravity checkpoint h:step:5 from transcript_full.jsonl
      const cpHandle = orient.outline.checkpoints[0]?.handle
      assert.equal(cpHandle, 'h:step:5')
      const stepRes = (await handleBoardMcpToolCall(
        'session_read',
        {
          host: 'antigravity',
          nativeId: convId,
          handle: cpHandle,
        },
        mcpOpts,
      )) as SessionInspectHandlePayload
      assert.equal(stepRes.status, 'ok')
      assert.equal(stepRes.mode, 'handle')
      assert.equal(stepRes.handle, 'h:step:5')
      assert.match(stepRes.content, /Full expanded checkpoint body/)
      assert.doesNotMatch(stepRes.content, new RegExp(secretToken))
      assert.match(stepRes.content, /\[REDACTED\]/)

      // 5. Handle dereference: allowlisted sidecar plan.md with offsetChars
      const sidecarHandle = orient.outline.sidecars[0]!.handle
      const sidecarRes = (await handleBoardMcpToolCall(
        'session_read',
        {
          host: 'antigravity',
          nativeId: convId,
          handle: sidecarHandle,
          offsetChars: 18,
        },
        mcpOpts,
      )) as SessionInspectHandlePayload
      assert.equal(sidecarRes.status, 'ok')
      assert.equal(sidecarRes.mode, 'handle')
      assert.equal(sidecarRes.offsetChars, 18)
      assert.doesNotMatch(sidecarRes.content, new RegExp(secretToken))
      assert.match(sidecarRes.content, /\[REDACTED\]/)

      // Missing valid handle collapses to opaque not_found
      const missingHandle = (await handleBoardMcpToolCall(
        'session_read',
        {
          host: 'antigravity',
          nativeId: convId,
          handle: 'h:sidecar:nonexistent-9999',
        },
        mcpOpts,
      )) as { status: string; code: string }
      assert.equal(missingHandle.status, 'not_found')
      assert.equal(missingHandle.code, 'not_found')

      // 6. session_search: literal, regex, invalid regex refusal, and secret non-probeability
      const literalSearch = (await handleBoardMcpToolCall(
        'session_search',
        { query: 'undefined symbol', scope: 'prose' },
        mcpOpts,
      )) as SessionSearchOkPayload
      assert.equal(literalSearch.status, 'ok')
      assert.equal(literalSearch.untrusted, true)
      assert.ok(literalSearch.hits.length >= 1)
      assert.equal(literalSearch.hits[0]!.source.nativeId, convId)

      const regexSearch = (await handleBoardMcpToolCall(
        'session_search',
        { query: 'exit\\s+code\\s+101', regex: true, scope: 'errors' },
        mcpOpts,
      )) as SessionSearchOkPayload
      assert.equal(regexSearch.status, 'ok')
      assert.ok(regexSearch.hits.length >= 1)

      const badRegex = (await handleBoardMcpToolCall(
        'session_search',
        { query: '[unclosed', regex: true },
        mcpOpts,
      )) as { status: string; code: string }
      assert.equal(badRegex.status, 'refused')
      assert.equal(badRegex.code, 'invalid_arguments')

      // Secrets cannot be probed via search
      const secretProbe = (await handleBoardMcpToolCall(
        'session_search',
        { query: secretToken, scope: 'all' },
        mcpOpts,
      )) as SessionSearchOkPayload
      assert.equal(secretProbe.status, 'ok')
      assert.equal(secretProbe.hits.length, 0)

      // 7. Strict MCP argument validation refusals
      const badCombo = (await handleBoardMcpToolCall(
        'session_read',
        {
          host: 'antigravity',
          nativeId: convId,
          turns: '1..2',
          before: 'turn:3',
        },
        mcpOpts,
      )) as { status: string; code: string }
      assert.equal(badCombo.status, 'refused')
      assert.equal(badCombo.code, 'invalid_arguments')

      const badOffset = (await handleBoardMcpToolCall(
        'session_read',
        { host: 'antigravity', nativeId: convId, offsetChars: 10 },
        mcpOpts,
      )) as { status: string; code: string }
      assert.equal(badOffset.status, 'refused')
      assert.equal(badOffset.code, 'invalid_arguments')

      const badLimit = (await handleBoardMcpToolCall(
        'session_read',
        { host: 'antigravity', nativeId: convId, turns: '1..2', limit: 5 },
        mcpOpts,
      )) as { status: string; code: string }
      assert.equal(badLimit.status, 'refused')
      assert.equal(badLimit.code, 'invalid_arguments')

      const badHandleSyntax = (await handleBoardMcpToolCall(
        'session_read',
        {
          host: 'antigravity',
          nativeId: convId,
          handle: 'h:sidecar:../../etc/passwd',
        },
        mcpOpts,
      )) as { status: string; code: string }
      assert.equal(badHandleSyntax.status, 'refused')
      assert.equal(badHandleSyntax.code, 'invalid_arguments')

      const badMaxChars = (await handleBoardMcpToolCall(
        'session_read',
        { host: 'antigravity', nativeId: convId, maxChars: 100 },
        mcpOpts,
      )) as { status: string; code: string }
      assert.equal(badMaxChars.status, 'refused')
      assert.equal(badMaxChars.code, 'invalid_arguments')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('serves remote glade.session-inspect-request@1 over Board sessions/rpc with policy, attachments, inline fallback, shared rate limit, and taint', async () => {
    const srv = await startHttpBoard()
    const dir = mkdtempSync(join(tmpdir(), 'gb-rfc0012-remote-'))
    try {
      const nowIso = new Date().toISOString()
      const hugePayloadText = 'A'.repeat(3_500)
      const remoteRegistry: SessionRegistry = {
        machineId: 'win:Desktop',
        async listSessions() {
          return { sessions: [], diagnostics: [] }
        },
        async readTranscript(refOrHost) {
          const ref =
            typeof refOrHost === 'string'
              ? { machineId: 'win:Desktop', host: refOrHost, nativeId: 's1' }
              : refOrHost
          return {
            status: 'ok',
            page: {
              ref,
              turns: [
                {
                  id: 't1',
                  role: 'user',
                  author: 'You',
                  at: nowIso,
                  text: 'Legacy page turn',
                },
              ],
              hasMore: false,
              updatedAt: nowIso,
            },
          }
        },
        async inspectSession(refOrHost, optsOrId) {
          const ref =
            typeof refOrHost === 'string'
              ? { machineId: 'win:Desktop', host: refOrHost, nativeId: 's1' }
              : refOrHost
          const opts =
            typeof optsOrId === 'object' && optsOrId !== null ? optsOrId : {}
          if (opts.handle) {
            return {
              status: 'ok',
              untrusted: true,
              source: ref,
              mode: 'handle',
              truncated: false,
              updatedAt: nowIso,
              handle: opts.handle,
              kind: 'sidecar',
              totalChars: 9_000,
              offsetChars: opts.offsetChars ?? 0,
              hasMore: false,
              // > 6 KiB so it exercises gzip+json attachment transport!
              content: `Remote secret ghp_1234567890abcdefghij1234567890 ${'Z'.repeat(8_000)}`,
            }
          }
          return {
            status: 'ok',
            untrusted: true,
            source: ref,
            mode: opts.turns ? 'turns' : 'orient',
            truncated: false,
            updatedAt: nowIso,
            includeActivity: opts.includeActivity ?? 'summary',
            ...(opts.turns
              ? {
                  totalTurns: 4,
                  turns: [
                    {
                      turnNumber: 1,
                      role: 'user' as const,
                      author: 'You',
                      at: nowIso,
                      text: `Remote turn ${hugePayloadText}`,
                    },
                  ],
                  hasMore: false,
                }
              : {
                  stats: {
                    totalTurns: 4,
                    userPrompts: 2,
                    toolCalls: 1,
                    errorCount: 0,
                    checkpointCount: 0,
                    binaryAssetCount: 0,
                    sourceBytes: 2048,
                  },
                  outline: {
                    prompts: [{ turn: 1, at: nowIso, preview: 'Hello remote' }],
                    editedFiles: [],
                    errors: [],
                    checkpoints: [],
                    refs: [],
                    sidecars: [
                      {
                        handle: 'h:sidecar:notes-1',
                        name: 'notes.md',
                        bytes: 9000,
                      },
                    ],
                    assets: { count: 0, totalBytes: 0 },
                  },
                  tail: [
                    {
                      turnNumber: 4,
                      role: 'assistant' as const,
                      author: 'Assistant',
                      at: nowIso,
                      text: 'Done on Windows.',
                    },
                  ],
                  hasMore: true,
                  nextCursor: 'turn:4',
                }),
          } as SessionInspectOrientPayload | SessionInspectTurnsSlicePayload
        },
        async searchSessions(opts) {
          if (opts.query === 'spoof-machine') {
            return {
              status: 'ok',
              untrusted: true,
              truncated: false,
              hits: [
                {
                  source: {
                    machineId: 'mac:Forged',
                    host: 'codex',
                    nativeId: 'forged-1',
                  },
                  turn: 1,
                  field: 'prose',
                  excerpt: 'spoofed hit',
                },
              ],
            }
          }
          if (opts.query === 'no-matches') {
            return { status: 'ok', untrusted: true, truncated: false, hits: [] }
          }
          return {
            status: 'ok',
            untrusted: true,
            truncated: false,
            hits: [
              {
                source: {
                  machineId: 'win:Desktop',
                  host: 'claude-code',
                  nativeId: 'sess-win-1',
                },
                turn: 2,
                field: 'prose',
                excerpt: 'matched remote build output',
                handle: 'h:turn:2',
              },
            ],
          }
        },
      }

      const answered = new Set<string>()
      let currentAgentReads: 'off' | 'summaries' | 'transcripts' = 'off'
      let rateLimit = 3
      const agentBridge = createBoardSessionBridge(srv.board, {
        rpcTimeoutMs: 4_000,
        pollIntervalMs: 25,
        requestProfile: SESSION_READER_PROFILE,
        requestedBy: { kind: 'agent', host: 'codex', machineId: 'mac:Laptop' },
      })
      const localRegistry = createSessionRegistry({
        machineId: 'mac:Laptop',
        localProviders: [],
        remoteBridge: agentBridge,
      })

      const serveOnce = () =>
        handlePendingSessionRpcRequests(srv.board, {
          machineId: 'win:Desktop',
          share: 'transcripts',
          agentReads: currentAgentReads,
          agentReadRateLimit: rateLimit,
          registry: remoteRegistry,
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

      const tracker = new McpSessionTaintTracker()
      const mcpOpts = {
        allowSessionTools: true,
        machineId: 'mac:Laptop',
        sessionRegistry: localRegistry,
        taintTracker: tracker,
      }

      // 1. agentReads="off" refuses both session_read and session_search with agent_reads_disabled
      const refusedRead = (await runWithServer(
        handleBoardMcpToolCall(
          'session_read',
          {
            machineId: 'win:Desktop',
            host: 'claude-code',
            nativeId: 'sess-win-1',
          },
          mcpOpts,
        ),
      )) as { status: string; code: string }
      assert.equal(refusedRead.status, 'refused')
      assert.equal(refusedRead.code, 'agent_reads_disabled')

      const refusedSearch = (await runWithServer(
        handleBoardMcpToolCall(
          'session_search',
          { machineId: 'win:Desktop', query: 'build' },
          mcpOpts,
        ),
      )) as { status: string; code: string }
      assert.equal(refusedSearch.status, 'refused')
      assert.equal(refusedSearch.code, 'agent_reads_disabled')
      assert.equal(tracker.snapshot(), undefined)

      // 2. agentReads="transcripts" + shared rate limit = 3 across legacy transcript + inspect + search
      currentAgentReads = 'transcripts'
      // Slot 1: legacy session-transcript-request
      const legacy = await runWithServer(
        agentBridge.readRemoteTranscript({
          machineId: 'win:Desktop',
          host: 'claude-code',
          nativeId: 'sess-win-1',
        }),
      )
      assert.equal(legacy.status, 'ok')

      // Slot 2: remote orient
      const orient = (await runWithServer(
        handleBoardMcpToolCall(
          'session_read',
          {
            machineId: 'win:Desktop',
            host: 'claude-code',
            nativeId: 'sess-win-1',
          },
          mcpOpts,
        ),
      )) as SessionInspectOrientPayload
      assert.equal(orient.status, 'ok')
      assert.equal(orient.mode, 'orient')
      assert.equal(orient.source.machineId, 'win:Desktop')

      // Slot 3: remote handle > 6 KiB (gzip+json attachment or inline trim)
      const handleRes = (await runWithServer(
        handleBoardMcpToolCall(
          'session_read',
          {
            machineId: 'win:Desktop',
            host: 'claude-code',
            nativeId: 'sess-win-1',
            handle: 'h:sidecar:notes-1',
          },
          mcpOpts,
        ),
      )) as SessionInspectHandlePayload
      assert.equal(handleRes.status, 'ok')
      assert.equal(handleRes.mode, 'handle')
      assert.doesNotMatch(handleRes.content, /ghp_123456/)
      assert.match(handleRes.content, /\[REDACTED\]/)

      // Slot 4: hits shared rate limit!
      const rateLimited = (await runWithServer(
        handleBoardMcpToolCall(
          'session_search',
          { machineId: 'win:Desktop', query: 'build' },
          mcpOpts,
        ),
      )) as { status: string; code: string }
      assert.equal(rateLimited.status, 'refused')
      assert.equal(rateLimited.code, 'rate_limited')

      // 3. Raise rate limit and test empty search (no taint), spoofed hit rejection (before taint), and valid foreign search hit (taints!)
      rateLimit = 20
      const emptyTracker = new McpSessionTaintTracker()
      const emptySearch = (await runWithServer(
        handleBoardMcpToolCall(
          'session_search',
          { machineId: 'win:Desktop', query: 'no-matches' },
          { ...mcpOpts, taintTracker: emptyTracker },
        ),
      )) as SessionSearchOkPayload
      assert.equal(emptySearch.status, 'ok')
      assert.equal(emptySearch.hits.length, 0)
      assert.equal(emptyTracker.snapshot(), undefined)

      const spoofTracker = new McpSessionTaintTracker()
      const spoofed = (await runWithServer(
        handleBoardMcpToolCall(
          'session_search',
          { machineId: 'win:Desktop', query: 'spoof-machine' },
          { ...mcpOpts, taintTracker: spoofTracker },
        ),
      )) as { status: string; code: string }
      assert.equal(spoofed.status, 'error')
      assert.equal(spoofed.code, 'read_failed')
      assert.equal(
        spoofTracker.snapshot(),
        undefined,
        'spoofed remote search reply must be rejected BEFORE recording taint',
      )

      const hitTracker = new McpSessionTaintTracker()
      const validSearch = (await runWithServer(
        handleBoardMcpToolCall(
          'session_search',
          { machineId: 'win:Desktop', query: 'build' },
          { ...mcpOpts, taintTracker: hitTracker },
        ),
      )) as SessionSearchOkPayload
      assert.equal(validSearch.status, 'ok')
      assert.equal(validSearch.hits.length, 1)
      const hitTaint = hitTracker.snapshot()
      assert.ok(hitTaint)
      assert.equal(hitTaint.ingestedForeignTranscript, true)
      assert.deepEqual(hitTaint.sources, [
        {
          machineId: 'win:Desktop',
          host: 'claude-code',
          nativeId: 'sess-win-1',
        },
      ])

      // Verify sessions/rpc messages were stamped with session-reader profile
      const rpcMsgs = await srv.board
        .channel(SESSIONS_RPC_CHANNEL)
        .messages({ limit: 30 })
      assert.ok(
        rpcMsgs.messages.some((m) => m.by?.profile === SESSION_READER_PROFILE),
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
      await srv.close()
    }
  })

  it('distinguishes online peer timeout from offline peer, forwards responder search deadlineMs, and logs responder RPC events', async () => {
    const srv = await startHttpBoard()
    try {
      const bridge = createBoardSessionBridge(srv.board, {
        rpcTimeoutMs: 120,
        searchRpcTimeoutMs: 120,
        pollIntervalMs: 30,
        requestProfile: SESSION_READER_PROFILE,
      })

      // 1. No presence published -> timeout reports status: 'offline'
      const offlineRes = await bridge.searchRemoteSessions!({
        machineId: 'win:OfflineBox',
        query: 'glade-board',
      })
      assert.equal(offlineRes.status, 'offline')
      assert.equal(offlineRes.code, 'offline')

      // 2. Fresh presence published -> timeout reports status: 'error', code: 'timeout' (not 'offline')
      await publishMachineSessionPresence(srv.board, {
        machineId: 'win:OnlineBox',
        sessions: [],
        share: 'transcripts',
        agentReads: 'transcripts',
        ttlMs: 300_000,
      })
      const timeoutRes = await bridge.searchRemoteSessions!({
        machineId: 'win:OnlineBox',
        query: 'glade-board',
      })
      assert.equal(timeoutRes.status, 'error')
      assert.equal(timeoutRes.code, 'timeout')
      assert.match(timeoutRes.message ?? '', /online/i)

      // 3. Responder forwards searchDeadlineMs and emits structured RPC log events without query prose
      const observedDeadlines: (number | undefined)[] = []
      const rpcEvents: SessionRpcLogEvent[] = []
      const stubRegistry: SessionRegistry = {
        machineId: 'win:LogBox',
        async listSessions() {
          return { sessions: [], diagnostics: [] }
        },
        async readTranscript() {
          return { status: 'not_found' }
        },
        async searchSessions(opts) {
          observedDeadlines.push(opts.deadlineMs)
          return {
            status: 'ok',
            untrusted: true,
            truncated: false,
            hits: [],
          }
        },
      }
      const fastBridge = createBoardSessionBridge(srv.board, {
        rpcTimeoutMs: 2_000,
        searchRpcTimeoutMs: 2_000,
        pollIntervalMs: 20,
        requestProfile: SESSION_READER_PROFILE,
      })
      const answered = new Set<string>()
      let done = false
      const poller = (async () => {
        while (!done) {
          await handlePendingSessionRpcRequests(srv.board, {
            machineId: 'win:LogBox',
            share: 'transcripts',
            agentReads: 'transcripts',
            searchDeadlineMs: 12_345,
            onRpcEvent: (ev) => rpcEvents.push(ev),
            registry: stubRegistry,
            answeredRequestIds: answered,
          })
          if (!done) await new Promise((r) => setTimeout(r, 15))
        }
      })()
      try {
        const res = await fastBridge.searchRemoteSessions!({
          machineId: 'win:LogBox',
          query: 'super-secret-query-phrase',
        })
        assert.equal(res.status, 'ok')
      } finally {
        done = true
        await poller
      }
      assert.deepEqual(observedDeadlines, [12_345])
      assert.equal(rpcEvents.length, 1)
      assert.equal(rpcEvents[0]!.op, 'search')
      assert.equal(rpcEvents[0]!.caller, 'agent')
      assert.equal(rpcEvents[0]!.status, 'ok')
      assert.equal(rpcEvents[0]!.delivery, 'inline')
      assert.doesNotMatch(
        JSON.stringify(rpcEvents[0]),
        /super-secret-query-phrase/,
      )
    } finally {
      await srv.close()
    }
  })

  it('fences session_search alongside session_list and session_read, and fails closed without raw.as()', async () => {
    // Interactive lead exposes all 3 session tools
    const openTools = listBoardMcpTools({
      env: {},
      cwd: '/tmp/interactive-workspace',
      hasGladeWorkerAncestor: false,
    }).map((t) => t.name)
    assert.ok(openTools.includes('session_list'))
    assert.ok(openTools.includes('session_read'))
    assert.ok(openTools.includes('session_search'))

    // Delegated worker hides all 3 and refuses direct session_search call
    const fencedTools = listBoardMcpTools({
      env: { GLADE_DELEGATED_WORKER: '1' },
      cwd: '/tmp/interactive-workspace',
      hasGladeWorkerAncestor: false,
    }).map((t) => t.name)
    assert.equal(fencedTools.includes('session_list'), false)
    assert.equal(fencedTools.includes('session_read'), false)
    assert.equal(fencedTools.includes('session_search'), false)

    const fencedCall = (await handleBoardMcpToolCall(
      'session_search',
      { query: 'hello' },
      {
        env: { GLADE_DELEGATED_WORKER: '1' },
        cwd: '/tmp/interactive-workspace',
        hasGladeWorkerAncestor: false,
      },
    )) as { status: string; code: string }
    assert.equal(fencedCall.status, 'refused')
    assert.equal(fencedCall.code, 'delegated_worker_fenced')

    // Non-session tools stay pretty-printed; session_read & session_search are compact
    assert.equal(
      serializeMcpToolResult('board_list_threads', { a: 1 }).includes('\n'),
      true,
    )
    assert.equal(
      serializeMcpToolResult('session_search', { a: 1 }).includes('\n'),
      false,
    )

    // Fail-closed when requestProfile is set on a Board client lacking raw.as()
    const noAsBridge = createBoardSessionBridge(
      {
        async post() {
          throw new Error('must not post on unprofiled raw owner handle')
        },
        async read() {
          return { messages: [] }
        },
      } as unknown as VercelBoard,
      { requestProfile: SESSION_READER_PROFILE },
    )
    const inspectErr = await noAsBridge.inspectRemoteSession!({
      machineId: 'win:Desktop',
      host: 'claude-code',
      nativeId: 'sess-1',
    })
    assert.equal(inspectErr.status, 'error')
    assert.equal(inspectErr.code, 'read_failed')

    const searchErr = await noAsBridge.searchRemoteSessions!({
      machineId: 'win:Desktop',
      query: 'hello',
    })
    assert.equal(searchErr.status, 'error')
    assert.equal(searchErr.code, 'read_failed')
  })
})
