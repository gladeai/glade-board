import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { promisify } from 'node:util'
import {
  readCollaborationThread,
  type GladeAssignmentV1,
} from '@gladeai/glade-board-protocol/collaboration'
import type { BoardClaim } from '@gladeai/glade-board-protocol/board'
import { isProviderSetupGateError } from '../src/ahp-runner.ts'
import { createAgentDelegationExecutor } from '../src/executor.ts'
import { readWorkerPresence } from '../src/presence.ts'
import {
  DOCTOR_UNREADY_DRAIN_THRESHOLD,
  runSupervisedWorkers,
} from '../src/supervisor.ts'
import {
  formatLeaseError,
  isDefinitiveLeaseLossError,
  runWorkerTask,
  type DelegationExecutor,
} from '../src/worker.ts'
import { httpBoard } from './http-board.ts'

const execFileAsync = promisify(execFile)

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

function makeSimpleExecutor(
  profile: string,
  executeTurn: DelegationExecutor['executeTurn'],
): DelegationExecutor {
  return {
    profile,
    attested: {
      machine: 'mac:test-machine',
      host: 'ahp',
      accountPrincipal: 'local:user:test',
      model: 'test-model',
      modelAttestation: 'catalog',
      capabilities: {
        streaming: true,
        steering: false,
        liveSkillServing: true,
      },
    },
    executeTurn,
  }
}

describe('lease error classification and formatting', () => {
  it('distinguishes transient transport/5xx/timeout errors from definitive claim loss', () => {
    // Transient errors must NEVER trigger immediate lease loss.
    assert.equal(
      isDefinitiveLeaseLossError(
        Object.assign(new Error("Vercel's API didn't answer: fetch failed"), {
          status: 502,
          code: 'unreachable',
        }),
      ),
      false,
    )
    assert.equal(
      isDefinitiveLeaseLossError(
        Object.assign(new Error('Service Unavailable'), { status: 503 }),
      ),
      false,
    )
    assert.equal(
      isDefinitiveLeaseLossError(
        Object.assign(new Error('Too Many Requests'), { status: 429 }),
      ),
      false,
    )
    assert.equal(
      isDefinitiveLeaseLossError(
        Object.assign(new Error('held.renew() timed out after 20000ms'), {
          code: 'renew_timeout',
        }),
      ),
      false,
    )
    assert.equal(
      isDefinitiveLeaseLossError(new TypeError('fetch failed')),
      false,
    )

    // Definitive claim/auth loss must abort immediately.
    assert.equal(
      isDefinitiveLeaseLossError(
        Object.assign(new Error('Claim lost'), {
          status: 409,
          code: 'claim_lost',
        }),
      ),
      true,
    )
    assert.equal(
      isDefinitiveLeaseLossError(
        Object.assign(new Error('Not Found'), { status: 404 }),
      ),
      true,
    )
    assert.equal(
      isDefinitiveLeaseLossError(
        Object.assign(new Error('Unauthorized'), { status: 401 }),
      ),
      true,
    )
    assert.equal(
      isDefinitiveLeaseLossError(
        Object.assign(new Error('Forbidden'), { status: 403 }),
      ),
      true,
    )
    assert.equal(
      isDefinitiveLeaseLossError(
        Object.assign(new Error('Gone'), { status: 410 }),
      ),
      true,
    )

    const formatted = formatLeaseError(
      Object.assign(new Error("Vercel's API didn't answer: fetch failed"), {
        status: 502,
        code: 'unreachable',
      }),
    )
    assert.match(formatted, /status=502/)
    assert.match(formatted, /code=unreachable/)
    assert.match(formatted, /fetch failed/)
  })
})

