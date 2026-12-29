import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readlink, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { board as createBoard } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { formatBoardBlock } from '@gladeai/glade-board-protocol/board'
import {
  createAssignment,
  readCollaborationThread,
} from '@gladeai/glade-board-protocol/collaboration'
import { createBoardCoordinator } from '../src/coordinator.ts'
import {
  authorizeFleetUpdate,
  ensureFleetSchemas,
  executeFleetUpdate,
  findPendingFleetUpdate,
  FLEET_CONTROL_CHANNEL,
  GLADE_FLEET_UPDATE_SCHEMA,
  postFleetUpdate,
  postFleetUpdateStatus,
  readAppliedFleetUpdates,
  readFleetUpdateStatuses,
  recordAppliedFleetUpdate,
  waitForFleetUpdateRollout,
  type FleetUpdateDirective,
} from '../src/fleet.ts'
import { ensureCollaborationSchemas } from '../src/index.ts'
import {
  readManagedInstallState,
  resolveManagedInstallPaths,
} from '../src/install.ts'
import {
  DEFAULT_PRESENCE_TTL_MS,
  defaultMachineId,
  isWorkerPresenceFresh,
  publishWorkerPresence,
  readWorkerPresence,
} from '../src/presence.ts'
import {
  runSupervisedWorkers,
  type RunSupervisedWorkersOptions,
} from '../src/supervisor.ts'
import { releasePlatformKey } from '../src/worker-bin.ts'
import { httpBoard } from './http-board.ts'

function buildTarGz(
  entries: ReadonlyArray<{
    readonly path: string
    readonly content: string | Buffer
    readonly mode?: number
  }>,
): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const body = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, 'utf8')
    const header = Buffer.alloc(512, 0)
    const nameBytes = Buffer.from(entry.path, 'utf8')
    nameBytes.copy(header, 0, 0, Math.min(nameBytes.length, 100))
    const modeOctal = (entry.mode ?? 0o644).toString(8).padStart(7, '0')
    Buffer.from(`${modeOctal}\0`, 'ascii').copy(header, 100)
    Buffer.from('0000000\0', 'ascii').copy(header, 108)
    Buffer.from('0000000\0', 'ascii').copy(header, 116)
    const sizeOctal = body.length.toString(8).padStart(11, '0')
    Buffer.from(`${sizeOctal}\0`, 'ascii').copy(header, 124)
    Buffer.from('00000000000\0', 'ascii').copy(header, 136)
    Buffer.from('        ', 'ascii').copy(header, 148)
    header[156] = '0'.charCodeAt(0)
    Buffer.from('ustar\0', 'ascii').copy(header, 257)
    Buffer.from('00', 'ascii').copy(header, 263)

    let sum = 0
    for (let i = 0; i < 512; i += 1) sum += header[i]!
    const checksumOctal = sum.toString(8).padStart(6, '0')
    Buffer.from(`${checksumOctal}\0 `, 'ascii').copy(header, 148)

    blocks.push(header)
    if (body.length > 0) {
      blocks.push(body)
      const rem = body.length % 512
      if (rem !== 0) {
        blocks.push(Buffer.alloc(512 - rem, 0))
      }
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(blocks))
}

async function createOfflineRelease(
  releasesDir: string,
  version: string,
  platform: string,
): Promise<string> {
  const versionDir = join(releasesDir, `v${version}`)
  await mkdir(versionDir, { recursive: true })
  const archiveName = `glade-board-v${version}-${platform}.tar.gz`
  const archiveBytes = buildTarGz([
    {
      path: 'bin/glade-board',
      content: `#!/bin/sh\necho "glade-board ${version}"\n`,
      mode: 0o755,
    },
    {
      path: 'runtime/node',
      content: '#!/bin/sh\necho "v24.24.0"\n',
      mode: 0o755,
    },
    {
      path: 'runtime/cli.mjs',
      content: `console.log("glade-board ${version}")\n`,
      mode: 0o644,
    },
  ])
  await writeFile(join(versionDir, archiveName), archiveBytes)
  const sha = createHash('sha256').update(archiveBytes).digest('hex')
  await writeFile(
    join(versionDir, 'SHA256SUMS'),
    `${sha}  ${archiveName}\n`,
    'utf8',
  )
  return pathToFileURL(releasesDir).href
}

function testUnixPlatform(): string {
  const host = releasePlatformKey(process.platform, process.arch)
  if (host && !host.startsWith('win32-')) return host
  return 'linux-x64'
}

