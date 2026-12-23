#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { createInterface } from 'node:readline/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  fetchThreadCheckpoint,
  publishThreadCheckpoint,
} from './checkpoint-cli.ts'
import { cancellationOrigin } from './cancel.ts'
import { createBoardCoordinator } from './coordinator.ts'
import { runDesktopMcpShim } from './desktop-shim.ts'
import { runAgentDelegationDoctor } from './executor.ts'
import {
  ensureFleetSchemas,
  FLEET_UPDATE_RESTART_EXIT_CODE,
  postFleetUpdate,
  readFleetUpdateStatuses,
  waitForFleetUpdateRollout,
} from './fleet.ts'
import { createVercelBoardHandle, ensureCollaborationSchemas } from './index.ts'
import { runHandoffCliCommand } from './handoff-cli.ts'
import { startDelegationInspector } from './inspect.ts'
import {
  classifyRuntimeOrigin,
  displayPath,
  ensureManagedInstall,
  fetchLatestReleaseVersion,
  formatStatusUpdateHint,
  managedInstallStatus,
  PackageManagerManagedError,
  resolveManagedInstallPaths,
  upgradeManagedBoard,
} from './install.ts'
import {
  connectBoardAtUrl,
  DEFAULT_LOCAL_BOARD_PORT,
  localBoardStatus,
  readBoardLogs,
  requireBoardUrl,
  resolveLocalBoardPaths,
  startLocalBoard,
  stopLocalBoard,
} from './local.ts'
import { runBoardMcpServer } from './mcp.ts'
import {
  publishBoardProjectPolicy,
  readBoardProjectPolicies,
} from './policies.ts'
import {
  defaultMachineId,
  publishWorkerPresence,
  readWorkerPresence,
  type WorkerPresenceRecord,
} from './presence.ts'
import { listBoardThreads } from './threads.ts'
import { installBoardService, restartBoardService } from './service.ts'
import {
  addProjectPolicy,
  alignTargetsToml,
  detectGitProject,
  formatDelegateUsage,
  initTargetsToml,
  parseDelegateCliArgs,
  resolveProjectAddArgs,
  seedBoardProjectPolicies,
  setBoardConnection,
} from './setup.ts'
import {
  resolveDelegationProvenance,
  resolveInspectConsumer,
} from './provenance.ts'
import { runSupervisedWorkers } from './supervisor.ts'
import { friendlyMachineLabel, renderBoardSummary } from './ui.ts'
import { resolveGladeWorkerBinary } from './worker-bin.ts'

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
import { loadTargetsConfig, resolveTargetsTomlPath } from './targets.ts'

async function readOwnPackageVersion(): Promise<string | undefined> {
  try {
    const pkgPath = fileURLToPath(new URL('../package.json', import.meta.url))
    const parsed = JSON.parse(await readFile(pkgPath, 'utf8')) as {
      readonly version?: unknown
    }
    return typeof parsed.version === 'string' ? parsed.version : undefined
  } catch {
    return undefined
  }
}

function printHelp(): void {
  console.log(`glade-board — manage the singleton local Board, workers, and delegation MCP

Commands:
  setup [--name <label>] [--team <slug>] [--local] [--no-service] [--config <path>]
                                                                  One-command machine setup: verify managed glade-board install, save [board] team, register schemas, and install login service
  update [--version <x.y.z>] [--allow-downgrade] [--no-service] [--dir <home>]
                                                                  Install the latest (or a specific) self-contained GitHub Release into the managed install and restart the login service onto it
  fleet update [--version <x.y.z>] [--machine <id>...] [--wait] [--timeout <sec>] [--config <path>]
                                                                  Post an owner-authenticated fleet update directive on the Board and optionally watch per-machine rollout status
  fleet status <threadId> [--config <path>]                       Show per-machine rollout status for a fleet update thread
  up [--port <port>] [--dir <home>] [--tailscale <host>] [--remote] [--with-workers] [--config <path>]
                                                                  Start local Board (or connect to BOARD_URL with --remote) and optionally supervise workers
  status [--dir <home>] [--config <path>]                         Show Board status, local doctor health, and live Board worker presence
  logs [--dir <home>] [--lines <n>]                               Print recent Board and supervisor logs
  stop [--dir <home>]                                             Stop the managed local Board cleanly
  init [--config <path>] [--force]                                Scaffold targets.toml with work/personal targets, aliases, and starter org policies
  project add [<org/*|org/repo>] [--personal | --work | --both | --allowed <domains> --prefer <domain>] [--workspace <path>] [--config <path>]
                                                                  Register the current Git repo (or pattern) in targets.toml; inherits synced Board billing rules on additional machines
  targets [--config <path>]                                       List configured targets, aliases, and project policies from targets.toml
  worker --target <name> [--channel <ch>] [--binary <path>]       Watch the Board and execute tasks for a target (gates on doctor before claiming)
  ${formatDelegateUsage().replace(/^glade-board /, '')}
                                                                  Create a delegated assignment on the Board from the CLI (infers --project from Git origin; resolves provenance from env/flags/TTY; --dirty attaches uncommitted edits as a thin Git bundle)
  inspect [<threadId>] [--role owner|observer] [--json | --port <port> --host <host>]
                                                                  Inspect a delegation thread in the terminal (--role owner settles completed coordinator-reviewed verdicts), or serve the projected web inspector UI when no threadId is given
  cancel <threadId> --assignment-id <id> --reason <text> [--json]  Cancel an outstanding delegation from its originating coordinator session
  review <threadId> --verdict <msgId> --decision accepted|rejected|needs_followup --notes <text> [--followup <text>] [--next-assignment-id <id>] [--json]
                                                                  Record an independent coordinator review on a Board verdict
  unblock <threadId> [--dir <home>] [--config <path>]             Unblock a held Board delegation task (e.g. after resolving a missing_workspace hold)
  fetch <threadId> [--round <n>] [--ref <name>] [--repo <path>]   Download and import a Board worktree checkpoint into refs/glade/<thread>/r<n>
  publish <threadId> [--branch <name>] [--pr] [--repo <path>]     Explicitly push a fetched Board checkpoint to origin (and optionally open a PR)
  handoff list|approve|deny|resume|revoke [...]                   Inspect active desktop grants and confirm, resume, or revoke local browser handoffs over the mode-0600 broker socket
  mcp [--dir <home>] [--config <path>]                            Run the stdio MCP server for Board delegation callers
`)
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name)
  if (idx === -1) return undefined
  const next = args[idx + 1]
  if (next === undefined || next.startsWith('--')) {
    throw new Error(`Flag "${name}" requires a value.`)
  }
  return next
}

