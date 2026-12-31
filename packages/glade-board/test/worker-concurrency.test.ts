import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  createAssignment,
  readCollaborationThread,
  type AttestedWorker,
  type GladeAssignmentV1,
} from '@gladeai/glade-board-protocol/collaboration'
import {
  DEFAULT_WORKER_CONCURRENCY,
  runSupervisedWorkers,
} from '../src/supervisor.ts'
import { loadTargetsConfig, type TargetsConfig } from '../src/targets.ts'
import { createWorkerPoller } from '../src/worker-polling.ts'
import type { DelegationExecutor } from '../src/worker.ts'
import { httpBoard } from './http-board.ts'

function makeAssignment(opts: {
  readonly id: string
  readonly project: string
  readonly profile?: string
  readonly workspace?: string
  readonly workspaceMode?: 'required' | 'none' | 'worktree'
  readonly machine?: string
}): GladeAssignmentV1 {
  return {
    assignmentId: opts.id,
    project: {
      name: opts.project,
      ...(opts.workspace ? { workspace: opts.workspace } : {}),
      ...(opts.workspaceMode ? { workspaceMode: opts.workspaceMode } : {}),
    },
    target: {
      profile: opts.profile ?? 'personal-astra',
      constraints: opts.machine ? { machine: opts.machine } : {},
    },
    guidance: { artifactDigest: 'sha256:g', revision: 'v1' },
    brief: {
      promptHash: 'sha256:p',
      summary: `Task ${opts.id}`,
    },
    reviewPolicy: 'independent_review',
  }
}

function makeAttested(machine: string): AttestedWorker {
  return {
    host: 'codex',
    machine,
    accountPrincipal: 'owner',
    model: 'gpt-6.3-astra',
    modelAttestation: 'catalog',
    capabilities: {
      streaming: false,
      steering: false,
      liveSkillServing: false,
    },
  }
}

describe('shared Board polling', () => {
  it('coalesces ready lists and holds a sibling claim after another profile receives 429', async (t) => {
    const claims: { path: string; at: number }[] = []
    const reads: number[] = []
    const srv = await httpBoard(t, (url) => {
      if (
        url.pathname.endsWith('/tasks') &&
        url.searchParams.get('state') === 'ready'
      )
        reads.push(performance.now())
      if (!url.pathname.endsWith('/claim')) return
      claims.push({ path: url.pathname, at: performance.now() })
      if (claims.length === 1) {
        return Response.json(
          { error: { code: 'rate_limited', message: 'Too Many Requests' } },
          { status: 429, headers: { 'Retry-After': '2' } },
        )
      }
    })
    const rootDir = await mkdtemp(join(tmpdir(), 'glade-throttle-'))
    t.after(() => rm(rootDir, { recursive: true, force: true }))
    const profiles = ['personal-astra', 'work-astra']
    for (const profile of profiles) {
      await createAssignment(
        srv.handle,
        'delegation/queue',
        makeAssignment({
          id: profile,
          profile,
          project: 'acme/queue',
          workspaceMode: 'none',
        }),
      )
    }
    const executed: string[] = []
    await runSupervisedWorkers({
      boardUrl: process.env.BOARD_URL!,
      rootDir,
      configPath: join(rootDir, 'targets.toml'),
      binaryPath: '/unused/glade-worker',
      channel: 'delegation/',
      skipDoctor: true,
      once: true,
      signal: AbortSignal.timeout(8_000),
      loadConfig: async () => ({
        targets: profiles.map((name) => ({
          name,
          kind: 'colleague',
          backend: 'codex',
          model: 'test',
        })),
        aliases: [],
        projects: [],
      }),
      createExecutor: ({ target }) => ({
        profile: target.name,
        attested: makeAttested('mac:test'),
        async executeTurn({ assignment }) {
          executed.push(`${target.name}:${assignment.assignmentId}`)
          return {
            kind: 'terminal',
            outcome: 'completed_turn',
            hasWrittenReply: true,
            summary: 'done',
          }
        },
      }),
    })
    assert.deepEqual(
      executed.sort(),
      profiles.map((p) => `${p}:${p}`),
    )
    assert.equal(claims.length, 3)
    const first = claims[0]!
    assert.equal(reads.filter((at) => at <= first.at).length, 1)
    assert.ok(reads.slice(1).every((at) => at - first.at >= 1_990))
    const sibling = claims.find((c) => c.path !== first.path)
    assert.ok(
      sibling && sibling.at - first.at >= 1_990,
      'sibling must wait for Retry-After',
    )
  })

  it('refreshes a sibling woken by an event during an older ready read', async () => {
    let reads = 0
    const polling = createWorkerPoller(async () => ++reads)
    const { signal } = new AbortController()
    const first = polling.ready(signal)
    polling.invalidate()
    const sibling = polling.ready(signal)
    assert.equal(await first, 1)
    assert.equal(await sibling, 2)
  })

  it('rechecks extended cooldowns across wakeups and aborts admission on drain', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
    t.mock.method(performance, 'now', () => Date.now())
    let reads = 0
    const polling = createWorkerPoller(async () => ++reads)
    const ctrl = new AbortController()
    polling.observe(new Error("Vercel's API rate-limited 5 tries in 22s"))
    const waiting = polling.ready(ctrl.signal)
    t.mock.timers.tick(1_000)
    polling.invalidate()
    polling.observe({ status: 429, retryAfter: 5 })
    t.mock.timers.tick(1_000)
    await Promise.resolve()
    assert.equal(reads, 0)
    t.mock.timers.tick(4_000)
    assert.equal(await waiting, 1)
    polling.observe({ code: 'rate_limited' })
    const claim = polling.beforeClaim(ctrl.signal)
    ctrl.abort()
    await assert.rejects(claim, { name: 'AbortError' })
  })
})