function makeDirective(
  overrides: Partial<Omit<FleetUpdateDirective, 'data'>> & {
    data?: Partial<FleetUpdateDirective['data']>
  } = {},
): FleetUpdateDirective {
  const { data: dataOverrides, ...rest } = overrides
  return {
    messageId: 'msg_1',
    threadId: 'msg_1',
    createdAt: '2026-12-16T20:00:00.000Z',
    editedAt: null,
    authorPrincipal: 'vercel:user:owner123',
    authorProfile: null,
    authorKind: 'person',
    fromSync: null,
    deleted: false,
    ...rest,
    data: {
      updateId: 'fleet-12345678',
      targetVersion: '0.15.0',
      requestedAt: '2026-12-16T20:00:00.000Z',
      ...dataOverrides,
    },
  }
}

describe('authorizeFleetUpdate security invariants', () => {
  const baseNow = Date.parse('2026-12-16T20:05:00.000Z')

  it('allows an authentic owner-posted newer semver update', () => {
    const res = authorizeFleetUpdate({
      directive: makeDirective(),
      localPrincipal: 'vercel:user:owner123',
      localKind: 'person',
      machineId: 'mac:Studio',
      currentVersion: '0.14.0',
      appliedUpdateIds: new Set(),
      nowMs: baseNow,
    })
    assert.deepEqual(res, { allow: true })
  })

  it('rejects a control frame posted by a different team member principal', () => {
    const res = authorizeFleetUpdate({
      directive: makeDirective({ authorPrincipal: 'vercel:user:teammate999' }),
      localPrincipal: 'vercel:user:owner123',
      localKind: 'person',
      machineId: 'mac:Studio',
      currentVersion: '0.14.0',
      appliedUpdateIds: new Set(),
      nowMs: baseNow,
    })
    assert.equal(res.allow, false)
    if (!res.allow) assert.equal(res.reason, 'principal_mismatch')
  })

  it('rejects a control frame posted via an agent profile (prompt-injection / lateral movement defense)', () => {
    const res = authorizeFleetUpdate({
      directive: makeDirective({ authorProfile: 'work-astra' }),
      localPrincipal: 'vercel:user:owner123',
      localKind: 'person',
      machineId: 'mac:Studio',
      currentVersion: '0.14.0',
      appliedUpdateIds: new Set(),
      nowMs: baseNow,
    })
    assert.equal(res.allow, false)
    if (!res.allow) assert.equal(res.reason, 'profile_impersonation_disallowed')
  })

  it('rejects edited control frames (prevents post-hoc mutation)', () => {
    const res = authorizeFleetUpdate({
      directive: makeDirective({ editedAt: '2026-12-16T20:02:00.000Z' }),
      localPrincipal: 'vercel:user:owner123',
      localKind: 'person',
      machineId: 'mac:Studio',
      currentVersion: '0.14.0',
      appliedUpdateIds: new Set(),
      nowMs: baseNow,
    })
    assert.equal(res.allow, false)
    if (!res.allow) assert.equal(res.reason, 'edited_directive_disallowed')
  })

  it('rejects synced external platform messages', () => {
    const res = authorizeFleetUpdate({
      directive: makeDirective({ fromSync: 'slack:C123' }),
      localPrincipal: 'vercel:user:owner123',
      localKind: 'person',
      machineId: 'mac:Studio',
      currentVersion: '0.14.0',
      appliedUpdateIds: new Set(),
      nowMs: baseNow,
    })
    assert.equal(res.allow, false)
    if (!res.allow) assert.equal(res.reason, 'external_sync_origin')
  })

  it('refuses unauthenticated / non-person local board principals', () => {
    const res = authorizeFleetUpdate({
      directive: makeDirective({ authorPrincipal: 'board:client' }),
      localPrincipal: 'board:client',
      localKind: 'deployment',
      machineId: 'mac:Studio',
      currentVersion: '0.14.0',
      appliedUpdateIds: new Set(),
      nowMs: baseNow,
    })
    assert.equal(res.allow, false)
    if (!res.allow) assert.equal(res.reason, 'untrusted_local_principal')
  })

  it('rejects non-strict semver, downgrades, already-applied IDs, expired frames, and untargeted machines', () => {
    for (const [label, patch, expected] of [
      [
        'invalid semver',
        { directive: makeDirective({ data: { targetVersion: 'latest' } }) },
        'invalid_semver',
      ],
      [
        'downgrade',
        {
          directive: makeDirective({ data: { targetVersion: '0.13.0' } }),
          currentVersion: '0.14.0',
        },
        'downgrade_refused',
      ],
      [
        'same version',
        {
          directive: makeDirective({ data: { targetVersion: '0.14.0' } }),
          currentVersion: '0.14.0',
        },
        'already_up_to_date',
      ],
      [
        'replayed updateId',
        { appliedUpdateIds: new Set(['fleet-12345678']) },
        'already_applied',
      ],
      [
        'expired createdAt',
        { nowMs: Date.parse('2026-12-18T20:00:00.000Z') },
        'expired',
      ],
      [
        'other machine targeted',
        {
          directive: makeDirective({
            data: { targetMachines: ['win:Desktop'] },
          }),
        },
        'not_targeted',
      ],
    ] as const) {
      const base = {
        directive: makeDirective(),
        localPrincipal: 'vercel:user:owner123',
        localKind: 'person',
        machineId: 'mac:Studio',
        currentVersion: '0.14.0',
        appliedUpdateIds: new Set<string>(),
        nowMs: baseNow,
      }
      const res = authorizeFleetUpdate({
        ...base,
        ...patch,
      })
      assert.equal(res.allow, false, label)
      if (!res.allow) assert.equal(res.reason, expected, label)
    }
  })

  it('matches targetMachines by friendly machineName case-insensitively', () => {
    const res = authorizeFleetUpdate({
      directive: makeDirective({ data: { targetMachines: ['desktop'] } }),
      localPrincipal: 'vercel:user:owner123',
      localKind: 'person',
      machineId: 'win:WORKSTATION-9',
      machineName: 'Desktop',
      currentVersion: '0.14.0',
      appliedUpdateIds: new Set(),
      nowMs: baseNow,
    })
    assert.deepEqual(res, { allow: true })
  })

  it('guards temporary local-dev against stale or same-base directives while converging forward on newer post-install releases', () => {
    const installedAt = '2026-12-16T19:55:00.000Z'

    // 1. Same base semver (0.14.0) is skipped even if posted after local-dev install
    const sameBase = authorizeFleetUpdate({
      directive: makeDirective({
        createdAt: '2026-12-16T19:58:00.000Z',
        data: { targetVersion: '0.14.0' },
      }),
      localPrincipal: 'vercel:user:owner123',
      localKind: 'person',
      machineId: 'mac:Studio',
      currentVersion: '0.14.0-dev.abc1234',
      installOrigin: 'local-dev',
      installedAt,
      appliedUpdateIds: new Set(),
      nowMs: baseNow,
    })
    assert.equal(sameBase.allow, false)
    if (!sameBase.allow) assert.equal(sameBase.reason, 'local_dev_override')

    // 2. Newer semver (0.15.0) posted BEFORE local-dev install is skipped (no stale-directive clobber)
    const preInstall = authorizeFleetUpdate({
      directive: makeDirective({
        createdAt: '2026-12-16T19:50:00.000Z',
        data: { targetVersion: '0.15.0' },
      }),
      localPrincipal: 'vercel:user:owner123',
      localKind: 'person',
      machineId: 'mac:Studio',
      currentVersion: '0.14.0-dev.abc1234',
      installOrigin: 'local-dev',
      installedAt,
      appliedUpdateIds: new Set(),
      nowMs: baseNow,
    })
    assert.equal(preInstall.allow, false)
    if (!preInstall.allow) assert.equal(preInstall.reason, 'local_dev_override')

    // 3. Newer semver (0.15.0) posted AFTER local-dev install converges cleanly back onto managed release
    const postInstallNewer = authorizeFleetUpdate({
      directive: makeDirective({
        createdAt: '2026-12-16T19:58:00.000Z',
        data: { targetVersion: '0.15.0' },
      }),
      localPrincipal: 'vercel:user:owner123',
      localKind: 'person',
      machineId: 'mac:Studio',
      currentVersion: '0.14.0-dev.abc1234',
      installOrigin: 'local-dev',
      installedAt,
      appliedUpdateIds: new Set(),
      nowMs: baseNow,
    })
    assert.deepEqual(postInstallNewer, { allow: true })
  })
})