function flagValues(args: readonly string[], name: string): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] !== name) continue
    const next = args[i + 1]
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Flag "${name}" requires a value.`)
    }
    out.push(next)
    i += 1
  }
  return out
}

async function runFleetCommand(
  subArgs: readonly string[],
  ctx: CliMachineContext,
): Promise<void> {
  const sub = subArgs[0]
  const rest = subArgs.slice(1)
  const boardUrl = await requireBoardUrl({
    rootDir: ctx.rootDir,
    configPath: ctx.configPath,
  })
  const { raw } = connectBoardAtUrl(boardUrl)

  if (sub === 'update') {
    const requestedVersion = flagValue(rest, '--version')
    const targetMachines = flagValues(rest, '--machine')
    const wait = rest.includes('--wait')
    const timeoutStr = flagValue(rest, '--timeout')
    const timeoutMs = (timeoutStr ? Number(timeoutStr) : 120) * 1000
    const json = rest.includes('--json')

    const posted = await postFleetUpdate(raw, {
      ...(requestedVersion !== undefined ? { requestedVersion } : {}),
      ...(targetMachines.length > 0 ? { targetMachines } : {}),
    })

    if (!wait) {
      if (json) {
        console.log(JSON.stringify(posted, null, 2))
      } else {
        console.log(
          `Posted owner-authenticated fleet update -> ${posted.targetVersion}`,
        )
        console.log(`  Thread:    ${posted.threadId}`)
        console.log(`  Update ID: ${posted.updateId}`)
        console.log(`  Principal: ${posted.principal}`)
        if (targetMachines.length > 0) {
          console.log(`  Machines:  ${targetMachines.join(', ')}`)
        }
        console.log(`  Watch:     glade-board fleet status ${posted.threadId}`)
      }
      return
    }

    const expectedMachines = [
      ...new Set<string>(
        targetMachines.length > 0
          ? targetMachines
          : (await readWorkerPresence(raw)).map((w) => w.machineId),
      ),
    ]
    if (!json) {
      console.log(
        `Fleet update ${posted.updateId} -> ${posted.targetVersion} (thread ${posted.threadId})`,
      )
      console.log(
        expectedMachines.length > 0
          ? `Waiting for ${String(expectedMachines.length)} machine(s): ${expectedMachines.join(', ')}`
          : 'Waiting for machine replies...',
      )
    }
    const rollout = await waitForFleetUpdateRollout({
      board: raw,
      threadId: posted.threadId,
      targetVersion: posted.targetVersion,
      expectedMachines,
      timeoutMs,
      onEvent: json
        ? undefined
        : (event) => {
            if (event.type === 'phase') {
              const s = event.status
              const label = s.machineName
                ? `${s.machineName} (${s.machineId})`
                : s.machineId
              console.log(
                `  ${label}: ${s.phase}${s.detail ? ` — ${s.detail}` : ''}`,
              )
            } else {
              const label = event.machineName
                ? `${event.machineName} (${event.machineId})`
                : event.machineId
              console.log(`  ${label}: restarted on ${event.version}`)
            }
          },
    })
    if (json) {
      console.log(JSON.stringify({ ...posted, ...rollout }, null, 2))
    } else if (!rollout.completed) {
      if (rollout.failedMachines.length > 0) {
        console.error(
          `Fleet update failed on: ${rollout.failedMachines.join(', ')}`,
        )
      }
      if (rollout.unverifiedRestartMachines.length > 0) {
        console.error(
          `Machines reported restarting but did not publish presence on ${posted.targetVersion} within ${String(Math.round(timeoutMs / 1000))}s: ${rollout.unverifiedRestartMachines.join(', ')} (run \`glade-board service restart\` on that machine if its supervisor wedged).`,
        )
      }
      if (rollout.pendingMachines.length > 0) {
        console.error(
          `Machines did not finish within ${String(Math.round(timeoutMs / 1000))}s: ${rollout.pendingMachines.join(', ')}`,
        )
      }
    } else {
      console.log(
        `Fleet update verified on ${posted.targetVersion} (${String(rollout.statuses.length)} machine(s)).`,
      )
    }
    if (!rollout.completed) {
      process.exitCode = 1
    }
    return
  }

  if (sub === 'status') {
    const threadId = rest[0]
    if (!threadId || threadId.startsWith('--')) {
      throw new Error('Usage: glade-board fleet status <threadId> [--json]')
    }
    const statuses = await readFleetUpdateStatuses(raw, threadId)
    if (rest.includes('--json')) {
      console.log(JSON.stringify({ threadId, statuses }, null, 2))
      return
    }
    if (statuses.length === 0) {
      console.log(`No machine status replies yet on ${threadId}.`)
      return
    }
    console.log(`Fleet update thread ${threadId}:`)
    for (const s of statuses) {
      const label = s.machineName
        ? `${s.machineName} (${s.machineId})`
        : s.machineId
      console.log(
        `  ${label} [${s.platform}]: ${s.phase} (${s.fromVersion ?? '?'} -> ${s.targetVersion})${s.detail ? ` — ${s.detail}` : ''}`,
      )
    }
    return
  }

  throw new Error(
    'Usage: glade-board fleet update [--version <x.y.z>] [--machine <id>...] [--wait] | glade-board fleet status <threadId>',
  )
}