describe('worker concurrency, direct-workspace mutex, and zero-spin machine preflight', () => {
  it('runs multiple projects on the same target concurrently and serializes only same-directory direct checkouts', async (t) => {
    const srv = await httpBoard(t)
    const dir = await mkdtemp(join(tmpdir(), 'glade-conc-'))
    t.after(() => rm(dir, { recursive: true, force: true }))

    const repoAlpha = join(dir, 'alpha')
    const repoBeta = join(dir, 'beta')
    await mkdir(repoAlpha, { recursive: true })
    await mkdir(repoBeta, { recursive: true })

    // Task 1: alpha (worktree)
    // Task 2: beta (required direct checkout)
    // Task 3: beta (required direct checkout, SAME dir as Task 2 -> must wait for Task 2)
    // Task 4: alpha (worktree, SAME repo as Task 1 -> safe to run concurrently!)
    const t1 = await createAssignment(
      srv.handle,
      'delegation/acme-alpha',
      makeAssignment({
        id: 'assign-alpha-wt-1',
        project: 'acme/alpha',
        workspace: repoAlpha,
        workspaceMode: 'worktree',
        machine: 'win:WINBOX',
      }),
    )
    const t2 = await createAssignment(
      srv.handle,
      'delegation/acme-beta',
      makeAssignment({
        id: 'assign-beta-direct-1',
        project: 'acme/beta',
        workspace: repoBeta,
        workspaceMode: 'required',
        machine: 'win:WINBOX',
      }),
    )
    const t3 = await createAssignment(
      srv.handle,
      'delegation/acme-beta',
      makeAssignment({
        id: 'assign-beta-direct-2',
        project: 'acme/beta',
        workspace: repoBeta,
        workspaceMode: 'required',
        machine: 'win:WINBOX',
      }),
    )
    const t4 = await createAssignment(
      srv.handle,
      'delegation/acme-alpha',
      makeAssignment({
        id: 'assign-alpha-wt-2',
        project: 'acme/alpha',
        workspace: repoAlpha,
        workspaceMode: 'worktree',
        machine: 'win:WINBOX',
      }),
    )

    let activeTotal = 0
    let maxConcurrent = 0
    let activeBetaDirect = 0
    let maxBetaDirectConcurrent = 0
    let completed = 0
    const started = new Set<string>()
    let releaseFirstWave!: () => void
    const firstWaveGate = new Promise<void>((r) => {
      releaseFirstWave = r
    })
    let resolveAllDone!: () => void
    const allDone = new Promise<void>((r) => {
      resolveAllDone = r
    })

    const cfg: TargetsConfig = {
      board: { name: 'WINBOX' },
      targets: [
        {
          kind: 'colleague',
          name: 'personal-astra',
          backend: 'codex',
          domain: 'personal',
          model: 'gpt-6.3-astra',
        },
      ],
      aliases: [],
      projects: [],
    }

    const ctrl = new AbortController()
    const supPromise = runSupervisedWorkers({
      boardUrl: process.env.BOARD_URL!,
      rootDir: join(dir, 'home'),
      configPath: join(dir, 'targets.toml'),
      binaryPath: '/unused/glade-worker',
      channel: 'delegation/',
      skipDoctor: true,
      disableFleetUpdate: true,
      signal: ctrl.signal,
      loadConfig: async () => cfg,
      createExecutor: (): DelegationExecutor => ({
        profile: 'personal-astra',
        attested: makeAttested('win:WINBOX'),
        async executeTurn({ assignment }) {
          activeTotal += 1
          maxConcurrent = Math.max(maxConcurrent, activeTotal)
          started.add(assignment.assignmentId)

          const isBetaDirect = assignment.project.name === 'acme/beta'
          if (isBetaDirect) {
            activeBetaDirect += 1
            maxBetaDirectConcurrent = Math.max(
              maxBetaDirectConcurrent,
              activeBetaDirect,
            )
          }

          // Once 3 distinct tasks are simultaneously in-flight (both alpha
          // worktrees + first beta direct checkout), release the wave.
          if (activeTotal >= DEFAULT_WORKER_CONCURRENCY) {
            releaseFirstWave()
          }
          await firstWaveGate
          // Small yield so any erroneous overlap on beta would surface.
          await new Promise((r) => setTimeout(r, 25))

          if (isBetaDirect) activeBetaDirect -= 1
          activeTotal -= 1
          completed += 1
          if (completed === 4) resolveAllDone()

          return {
            kind: 'terminal',
            outcome: 'completed_turn',
            hasWrittenReply: true,
            summary: `Done ${assignment.assignmentId}`,
          }
        },
      }),
    })

    await Promise.race([
      allDone,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error('timed out waiting for 4 tasks')),
          10_000,
        ),
      ),
    ])

    // Wait for the final verdict to finish posting before aborting the supervisor.
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const views = await Promise.all(
        [t1, t2, t3, t4].map(async (msg) =>
          readCollaborationThread(await srv.handle.readThread(msg.id)),
        ),
      )
      if (views.every((v) => v.verdicts.length === 1)) break
      await new Promise((r) => setTimeout(r, 25))
    }

    ctrl.abort()
    await supPromise

    assert.equal(maxConcurrent, 3, 'expected 3 tasks to run in parallel')
    assert.equal(
      maxBetaDirectConcurrent,
      1,
      'expected same-directory direct checkouts to serialize strictly',
    )
    assert.equal(started.size, 4)

    for (const msg of [t1, t2, t3, t4]) {
      const view = readCollaborationThread(await srv.handle.readThread(msg.id))
      assert.equal(view.verdicts.length, 1)
      assert.equal(view.verdicts[0]?.data.outcome, 'completed_turn')
    }
  })

  it('never claims tasks pinned to another machine and avoids head-of-line blocking', async (t) => {
    const srv = await httpBoard(t)
    const dir = await mkdtemp(join(tmpdir(), 'glade-pin-'))
    t.after(() => rm(dir, { recursive: true, force: true }))

    // Head of queue is pinned to win:WINBOX; second task is pinned to mac:MacBook.
    const winTask = await createAssignment(
      srv.handle,
      'delegation/acme-obob',
      makeAssignment({
        id: 'assign-winbox-only',
        project: 'acme/obob',
        workspaceMode: 'none',
        machine: 'win:WINBOX',
      }),
    )
    const macTask = await createAssignment(
      srv.handle,
      'delegation/acme-local',
      makeAssignment({
        id: 'assign-mac-only',
        project: 'acme/local',
        workspaceMode: 'none',
        machine: 'mac:MacBook',
      }),
    )

    const executed: string[] = []
    let resolveMacDone!: () => void
    const macDone = new Promise<void>((r) => {
      resolveMacDone = r
    })

    const cfg: TargetsConfig = {
      board: { name: 'MacBook' },
      targets: [
        {
          kind: 'colleague',
          name: 'personal-astra',
          backend: 'codex',
          domain: 'personal',
          model: 'gpt-6.3-astra',
          concurrency: 2,
        },
      ],
      aliases: [],
      projects: [],
    }

    const ctrl = new AbortController()
    const supPromise = runSupervisedWorkers({
      boardUrl: process.env.BOARD_URL!,
      rootDir: join(dir, 'home'),
      configPath: join(dir, 'targets.toml'),
      binaryPath: '/unused/glade-worker',
      channel: 'delegation/',
      skipDoctor: true,
      disableFleetUpdate: true,
      signal: ctrl.signal,
      loadConfig: async () => cfg,
      createExecutor: (): DelegationExecutor => ({
        profile: 'personal-astra',
        attested: makeAttested('mac:MacBook'),
        async executeTurn({ assignment }) {
          executed.push(assignment.assignmentId)
          if (assignment.assignmentId === 'assign-mac-only') {
            resolveMacDone()
          }
          return {
            kind: 'terminal',
            outcome: 'completed_turn',
            hasWrittenReply: true,
            summary: `Done on Mac: ${assignment.assignmentId}`,
          }
        },
      }),
    })

    await Promise.race([
      macDone,
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error('timed out waiting for mac task')),
          8_000,
        ),
      ),
    ])

    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const macView = readCollaborationThread(
        await srv.handle.readThread(macTask.id),
      )
      if (macView.verdicts.length === 1) break
      await new Promise((r) => setTimeout(r, 25))
    }

    // Wait briefly to ensure Mac never touches winTask even after finishing macTask.
    await new Promise((r) => setTimeout(r, 150))
    ctrl.abort()
    await supPromise

    assert.deepEqual(executed, ['assign-mac-only'])

    const winThread = await srv.handle.readThread(winTask.id)
    assert.equal(winThread.task?.state, 'ready')
    assert.equal(
      winThread.replies.length,
      0,
      'win:WINBOX task must stay untouched (zero spin claims or deliveries from Mac)',
    )

    const macView = readCollaborationThread(
      await srv.handle.readThread(macTask.id),
    )
    assert.equal(macView.verdicts.length, 1)
  })

  it('parses per-target concurrency from targets.toml via glade-worker config load', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-conc-toml-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const configPath = join(dir, 'targets.toml')
    await writeFile(
      configPath,
      `[targets.personal-astra]
backend = "codex"
domain = "personal"
model = "gpt-6.3-astra"
concurrency = 5
`,
      'utf8',
    )
    const cfg = await loadTargetsConfig(configPath, {
      binaryOptions: { managedRoot: null, allowPathFallback: false },
    })
    const astra = cfg.targets.find((target) => target.name === 'personal-astra')
    assert.ok(astra)
    assert.equal(astra.concurrency, 5)
  })
})