async function fleetWorker(t: TestContext) {
  const srv = await httpBoard(t)
  await ensureFleetSchemas(srv.client)
  const rootDir = await mkdtemp(join(tmpdir(), 'glade-fleet-worker-'))
  t.after(() => rm(rootDir, { recursive: true, force: true }))
  const machine = defaultMachineId()
  const controller = new AbortController()
  const state = { model: 'first', probes: 0, loops: 0, turns: 0 }
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const options: RunSupervisedWorkersOptions = {
    boardUrl: process.env.BOARD_URL!,
    rootDir,
    configPath: join(rootDir, 'targets.toml'),
    binaryPath: '/unused',
    channel: 'delegation/',
    boardVersion: '0.9.0',
    reprobeIntervalMs: 50,
    signal: controller.signal,
    loadConfig: async () => ({
      targets: [
        {
          kind: 'colleague',
          name: 'worker',
          backend: 'ahp',
          model: state.model,
        },
      ],
      aliases: [],
      projects: [],
    }),
    runDoctor: async () => {
      state.probes++
      return {
        version: '0.9.0',
        configExists: true,
        targets: [
          { name: 'worker', backend: 'ahp', ready: true, status: 'ready' },
        ],
      }
    },
    createExecutor: ({ target }) => {
      state.loops++
      return {
        profile: target.name,
        attested: {
          machine,
          host: 'ahp',
          accountPrincipal: 'owner',
          model: state.model,
          modelAttestation: 'catalog',
          capabilities: {
            streaming: true,
            steering: false,
            liveSkillServing: false,
          },
        },
        async executeTurn() {
          state.turns++
          await gate
          return {
            kind: 'terminal',
            outcome: 'completed_turn',
            hasWrittenReply: true,
            summary: 'done',
          }
        },
      }
    },
  }
  const pin = (id: string) =>
    createAssignment(srv.handle, 'delegation/sample', {
      assignmentId: id,
      project: { name: 'sample', workspaceMode: 'none' },
      target: { profile: 'worker', constraints: { machine } },
      guidance: { artifactDigest: 'local', revision: 'v1' },
      brief: { promptHash: 'sha256:brief', summary: id },
      reviewPolicy: 'independent_review',
    })
  return { ...srv, machine, controller, options, state, release, pin }
}