/**
 * `glade-board update` — download the requested (or latest) self-contained
 * GitHub Release archive, verify SHA-256, promote it atomically in the managed
 * install, and restart/migrate the login service onto the stable launcher.
 */
async function runUpdateCommand(forwardArgs: readonly string[]): Promise<void> {
  const rootDir = flagValue(forwardArgs, '--dir')
  const configPath = flagValue(forwardArgs, '--config')
  const paths = resolveManagedInstallPaths(rootDir)
  const requested = flagValue(forwardArgs, '--version')
  const releaseBaseUrl = flagValue(forwardArgs, '--release-base-url')
  const allowDowngrade = forwardArgs.includes('--allow-downgrade')
  const skipService = forwardArgs.includes('--no-service')
  const verbose = forwardArgs.includes('--verbose')

  const before = await managedInstallStatus({ rootDir })
  const from = before.active?.version
  console.log(`[glade-board] managed install: ${displayPath(paths.rootDir)}`)
  console.log(
    from
      ? `[glade-board] current version: ${from}`
      : '[glade-board] current version: none (first managed install)',
  )
  const origin = classifyRuntimeOrigin(
    fileURLToPath(new URL('./cli.js', import.meta.url)),
    paths,
  )
  if (origin === 'npx' || origin === 'checkout') {
    console.log(
      `[glade-board] note: this run came from ${origin === 'npx' ? "npm's npx cache" : 'a source checkout'}, not the managed install`,
    )
  }

  let outcome: Awaited<ReturnType<typeof upgradeManagedBoard>>
  try {
    outcome = await upgradeManagedBoard({
      ...(rootDir !== undefined ? { rootDir } : {}),
      ...(requested !== undefined ? { requestedVersion: requested } : {}),
      ...(releaseBaseUrl !== undefined ? { releaseBaseUrl } : {}),
      ...(allowDowngrade ? { allowDowngrade } : {}),
    })
  } catch (err) {
    if (err instanceof PackageManagerManagedError) {
      console.log(`[glade-board] ${err.message}`)
      return
    }
    throw err
  }

  if (outcome.changed) {
    console.log(
      `[glade-board] installed ${outcome.version}${outcome.reusedExisting ? ' (already on disk)' : ''}`,
    )
  } else {
    console.log(`[glade-board] already on ${outcome.version}`)
  }
  console.log(`[glade-board] launcher: ${displayPath(paths.launcherPath)}`)
  if (!outcome.launcherOnPath) {
    console.warn(
      `[glade-board] warning: ${displayPath(paths.launcherDir)} is not on PATH; add it to use "glade-board" directly.`,
    )
    if (
      outcome.pathChangeReason &&
      outcome.pathChangeReason !== 'not-windows'
    ) {
      console.warn(
        `[glade-board] PATH update failed: ${outcome.pathChangeReason}`,
      )
    }
  }
  if (outcome.pruned.length > 0) {
    console.log(
      `[glade-board] removed old versions: ${outcome.pruned.join(', ')}`,
    )
  }

  if (skipService) {
    console.log('[glade-board] login service restart skipped (--no-service)')
    return
  }
  // Only restart the login service when this update targeted the home that
  // service actually runs out of. Updating an unrelated `--dir` must not bounce
  // the user's live Board.
  const serviceRoot = resolve(resolveLocalBoardPaths().rootDir)
  if (paths.rootDir !== serviceRoot) {
    console.log(
      `[glade-board] login service left alone: it runs from ${displayPath(serviceRoot)}, not ${displayPath(paths.rootDir)}`,
    )
    return
  }
  const restart = await restartBoardService({
    rootDir,
    configPath,
    launcherPath: paths.launcherPath,
  })
  if (restart.restarted) {
    console.log(`[glade-board] login service restarted (${restart.detail})`)
  } else if (verbose) {
    console.log(`[glade-board] login service not restarted: ${restart.detail}`)
  }
}

interface CliMachineContext {
  readonly rootDir?: string | undefined
  readonly configPath: string
  readonly binaryFlag?: string | undefined
}

