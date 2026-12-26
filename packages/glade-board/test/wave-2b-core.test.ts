import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { board as createBoard } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { formatBoardBlock } from '@gladeai/glade-board-protocol/board'
import {
  createAssignment,
  readCollaborationThread,
  type AttestedWorker,
  type GladeAssignmentV1,
} from '@gladeai/glade-board-protocol/collaboration'
import {
  GLADE_SESSIONS_SCHEMA,
  GLADE_SESSION_TRIAGE_SCHEMA,
  SESSIONS_PRESENCE_CHANNEL,
  SESSIONS_TRIAGE_CHANNEL,
} from '@gladeai/glade-board-protocol/sessions'
import {
  ensureFleetSchemas,
  FLEET_CONTROL_CHANNEL,
  GLADE_FLEET_STATUS_SCHEMA,
  GLADE_FLEET_UPDATE_SCHEMA,
  postFleetUpdate,
  postFleetUpdateStatus,
  readFleetUpdateStatuses,
  readRecentFleetUpdates,
} from '../src/fleet.ts'
import { ensureCollaborationSchemas } from '../src/index.ts'
import { localBoardStatus, requireBoardUrl } from '../src/local.ts'
import {
  publishBoardProjectPolicy,
  readBoardProjectPolicies,
} from '../src/policies.ts'
import {
  publishWorkerPresence,
  readWorkerPresence,
  type WorkerPresenceRecord,
} from '../src/presence.ts'
import {
  isOwnerRecord,
  resolveRecordOwner,
  type RawBoardRecordMessage,
} from '../src/records.ts'
import {
  createBoardSessionBridge,
  createSessionRegistry,
} from '../src/sessions.ts'
import {
  runSupervisedWorkers,
  SESSION_RPC_FALLBACK_INTERVAL_MS,
} from '../src/supervisor.ts'
import { loadTargetsConfig, resolveColleagueViaWorker } from '../src/targets.ts'
import {
  createFileClaimStore,
  runWorkerTask,
  sweepPersistedClaims,
  type DelegationExecutor,
} from '../src/worker.ts'
import { httpBoard } from './http-board.ts'

