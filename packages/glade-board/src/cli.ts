#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  createAgentDelegationExecutor,
  resolveAgentDelegationBinary,
  runAgentDelegationDoctor,
  type DoctorTargetHealth,
} from './executor.ts'
import { createVercelBoardHandle, ensureCollaborationSchemas } from './index.ts'
import {
  connectBoardAtUrl,
  DEFAULT_LOCAL_BOARD_PORT,
  localBoardStatus,
  readLocalBoardLogs,
  requireBoardUrl,
  resolveLocalBoardPaths,
  startLocalBoard,
  stopLocalBoard,
} from './local.ts'
import { runBoardMcpServer } from './mcp.ts'
import {
  DEFAULT_PRESENCE_TTL_MS,
  defaultMachineId,
  isWorkerPresenceFresh,
  publishWorkerPresence,
  readWorkerPresence,
  type WorkerPresenceRecord,
} from './presence.ts'
import { ensureAgentDelegationBinary } from './provision.ts'
import { installBoardService } from './service.ts'
import {
  addProjectPolicy,
  alignTargetsToml,
  initTargetsToml,
  setBoardConnection,
} from './setup.ts'

function isNotLoggedInError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const rec = err as { readonly code?: unknown; readonly message?: unknown }
  return (
    rec.code === 'not_logged_in' ||
    (typeof rec.message === 'string' &&
      rec.message.toLowerCase().includes('not logged in'))
  )
}

function runInteractiveVercelLogin(): boolean {
  console.log(
    '  Vercel account not signed in — launching interactive `npx -y vercel login`...',
  )
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx'
  const res = spawnSync(npxBin, ['-y', 'vercel', 'login'], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  })
  return res.status === 0
}

function formatCliError(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const rec = err as {
      readonly message?: unknown
      readonly hint?: unknown
      readonly code?: unknown
    }
    const msg =
      typeof rec.message === 'string' && rec.message.trim().length > 0
        ? rec.message.trim()
        : String(err)
    const hint =
      typeof rec.hint === 'string' && rec.hint.trim().length > 0
        ? `\n  Hint: ${rec.hint.trim()}`
        : ''
    return `${msg}${hint}`
  }
  return String(err)
}

async function discoverActiveVercelTeam(): Promise<string | null> {
  const candidates: string[] = []
  if (process.platform === 'darwin') {
    candidates.push(
      join(
        homedir(),
        'Library',
        'Application Support',
        'com.vercel.cli',
        'config.json',
      ),
    )
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
    const localAppData =
      process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
    candidates.push(
      join(appData, 'com.vercel.cli', 'Data', 'config.json'),
      join(localAppData, 'com.vercel.cli', 'Data', 'config.json'),
      join(appData, 'com.vercel.cli', 'config.json'),
      join(localAppData, 'com.vercel.cli', 'config.json'),
    )
  }
  candidates.push(
    join(
      process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'),
      'com.vercel.cli',
      'config.json',
    ),
    join(
      process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
      'com.vercel.cli',
      'config.json',
    ),
  )

  for (const cfgPath of candidates) {
    try {
      const parsed = JSON.parse(await readFile(cfgPath, 'utf8')) as {
        readonly currentTeam?: string
        readonly cachedTeamSlugs?: Readonly<
          Record<string, { readonly slug?: string }>
        >
      }
      const currentTeam = parsed.currentTeam?.trim()
      if (!currentTeam) continue
      const slug = parsed.cachedTeamSlugs?.[currentTeam]?.slug?.trim()
      return slug || currentTeam
    } catch {
      // try next path
    }
  }
  return null
}
import {
  loadTargetsConfig,
  resolveTargetsTomlPath,
  type BillingDomain,
  type DelegationTarget,
} from './targets.ts'
import { createFileClaimStore, runWorkerTask } from './worker.ts'