describe('runWorkerTask lease-renewal resilience and monotonic safety fence', () => {
  it('survives transient 502 errors during background renewal and still posts verdict', async (t) => {
    const srv = await httpBoard(t)
    const msg = await srv.assign('assign-transient-bg-1')
    const workerHandle = srv.handle.as('worker')
    const rawClaim = await workerHandle.tasks.claim(msg.id)

    let renewCalls = 0
    let backgroundTransientInjected = 0
    let turnSignalAborted = false

    const wrappedClaim: BoardClaim = {
      ...rawClaim,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      held: {
        ...rawClaim.held,
        renew: async (leaseSeconds?: number) => {
          renewCalls += 1
          // Calls 1 & 2 are pre-dispatch and post-started boundaries.
          // Calls 3 & 4 are background renewals that hit transient 502s.
          if (renewCalls === 3 || renewCalls === 4) {
            backgroundTransientInjected += 1
            throw Object.assign(
              new Error("Vercel's API didn't answer: fetch failed"),
              { status: 502, code: 'unreachable' },
            )
          }
          const renewed = await rawClaim.held.renew(leaseSeconds)
          return {
            ...renewed,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }
        },
      },
    }

    const executor = makeSimpleExecutor('worker', async ({ signal }) => {
      signal.addEventListener('abort', () => {
        turnSignalAborted = true
      })
      // Stay active long enough for 2 transient failures + 1 successful retry.
      const start = Date.now()
      while (renewCalls < 5 && Date.now() - start < 5_000) {
        await new Promise((r) => setTimeout(r, 20))
      }
      return {
        kind: 'terminal',
        outcome: 'completed_turn',
        hasWrittenReply: true,
        summary: 'Completed cleanly despite 502 blip.',
      }
    })

    const outcome = await runWorkerTask({
      board: srv.handle,
      taskId: msg.id,
      executor,
      existingClaim: wrappedClaim,
      leaseTimings: {
        renewIntervalMs: 30,
        retryInitialMs: 20,
        retryMaxMs: 50,
        safetyMarginMs: 1_000,
        renewTimeoutMs: 2_000,
        boundaryRetryMaxMs: 2_000,
      },
    })

    assert.equal(backgroundTransientInjected, 2)
    assert.equal(turnSignalAborted, false)
    assert.equal(outcome.status, 'verdict_posted')
    assert.ok(outcome.verdictMessageId)
    const view = readCollaborationThread(await srv.handle.readThread(msg.id))
    assert.equal(view.verdicts.length, 1)
    assert.equal(view.verdicts[0]?.body, 'Completed cleanly despite 502 blip.')
  })

  it('retries a transient 502 at the pre-verdict boundary and publishes verdict', async (t) => {
    const srv = await httpBoard(t)
    const msg = await srv.assign('assign-transient-preverdict-1')
    const workerHandle = srv.handle.as('worker')
    const rawClaim = await workerHandle.tasks.claim(msg.id)

    let renewCalls = 0
    let preVerdictFailedOnce = false

    const wrappedClaim: BoardClaim = {
      ...rawClaim,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      held: {
        ...rawClaim.held,
        renew: async (leaseSeconds?: number) => {
          renewCalls += 1
          // Call 1: pre-dispatch, Call 2: post-started, Call 3: pre-verdict (fail once), Call 4: retry succeeds.
          if (renewCalls === 3) {
            preVerdictFailedOnce = true
            throw Object.assign(
              new Error("Vercel's API didn't answer: fetch failed"),
              { status: 502, code: 'unreachable' },
            )
          }
          const renewed = await rawClaim.held.renew(leaseSeconds)
          return {
            ...renewed,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }
        },
      },
    }

    const executor = makeSimpleExecutor('worker', async () => ({
      kind: 'terminal',
      outcome: 'completed_turn',
      hasWrittenReply: true,
      summary: 'Posted after pre-verdict retry.',
    }))

    const outcome = await runWorkerTask({
      board: srv.handle,
      taskId: msg.id,
      executor,
      existingClaim: wrappedClaim,
      leaseTimings: {
        renewIntervalMs: 10_000,
        retryInitialMs: 20,
        retryMaxMs: 50,
        safetyMarginMs: 1_000,
        renewTimeoutMs: 2_000,
        boundaryRetryMaxMs: 2_000,
      },
    })

    assert.equal(preVerdictFailedOnce, true)
    assert.equal(outcome.status, 'verdict_posted')
    assert.ok(outcome.verdictMessageId)
  })

  it('aborts immediately on definitive 409 claim_lost and never posts a verdict', async (t) => {
    const srv = await httpBoard(t)
    const msg = await srv.assign('assign-definitive-409-1')
    const workerHandle = srv.handle.as('worker')
    const rawClaim = await workerHandle.tasks.claim(msg.id)

    let renewCalls = 0
    let turnAborted = false

    const wrappedClaim: BoardClaim = {
      ...rawClaim,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      held: {
        ...rawClaim.held,
        renew: async (leaseSeconds?: number) => {
          renewCalls += 1
          if (renewCalls === 3) {
            throw Object.assign(new Error('Claim already taken'), {
              status: 409,
              code: 'claim_lost',
            })
          }
          const renewed = await rawClaim.held.renew(leaseSeconds)
          return {
            ...renewed,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }
        },
      },
    }

    const executor = makeSimpleExecutor('worker', async ({ signal }) => {
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          turnAborted = true
          resolve()
          return
        }
        const timer = setTimeout(resolve, 5_000)
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            turnAborted = true
            resolve()
          },
          { once: true },
        )
      })
      return {
        kind: 'uncertain',
        outcome: 'interrupted',
        hasWrittenReply: false,
        summary: 'Interrupted by claim loss.',
      }
    })

    const outcome = await runWorkerTask({
      board: srv.handle,
      taskId: msg.id,
      executor,
      existingClaim: wrappedClaim,
      leaseTimings: {
        renewIntervalMs: 30,
        retryInitialMs: 20,
        retryMaxMs: 50,
        safetyMarginMs: 1_000,
        renewTimeoutMs: 2_000,
        boundaryRetryMaxMs: 2_000,
      },
    })

    assert.equal(turnAborted, true)
    assert.equal(outcome.status, 'lease_lost')
    assert.match(outcome.leaseLossReason ?? '', /claim_lost/)
    const view = readCollaborationThread(await srv.handle.readThread(msg.id))
    assert.equal(view.verdicts.length, 0)
  })

  it('trips the monotonic safety fence even when held.renew() hangs indefinitely', async (t) => {
    const srv = await httpBoard(t)
    const msg = await srv.assign('assign-hung-renew-fence-1')
    const workerHandle = srv.handle.as('worker')
    const rawClaim = await workerHandle.tasks.claim(msg.id)

    let renewCalls = 0
    let turnAborted = false

    const wrappedClaim: BoardClaim = {
      ...rawClaim,
      expiresAt: new Date(Date.now() + 260).toISOString(),
      held: {
        ...rawClaim.held,
        renew: async (leaseSeconds?: number) => {
          renewCalls += 1
          if (renewCalls >= 3) {
            // Simulate a wedged HTTP socket that never resolves or rejects.
            return new Promise<BoardClaim>(() => {})
          }
          const renewed = await rawClaim.held.renew(leaseSeconds)
          return {
            ...renewed,
            expiresAt: new Date(Date.now() + 260).toISOString(),
          }
        },
      },
    }

    const executor = makeSimpleExecutor('worker', async ({ signal }) => {
      await new Promise<void>((resolve) => {
        if (signal.aborted) {
          turnAborted = true
          resolve()
          return
        }
        const timer = setTimeout(resolve, 5_000)
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            turnAborted = true
            resolve()
          },
          { once: true },
        )
      })
      return {
        kind: 'uncertain',
        outcome: 'interrupted',
        hasWrittenReply: false,
        summary: 'Aborted by safety fence.',
      }
    })

    const startedAt = Date.now()
    const outcome = await runWorkerTask({
      board: srv.handle,
      taskId: msg.id,
      executor,
      existingClaim: wrappedClaim,
      leaseTimings: {
        renewIntervalMs: 30,
        retryInitialMs: 20,
        retryMaxMs: 50,
        safetyMarginMs: 80,
        // Intentionally much longer than the lease so the monotonic fence
        // timer must be what triggers the abort rather than renewTimeoutMs.
        renewTimeoutMs: 10_000,
        boundaryRetryMaxMs: 500,
      },
    })
    const elapsedMs = Date.now() - startedAt

    assert.equal(turnAborted, true)
    assert.equal(outcome.status, 'lease_lost')
    assert.match(outcome.leaseLossReason ?? '', /monotonic lease safety fence/)
    assert.ok(
      elapsedMs < 2_500,
      `expected monotonic fence to abort promptly, took ${String(elapsedMs)}ms`,
    )
    const view = readCollaborationThread(await srv.handle.readThread(msg.id))
    assert.equal(view.verdicts.length, 0)
  })
})