function resolveCliMachineContext(args: readonly string[]): CliMachineContext {
  return {
    rootDir: flagValue(args, '--dir'),
    configPath: resolveTargetsTomlPath(flagValue(args, '--config')),
    binaryFlag: flagValue(args, '--binary'),
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const command = args[0]

  if (!command || command === '--help' || command === '-h') {
    printHelp()
    process.exit(0)
  }

  const ctx = resolveCliMachineContext(args)
  const { rootDir, configPath } = ctx

  switch (command) {
    case 'update': {
      await runUpdateCommand(args.slice(1))
      break
    }
    case 'fleet': {
      await runFleetCommand(args.slice(1), ctx)
      break
    }
    case 'setup': {
      const configPath = resolveTargetsTomlPath(flagValue(args, '--config'))
      const useLocal = args.includes('--local')
      const skipService = args.includes('--no-service')
      const verbose = args.includes('--verbose')
      const explicitTeam = flagValue(args, '--team')
      const explicitName = flagValue(args, '--name')?.trim()
      if (
        args.includes('--name') &&
        (!explicitName || explicitName.startsWith('--'))
      ) {
        throw new Error('Expected a machine label after --name.')
      }

      // Establish the managed install first. Everything after this point — the
      // login service in particular — can then reference a stable launcher
      // instead of whichever `cli.js` happens to be running, which for an `npx`
      // invocation is a cache directory npm may evict at any time.
      const ownVersion = await readOwnPackageVersion()
      const managed = await ensureManagedInstall({
        rootDir,
        minimumVersion: ownVersion,
        verbose,
      })
      if (managed.warning)
        console.warn(`[glade-board] warning: ${managed.warning}`)
      const workerBinPath = await resolveGladeWorkerBinary({
        explicitPath: ctx.binaryFlag,
      })
      const initRes = await initTargetsToml({ configPath })
      const shouldAlign = args.includes('--align')
      const aligned = shouldAlign
        ? await alignTargetsToml({ configPath })
        : { changed: false, renames: [], addedAliases: [] }

      const config = await loadTargetsConfig(configPath)
      let machineName = explicitName ?? config.board?.name

      let team: string | null = null
      if (!useLocal) {
        team =
          explicitTeam ??
          config.board?.team ??
          (await discoverActiveVercelTeam())
        if (!team && process.stdin.isTTY) {
          if (runInteractiveVercelLogin()) {
            team = await discoverActiveVercelTeam()
          }
        }
      }

      const boardUrl = team
        ? `vercel-team://${team}`
        : (await startLocalBoard({ rootDir })).url
      let conn = connectBoardAtUrl(boardUrl)
      try {
        await ensureCollaborationSchemas(conn.raw)
        await ensureFleetSchemas(conn.raw)
      } catch (err) {
        if (team && isNotLoggedInError(err) && process.stdin.isTTY) {
          if (!runInteractiveVercelLogin()) {
            throw new Error(
              'Vercel login did not complete. Run `npx -y vercel login` and re-run setup.',
            )
          }
          conn = connectBoardAtUrl(boardUrl)
          await ensureCollaborationSchemas(conn.raw)
          await ensureFleetSchemas(conn.raw)
        } else {
          throw err
        }
      }

      const myMachineId = defaultMachineId()
      const remoteWorkers = (await readWorkerPresence(conn.raw)).filter(
        (w) => w.machineId !== myMachineId,
      )
      const peer = remoteWorkers.find((w) => w.platform === process.platform)
      if (!machineName && peer) {
        if (process.stdin.isTTY && process.stderr.isTTY) {
          const host = hostname().split('.')[0]!
          const os = friendlyMachineLabel(myMachineId, process.platform)
          const prompt = createInterface({
            input: process.stdin,
            output: process.stderr,
          })
          try {
            machineName =
              (
                await prompt.question(
                  `Another ${os} machine (${peer.machineId}) is already connected. Name this machine (e.g. Desktop, Laptop) [${host}]: `,
                )
              ).trim() || host
          } finally {
            prompt.close()
          }
        } else {
          console.error(
            'Tip: set a friendly name with glade-board setup --name <label>',
          )
        }
      }
      const newTeam = team && team !== config.board?.team ? team : undefined
      if (newTeam || machineName !== config.board?.name) {
        await setBoardConnection({
          configPath,
          team: newTeam,
          name: machineName,
        })
      }

      // Best-effort seed: publish any local [projects.*] domain policies that
      // are not yet on the Board (never publishing machine-local workspace paths).
      try {
        await seedBoardProjectPolicies(conn.raw, config.projects)
      } catch {
        // ignore best-effort policy seed failures
      }

      const svc = skipService
        ? undefined
        : await installBoardService({
            remote: Boolean(team),
            rootDir,
            configPath,
            launcherPath: managed.launcherPath,
          })

      const doc = await runAgentDelegationDoctor({
        binaryPath: workerBinPath,
        configPath,
      })
      const localWorker: WorkerPresenceRecord = {
        schemaVersion: 1,
        machineId: myMachineId,
        machineName,
        platform: process.platform,
        updatedAt: new Date().toISOString(),
        delegationVersion: doc.version,
        projects: config.projects
          .filter((p) => p.workspace)
          .map((p) => p.pattern),
        targets: doc.targets,
      }
      await publishWorkerPresence(conn.raw, localWorker)
      const combinedWorkers = [...remoteWorkers, localWorker].sort((a, b) =>
        a.machineId.localeCompare(b.machineId),
      )

      const boardLabel = team
        ? `connected to ${team}`
        : 'connected to local board'
      const changes: string[] = []
      if (managed.installedNow && managed.version) {
        changes.push(`Installed @gladeai/glade-board ${managed.version}`)
      }
      if (initRes.created) changes.push('Created targets.toml')
      for (const r of aligned.renames) changes.push(`${r.from} → ${r.to}`)
      if (aligned.addedAliases.length > 0) {
        changes.push(`+${String(aligned.addedAliases.length)} aliases`)
      }
      process.stdout.write(
        renderBoardSummary({
          mode: 'setup',
          boardLabel,
          inspectorUrl: conn.inspectorUrl,
          workers: combinedWorkers,
          thisMachineId: myMachineId,
          serviceLabel: svc?.label ?? 'Login service skipped',
          updates: changes,
          verbose,
        }),
      )
      if (verbose && svc?.note) console.log(svc.note)
      break
    }
    case 'up': {
      const remote = args.includes('--remote')
      const withWorkers = args.includes('--with-workers') || remote
      let boardUrl: string
      if (remote) {
        boardUrl = await requireBoardUrl({ rootDir, configPath })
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
        const binaryPath = await resolveGladeWorkerBinary({
          explicitPath: ctx.binaryFlag,
        })
        const channel = flagValue(args, '--channel') ?? 'delegation/'
        const drainController = new AbortController()
        const abortController = new AbortController()
        const handleShutdownSignal = () => {
          if (!drainController.signal.aborted) {
            drainController.abort(new Error('Supervisor draining'))
          } else {
            abortController.abort(new Error('Supervisor force shutting down'))
          }
        }
        process.on('SIGINT', handleShutdownSignal)
        process.on('SIGTERM', handleShutdownSignal)
        const boardVersion = await readOwnPackageVersion()
        let supRes: Awaited<ReturnType<typeof runSupervisedWorkers>>
        try {
          supRes = await runSupervisedWorkers({
            boardUrl,
            rootDir,
            configPath,
            binaryPath,
            channel,
            boardVersion,
            drainSignal: drainController.signal,
            signal: abortController.signal,
          })
        } finally {
          process.off('SIGINT', handleShutdownSignal)
          process.off('SIGTERM', handleShutdownSignal)
        }
        if (supRes.restartRequested) {
          console.log(
            `[glade-board] exiting with code ${String(FLEET_UPDATE_RESTART_EXIT_CODE)} so service manager relaunches onto ${supRes.updatedToVersion ?? 'new version'}`,
          )
          process.exitCode = FLEET_UPDATE_RESTART_EXIT_CODE
          // Flush stdout briefly and exit explicitly so lingering HTTP
          // keep-alive or SSE sockets cannot wedge the supervisor on the old version.
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 250)
            timer.unref()
            process.stdout.write('', () => {
              clearTimeout(timer)
              resolve()
            })
          })
          process.exit(FLEET_UPDATE_RESTART_EXIT_CODE)
        }
      }
      break
    }
    case 'status': {
      const verbose = args.includes('--verbose')
      const status = await localBoardStatus({ rootDir, configPath })
      // Resolve the install once, outside the running/stopped branch, so the
      // report is identical whether or not the Board happens to be up.
      const installInfo = {
        status: await managedInstallStatus({ rootDir }),
        origin: classifyRuntimeOrigin(
          fileURLToPath(new URL('./cli.js', import.meta.url)),
          resolveManagedInstallPaths(rootDir),
        ),
      }
      if (status.running) {
        const boardLabel = status.team
          ? `connected to ${status.team}`
          : `local (${status.source})`
        let workers: Awaited<ReturnType<typeof readWorkerPresence>> = []
        let activeThreads: Awaited<ReturnType<typeof listBoardThreads>> = []
        // The managed install is the version that actually persists and runs
        // under the login service. Compare that against GitHub Releases, not
        // whichever `cli.js` happens to be executing.
        const [ownVersion, latestVersion] = await Promise.all([
          readOwnPackageVersion(),
          fetchLatestReleaseVersion({ timeoutMs: 2500 }),
        ])
        const comparedVersion = installInfo.status.active?.version ?? ownVersion
        try {
          const { raw } = connectBoardAtUrl(status.url)
          ;[workers, activeThreads] = await Promise.all([
            readWorkerPresence(raw, { includeStale: verbose }),
            listBoardThreads(raw, { state: 'active', limit: 5 }).catch(
              () => [],
            ),
          ])
        } catch {
          workers = []
          activeThreads = []
        }
        const updateHint = formatStatusUpdateHint({
          currentVersion: comparedVersion,
          latestVersion,
          origin: installInfo.status.origin,
          upgradeHint: installInfo.status.upgradeHint,
        })
        process.stdout.write(
          renderBoardSummary({
            mode: 'status',
            boardLabel,
            inspectorUrl: status.inspectorUrl,
            workers,
            activeThreads,
            updateHint,
            verbose,
          }),
        )
        if (verbose && status.pid) console.log(`  pid: ${String(status.pid)}`)
        if (verbose && status.logFile) console.log(`  log: ${status.logFile}`)
      } else if (status.source === 'team') {
        console.log(`unreachable (hosted team: ${status.team ?? 'unknown'})`)
        if (status.error) console.log(`  error: ${status.error}`)
        if (status.hint) console.log(`  hint: ${status.hint}`)
        process.exitCode = 1
      } else {
        console.log('stopped')
        if (status.stalePid) {
          console.log(`  Stale PID in ${status.stateFile}: ${status.stalePid}`)
        }
        console.log('  Start with: glade-board up')
        process.exitCode = 1
      }
      // Report the install separately from Board liveness: the machine may well
      // be stopped, which is exactly when a stale `npx` invocation is easiest to
      // mistake for a working managed install.
      const managedVersion = installInfo.status.active?.version
      const originLabel =
        installInfo.status.origin === 'package-manager'
          ? (installInfo.status.packageManager ?? 'package-manager')
          : 'managed'
      if (managedVersion) {
        if (verbose || installInfo.origin !== 'managed') {
          console.log(`  install: ${managedVersion} (${originLabel})`)
          console.log(
            `  launcher: ${displayPath(installInfo.status.launcherPath)}${installInfo.status.launcherOnPath ? '' : '  (not on PATH)'}`,
          )
        }
      } else if (installInfo.origin === 'npx') {
        console.log(
          '  install: none — running from npx. Install the standalone release or run `glade-board update` once to install a managed copy.',
        )
      }
      break
    }
    case 'logs': {
      const linesStr = flagValue(args, '--lines')
      const lines = linesStr ? Number(linesStr) : 80
      const paths = resolveLocalBoardPaths(rootDir)
      const output = await readBoardLogs(paths, lines)
      if (output) process.stdout.write(output)
      else console.log(`(no Board or supervisor logs yet in ${paths.rootDir})`)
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
      if (sub !== 'add') {
        console.error(
          'Usage: glade-board project add [<org/*|org/repo>] [--personal | --work | --both | --allowed <work,personal> --prefer <work|personal>] [--workspace <path>] [--config <path>]',
        )
        process.exit(1)
      }
      const rawPositional = args[2]
      const explicitPattern =
        rawPositional && !rawPositional.startsWith('--')
          ? rawPositional
          : undefined
      const cfgPath = flagValue(args, '--config')
      const detectedGit = await detectGitProject()
      let localPolicies: Awaited<
        ReturnType<typeof loadTargetsConfig>
      >['projects'] = []
      try {
        localPolicies = (await loadTargetsConfig(cfgPath)).projects
      } catch {
        // targets.toml may not exist yet; addProjectPolicy will scaffold it.
      }
      let boardPolicies: Awaited<ReturnType<typeof readBoardProjectPolicies>> =
        []
      const boardStatus = await localBoardStatus({
        rootDir,
        configPath: cfgPath,
      }).catch(() => ({ running: false as const }))
      if (boardStatus.running) {
        try {
          const { raw } = connectBoardAtUrl(boardStatus.url)
          boardPolicies = await readBoardProjectPolicies(raw)
        } catch {
          // Best-effort read of synced policies.
        }
      }

      let personalFlag = args.includes('--personal')
      let workFlag = args.includes('--work')
      let bothFlag = args.includes('--both')
      const allowedFlag = flagValue(args, '--allowed')
      const preferFlag = flagValue(args, '--prefer')
      const explicitWorkspace = flagValue(args, '--workspace')

      let resolved = resolveProjectAddArgs({
        explicitPattern,
        explicitWorkspace,
        allowedFlag,
        preferFlag,
        personalFlag,
        workFlag,
        bothFlag,
        detectedGit,
        localPolicies,
        boardPolicies,
      })

      if (
        !resolved.ok &&
        resolved.needsDomainChoice &&
        process.stdin.isTTY &&
        process.stderr.isTTY
      ) {
        const prompt = createInterface({
          input: process.stdin,
          output: process.stderr,
        })
        try {
          const answer = (
            await prompt.question(
              `Billing domain for ${resolved.pattern} — [p]ersonal, [w]ork, or [b]oth [personal]: `,
            )
          )
            .trim()
            .toLowerCase()
          if (answer === '' || answer === 'p' || answer === 'personal') {
            personalFlag = true
          } else if (answer === 'w' || answer === 'work') {
            workFlag = true
          } else if (answer === 'b' || answer === 'both') {
            bothFlag = true
          }
        } finally {
          prompt.close()
        }
        resolved = resolveProjectAddArgs({
          explicitPattern,
          explicitWorkspace,
          allowedFlag,
          preferFlag,
          personalFlag,
          workFlag,
          bothFlag,
          detectedGit,
          localPolicies,
          boardPolicies,
        })
      }

      if (!resolved.ok) {
        console.error(resolved.message)
        process.exit(1)
      }

      const localOnly = args.includes('--local-only')
      const updatedPath = await addProjectPolicy({
        configPath: cfgPath,
        pattern: resolved.pattern,
        allowedDomains: resolved.allowedDomains,
        preferDomain: resolved.preferDomain,
        workspace: resolved.workspace,
      })
      let syncedToBoard = false
      if (!localOnly && resolved.shouldSyncPolicy && boardStatus.running) {
        try {
          const { raw } = connectBoardAtUrl(boardStatus.url)
          await publishBoardProjectPolicy(raw, {
            pattern: resolved.pattern,
            allowedDomains: resolved.allowedDomains,
            preferDomain: resolved.preferDomain,
          })
          syncedToBoard = true
        } catch {
          // Best-effort sync; local targets.toml is already updated.
        }
      }
      const sourceNote =
        resolved.billingSource === 'board'
          ? ' · inherited policy from Board'
          : syncedToBoard
            ? ' · synced to Board'
            : ''
      const workspaceNote = resolved.workspace
        ? ` · workspace=${displayPath(resolved.workspace)}`
        : ''
      console.log(
        `Registered ${resolved.pattern} in ${displayPath(updatedPath)} (allowed=${resolved.allowedDomains.join(',')}, prefer=${resolved.preferDomain}${workspaceNote})${sourceNote}`,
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
      const once = args.includes('--once')
      const config = await loadTargetsConfig(configPath)
      const target = config.targets.find((t) => t.name === targetName)
      if (!target) {
        console.error(
          `Target "${targetName}" not found in ${configPath}. Available: ${config.targets.map((t) => t.name).join(', ') || '(none)'}`,
        )
        process.exit(1)
      }
      const binaryPath = await resolveGladeWorkerBinary({
        explicitPath: ctx.binaryFlag,
      })
      const skipDoctor = args.includes('--skip-doctor')
      const boardUrl = await requireBoardUrl({ rootDir, configPath })

      const drainController = new AbortController()
      const abortController = new AbortController()
      const handleShutdownSignal = () => {
        if (!drainController.signal.aborted) {
          drainController.abort(new Error('Worker draining'))
        } else {
          abortController.abort(new Error('Worker force shutting down'))
        }
      }
      process.on('SIGINT', handleShutdownSignal)
      process.on('SIGTERM', handleShutdownSignal)

      const boardVersion = await readOwnPackageVersion()
      await runSupervisedWorkers({
        boardUrl,
        rootDir,
        configPath,
        binaryPath,
        channel,
        boardVersion,
        targetFilter: targetName,
        once,
        skipDoctor,
        drainSignal: drainController.signal,
        signal: abortController.signal,
      })
      break
    }
    case 'delegate': {
      const detectedGit = flagValue(args, '--project')
        ? null
        : await detectGitProject()
      const parsed = parseDelegateCliArgs(args.slice(1), detectedGit?.project)
      const project = parsed.project
      const colleague = parsed.colleague
      const summary = parsed.summaryFile
        ? await readFile(parsed.summaryFile, 'utf8')
        : parsed.summary
      if (!project || !colleague || !summary) {
        console.error(`Usage: ${formatDelegateUsage()}`)
        process.exit(1)
      }
      const dirty = args.includes('--dirty')
      const trackedOnly = args.includes('--tracked-only')
      const dirtyRepoPath =
        flagValue(args, '--repo') ?? detectedGit?.repoRoot ?? undefined
      const modeRaw = flagValue(args, '--workspace-mode')
      const workspaceMode =
        modeRaw === 'required' || modeRaw === 'none' || modeRaw === 'worktree'
          ? modeRaw
          : undefined
      if (modeRaw && !workspaceMode) {
        console.error(
          '--workspace-mode must be "required", "none", or "worktree".',
        )
        process.exit(1)
      }
      const provenance = resolveDelegationProvenance({
        surface: 'cli',
        flags: {
          reviewer: flagValue(args, '--reviewer'),
          originKind: flagValue(args, '--origin-kind'),
          originHost: flagValue(args, '--origin-host'),
          originSessionId: flagValue(args, '--origin-session'),
          originLabel: flagValue(args, '--origin-label'),
        },
        env: process.env,
        tty: {
          stdin: Boolean(process.stdin.isTTY),
          stderr: Boolean(process.stderr.isTTY),
        },
      })
      if (!provenance.ok) {
        if (args.includes('--json')) {
          console.log(
            JSON.stringify(
              {
                status: 'refused',
                code: provenance.code,
                message: provenance.message,
                remediation: provenance.remediation,
              },
              null,
              2,
            ),
          )
        } else {
          console.error(`Refused (${provenance.code}): ${provenance.message}`)
          for (const line of provenance.remediation.split('\n')) {
            console.error(`  ${line}`)
          }
        }
        process.exit(provenance.exitCode)
      }

      const coord = createBoardCoordinator({ rootDir, configPath })
      const res = await coord.delegate({
        project,
        colleague,
        summary,
        origin: provenance.origin,
        reviewer: provenance.reviewer,
        workspace: flagValue(args, '--workspace'),
        workspaceMode,
        revision: flagValue(args, '--revision'),
        dirty,
        trackedOnly,
        dirtyRepoPath,
        machine: flagValue(args, '--machine'),
        host: flagValue(args, '--host'),
        model: flagValue(args, '--model'),
        account: flagValue(args, '--account'),
        assignmentId: flagValue(args, '--assignment-id'),
      })
      if (args.includes('--json')) {
        console.log(
          JSON.stringify(
            'status' in res
              ? res
              : {
                  ...res,
                  origin: provenance.origin,
                  reviewer: provenance.reviewer,
                },
            null,
            2,
          ),
        )
        if ('status' in res) process.exit(1)
      } else if ('status' in res) {
        console.error(`Refused (${res.code}): ${res.message}`)
        console.error(`  ${res.remediation}`)
        process.exit(1)
      } else {
        const originSummary = [
          provenance.origin.kind,
          provenance.origin.host ? `(${provenance.origin.host})` : undefined,
        ]
          .filter(Boolean)
          .join(' ')
        console.log(`Delegated thread ${res.threadId} -> ${res.colleague}`)
        console.log(`  Assignment: ${res.assignmentId}`)
        console.log(`  Channel:    ${res.channel}`)
        console.log(
          `  Provenance: ${originSummary} · reviewer=${provenance.reviewer}`,
        )
        if (res.inputCheckpoint) {
          console.log(
            `  Checkpoint: ${res.inputCheckpoint.commitOid.slice(0, 12)} (${String(res.inputCheckpoint.files.length)} file${res.inputCheckpoint.files.length === 1 ? '' : 's'}, base ${res.inputCheckpoint.baseOid.slice(0, 12)})`,
          )
        }
      }
      break
    }
    case 'inspect': {
      const threadId = args[1]
      if (!threadId || threadId.startsWith('--')) {
        const portRaw = flagValue(args, '--port') ?? process.env.PORT
        const port =
          portRaw !== undefined && portRaw.trim() !== ''
            ? Number(portRaw)
            : undefined
        if (port !== undefined && (!Number.isInteger(port) || port <= 0)) {
          console.error(`Invalid --port value: ${String(portRaw)}`)
          process.exit(1)
        }
        const hosts: string[] = []
        for (let i = 0; i < args.length; i++) {
          if (args[i] === '--host' && i + 1 < args.length) {
            hosts.push(args[i + 1]!)
          }
        }
        const boardUrl = await requireBoardUrl({ rootDir })
        const connected = connectBoardAtUrl(boardUrl)
        const running = await startDelegationInspector({
          board: connected.raw,
          rootDir,
          ...(port !== undefined ? { port } : {}),
          ...(hosts.length > 0 ? { hosts } : {}),
        })
        const displayUrl =
          hosts.length > 0 ? `https://${hosts[0]}` : running.url
        console.log(
          `[glade-board] inspector ready at ${displayUrl} (upstream ${running.url}, board ${boardUrl})`,
        )
        await new Promise<void>((resolve) => {
          const stop = () => {
            process.off('SIGINT', stop)
            process.off('SIGTERM', stop)
            resolve()
          }
          process.once('SIGINT', stop)
          process.once('SIGTERM', stop)
        })
        await running.close()
        break
      }
      const roleRaw = flagValue(args, '--role')
      const role: 'owner' | 'observer' =
        roleRaw === undefined || roleRaw === 'observer'
          ? 'observer'
          : roleRaw === 'owner'
            ? 'owner'
            : (() => {
                console.error('--role must be "owner" or "observer".')
                process.exit(2)
              })()
      const consumer =
        role === 'owner'
          ? resolveInspectConsumer({
              env: process.env,
              originHost: flagValue(args, '--origin-host'),
              sessionId: flagValue(args, '--origin-session'),
            })
          : undefined
      const coord = createBoardCoordinator({ rootDir, configPath })
      const view = await coord.inspect(threadId, {
        settle: role === 'owner',
        convergeExistingReceipt: role === 'owner',
        ...(consumer ? { consumer } : {}),
      })
      if (args.includes('--json')) {
        console.log(JSON.stringify(view, null, 2))
      } else {
        const elapsed =
          view.progress.elapsedSeconds !== undefined
            ? ` · running ${String(view.progress.elapsedSeconds)}s`
            : ''
        const machine = view.progress.machine
          ? ` (${view.progress.machine})`
          : ''
        const consumedSuffix =
          view.receipts.length > 0 &&
          view.reviews.length === 0 &&
          view.progress.state === 'completed'
            ? ' (consumed)'
            : ''
        console.log(
          `Thread ${view.threadId} · state=${view.progress.state}${consumedSuffix}${machine}${elapsed}`,
        )
        console.log(
          `  Assignments: ${String(view.assignments.length)} · Deliveries: ${String(view.deliveries.length)} · Verdicts: ${String(view.verdicts.length)} · Receipts: ${String(view.receipts.length)} · Reviews: ${String(view.reviews.length)}`,
        )
        const latestVerdict = view.verdicts.at(-1)
        if (latestVerdict) {
          console.log(
            `\nLatest verdict (${latestVerdict.messageId}) · outcome=${latestVerdict.data.outcome}`,
          )
          console.log(latestVerdict.body ?? latestVerdict.data.summary)
        }
      }
      break
    }
    case 'cancel': {
      const threadId = args[1]
      const assignmentId = flagValue(args, '--assignment-id')
      const reason = flagValue(args, '--reason')
      if (!threadId || threadId.startsWith('--') || !assignmentId || !reason)
        throw new Error(
          'Usage: glade-board cancel <threadId> --assignment-id <id> --reason <text> [--json]',
        )
      const result = await createBoardCoordinator({
        rootDir,
        configPath,
      }).cancel({ threadId, assignmentId, reason, ...cancellationOrigin() })
      console.log(
        args.includes('--json')
          ? JSON.stringify(result, null, 2)
          : `Canceled ${threadId} (${result.cancelMessageId}): ${result.reason}`,
      )
      break
    }
    case 'review': {
      const threadId = args[1]
      const verdictMessageId = flagValue(args, '--verdict')
      const decisionRaw = flagValue(args, '--decision')
      const notes = flagValue(args, '--notes')
      if (
        !threadId ||
        threadId.startsWith('--') ||
        !verdictMessageId ||
        notes === undefined ||
        (decisionRaw !== 'accepted' &&
          decisionRaw !== 'rejected' &&
          decisionRaw !== 'needs_followup')
      ) {
        console.error(
          'Usage: glade-board review <threadId> --verdict <msgId> --decision accepted|rejected|needs_followup --notes <text> [--followup <text>] [--next-assignment-id <id>] [--json]',
        )
        process.exit(1)
      }
      const coord = createBoardCoordinator({ rootDir, configPath })
      const res = await coord.review({
        threadId,
        verdictMessageId,
        decision: decisionRaw,
        notes,
        followUpSummary: flagValue(args, '--followup'),
        nextAssignmentId: flagValue(args, '--next-assignment-id'),
      })
      if (args.includes('--json')) {
        console.log(JSON.stringify(res, null, 2))
      } else if (res.status === 'continued' && res.nextThreadId !== threadId) {
        console.log(
          `Review recorded: ${res.status} (${res.reviewMessageId}) -> follow-up thread ${res.nextThreadId}`,
        )
      } else {
        console.log(`Review recorded: ${res.status} (${res.reviewMessageId})`)
      }
      break
    }
    case 'unblock': {
      const threadId = args[1]
      if (!threadId || threadId.startsWith('--')) {
        console.error(
          'Usage: glade-board unblock <threadId> [--dir <home>] [--config <path>]',
        )
        process.exit(1)
      }
      const boardUrl = await requireBoardUrl({ rootDir, configPath })
      const { raw } = connectBoardAtUrl(boardUrl)
      const handle = createVercelBoardHandle(raw)
      await handle.tasks.unblock(threadId)
      console.log(`Unblocked task ${threadId}.`)
      break
    }
    case 'fetch': {
      const threadId = args[1]
      if (!threadId || threadId.startsWith('--')) {
        console.error(
          'Usage: glade-board fetch <threadId> [--round <n>] [--ref <name>] [--repo <path>] [--config <path>]',
        )
        process.exit(1)
      }
      const roundRaw = flagValue(args, '--round')
      const round = roundRaw ? Number(roundRaw) : undefined
      if (roundRaw && (!Number.isInteger(round) || (round ?? 0) < 1)) {
        console.error('--round must be a positive integer.')
        process.exit(1)
      }
      const boardUrl = await requireBoardUrl({ rootDir, configPath })
      const { raw } = connectBoardAtUrl(boardUrl)
      const handle = createVercelBoardHandle(raw)
      const res = await fetchThreadCheckpoint({
        handle,
        threadId,
        round,
        refName: flagValue(args, '--ref'),
        repoPath: flagValue(args, '--repo'),
        configPath,
      })
      console.log(
        `Fetched checkpoint for thread ${res.threadId} (round ${String(res.round)}) into ${res.repoPath}`,
      )
      console.log(`  Ref:    ${res.refName}`)
      console.log(`  Commit: ${res.checkpoint.commitOid}`)
      console.log(`  Base:   ${res.checkpoint.baseOid}`)
      console.log(`  Files:  ${res.checkpoint.files.join(', ') || '(none)'}`)
      if (res.checkpoint.diffstat) {
        console.log(`\n${res.checkpoint.diffstat}`)
      }
      console.log(
        `\nInspect with: git -C "${res.repoPath}" show ${res.refName}`,
      )
      break
    }
    case 'publish': {
      const threadId = args[1]
      if (!threadId || threadId.startsWith('--')) {
        console.error(
          'Usage: glade-board publish <threadId> [--round <n>] [--branch <name>] [--pr] [--repo <path>] [--config <path>]',
        )
        process.exit(1)
      }
      const roundRaw = flagValue(args, '--round')
      const round = roundRaw ? Number(roundRaw) : undefined
      if (roundRaw && (!Number.isInteger(round) || (round ?? 0) < 1)) {
        console.error('--round must be a positive integer.')
        process.exit(1)
      }
      const boardUrl = await requireBoardUrl({ rootDir, configPath })
      const { raw } = connectBoardAtUrl(boardUrl)
      const handle = createVercelBoardHandle(raw)
      const res = await publishThreadCheckpoint({
        handle,
        threadId,
        round,
        branch: flagValue(args, '--branch'),
        createPr: args.includes('--pr'),
        repoPath: flagValue(args, '--repo'),
        configPath,
      })
      console.log(
        `Published checkpoint for thread ${res.threadId} (round ${String(res.round)})`,
      )
      console.log(`  Branch: origin/${res.branch}`)
      console.log(`  Commit: ${res.checkpoint.commitOid}`)
      if (res.prUrl) {
        console.log(`  PR:     ${res.prUrl}`)
      }
      break
    }
    case 'handoff': {
      await runHandoffCliCommand(args.slice(1), { rootDir })
      break
    }
    case 'desktop-shim': {
      await runDesktopMcpShim()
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