function printHelp(): void {
  console.log(`glade-board — manage the singleton local Board, workers, and delegation MCP

Commands:
  setup [--team <slug>] [--local] [--no-service] [--config <path>]
                                                                  One-command machine setup: provision agent-delegation, save [board] team, register schemas, and install login service
  up [--port <port>] [--dir <home>] [--tailscale <host>] [--remote] [--with-workers] [--config <path>]
                                                                  Start local Board (or connect to BOARD_URL with --remote) and optionally supervise workers
  status [--dir <home>] [--config <path>]                         Show Board status, local doctor health, and live Board worker presence
  logs [--dir <home>] [--lines <n>]                               Print recent local Board server logs
  stop [--dir <home>]                                             Stop the managed local Board cleanly
  init [--config <path>] [--force]                                Scaffold targets.toml with work/personal targets, aliases, and starter org policies
  project add <pattern> --allowed <domains> --prefer <domain> [--workspace <path>] [--config <path>]
                                                                  Add or update a [projects."..."] policy in targets.toml
  targets [--config <path>]                                       List configured targets, aliases, and project policies from targets.toml
  worker --target <name> [--channel <ch>] [--binary <path>]       Watch the Board and execute tasks for a target (gates on doctor before claiming)
  mcp [--dir <home>] [--config <path>]                            Run the stdio MCP server for Board delegation callers
`)
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name)
  if (idx === -1 || idx + 1 >= args.length) return undefined
  return args[idx + 1]
}

const SUPERVISOR_REPROBE_INTERVAL_MS = 120_000
const DOCTOR_PROBE_TIMEOUT_MS = 20_000