async function createFakeAhpBinary(
  dir: string,
  ownerState: 'running' | 'stopped',
  launchedMarkerPath: string,
): Promise<string> {
  const script = join(dir, `fake-ahp-${ownerState}.mjs`)
  await writeFile(
    script,
    `#!/usr/bin/env node
import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
if (args[0] === 'agent' && args[1] === 'ps') {
  process.stdout.write(JSON.stringify([{ host: { instanceId: 'test-instance-1' } }]) + '\\n')
} else if (args[0] === 'action' && args[1] === 'prepare') {
  process.stdout.write(JSON.stringify({ ok: true }) + '\\n')
} else if (args[0] === 'action' && args[1] === 'launch') {
  process.stdout.write(JSON.stringify({ status: 'accepted', assignment: { id: 'act-test' } }) + '\\n')
} else if (args[0] === 'action' && args[1] === 'result') {
  writeFileSync(${JSON.stringify(launchedMarkerPath)}, process.cwd())
  process.stdout.write(JSON.stringify({ status: 'pending' }) + '\\n')
} else if (args[0] === 'action' && args[1] === 'status') {
  process.stdout.write(JSON.stringify({ owner: { state: ${JSON.stringify(ownerState)} } }) + '\\n')
} else {
  process.stderr.write('unexpected args: ' + args.join(' ') + '\\n')
  process.exitCode = 1
}
`,
    { mode: 0o755 },
  )
  if (process.platform === 'win32') {
    const cmd = join(dir, `fake-ahp-${ownerState}.cmd`)
    await writeFile(
      cmd,
      `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`,
    )
    return cmd
  }
  return script
}