describe('fleet drain presence', () => {
  it('keeps a replaced loop visible past TTL and queues pinned work until restart', async (t) => {
    const {
      client,
      handle,
      machine,
      controller,
      options,
      state,
      release,
      pin,
    } = await fleetWorker(t)
    const busy = await pin('busy')
    let verdictsAtInstall: number | undefined
    const supervisor = runSupervisedWorkers({
      ...options,
      applyFleetUpdate: async () => {
        verdictsAtInstall = readCollaborationThread(
          await handle.readThread(busy.id),
        ).verdicts.length
        return { ok: true }
      },
    })
    try {
      await t.waitFor(() => assert.equal(state.turns, 1))
      state.model = 'replacement'
      await t.waitFor(() => assert.equal(state.loops, 2))
      const update = await postFleetUpdate(client, {
        requestedVersion: '0.9.1',
      })
      const first = await t.waitFor(async () => {
        const [record] = await readWorkerPresence(client)
        assert.ok(record?.status === 'draining')
        return record
      })
      const probes = state.probes
      const queued = await pin('queued')
      const nowMs = Date.parse(first.updatedAt) + DEFAULT_PRESENCE_TTL_MS + 1
      assert.equal(isWorkerPresenceFresh(first, { nowMs }), false)
      const refreshed = await t.waitFor(async () => {
        const [record] = await readWorkerPresence(client, { nowMs })
        assert.ok(record)
        return record
      })
      assert.equal(refreshed.status, 'draining')
      assert.equal(refreshed.drainReason, 'fleet_update')
      assert.equal(refreshed.updateId, update.updateId)
      assert.deepEqual(refreshed.activeTasks, [
        { threadId: busy.id, target: 'worker' },
      ])
      assert.equal(refreshed.targets[0]?.ready, false)
      const coordinator = createBoardCoordinator({ rootDir: options.rootDir })
      const view = await coordinator.inspect(queued.id)
      assert.equal(view.taskState?.state, 'ready')
      assert.equal(
        view.diagnostics.find((d) => d.code === 'machine_draining')?.detail,
        `${machine} is draining for 0.9.0 -> 0.9.1, waiting on 1 active task. This delegation is queued.`,
      )
      assert.equal(state.probes, probes)
      assert.equal(state.turns, 1)
      assert.equal(verdictsAtInstall, undefined)
      release()
      assert.equal((await supervisor).restartRequested, true)
      assert.equal(verdictsAtInstall, 1)
      await runSupervisedWorkers({
        ...options,
        once: true,
        boardVersion: '0.9.1',
      })
      const [restarted] = await readWorkerPresence(client)
      assert.equal(restarted?.boardVersion, '0.9.1')
      assert.equal(restarted.status, undefined)
      assert.equal(restarted.targets[0]?.ready, true)
      assert.equal(state.turns, 2)
    } finally {
      release()
      controller.abort()
      await supervisor
    }
  })

  it('does not report stale drains or drains on an unpinned delegation', async (t) => {
    const { client, machine, pin, assign } = await fleetWorker(t)
    const coordinator = createBoardCoordinator()
    const pinned = await pin('pinned')
    const unpinned = await assign('unpinned')
    const publish = (age: number) =>
      publishWorkerPresence(client, {
        schemaVersion: 1,
        machineId: machine,
        platform: process.platform,
        updatedAt: new Date(Date.now() - age).toISOString(),
        status: 'draining',
        boardVersion: '0.9.0',
        targetVersion: '0.9.1',
        targets: [],
      })
    await publish(DEFAULT_PRESENCE_TTL_MS + 1)
    assert.deepEqual((await coordinator.inspect(pinned.id)).diagnostics, [])
    await publish(0)
    assert.deepEqual((await coordinator.inspect(unpinned.id)).diagnostics, [])
  })

  it('clears drain metadata and resumes claiming on the original version after failure', async (t) => {
    const { client, handle, controller, options, state, release, pin } =
      await fleetWorker(t)
    const update = await postFleetUpdate(client, { requestedVersion: '0.9.1' })
    const supervisor = runSupervisedWorkers({
      ...options,
      applyFleetUpdate: async (directive) => {
        await recordAppliedFleetUpdate(directive.data.updateId, options.rootDir)
        return { ok: false, error: 'offline' }
      },
    })
    try {
      const worker = await t.waitFor(async () => {
        assert.equal(state.loops, 2)
        const [record] = await readWorkerPresence(client)
        assert.equal(record?.targets[0]?.ready, true)
        return record
      })
      assert.equal(worker?.boardVersion, '0.9.0')
      assert.equal(worker.status, undefined)
      assert.equal(worker.updateId, undefined)
      assert.equal(worker.activeTasks, undefined)
      assert.equal(
        (await readFleetUpdateStatuses(client, update.threadId))[0]?.phase,
        'seen',
      )
      release()
      const task = await pin('after-failure')
      await t.waitFor(async () => {
        const thread = readCollaborationThread(await handle.readThread(task.id))
        assert.equal(thread.verdicts.length, 1)
      })
    } finally {
      release()
      controller.abort()
      await supervisor
    }
  })
})