async function runSupervisedWorkers(opts: {
  readonly boardUrl: string
  readonly rootDir?: string | undefined
  readonly configPath: string
  readonly binaryPath: string
  readonly channel: string
  readonly signal: AbortSignal
}): Promise<void> {
  const { raw } = connectBoardAtUrl(opts.boardUrl)
  const handle = createVercelBoardHandle(raw)
  const paths = resolveLocalBoardPaths(opts.rootDir)
  const claimStore = createFileClaimStore(join(paths.rootDir, 'claims'))
  const machineId = defaultMachineId()

  interface ActiveWorker {
    readonly configHash: string
    readonly drain: () => void
    readonly abort: () => void
  }
  const activeWorkers = new Map<string, ActiveWorker>()
  let doctorTargets: DoctorTargetHealth[] = []
  let reconcileInFlight = false

  const publishPresence = async (targets: readonly DoctorTargetHealth[]) => {
    await publishWorkerPresence(raw, {
      schemaVersion: 1,
      machineId,
      platform: process.platform,
      updatedAt: new Date().toISOString(),
      ttlMs: DEFAULT_PRESENCE_TTL_MS,
      targets,
    }).catch(() => undefined)
  }

  const startWorkerLoop = (target: DelegationTarget) => {
    const configHash = JSON.stringify(target)
    const existing = activeWorkers.get(target.name)
    if (existing) {
      if (existing.configHash === configHash) return
      // Configuration for this target changed; drain old loop and start fresh.
      existing.drain()
      activeWorkers.delete(target.name)
    }

    let draining = false
    const claimCtrl = new AbortController()
    const runCtrl = new AbortController()
    const entry: ActiveWorker = {
      configHash,
      drain: () => {
        draining = true
        claimCtrl.abort()
      },
      abort: () => {
        draining = true
        claimCtrl.abort()
        runCtrl.abort()
      },
    }
    activeWorkers.set(target.name, entry)

    const onParentAbort = () => entry.abort()
    if (opts.signal.aborted) {
      entry.abort()
    } else {
      opts.signal.addEventListener('abort', onParentAbort, { once: true })
    }

    const executor = createAgentDelegationExecutor({
      target,
      binaryPath: opts.binaryPath,
      runsDir: join(paths.rootDir, 'runs'),
      configPath: opts.configPath,
      onProviderDegraded(reason, remediation) {
        console.error(
          `[glade-board] target "${target.name}" marked degraded (${reason}): ${remediation}`,
        )
        entry.drain()
        doctorTargets = doctorTargets.map((d) =>
          d.name === target.name
            ? {
                ...d,
                ready: false,
                status: 'degraded' as const,
                reason,
                remediation,
              }
            : d,
        )
        void publishPresence(doctorTargets)
      },
    })

    console.log(
      `[glade-board] started worker "${target.name}" on ${opts.boardUrl} as ${machineId}`,
    )

    void (async () => {
      let backoffMs = 1000
      try {
        while (!opts.signal.aborted && !draining) {
          try {
            const next = await raw
              .as(executor.profile)
              .tasks.claim(
                { channel: opts.channel, wait: 30 },
                { signal: claimCtrl.signal },
              )
            if (!next) {
              backoffMs = 1000
              continue
            }
            backoffMs = 1000
            const taskId = next.task.id
            const existingClaim = {
              taskId,
              epoch: next.epoch,
              token: next.token,
              expiresAt: next.until,
              held: handle
                .as(executor.profile)
                .tasks.held(taskId, { epoch: next.epoch, token: next.token }),
            }
            console.log(
              `[glade-board worker:${executor.profile}] claimed task #${taskId}`,
            )
            const outcome = await runWorkerTask({
              board: handle,
              taskId,
              executor,
              existingClaim,
              claimStore,
              signal: runCtrl.signal,
            })
            console.log(
              `[glade-board worker:${executor.profile}] task #${taskId} -> ${outcome.status} (verdict: ${outcome.verdictMessageId ?? 'none'})`,
            )
          } catch (err) {
            if (opts.signal.aborted || draining) break
            // Isolate per-worker failures so one claim_lost or transient network
            // error never crashes sibling workers.
            console.error(
              `[glade-board worker:${executor.profile}] error (backing off ${String(backoffMs)}ms): ${err instanceof Error ? err.message : String(err)}`,
            )
            await new Promise((r) => setTimeout(r, backoffMs))
            backoffMs = Math.min(backoffMs * 2, 30_000)
          }
        }
      } finally {
        opts.signal.removeEventListener('abort', onParentAbort)
        if (activeWorkers.get(target.name) === entry) {
          activeWorkers.delete(target.name)
        }
      }
    })()
  }

  const reconcile = async (initial: boolean) => {
    if (reconcileInFlight) return
    reconcileInFlight = true
    try {
      let config: Awaited<ReturnType<typeof loadTargetsConfig>>
      try {
        config = await loadTargetsConfig(opts.configPath)
      } catch (err) {
        console.error(
          `[glade-board] failed to load targets.toml during reconcile: ${err instanceof Error ? err.message : String(err)}`,
        )
        return
      }

      const doctorCtrl = new AbortController()
      const onParentAbort = () => doctorCtrl.abort()
      opts.signal.addEventListener('abort', onParentAbort, { once: true })
      const doctorTimeout = setTimeout(
        () => doctorCtrl.abort(new Error('doctor timed out')),
        DOCTOR_PROBE_TIMEOUT_MS,
      )

      let nextDoctorTargets: DoctorTargetHealth[] = []
      let doctorOk = false
      try {
        const report = await runAgentDelegationDoctor({
          binaryPath: opts.binaryPath,
          configPath: opts.configPath,
          signal: doctorCtrl.signal,
        })
        if (report.configError) {
          console.error(
            `[glade-board] doctor reported configError (fail-closed): ${report.configError}`,
          )
        } else {
          nextDoctorTargets = [...report.targets]
          doctorOk = true
        }
      } catch (err) {
        console.error(
          `[glade-board] doctor check failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      } finally {
        clearTimeout(doctorTimeout)
        opts.signal.removeEventListener('abort', onParentAbort)
      }

      if (!doctorOk) {
        // On transient doctor failure after initial startup, keep existing
        // in-flight turns alive and refresh heartbeat with last known targets.
        if (initial) {
          doctorTargets = []
          await publishPresence(doctorTargets)
        } else {
          await publishPresence(doctorTargets)
        }
        return
      }

      doctorTargets = nextDoctorTargets
      await publishPresence(doctorTargets)

      const healthByName = new Map(doctorTargets.map((t) => [t.name, t]))
      const readyNames = new Set<string>()

      for (const target of config.targets) {
        const h = healthByName.get(target.name)
        if (h?.ready) {
          readyNames.add(target.name)
          startWorkerLoop(target)
        } else if (initial) {
          console.log(
            `[glade-board] skipping unready target "${target.name}": ${h?.reason ?? 'missing_doctor_record'} (${h?.remediation ?? ''})`,
          )
        }
      }

      // Drain workers whose target became degraded or was removed from targets.toml
      // without aborting an in-flight turn mid-execution.
      for (const [name, entry] of activeWorkers.entries()) {
        if (!readyNames.has(name)) {
          console.log(
            `[glade-board] draining worker "${name}" (no longer ready in doctor)`,
          )
          entry.drain()
          activeWorkers.delete(name)
        }
      }
    } finally {
      reconcileInFlight = false
    }
  }

  await reconcile(true)

  // Stay alive and periodically re-probe doctor + refresh presence heartbeats
  // so targets (e.g. VS Code AHP) come online automatically if opened after login,
  // and live machines remain fresh within DEFAULT_PRESENCE_TTL_MS.
  await new Promise<void>((resolve) => {
    if (opts.signal.aborted) {
      resolve()
      return
    }
    const timer = setInterval(() => {
      if (!opts.signal.aborted) {
        void reconcile(false)
      }
    }, SUPERVISOR_REPROBE_INTERVAL_MS)
    opts.signal.addEventListener(
      'abort',
      () => {
        clearInterval(timer)
        for (const entry of activeWorkers.values()) entry.abort()
        activeWorkers.clear()
        resolve()
      },
      { once: true },
    )
  })
}

function formatTargetUsageBadge(t: DoctorTargetHealth): string {
  const win = t.usage?.windows?.[0]
  if (!win || win.usedPercent === undefined) return ''
  const reset = win.resetsAt
    ? ` resets ${win.resetsAt}`
    : win.resetsIn
      ? ` resets in ${win.resetsIn}`
      : ''
  return ` (${win.label} ${String(win.usedPercent)}%${reset})`
}

function humanDegradedReason(
  reason: string | undefined,
  verbose: boolean,
): string {
  if (!reason) return 'unavailable'
  if (verbose) return reason
  if (reason.startsWith('auth_method_mismatch')) return 'needs claude.ai login'
  if (reason.startsWith('unsupported_auth_method'))
    return 'needs claude.ai login'
  if (reason === 'claude_not_logged_in') return 'needs claude login'
  if (reason === 'no_live_editor') return 'open VS Code'
  if (reason.startsWith('provider_unconfigured')) return 'needs provider setup'
  if (reason.startsWith('missing_env_key')) return 'missing API credential'
  if (reason.startsWith('model_metadata_missing')) return 'model not in cache'
  if (reason.startsWith('invalid_model_slug')) return 'invalid model slug'
  return reason
}

function printMachineSummary(
  workers: readonly {
    readonly machineId: string
    readonly updatedAt?: string | undefined
    readonly ttlMs?: number | undefined
    readonly targets: readonly DoctorTargetHealth[]
  }[],
  verbose = false,
): void {
  if (workers.length === 0) {
    console.log('  (no machines connected yet)')
    return
  }
  const pad = Math.max(...workers.map((w) => w.machineId.length))
  for (const w of workers) {
    const stale =
      w.updatedAt !== undefined &&
      !isWorkerPresenceFresh(w as WorkerPresenceRecord)
    const idCol = w.machineId.padEnd(pad)
    if (stale) {
      const ageMin = Math.max(
        1,
        Math.round((Date.now() - Date.parse(w.updatedAt!)) / 60_000),
      )
      console.log(`  • ${idCol}  (offline · last seen ${String(ageMin)}m ago)`)
      continue
    }
    const ready = w.targets
      .filter((t) => t.ready)
      .map((t) => `${t.name}${formatTargetUsageBadge(t)}`)
    const degraded = w.targets.filter((t) => !t.ready)
    const readyStr = ready.join(', ') || '(none)'
    if (degraded.length === 0) {
      console.log(`  • ${idCol}  ${readyStr}`)
    } else if (!verbose) {
      const notes = degraded
        .map((t) => `${t.name}: ${humanDegradedReason(t.reason, false)}`)
        .join('; ')
      console.log(`  • ${idCol}  ${readyStr}  [${notes}]`)
    } else {
      console.log(`  • ${idCol}  ${readyStr}`)
      for (const t of degraded) {
        console.log(
          `      degraded: ${t.name} (${humanDegradedReason(t.reason, true)})`,
        )
      }
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const command = args[0]

  if (!command || command === '--help' || command === '-h') {
    printHelp()
    process.exit(0)
  }

  const rootDir = flagValue(args, '--dir')

  switch (command) {
    case 'setup': {
      const configPath = resolveTargetsTomlPath(flagValue(args, '--config'))
      const useLocal = args.includes('--local')
      const skipService = args.includes('--no-service')
      const verbose = args.includes('--verbose')
      const explicitTeam = flagValue(args, '--team')

      const provisioned = await ensureAgentDelegationBinary({ rootDir })
      const initRes = await initTargetsToml({ configPath })
      const shouldAlign = args.includes('--align')
      const aligned = shouldAlign
        ? await alignTargetsToml({ configPath })
        : { changed: false, renames: [], addedAliases: [] }

      let existingTeam: string | undefined
      try {
        existingTeam = (await loadTargetsConfig(configPath)).board?.team
      } catch {
        existingTeam = undefined
      }

      let team: string | null = null
      if (!useLocal) {
        team =
          explicitTeam ?? existingTeam ?? (await discoverActiveVercelTeam())
        if (!team && process.stdin.isTTY) {
          if (runInteractiveVercelLogin()) {
            team = await discoverActiveVercelTeam()
          }
        }
        if (team) {
          await setBoardConnection({ configPath, team })
        }
      }

      const boardUrl = team
        ? `vercel-team://${team}`
        : (await startLocalBoard({ rootDir })).url
      let conn = connectBoardAtUrl(boardUrl)
      try {
        await ensureCollaborationSchemas(conn.raw)
      } catch (err) {
        if (team && isNotLoggedInError(err) && process.stdin.isTTY) {
          if (!runInteractiveVercelLogin()) {
            throw new Error(
              'Vercel login did not complete. Run `npx -y vercel login` and re-run setup.',
            )
          }
          conn = connectBoardAtUrl(boardUrl)
          await ensureCollaborationSchemas(conn.raw)
        } else {
          throw err
        }
      }

      const svc = skipService
        ? { installed: false, location: 'skipped' }
        : await installBoardService({ remote: Boolean(team), rootDir })

      const doc = await runAgentDelegationDoctor({
        binaryPath: provisioned.path,
        configPath,
      })
      const myMachineId = defaultMachineId()
      const remoteWorkers = (
        await readWorkerPresence(conn.raw).catch(() => [])
      ).filter((w) => w.machineId !== myMachineId)
      const combinedWorkers = [
        ...remoteWorkers,
        { machineId: myMachineId, targets: doc.targets },
      ].sort((a, b) => a.machineId.localeCompare(b.machineId))

      const modeLabel = team ? `hosted (${team})` : 'local'
      const svcLabel = skipService
        ? 'service skipped'
        : svc.installed
          ? 'running at login'
          : 'manual service'
      console.log(
        `✓ glade-board ready · ${modeLabel} · ${svcLabel}\n  ${conn.inspectorUrl}`,
      )
      const changes: string[] = []
      if (provisioned.downloaded) changes.push('downloaded agent-delegation')
      if (initRes.created) changes.push('created targets.toml')
      for (const r of aligned.renames) changes.push(`${r.from} → ${r.to}`)
      if (aligned.addedAliases.length > 0) {
        changes.push(`+${String(aligned.addedAliases.length)} aliases`)
      }
      if (changes.length > 0) {
        console.log(`  updated: ${changes.join(', ')}`)
      }
      printMachineSummary(combinedWorkers, verbose)
      break
    }
    case 'up': {
      const remote = args.includes('--remote')
      const withWorkers = args.includes('--with-workers') || remote
      const configPath = resolveTargetsTomlPath(flagValue(args, '--config'))
      let boardUrl: string
      if (remote) {
        boardUrl = await requireBoardUrl({ rootDir })
        console.log(`Connected to remote Board: ${boardUrl}`)
      } else {
        const portStr = flagValue(args, '--port')
        const port = portStr ? Number(portStr) : DEFAULT_LOCAL_BOARD_PORT
        const tailscaleHost = flagValue(args, '--tailscale')
        const state = await startLocalBoard({ rootDir, port, tailscaleHost })
        boardUrl = state.url
        console.log(`Local Board running (pid ${state.pid})`)
        console.log(`  BOARD_URL: ${state.url}`)
        console.log(`  Inspector: ${state.inspectorUrl}`)
        console.log(`  Data dir:  ${state.boardDir}`)
      }

      if (withWorkers) {
        const binaryPath = await resolveAgentDelegationBinary(
          flagValue(args, '--binary'),
        )
        const channel = flagValue(args, '--channel') ?? 'delegation/'
        const controller = new AbortController()
        const stop = () =>
          controller.abort(new Error('Supervisor shutting down'))
        process.on('SIGINT', stop)
        process.on('SIGTERM', stop)
        await runSupervisedWorkers({
          boardUrl,
          rootDir,
          configPath,
          binaryPath,
          channel,
          signal: controller.signal,
        })
      }
      break
    }
    case 'status': {
      const verbose = args.includes('--verbose')
      const status = await localBoardStatus({ rootDir })
      if (status.running) {
        const label = status.team ? `hosted (${status.team})` : status.source
        console.log(`✓ running · ${label} · ${status.inspectorUrl}`)
        if (verbose && status.pid) console.log(`  pid: ${String(status.pid)}`)
        if (verbose && status.logFile) console.log(`  log: ${status.logFile}`)
        try {
          const { raw } = connectBoardAtUrl(status.url)
          const workers = await readWorkerPresence(raw, {
            includeStale: verbose,
          })
          printMachineSummary(workers, verbose)
        } catch {
          // ignore
        }
      } else {
        console.log('stopped')
        if (status.stalePid) {
          console.log(`  Stale PID in ${status.stateFile}: ${status.stalePid}`)
        }
        console.log('  Start with: glade-board up')
        process.exitCode = 1
      }
      break
    }
    case 'logs': {
      const linesStr = flagValue(args, '--lines')
      const lines = linesStr ? Number(linesStr) : 80
      const paths = resolveLocalBoardPaths(rootDir)
      const output = await readLocalBoardLogs(paths, lines)
      if (output) process.stdout.write(output)
      else console.log(`(no logs yet at ${paths.logFile})`)
      break
    }
    case 'stop': {
      const result = await stopLocalBoard({ rootDir })
      if (result.stopped) {
        console.log(`Stopped local Board (pid ${result.pid})`)
      } else {
        console.log('No managed local Board was running.')
      }
      break
    }
    case 'init': {
      const res = await initTargetsToml({
        configPath: flagValue(args, '--config'),
        force: args.includes('--force'),
      })
      if (res.created) {
        console.log(`Created ${res.path}`)
      } else {
        console.log(
          `${res.path} already exists (pass --force to overwrite with starter template).`,
        )
      }
      break
    }
    case 'project': {
      const sub = args[1]
      const pattern = args[2]
      if (sub !== 'add' || !pattern) {
        console.error(
          'Usage: glade-board project add <org/*|org/repo> --allowed <work,personal> --prefer <work|personal> [--workspace <path>] [--config <path>]',
        )
        process.exit(1)
      }
      const allowedRaw = flagValue(args, '--allowed') ?? 'work'
      const rawTokens = allowedRaw
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0)
      const allowedDomains = rawTokens.filter(
        (s): s is BillingDomain => s === 'work' || s === 'personal',
      )
      if (
        allowedDomains.length === 0 ||
        allowedDomains.length !== rawTokens.length
      ) {
        console.error(
          `Invalid --allowed "${allowedRaw}": must be a comma-separated list of "work" and/or "personal".`,
        )
        process.exit(1)
      }
      const preferRaw = flagValue(args, '--prefer')
      const preferDomain: BillingDomain =
        preferRaw === undefined
          ? allowedDomains[0]!
          : preferRaw === 'personal' || preferRaw === 'work'
            ? preferRaw
            : (() => {
                console.error(
                  `Invalid --prefer "${preferRaw}": must be "work" or "personal".`,
                )
                process.exit(1)
              })()
      if (!allowedDomains.includes(preferDomain)) {
        console.error(
          `Invalid --prefer "${preferDomain}": must be included in --allowed (${allowedDomains.join(',')}).`,
        )
        process.exit(1)
      }
      const updatedPath = await addProjectPolicy({
        configPath: flagValue(args, '--config'),
        pattern,
        allowedDomains,
        preferDomain,
        workspace: flagValue(args, '--workspace'),
      })
      console.log(
        `Updated [projects."${pattern}"] in ${updatedPath} (allowed=${allowedDomains.join(',')}, prefer=${preferDomain})`,
      )
      break
    }
    case 'targets': {
      const configPath = resolveTargetsTomlPath(flagValue(args, '--config'))
      const config = await loadTargetsConfig(configPath)
      console.log(`Targets in ${configPath} (${config.targets.length}):`)
      for (const t of config.targets) {
        const domain = t.domain ? ` domain=${t.domain}` : ''
        if (t.kind === 'saved_assignment') {
          console.log(`  - ${t.name} [${t.backend}, saved assignment${domain}]`)
        } else {
          const model = t.model ? ` model=${t.model}` : ''
          const projects = t.projects ? ` projects=${t.projects.join(',')}` : ''
          console.log(
            `  - ${t.name} [${t.backend}, colleague${domain}${model}${projects}]`,
          )
        }
      }
      if (config.aliases.length > 0) {
        console.log(`Aliases (${config.aliases.length}):`)
        for (const a of config.aliases) {
          console.log(
            `  - ${a.alias}: work=${a.work ?? '-'} personal=${a.personal ?? '-'}`,
          )
        }
      }
      if (config.projects.length > 0) {
        console.log(`Project policies (${config.projects.length}):`)
        for (const p of config.projects) {
          console.log(
            `  - ${p.pattern}: allowed=[${p.allowedDomains.join(',')}] prefer=${p.preferDomain}${p.workspace ? ` workspace=${p.workspace}` : ''}`,
          )
        }
      }
      break
    }
    case 'worker': {
      const targetName = flagValue(args, '--target')
      if (!targetName) {
        console.error('Missing required --target <name>')
        process.exit(1)
      }
      const channel = flagValue(args, '--channel') ?? 'delegation/'
      const configPath = resolveTargetsTomlPath(flagValue(args, '--config'))
      const once = args.includes('--once')
      const config = await loadTargetsConfig(configPath)
      const target = config.targets.find((t) => t.name === targetName)
      if (!target) {
        console.error(
          `Target "${targetName}" not found in ${configPath}. Available: ${config.targets.map((t) => t.name).join(', ') || '(none)'}`,
        )
        process.exit(1)
      }
      const binaryPath = await resolveAgentDelegationBinary(
        flagValue(args, '--binary'),
      )

      // Gate on preflight doctor check BEFORE claiming any task (fail-closed).
      if (!args.includes('--skip-doctor')) {
        const report = await runAgentDelegationDoctor({
          binaryPath,
          configPath,
          targetName,
        })
        if (report.configError) {
          console.error(
            `[glade-board worker] doctor configError for "${targetName}": ${report.configError}`,
          )
          process.exit(1)
        }
        const health = report.targets.find((t) => t.name === targetName)
        if (!health || !health.ready) {
          console.error(
            `[glade-board worker] preflight failed for "${targetName}" (${health?.reason ?? 'missing_doctor_record'}): ${health?.remediation ?? 'fix configuration before starting worker'}`,
          )
          process.exit(1)
        }
      }

      const boardUrl = await requireBoardUrl({ rootDir })
      const { raw } = connectBoardAtUrl(boardUrl)
      const handle = createVercelBoardHandle(raw)
      const paths = resolveLocalBoardPaths(rootDir)
      const claimStore = createFileClaimStore(join(paths.rootDir, 'claims'))
      const executor = createAgentDelegationExecutor({
        target,
        binaryPath,
        runsDir: join(paths.rootDir, 'runs'),
        configPath,
      })

      const controller = new AbortController()
      const stop = () => controller.abort(new Error('Worker shutting down'))
      process.on('SIGINT', stop)
      process.on('SIGTERM', stop)

      console.log(
        `[glade-board worker] watching "${channel}" as "${executor.profile}" on ${boardUrl}`,
      )

      while (!controller.signal.aborted) {
        const next = await raw
          .as(executor.profile)
          .tasks.claim({ channel, wait: 30 }, { signal: controller.signal })
        if (!next) {
          if (once) break
          continue
        }
        const taskId = next.task.id
        const existingClaim = {
          taskId,
          epoch: next.epoch,
          token: next.token,
          expiresAt: next.until,
          held: handle
            .as(executor.profile)
            .tasks.held(taskId, { epoch: next.epoch, token: next.token }),
        }
        console.log(`[glade-board worker] claimed task #${taskId}`)
        const outcome = await runWorkerTask({
          board: handle,
          taskId,
          executor,
          existingClaim,
          claimStore,
          signal: controller.signal,
        })
        console.log(
          `[glade-board worker] task #${taskId} -> ${outcome.status} (verdict: ${outcome.verdictMessageId ?? 'none'})`,
        )
        if (once) break
      }
      break
    }
    case 'mcp': {
      await runBoardMcpServer({
        rootDir,
        configPath: flagValue(args, '--config'),
      })
      break
    }
    default:
      console.error(`Unknown command: ${command}`)
      printHelp()
      process.exit(1)
  }
}

main().catch((err: unknown) => {
  console.error(`\n[glade-board] Error: ${formatCliError(err)}`)
  if (
    process.env.GLADE_BOARD_DEBUG === '1' &&
    err instanceof Error &&
    err.stack
  ) {
    console.error(err.stack)
  }
  process.exit(1)
})