async function startMultiPrincipalHttpBoard(initialPrincipal: string) {
  let activePrincipal = initialPrincipal
  const serverBoard = createBoard({
    backend: local({ memory: true }),
    authenticate: async () => ({
      id: activePrincipal,
      kind: 'person' as const,
      handle: activePrincipal.split(':').pop() ?? 'user',
      expiresAt: null,
    }),
  })
  const server = createServer(async (req, res) => {
    const host = req.headers.host ?? `127.0.0.1:${String(port)}`
    const url = `http://${host}${req.url ?? '/'}`
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.from(c))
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
    if (webRes.body) {
      const reader = webRes.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          res.write(Buffer.from(value))
        }
      } catch {
        // client disconnected
      } finally {
        res.end()
      }
    } else {
      res.end()
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as { port: number }
  const boardUrl = `http://127.0.0.1:${String(port)}/api/board`
  const makeClient = () => {
    const prevUrl = process.env.BOARD_URL
    const prevToken = process.env.BOARD_TOKEN
    process.env.BOARD_URL = boardUrl
    process.env.BOARD_TOKEN = 'test-token'
    try {
      return createBoard()
    } finally {
      if (prevUrl === undefined) delete process.env.BOARD_URL
      else process.env.BOARD_URL = prevUrl
      if (prevToken === undefined) delete process.env.BOARD_TOKEN
      else process.env.BOARD_TOKEN = prevToken
    }
  }
  return {
    boardUrl,
    client: makeClient(),
    asPrincipal: async <T>(
      principal: string,
      fn: (c: ReturnType<typeof createBoard>) => Promise<T>,
    ): Promise<T> => {
      const prev = activePrincipal
      activePrincipal = principal
      try {
        return await fn(makeClient())
      } finally {
        activePrincipal = prev
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

const sampleAttested: AttestedWorker = {
  host: 'claude',
  machine: 'mac:test',
  accountPrincipal: 'owner',
  model: 'claude-sonnet-4-6',
  modelAttestation: 'per_turn',
  capabilities: {
    streaming: false,
    steering: false,
    liveSkillServing: false,
  },
}

const baseAssignment: GladeAssignmentV1 = {
  assignmentId: 'assign-w2b-1',
  project: { name: 'acme/app' },
  target: { profile: 'worker-a', constraints: { host: 'claude' } },
  guidance: { artifactDigest: 'local', revision: 'v1' },
  brief: { promptHash: 'sha256:test', summary: 'Run check' },
  reviewPolicy: 'independent_review',
}

describe('Wave 2B Core: discriminated runner outcomes & unified recovery', () => {
  it('releases claim on retryable not_sent so another worker can cleanly dispatch under replay: never', async (t) => {
    const { handle } = await httpBoard(t)
    const msg = await createAssignment(handle, 'delegation/acme-app', {
      ...baseAssignment,
      assignmentId: 'assign-not-sent-retry',
    })

    const retryableExecutor: DelegationExecutor = {
      profile: 'worker-a',
      attested: sampleAttested,
      async executeTurn() {
        return {
          kind: 'not_sent',
          outcome: 'failed',
          hasWrittenReply: false,
          retryable: true,
          summary: 'Transient spawn failure before prompt dispatch.',
        }
      },
    }

    const first = await runWorkerTask({
      board: handle,
      taskId: msg.id,
      executor: retryableExecutor,
    })
    assert.equal(first.status, 'released_not_sent')

    const afterFirst = readCollaborationThread(await handle.readThread(msg.id))
    assert.equal(afterFirst.taskState?.state, 'ready')
    assert.equal(afterFirst.verdicts.length, 0)
    assert.equal(afterFirst.deliveries.at(-1)?.data.transportState, 'not_sent')

    // Second worker picks up the released task and succeeds cleanly.
    const healthyExecutor: DelegationExecutor = {
      profile: 'worker-a',
      attested: sampleAttested,
      async executeTurn() {
        return {
          kind: 'terminal',
          outcome: 'completed_turn',
          hasWrittenReply: true,
          summary: 'Completed on retry.',
        }
      },
    }
    const second = await runWorkerTask({
      board: handle,
      taskId: msg.id,
      executor: healthyExecutor,
    })
    assert.equal(second.status, 'verdict_posted')
    const afterSecond = readCollaborationThread(await handle.readThread(msg.id))
    assert.equal(afterSecond.taskState?.state, 'blocked')
    assert.equal(afterSecond.taskState?.blockKind, 'awaiting_review')
    assert.equal(afterSecond.verdicts.length, 1)
    assert.equal(afterSecond.verdicts[0]?.data.outcome, 'completed_turn')
  })

  it('posts failed verdict and holds awaiting_review on non-retryable not_sent', async (t) => {
    const { handle } = await httpBoard(t)
    const msg = await createAssignment(handle, 'delegation/acme-app', {
      ...baseAssignment,
      assignmentId: 'assign-not-sent-perm',
    })

    const permExecutor: DelegationExecutor = {
      profile: 'worker-a',
      attested: sampleAttested,
      async executeTurn() {
        return {
          kind: 'not_sent',
          outcome: 'failed',
          hasWrittenReply: false,
          retryable: false,
          summary: 'Predecessor verification failed before dispatch.',
        }
      },
    }
    const res = await runWorkerTask({
      board: handle,
      taskId: msg.id,
      executor: permExecutor,
    })
    assert.equal(res.status, 'verdict_posted')
    const view = readCollaborationThread(await handle.readThread(msg.id))
    assert.equal(view.taskState?.state, 'blocked')
    assert.equal(view.taskState?.blockKind, 'awaiting_review')
    assert.equal(view.deliveries.at(-1)?.data.transportState, 'not_sent')
    assert.equal(view.verdicts.length, 1)
    assert.equal(view.verdicts[0]?.data.outcome, 'failed')
  })

  it('routes post-dispatch executeTurn exceptions through unified recoverClaim into needs_reconciliation', async (t) => {
    const { handle } = await httpBoard(t)
    const msg = await createAssignment(handle, 'delegation/acme-app', {
      ...baseAssignment,
      assignmentId: 'assign-post-dispatch-throw',
    })

    const crashingExecutor: DelegationExecutor = {
      profile: 'worker-a',
      attested: sampleAttested,
      async executeTurn() {
        throw new Error('Unexpected crash after started delivery')
      },
    }
    await assert.rejects(
      () =>
        runWorkerTask({
          board: handle,
          taskId: msg.id,
          executor: crashingExecutor,
        }),
      /Unexpected crash after started delivery/,
    )
    const view = readCollaborationThread(await handle.readThread(msg.id))
    assert.equal(view.taskState?.state, 'blocked')
    assert.equal(view.taskState?.blockKind, 'needs_reconciliation')
  })

  it('sweepPersistedClaims converges constraint_mismatch -> failed and auto_complete -> completed via decideRecovery', async (t) => {
    const { handle } = await httpBoard(t)
    const claimDir = await mkdtemp(join(tmpdir(), 'glade-w2b-claims-'))
    try {
      const claimStore = createFileClaimStore(claimDir)

      // 1. Persisted claim with constraint_mismatch verdict -> should fail task
      const mmMsg = await createAssignment(handle, 'delegation/acme-app', {
        ...baseAssignment,
        assignmentId: 'assign-sweep-mm',
      })
      const mmClaim = await handle.as('worker-a').tasks.claim(mmMsg.id)
      await claimStore.save({
        taskId: mmMsg.id,
        profile: 'worker-a',
        assignmentId: 'assign-sweep-mm',
        attemptId: 'att-mm',
        epoch: mmClaim.epoch,
        token: mmClaim.token,
        claimedAt: new Date().toISOString(),
      })
      await handle.as('worker-a').reply(mmMsg.id, {
        text: handle.block('glade.verdict@1', {
          assignmentId: 'assign-sweep-mm',
          attemptId: 'att-mm',
          contributionId: 'contrib-mm',
          outcome: 'constraint_mismatch',
          hasWrittenReply: false,
          summary: 'Model mismatch',
        }),
        idempotencyKey: `${mmMsg.id}:assign-sweep-mm:att-mm:verdict`,
      })

      // 2. Persisted claim with auto_complete + completed_turn -> should complete task
      const autoMsg2 = await createAssignment(handle, 'delegation/acme-app', {
        ...baseAssignment,
        assignmentId: 'assign-sweep-auto-2',
        reviewPolicy: 'auto_complete',
      })
      const autoClaim2 = await handle.as('worker-a').tasks.claim(autoMsg2.id)
      await claimStore.save({
        taskId: autoMsg2.id,
        profile: 'worker-a',
        assignmentId: 'assign-sweep-auto-2',
        attemptId: 'att-auto-2',
        epoch: autoClaim2.epoch,
        token: autoClaim2.token,
        claimedAt: new Date().toISOString(),
      })
      await handle.as('worker-a').reply(autoMsg2.id, {
        text: handle.block('glade.verdict@1', {
          assignmentId: 'assign-sweep-auto-2',
          attemptId: 'att-auto-2',
          contributionId: 'contrib-auto-2',
          outcome: 'completed_turn',
          hasWrittenReply: true,
          summary: 'Auto-complete verdict before crash',
        }),
        idempotencyKey: `${autoMsg2.id}:assign-sweep-auto-2:att-auto-2:verdict`,
      })

      const swept = await sweepPersistedClaims({ board: handle, claimStore })
      assert.equal(swept, 2)

      const mmView = readCollaborationThread(await handle.readThread(mmMsg.id))
      assert.equal(mmView.taskState?.state, 'failed')

      const autoView = readCollaborationThread(
        await handle.readThread(autoMsg2.id),
      )
      assert.equal(autoView.taskState?.state, 'completed')
    } finally {
      await rm(claimDir, { recursive: true, force: true })
    }
  })
})

describe('Wave 2B Core: Rust-only targets.ts resolution (no TS duplicate fallback)', () => {
  it('fails clearly when glade-worker binary is unavailable instead of silently falling back to TS', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-w2b-targets-'))
    const configPath = join(dir, 'targets.toml')
    const missingBin = join(dir, 'nonexistent-glade-worker')
    try {
      await writeFile(
        configPath,
        '[targets.personal-claude]\nbackend = "claude"\ndomain = "personal"\n',
      )
      await assert.rejects(
        () => loadTargetsConfig(configPath, { binaryPath: missingBin }),
        /glade-worker/,
      )
      await assert.rejects(
        () =>
          resolveColleagueViaWorker({
            configPath,
            project: 'acme/app',
            colleague: 'personal-claude',
            binaryPath: missingBin,
          }),
        /glade-worker/,
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('preserves ENOENT error code when targets.toml itself is missing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-w2b-enoent-'))
    try {
      await assert.rejects(
        () => loadTargetsConfig(join(dir, 'missing-targets.toml')),
        (err: unknown) => {
          assert.equal((err as NodeJS.ErrnoException).code, 'ENOENT')
          return true
        },
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('Wave 2B Core: strict owner-only board/records verification', () => {
  it('enforces by.actor === ownerActor && by.profile === null fail-closed in records.ts helpers', async () => {
    const baseMsg: RawBoardRecordMessage = {
      id: 'm1',
      re: null,
      editedAt: null,
      from: null,
      deleted: false,
      by: { actor: 'user:alice', principal: 'user:alice', profile: null },
    }
    assert.equal(isOwnerRecord(baseMsg, 'user:alice'), true)
    assert.equal(
      isOwnerRecord(
        {
          ...baseMsg,
          by: { actor: 'user:bob', principal: 'user:bob', profile: null },
        },
        'user:alice',
      ),
      false,
    )
    assert.equal(
      isOwnerRecord(
        {
          ...baseMsg,
          by: {
            actor: 'user:alice+worker',
            principal: 'user:alice',
            profile: 'worker',
          },
        },
        'user:alice',
      ),
      false,
    )
    assert.equal(
      isOwnerRecord(
        {
          ...baseMsg,
          by: {
            actor: 'user:alice',
            principal: 'user:alice',
            profile: 'sneaky',
          },
        },
        'user:alice',
      ),
      false,
    )
    assert.equal(
      isOwnerRecord({ ...baseMsg, from: 'slack:C1' }, 'user:alice'),
      false,
    )
    assert.equal(
      isOwnerRecord(
        { ...baseMsg, editedAt: '2026-12-20T00:00:00Z' },
        'user:alice',
      ),
      false,
    )
    assert.equal(
      isOwnerRecord({ ...baseMsg, deleted: true }, 'user:alice'),
      false,
    )
    assert.equal(isOwnerRecord({ ...baseMsg, re: 'm0' }, 'user:alice'), false)
    assert.equal(
      isOwnerRecord({ ...baseMsg, re: 'm0' }, 'user:alice', {
        rootOnly: false,
      }),
      true,
    )

    const fakeProfileBoard = {
      async me() {
        return {
          actor: 'user:alice+worker',
          principal: 'user:alice',
          kind: 'person',
          profile: 'worker',
        }
      },
    } as unknown as ReturnType<typeof createBoard>
    assert.equal(await resolveRecordOwner(fakeProfileBoard), null)
  })

  it('rejects foreign teammates and board.as(profile) spoofs across all 4 record channels', async () => {
    const srv = await startMultiPrincipalHttpBoard('vercel:user:owner')
    try {
      const owner = srv.client
      await ensureCollaborationSchemas(owner)
      await ensureFleetSchemas(owner)

      const nowIso = new Date().toISOString()

      // 1. presence.ts (delegation/workers)
      const makePresence = (machineId: string): WorkerPresenceRecord => ({
        schemaVersion: 1,
        machineId,
        platform: 'darwin',
        updatedAt: nowIso,
        targets: [],
      })
      await publishWorkerPresence(owner, makePresence('mac:owner'))
      await publishWorkerPresence(
        owner.as('work-astra'),
        makePresence('mac:spoof-profile'),
      )
      await srv.asPrincipal('vercel:user:teammate', (teammate) =>
        publishWorkerPresence(teammate, makePresence('mac:spoof-teammate')),
      )
      const presence = await readWorkerPresence(owner)
      assert.deepEqual(
        presence.map((p) => p.machineId),
        ['mac:owner'],
      )

      // 2. policies.ts (delegation/policies)
      await publishBoardProjectPolicy(owner, {
        pattern: 'owner-org/*',
        allowedDomains: ['work'],
        preferDomain: 'work',
      })
      await publishBoardProjectPolicy(owner.as('work-astra'), {
        pattern: 'profile-spoof/*',
        allowedDomains: ['personal'],
        preferDomain: 'personal',
      })
      await srv.asPrincipal('vercel:user:teammate', (teammate) =>
        publishBoardProjectPolicy(teammate, {
          pattern: 'teammate-spoof/*',
          allowedDomains: ['personal'],
          preferDomain: 'personal',
        }),
      )
      const policies = await readBoardProjectPolicies(owner)
      assert.deepEqual(
        policies.map((p) => p.pattern),
        ['owner-org/*'],
      )

      // 3. fleet.ts (delegation/control)
      const ownerFleet = await postFleetUpdate(owner, {
        requestedVersion: '0.15.0',
      })
      await owner.as('work-astra').post(FLEET_CONTROL_CHANNEL, {
        text: formatBoardBlock(GLADE_FLEET_UPDATE_SCHEMA, {
          updateId: 'fleet-spoof-prof',
          targetVersion: '0.99.0',
          requestedAt: nowIso,
        }),
        noSync: true,
      })
      await srv.asPrincipal('vercel:user:teammate', (teammate) =>
        postFleetUpdate(teammate, { requestedVersion: '0.98.0' }),
      )
      const directives = await readRecentFleetUpdates(owner)
      assert.deepEqual(
        directives.map((d) => d.data.updateId),
        [ownerFleet.updateId],
      )

      await postFleetUpdateStatus(owner, ownerFleet.threadId, {
        updateId: ownerFleet.updateId,
        machineId: 'mac:owner',
        platform: 'darwin',
        phase: 'seen',
        targetVersion: '0.15.0',
      })
      await owner.as('work-astra').reply(ownerFleet.threadId, {
        text: formatBoardBlock(GLADE_FLEET_STATUS_SCHEMA, {
          updateId: ownerFleet.updateId,
          machineId: 'mac:spoof-profile',
          platform: 'darwin',
          phase: 'failed',
          targetVersion: '0.15.0',
          at: nowIso,
        }),
        noSync: true,
      })
      await srv.asPrincipal('vercel:user:teammate', (teammate) =>
        postFleetUpdateStatus(teammate, ownerFleet.threadId, {
          updateId: ownerFleet.updateId,
          machineId: 'mac:spoof-teammate',
          platform: 'darwin',
          phase: 'failed',
          targetVersion: '0.15.0',
        }),
      )
      const statuses = await readFleetUpdateStatuses(owner, ownerFleet.threadId)
      assert.deepEqual(
        statuses.map((s) => s.machineId),
        ['mac:owner'],
      )

      // 4. sessions/registry.ts (sessions/presence + sessions/triage)
      const postSessionPresence = (
        b: ReturnType<typeof createBoard>,
        machineId: string,
      ) =>
        b.post(SESSIONS_PRESENCE_CHANNEL, {
          text: formatBoardBlock(GLADE_SESSIONS_SCHEMA, {
            machineId,
            publishedAt: nowIso,
            ttlMs: 300_000,
            sessions: [
              {
                ref: { machineId, host: 'codex', nativeId: `s-${machineId}` },
                hostLabel: 'Codex',
                title: `Session on ${machineId}`,
                status: 'idle',
                updatedAt: nowIso,
                capabilities: {
                  transcript: true,
                  stream: false,
                  reply: false,
                  approvals: false,
                  archive: false,
                },
              },
            ],
          }),
          noSync: true,
        })
      await postSessionPresence(owner, 'mac:remote-owner')
      await postSessionPresence(owner.as('work-astra'), 'mac:spoof-profile')
      await srv.asPrincipal('vercel:user:teammate', (teammate) =>
        postSessionPresence(teammate, 'mac:spoof-teammate'),
      )

      const postTriage = (
        b: ReturnType<typeof createBoard>,
        nativeId: string,
      ) =>
        b.post(SESSIONS_TRIAGE_CHANNEL, {
          text: formatBoardBlock(GLADE_SESSION_TRIAGE_SCHEMA, {
            ref: { machineId: 'mac:remote-owner', host: 'codex', nativeId },
            archived: true,
            archivedAtUpdatedAt: nowIso,
            recordedAt: nowIso,
          }),
          noSync: true,
        })
      await postTriage(owner, 'owner-triage')
      await postTriage(owner.as('work-astra'), 'profile-triage')
      await srv.asPrincipal('vercel:user:teammate', (teammate) =>
        postTriage(teammate, 'teammate-triage'),
      )

      const bridge = createBoardSessionBridge(owner)
      const remoteSessions = await bridge.listRemoteSessions({
        localMachineId: 'mac:local',
      })
      assert.deepEqual(
        remoteSessions.sessions.map((s) => s.ref.machineId),
        ['mac:remote-owner'],
      )
      const triage = await bridge.readTriageMap!()
      assert.deepEqual(
        [...triage.keys()],
        ['mac:remote-owner:codex:owner-triage'],
      )
    } finally {
      await srv.close()
    }
  })
})

describe('Wave 2B Core: supervisor SSE RPC wakeups & hosted team auth error reporting', () => {
  it('answers sessions/rpc via Board SSE (raw.events) without waiting for the 60s fallback timer', async () => {
    assert.equal(SESSION_RPC_FALLBACK_INTERVAL_MS, 60_000)
    const srv = await startMultiPrincipalHttpBoard('vercel:user:owner')
    const rootDir = await mkdtemp(join(tmpdir(), 'glade-w2b-sse-'))
    const ctrl = new AbortController()
    const prevMachineId = process.env.GLADE_MACHINE_ID
    process.env.GLADE_MACHINE_ID = 'mac:sse-remote'
    try {
      await ensureCollaborationSchemas(srv.client)
      const fakeRegistry = createSessionRegistry({
        machineId: 'mac:sse-remote',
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
              return []
            },
            async readTranscript(nativeId) {
              const nowIso = new Date().toISOString()
              return {
                status: 'ok',
                page: {
                  host: 'fake',
                  nativeId,
                  updatedAt: nowIso,
                  turns: [
                    {
                      id: 't1',
                      role: 'assistant',
                      author: 'Fake',
                      at: nowIso,
                      text: 'Answered immediately via SSE!',
                    },
                  ],
                  hasMore: false,
                },
              }
            },
          },
        ],
      })

      const supPromise = runSupervisedWorkers({
        boardUrl: srv.boardUrl,
        rootDir,
        configPath: join(rootDir, 'targets.toml'),
        binaryPath: '/bin/true',
        channel: 'delegation/',
        skipDoctor: true,
        disableFleetUpdate: true,
        reprobeIntervalMs: 60_000,
        rpcFallbackIntervalMs: 60_000,
        sessionRegistry: fakeRegistry,
        signal: ctrl.signal,
        loadConfig: async () => ({
          targets: [],
          aliases: [],
          projects: [],
          sessions: { share: 'transcripts' },
        }),
      })

      // Give SSE subscription a brief moment to connect and become live.
      await new Promise((r) => setTimeout(r, 250))

      const bridge = createBoardSessionBridge(srv.client, {
        rpcTimeoutMs: 4_000,
        pollIntervalMs: 100,
      })
      const started = Date.now()
      const res = await bridge.readRemoteTranscript({
        machineId: 'mac:sse-remote',
        host: 'fake',
        nativeId: 'sess-sse-1',
      })
      const elapsedMs = Date.now() - started

      assert.equal(res.status, 'ok')
      if (res.status === 'ok') {
        assert.equal(res.page.turns[0]?.text, 'Answered immediately via SSE!')
      }
      assert.ok(
        elapsedMs < 3_500,
        `expected SSE wakeup well below 60s fallback timer (took ${String(elapsedMs)}ms)`,
      )

      ctrl.abort()
      await supPromise
    } finally {
      ctrl.abort()
      if (prevMachineId === undefined) delete process.env.GLADE_MACHINE_ID
      else process.env.GLADE_MACHINE_ID = prevMachineId
      await srv.close()
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  it('reports hosted Vercel Board auth/reachability errors instead of "No local Board is running"', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'glade-w2b-local-'))
    const prevTeam = process.env.GLADE_BOARD_TEAM
    process.env.GLADE_BOARD_TEAM = 'acme-team'
    try {
      const probeTeamBoard = async () => {
        throw new Error('401 Unauthorized: Vercel token expired')
      }
      const status = await localBoardStatus({
        rootDir,
        configPath: join(rootDir, 'missing.toml'),
        probeTeamBoard,
      })
      assert.equal(status.running, false)
      if (!status.running) {
        assert.equal(status.source, 'team')
        assert.equal(status.team, 'acme-team')
        assert.equal(status.url, 'vercel-team://acme-team')
        assert.match(status.error ?? '', /401 Unauthorized/)
        assert.match(status.hint ?? '', /vercel login/)
      }

      await assert.rejects(
        () =>
          requireBoardUrl({
            rootDir,
            configPath: join(rootDir, 'missing.toml'),
            probeTeamBoard,
          }),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err)
          assert.match(msg, /Hosted Vercel Board/)
          assert.match(msg, /acme-team/)
          assert.match(msg, /401 Unauthorized/)
          assert.match(msg, /vercel login/)
          assert.doesNotMatch(msg, /No local Board is running/)
          assert.doesNotMatch(msg, /glade-board up/)
          return true
        },
      )
    } finally {
      if (prevTeam === undefined) delete process.env.GLADE_BOARD_TEAM
      else process.env.GLADE_BOARD_TEAM = prevTeam
      await rm(rootDir, { recursive: true, force: true })
    }
  })
})