async function initTempGitRepo(repoDir: string): Promise<void> {
  await mkdir(repoDir, { recursive: true })
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoDir })
  await execFileAsync('git', ['config', 'user.name', 'Test User'], {
    cwd: repoDir,
  })
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: repoDir,
  })
  await writeFile(join(repoDir, 'README.md'), '# test repo\n', 'utf8')
  await execFileAsync('git', ['add', 'README.md'], { cwd: repoDir })
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoDir })
}

describe('AHP detached-owner worktree retention on abort', () => {
  it('retains the isolated worktree when detached owner is still running, and deletes it when stopped', async (t) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), 'glade-ahp-worktree-')),
    )
    t.after(() => rm(root, { recursive: true, force: true }))
    const repoDir = join(root, 'repo')
    await initTempGitRepo(repoDir)

    const runScenario = async (
      ownerState: 'running' | 'stopped',
      assignmentId: string,
    ) => {
      const markerPath = join(root, `launched-${ownerState}.txt`)
      const binaryPath = await createFakeAhpBinary(root, ownerState, markerPath)
      const runsDir = join(root, `runs-${ownerState}`)
      const executor = createAgentDelegationExecutor({
        target: {
          kind: 'colleague',
          name: 'work-astra',
          backend: 'ahp',
          model: 'test-model',
          provider: 'test',
          code: binaryPath,
        },
        runsDir,
        gladeRootDir: root,
        binaryPath,
        machineId: 'mac:test',
      })

      const assignment: GladeAssignmentV1 = {
        assignmentId,
        project: {
          name: 'example/repo',
          workspace: repoDir,
          workspaceMode: 'worktree',
        },
        target: { profile: 'work-astra', constraints: {} },
        guidance: { artifactDigest: 'test', revision: 'v1' },
        brief: {
          promptHash: `sha256:${assignmentId}`,
          summary: 'Check worktree',
        },
        reviewPolicy: 'independent_review',
      }

      const ac = new AbortController()
      const turnPromise = executor.executeTurn({
        threadId: `thread-${ownerState}`,
        attemptId: `att-${ownerState}`,
        assignment,
        signal: ac.signal,
      })

      // Wait for the fake AHP binary to record launch inside the materialized worktree.
      const waitStart = Date.now()
      while (
        !(await pathExists(markerPath)) &&
        Date.now() - waitStart < 5_000
      ) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.ok(
        await pathExists(markerPath),
        `fake AHP binary did not launch for ${ownerState}`,
      )
      const worktreeDir = (await readFile(markerPath, 'utf8')).trim()
      assert.ok(worktreeDir.length > 0)
      assert.notEqual(worktreeDir, repoDir)
      t.after(() => rm(worktreeDir, { recursive: true, force: true }))

      // Abort mid-poll, simulating lease loss or shutdown while detached owner runs.
      ac.abort(new Error('Simulated lease abort'))
      const result = await turnPromise
      assert.equal(result.kind, 'uncertain')
      return { result, worktreeDir }
    }

    // 1. Detached owner still running -> worktree MUST be retained.
    const running = await runScenario('running', 'assign-wt-running')
    assert.equal(
      running.result.kind === 'uncertain' && running.result.retainWorktree,
      true,
    )
    assert.equal(running.result.worktree?.retain, true)
    assert.equal(
      await pathExists(running.worktreeDir),
      true,
      'worktree must NOT be deleted while detached AHP owner is still running',
    )

    // 2. Detached owner confirmed stopped -> executeTurn() leaves the directory
    //    intact through the RFC 0009 retention barrier, signaling `retain: false`
    //    so worker.ts releases it only after Board publication completes.
    const stopped = await runScenario('stopped', 'assign-wt-stopped')
    assert.equal(
      stopped.result.kind === 'uncertain' && stopped.result.retainWorktree,
      false,
    )
    assert.equal(stopped.result.worktree?.retain, false)
    assert.equal(
      await pathExists(stopped.worktreeDir),
      true,
      'executeTurn() must not delete worktreeDir in finally before worker.ts publication',
    )
  })
})