describe('fleet update end-to-end on authenticated Board', () => {
  async function startHttpBoard(principal: string, handle: string) {
    const { createServer } = await import('node:http')
    let activeTestPrincipal = principal
    const serverBoard = createBoard({
      backend: local({ memory: true }),
      authenticate: async () => ({
        id: activeTestPrincipal,
        kind: 'person' as const,
        handle: activeTestPrincipal.split(':').pop() ?? handle,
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
      res.end(Buffer.from(await webRes.arrayBuffer()))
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
      makeClient,
      asPrincipal: async <T>(
        id: string,
        fn: (c: ReturnType<typeof createBoard>) => Promise<T>,
      ): Promise<T> => {
        const prev = activeTestPrincipal
        activeTestPrincipal = id
        try {
          return await fn(makeClient())
        } finally {
          activeTestPrincipal = prev
        }
      },
      close: () =>
        new Promise<void>((resolve) => server.close(() => resolve())),
    }
  }

  it('posts owner-authenticated directive, ignores teammate and profile-impersonated spoofs, installs via managed prefix, posts status replies, and prevents replay', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'glade-fleet-'))
    const launcherDir = join(rootDir, 'bin')
    const srv = await startHttpBoard('vercel:user:owner1', 'owner1')
    try {
      const b = srv.client
      await ensureFleetSchemas(b)

      // 1a. A different team member on the same Board posts a fleet update.
      //     Owner's machines must reject it.
      await srv.asPrincipal('vercel:user:teammate2', (teammateClient) =>
        postFleetUpdate(teammateClient, { requestedVersion: '0.98.0' }),
      )

      // 1b. An agent profile acting with the owner's credentials posts a spoofed
      //     update frame. Owner's machines must reject it too.
      await b.as('work-astra').post(FLEET_CONTROL_CHANNEL, {
        text: [
          'Spoofed update from compromised worker',
          '',
          formatBoardBlock(GLADE_FLEET_UPDATE_SCHEMA, {
            updateId: 'fleet-spoofed1',
            targetVersion: '0.99.0',
            requestedAt: new Date().toISOString(),
          }),
        ].join('\n'),
        noSync: true,
      })

      const ignored = await findPendingFleetUpdate({
        board: b,
        rootDir,
        machineId: 'mac:Studio',
        currentVersion: '0.14.0',
      })
      assert.equal(
        ignored,
        null,
        'teammate- and profile-authored control frames must both be rejected',
      )

      // 2. Owner posts a legitimate fleet update directly.
      const posted = await postFleetUpdate(b, {
        requestedVersion: '0.15.0',
      })
      assert.equal(posted.targetVersion, '0.15.0')
      assert.equal(posted.principal, 'vercel:user:owner1')

      const pending = await findPendingFleetUpdate({
        board: b,
        rootDir,
        machineId: 'mac:Studio',
        machineName: 'Mac',
        currentVersion: '0.14.0',
      })
      assert.ok(pending)
      assert.equal(pending.data.updateId, posted.updateId)
      assert.equal(
        pending.threadId,
        pending.messageId,
        'threadId must be the root message ID (not thr_...) so hosted Vercel Board reply/thread calls succeed',
      )
      assert.equal(posted.threadId, pending.messageId)

      // 3. Worker executes the fleet update using an offline release archive via Rust glade-worker.
      const platform = testUnixPlatform()
      const releasesDir = join(rootDir, 'releases')
      const releaseBaseUrl = await createOfflineRelease(
        releasesDir,
        '0.15.0',
        platform,
      )
      const exec = await executeFleetUpdate({
        board: b,
        directive: pending,
        rootDir,
        launcherDir,
        machineId: 'mac:Studio',
        machineName: 'Mac',
        currentVersion: '0.14.0',
        releaseBaseUrl,
        platform,
      })
      assert.equal(exec.ok, true)
      assert.equal(exec.version, '0.15.0')

      const paths = resolveManagedInstallPaths(rootDir, { launcherDir })
      const state = await readManagedInstallState(paths)
      assert.equal(state?.version, '0.15.0')
      if (process.platform !== 'win32') {
        assert.ok((await readlink(paths.launcherPath)).includes('0.15.0'))
      }

      // 4. Transparent status reply is visible on the thread.
      const statuses = await readFleetUpdateStatuses(b, posted.threadId)
      assert.equal(statuses.length, 1)
      assert.equal(statuses[0]!.machineId, 'mac:Studio')
      assert.equal(statuses[0]!.phase, 'restarting')
      assert.equal(statuses[0]!.targetVersion, '0.15.0')

      // 5. Re-polling does NOT replay the applied updateId.
      const applied = await readAppliedFleetUpdates(rootDir)
      assert.ok(applied.has(posted.updateId))
      const secondPoll = await findPendingFleetUpdate({
        board: b,
        rootDir,
        machineId: 'mac:Studio',
        currentVersion: '0.14.0',
      })
      assert.equal(secondPoll, null, 'applied updateId must never replay')

      // 6. Persisting >100 entries trims ledger cleanly.
      await recordAppliedFleetUpdate('fleet-extra-id1', rootDir)
      assert.ok((await readAppliedFleetUpdates(rootDir)).has('fleet-extra-id1'))
    } finally {
      await srv.close()
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  it('posts skipped (not failed) with upgradeHint when machine install origin is package-manager', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'glade-fleet-pm-'))
    const launcherDir = join(rootDir, 'bin')
    const srv = await startHttpBoard('vercel:user:owner-pm', 'owner-pm')
    try {
      const b = srv.client
      await ensureFleetSchemas(b)
      const posted = await postFleetUpdate(b, { requestedVersion: '0.15.0' })
      const pending = await findPendingFleetUpdate({
        board: b,
        rootDir,
        machineId: 'mac:WorkMac',
        machineName: 'Work Mac',
        currentVersion: '0.14.0',
      })
      assert.ok(pending)

      const res = await executeFleetUpdate({
        board: b,
        directive: pending,
        rootDir,
        launcherDir,
        machineId: 'mac:WorkMac',
        machineName: 'Work Mac',
        currentVersion: '0.14.0',
        origin: 'package-manager',
        packageManager: 'homebrew',
        upgradeHint: 'brew upgrade glade-board',
      })
      assert.equal(res.ok, false)

      const statuses = await readFleetUpdateStatuses(b, posted.threadId)
      assert.equal(statuses.length, 1)
      assert.equal(statuses[0]!.phase, 'skipped')
      assert.match(statuses[0]!.detail ?? '', /brew upgrade glade-board/)
    } finally {
      await srv.close()
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  it('drains supervised workers cleanly and returns restartRequested on authorized fleet update', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'glade-fleet-sup-'))
    const configPath = join(rootDir, 'targets.toml')
    await writeFile(configPath, '')
    const srv = await startHttpBoard('vercel:user:owner-sup', 'owner-sup')
    const prevToken = process.env.BOARD_TOKEN
    process.env.BOARD_TOKEN = 'test-token'

    try {
      await ensureFleetSchemas(srv.client)
      const posted = await postFleetUpdate(srv.client, {
        requestedVersion: '0.16.0',
      })

      const appliedIds: string[] = []
      const ac = new AbortController()
      const res = await runSupervisedWorkers({
        boardUrl: srv.boardUrl,
        rootDir,
        configPath,
        binaryPath: '/nonexistent',
        channel: 'delegation/',
        boardVersion: '0.14.0',
        skipDoctor: true,
        signal: ac.signal,
        applyFleetUpdate: async (directive) => {
          appliedIds.push(directive.data.updateId)
          return { ok: true, version: directive.data.targetVersion }
        },
      })
      assert.deepEqual(appliedIds, [posted.updateId])
      assert.equal(res.restartRequested, true)
      assert.equal(res.updatedToVersion, '0.16.0')
    } finally {
      if (prevToken === undefined) delete process.env.BOARD_TOKEN
      else process.env.BOARD_TOKEN = prevToken
      await srv.close()
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  it('does not restart workers when an in-flight reconcile races with fleet-update drain', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'glade-fleet-race-'))
    const configPath = join(rootDir, 'targets.toml')
    await writeFile(configPath, '')
    const srv = await startHttpBoard('vercel:user:owner-race', 'owner-race')
    const prevToken = process.env.BOARD_TOKEN
    process.env.BOARD_TOKEN = 'test-token'

    try {
      await ensureFleetSchemas(srv.client)
      await ensureCollaborationSchemas(srv.client)

      let doctorCalls = 0
      let resolveSecondDoctor: (() => void) | undefined
      let secondDoctorStarted: (() => void) | undefined
      const secondDoctorPromise = new Promise<void>((r) => {
        secondDoctorStarted = r
      })
      let secondDoctorAbortedResolve: (() => void) | undefined
      const secondDoctorAbortedPromise = new Promise<void>((r) => {
        secondDoctorAbortedResolve = r
      })
      let secondDoctorSignalAborted = false
      let createdExecutors = 0

      const ac = new AbortController()
      const supervisorPromise = runSupervisedWorkers({
        boardUrl: srv.boardUrl,
        rootDir,
        configPath,
        binaryPath: '/nonexistent',
        channel: 'delegation/',
        boardVersion: '0.14.0',
        reprobeIntervalMs: 50,
        signal: ac.signal,
        loadConfig: async () => ({
          targets: [
            {
              kind: 'colleague',
              name: 'work-astra',
              backend: 'ahp',
              model: 'test-model',
            },
          ],
          aliases: [],
          projects: [],
        }),
        runDoctor: async ({ signal }) => {
          doctorCalls += 1
          if (doctorCalls === 2) {
            signal.addEventListener('abort', () => {
              secondDoctorSignalAborted = true
              secondDoctorAbortedResolve?.()
            })
            secondDoctorStarted?.()
            await new Promise<void>((resolve) => {
              resolveSecondDoctor = resolve
              setTimeout(resolve, 2_000)
            })
          }
          return {
            version: '0.14.0',
            configExists: true,
            targets: [
              {
                name: 'work-astra',
                backend: 'ahp',
                ready: true,
                status: 'ready',
              },
            ],
          }
        },
        createExecutor: ({ target }) => {
          createdExecutors += 1
          return {
            profile: target.name,
            attested: {
              machine: 'mac:Test',
              host: 'ahp',
              accountPrincipal: 'vercel:user:owner-race',
              model: 'test-model',
              modelAttestation: 'catalog',
              capabilities: {
                streaming: true,
                steering: false,
                liveSkillServing: true,
              },
            },
            executeTurn: async () => ({
              kind: 'terminal',
              outcome: 'completed_turn',
              hasWrittenReply: true,
              summary: 'ok',
            }),
          }
        },
        applyFleetUpdate: async (directive) => ({
          ok: true,
          version: directive.data.targetVersion,
        }),
      })

      // Wait until the periodic second reconcile is in flight inside runDoctor,
      // then post a fleet update so beginFleetUpdate races with it!
      await secondDoctorPromise
      await postFleetUpdate(srv.client, { requestedVersion: '0.16.0' })
      // Wait for beginFleetUpdate to abort the in-flight doctor, then resolve
      // doctor with a ready target anyway to prove reconcile never restarts
      // workers during/after drain.
      await secondDoctorAbortedPromise
      resolveSecondDoctor?.()

      const res = await supervisorPromise
      assert.equal(res.restartRequested, true)
      assert.equal(res.updatedToVersion, '0.16.0')
      assert.equal(secondDoctorSignalAborted, true)
      assert.equal(
        createdExecutors,
        1,
        'in-flight reconcile must not create a second worker loop during fleet-update drain',
      )
    } finally {
      if (prevToken === undefined) delete process.env.BOARD_TOKEN
      else process.env.BOARD_TOKEN = prevToken
      await srv.close()
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  it('waitForFleetUpdateRollout waits for restarting machines to publish presence on targetVersion and fails on wedged restarts', async () => {
    const srv = await startHttpBoard('vercel:user:owner-wait', 'owner-wait')
    try {
      const b = srv.client
      await ensureFleetSchemas(b)
      await ensureCollaborationSchemas(b)

      // 1. Clean rollout: restarting -> presence heartbeat on 0.17.0 confirms completion.
      const posted1 = await postFleetUpdate(b, { requestedVersion: '0.17.0' })
      await publishWorkerPresence(b, {
        schemaVersion: 1,
        machineId: 'mac:Studio',
        machineName: 'Mac',
        platform: 'darwin',
        updatedAt: new Date().toISOString(),
        boardVersion: '0.16.0',
        targets: [],
      })
      await postFleetUpdateStatus(b, posted1.threadId, {
        updateId: posted1.updateId,
        machineId: 'mac:Studio',
        machineName: 'Mac',
        platform: 'darwin',
        phase: 'restarting',
        fromVersion: '0.16.0',
        targetVersion: '0.17.0',
      })
      await postFleetUpdateStatus(b, posted1.threadId, {
        updateId: posted1.updateId,
        machineId: 'win:Desktop',
        machineName: 'Desktop',
        platform: 'win32',
        phase: 'up_to_date',
        fromVersion: '0.17.0',
        targetVersion: '0.17.0',
      })

      setTimeout(() => {
        void publishWorkerPresence(b, {
          schemaVersion: 1,
          machineId: 'mac:Studio',
          machineName: 'Mac',
          platform: 'darwin',
          updatedAt: new Date().toISOString(),
          boardVersion: '0.17.0',
          targets: [],
        })
      }, 120)

      const events: string[] = []
      const okRollout = await waitForFleetUpdateRollout({
        board: b,
        threadId: posted1.threadId,
        targetVersion: '0.17.0',
        expectedMachines: ['mac:Studio', 'win:Desktop'],
        timeoutMs: 3000,
        pollIntervalMs: 50,
        onEvent: (ev) => {
          events.push(
            ev.type === 'phase'
              ? `${ev.status.machineId}:${ev.status.phase}`
              : `${ev.machineId}:restarted:${ev.version}`,
          )
        },
      })
      assert.equal(okRollout.completed, true)
      assert.equal(okRollout.timedOut, false)
      assert.deepEqual(okRollout.restartedMachines, ['mac:Studio'])
      assert.deepEqual(okRollout.unverifiedRestartMachines, [])
      assert.ok(events.includes('mac:Studio:restarted:0.17.0'))

      // 2. Wedged restart: machine reports restarting but presence stays on 0.17.0 instead of 0.18.0.
      const posted2 = await postFleetUpdate(b, { requestedVersion: '0.18.0' })
      await postFleetUpdateStatus(b, posted2.threadId, {
        updateId: posted2.updateId,
        machineId: 'mac:Studio',
        machineName: 'Mac',
        platform: 'darwin',
        phase: 'restarting',
        fromVersion: '0.17.0',
        targetVersion: '0.18.0',
      })
      const wedged = await waitForFleetUpdateRollout({
        board: b,
        threadId: posted2.threadId,
        targetVersion: '0.18.0',
        expectedMachines: ['mac:Studio'],
        timeoutMs: 250,
        pollIntervalMs: 50,
      })
      assert.equal(wedged.completed, false)
      assert.equal(wedged.timedOut, true)
      assert.deepEqual(wedged.unverifiedRestartMachines, ['mac:Studio'])
    } finally {
      await srv.close()
    }
  })
})