describe('supervisor doctor drain hysteresis', () => {
  it('tolerates transient unready probes below threshold, drains at threshold, and drains immediately on provider_unconfigured', async (t) => {
    assert.equal(DOCTOR_UNREADY_DRAIN_THRESHOLD, 3)
    const srv = await httpBoard(t)
    const rootDir = await mkdtemp(join(tmpdir(), 'glade-sup-hysteresis-'))
    t.after(() => rm(rootDir, { recursive: true, force: true }))

    // Probe sequence:
    // 1: ready (starts worker, executor #1)
    // 2: unready (ahp_unreachable) -> 1/3, keep alive
    // 3: unready (ahp_unreachable) -> 2/3, keep alive
    // 4: ready -> resets counter, STILL executor #1 (never drained!)
    // 5: unready (ahp_unreachable) -> 1/3, keep alive
    // 6: unready (ahp_unreachable) -> 2/3, keep alive
    // 7: unready (ahp_unreachable) -> 3/3, DRAINS worker
    // 8: ready -> restarts worker (executor #2)
    // 9: unready (provider_unconfigured) -> DRAINS IMMEDIATELY on probe 1
    // 10: ready -> restarts worker (executor #3)
    // 11: unready (provider_unconfigured:select-team) -> DRAINS IMMEDIATELY on probe 1
    // 12: ready -> restarts worker (executor #4) -> test aborts supervisor
    type ProbeStep =
      | { ready: true }
      | { ready: false; reason: string; remediation: string }
    const probes: ProbeStep[] = [
      { ready: true },
      { ready: false, reason: 'ahp_unreachable', remediation: 'check bridge' },
      { ready: false, reason: 'ahp_unreachable', remediation: 'check bridge' },
      { ready: true },
      { ready: false, reason: 'ahp_unreachable', remediation: 'check bridge' },
      { ready: false, reason: 'ahp_unreachable', remediation: 'check bridge' },
      { ready: false, reason: 'ahp_unreachable', remediation: 'check bridge' },
      { ready: true },
      {
        ready: false,
        reason: 'provider_unconfigured',
        remediation: 'run configure',
      },
      { ready: true },
      {
        ready: false,
        reason: 'provider_unconfigured:select-team',
        remediation: 'select AI Gateway team',
      },
      { ready: true },
    ]

    let probeIndex = 0
    const executorCountsAtProbe: number[] = []
    let createdExecutors = 0
    let presenceAtProbe3Ready: boolean | undefined
    const ac = new AbortController()

    const supervisorPromise = runSupervisedWorkers({
      boardUrl: process.env.BOARD_URL!,
      channel: 'delegation/hysteresis',
      binaryPath: '/nonexistent',
      rootDir,
      configPath: join(rootDir, 'targets.toml'),
      boardVersion: '0.5.3',
      reprobeIntervalMs: 35,
      unreadyDrainThreshold: 3,
      disableFleetUpdate: true,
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
      runDoctor: async () => {
        const idx = Math.min(probeIndex, probes.length - 1)
        const step = probes[idx]!
        probeIndex += 1
        executorCountsAtProbe.push(createdExecutors)

        if (probeIndex === 4) {
          // Right after probe 3 (2/3 unready), presence should still show work-astra ready.
          const machines = await readWorkerPresence(srv.client)
          const me = machines[0]
          presenceAtProbe3Ready = me?.targets.find(
            (tgt) => tgt.name === 'work-astra',
          )?.ready
        }

        if (probeIndex >= probes.length) {
          // Give probe 10's reconcile a tick to start executor #3, then stop.
          setTimeout(() => ac.abort(), 30)
        }

        return {
          version: '0.5.3',
          configExists: true,
          targets: [
            step.ready
              ? {
                  name: 'work-astra',
                  backend: 'ahp',
                  ready: true,
                  status: 'ready' as const,
                }
              : {
                  name: 'work-astra',
                  backend: 'ahp',
                  ready: false,
                  status: 'degraded' as const,
                  reason: step.reason,
                  remediation: step.remediation,
                },
          ],
        }
      },
      createExecutor: ({ target }) => {
        createdExecutors += 1
        return makeSimpleExecutor(target.name, async () => ({
          kind: 'terminal',
          outcome: 'completed_turn',
          hasWrittenReply: true,
          summary: 'ok',
        }))
      },
    })

    await supervisorPromise

    // Executor #1 created on probe 1, survives probes 2 & 3 (below threshold)
    // and probe 4 (reset) and probes 5 & 6, drained on probe 7, recreated (#2)
    // on probe 8, drained immediately on probe 9 (provider_unconfigured),
    // recreated (#3) on probe 10, drained immediately on probe 11
    // (provider_unconfigured:select-team), and recreated (#4) on probe 12.
    assert.equal(presenceAtProbe3Ready, true)
    assert.equal(createdExecutors, 4)
    // Before probe 8 starts, only 1 executor should ever have been created.
    assert.equal(executorCountsAtProbe[7], 1)
    // Before probe 10 starts, 2 executors should have been created.
    assert.equal(executorCountsAtProbe[9], 2)
    // Before probe 12 starts, 3 executors should have been created.
    assert.equal(executorCountsAtProbe[11], 3)
  })
})

describe('AHP provider setup gate detection', () => {
  it('recognizes both legacy and v2 Configure setup gate errors', () => {
    for (const message of [
      'Sign in through Vercel: Configure, then return to this chat and retry your message.',
      'Authorize your AI Gateway team with SSO through Vercel: Configure → Account & billing, then return to this chat and retry your message.',
      'Select an AI Gateway team in Vercel: Configure → Account & billing, then return to this chat and retry your message.',
      'Repair the invalid vercel.aiGatewayTeam setting in Vercel: Configure → Account & billing, then return to this chat and retry your message.',
      'Finish setting up Vercel to use this model. Then return to your chat and retry your message.',
    ]) {
      assert.equal(isProviderSetupGateError(message), true, message)
    }

    for (const nonGate of [
      'Gateway is limiting requests. Wait before retrying; check your AI Gateway team in Vercel: Configure if it persists.',
      'Model service stopped: disconnected',
    ]) {
      assert.equal(isProviderSetupGateError(nonGate), false, nonGate)
    }
  })
})
