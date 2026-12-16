#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { createInterface } from 'node:readline/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  fetchThreadCheckpoint,
  publishThreadCheckpoint,
} from './checkpoint-cli.ts'
import { createBoardCoordinator } from './coordinator.ts'
import {
  resolveAgentDelegationBinary,
  runAgentDelegationDoctor,
} from './executor.ts'
import { createVercelBoardHandle, ensureCollaborationSchemas } from './index.ts'
import { startDelegationInspector } from './inspect.ts'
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
import { publishBoardProjectPolicy } from './policies.ts'
import {
  defaultMachineId,
  publishWorkerPresence,
  readWorkerPresence,
  type WorkerPresenceRecord,
} from './presence.ts'
import { listBoardThreads } from './threads.ts'
import { ensureAgentDelegationBinary } from './provision.ts'
import { installBoardService } from './service.ts'
import {
  addProjectPolicy,
  alignTargetsToml,
  initTargetsToml,
  seedBoardProjectPolicies,
  setBoardConnection,
} from './setup.ts'
import { runSupervisedWorkers } from './supervisor.ts'
import { friendlyMachineLabel, renderBoardSummary } from './ui.ts'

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
} from './targets.ts'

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

async function fetchLatestNpmVersion(
  timeoutMs = 1500,
): Promise<string | undefined> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(
      'https://registry.npmjs.org/@gladeai%2fagent-plugins-board/latest',
      { signal: ctrl.signal },
    )
    if (!res.ok) return undefined
    const data = (await res.json()) as { readonly version?: unknown }
    return typeof data.version === 'string' ? data.version : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split('.').map(Number)
  const pb = b.replace(/^v/, '').split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

function printHelp(): void {
  console.log(`glade-board — manage the singleton local Board, workers, and delegation MCP

Commands:
  setup [--name <label>] [--team <slug>] [--local] [--no-service] [--config <path>]
                                                                  One-command machine setup: provision agent-delegation, save [board] team, register schemas, and install login service
  update [--team <slug>] [--local] [--no-service] [--config <path>]
                                                                  Upgrade @gladeai/agent-plugins-board to @latest, refresh agent-delegation, and restart the local login service
  up [--port <port>] [--dir <home>] [--tailscale <host>] [--remote] [--with-workers] [--config <path>]
                                                                  Start local Board (or connect to BOARD_URL with --remote) and optionally supervise workers
  status [--dir <home>] [--config <path>]                         Show Board status, local doctor health, and live Board worker presence
  logs [--dir <home>] [--lines <n>]                               Print recent Board and supervisor logs
  stop [--dir <home>]                                             Stop the managed local Board cleanly
  init [--config <path>] [--force]                                Scaffold targets.toml with work/personal targets, aliases, and starter org policies
  project add <pattern> --allowed <domains> --prefer <domain> [--workspace <path>] [--config <path>]
                                                                  Add or update a [projects."..."] policy in targets.toml (and sync org policy to Board)
  targets [--config <path>]                                       List configured targets, aliases, and project policies from targets.toml
  worker --target <name> [--channel <ch>] [--binary <path>]       Watch the Board and execute tasks for a target (gates on doctor before claiming)
  delegate --project <p> --colleague <c> --summary <text|--summary-file path> [--assignment-id <id>] [--workspace-mode required|none|worktree] [--machine <id>] [--json]
                                                                  Create a delegated assignment on the Board without needing MCP tools
  inspect [<threadId>] [--json | --port <port> --host <host>]     Inspect a delegation thread in the terminal, or serve the projected web inspector UI when no threadId is given
  review <threadId> --verdict <msgId> --decision accepted|rejected|needs_followup --notes <text> [--followup <text>] [--next-assignment-id <id>] [--json]
                                                                  Record an independent coordinator review on a Board verdict
  unblock <threadId> [--dir <home>] [--config <path>]             Unblock a held Board delegation task (e.g. after resolving a missing_workspace hold)
  fetch <threadId> [--round <n>] [--ref <name>] [--repo <path>]   Download and import a Board worktree checkpoint into refs/glade/<thread>/r<n>
  publish <threadId> [--branch <name>] [--pr] [--repo <path>]     Explicitly push a fetched Board checkpoint to origin (and optionally open a PR)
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
      const forwardArgs = args.slice(1)
      const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx'
      const res = spawnSync(
        npxBin,
        [
          '-y',
          '--prefer-online',
          '@gladeai/agent-plugins-board@latest',
          'setup',
          ...forwardArgs,
        ],
        {
          stdio: 'inherit',
          shell: process.platform === 'win32',
        },
      )
      process.exitCode = res.status ?? 1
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

      const provisioned = await ensureAgentDelegationBinary({ rootDir })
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
          })

      const doc = await runAgentDelegationDoctor({
        binaryPath: provisioned.path,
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
      if (provisioned.downloaded) {
        changes.push(`Downloaded agent-delegation ${provisioned.version}`)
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
        const binaryPath = await resolveAgentDelegationBinary(
          ctx.binaryFlag,
          rootDir,
        )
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
        await runSupervisedWorkers({
          boardUrl,
          rootDir,
          configPath,
          binaryPath,
          channel,
          boardVersion,
          drainSignal: drainController.signal,
          signal: abortController.signal,
        })
      }
      break
    }
    case 'status': {
      const verbose = args.includes('--verbose')
      const status = await localBoardStatus({ rootDir, configPath })
      if (status.running) {
        const boardLabel = status.team
          ? `connected to ${status.team}`
          : `local (${status.source})`
        let workers: Awaited<ReturnType<typeof readWorkerPresence>> = []
        let activeThreads: Awaited<ReturnType<typeof listBoardThreads>> = []
        const [ownVersion, latestNpm] = await Promise.all([
          readOwnPackageVersion(),
          fetchLatestNpmVersion(),
        ])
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
        const updateHint =
          ownVersion && latestNpm && compareSemver(latestNpm, ownVersion) > 0
            ? `Update available: ${ownVersion} → ${latestNpm}  (run: glade-board update)`
            : undefined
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
      const localOnly = args.includes('--local-only')
      const updatedPath = await addProjectPolicy({
        configPath: flagValue(args, '--config'),
        pattern,
        allowedDomains,
        preferDomain,
        workspace: flagValue(args, '--workspace'),
      })
      let syncedToBoard = false
      if (!localOnly) {
        try {
          const status = await localBoardStatus({
            rootDir,
            configPath: flagValue(args, '--config'),
          })
          if (status.running) {
            const { raw } = connectBoardAtUrl(status.url)
            await publishBoardProjectPolicy(raw, {
              pattern,
              allowedDomains,
              preferDomain,
            })
            syncedToBoard = true
          }
        } catch {
          // Best-effort sync; local targets.toml is already updated.
        }
      }
      console.log(
        `Updated [projects."${pattern}"] in ${updatedPath} (allowed=${allowedDomains.join(',')}, prefer=${preferDomain})${syncedToBoard ? ' · synced to Board' : ''}`,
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
      const binaryPath = await resolveAgentDelegationBinary(
        ctx.binaryFlag,
        rootDir,
      )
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
      const project = flagValue(args, '--project')
      const colleague = flagValue(args, '--colleague')
      const summaryFile = flagValue(args, '--summary-file')
      const summary = summaryFile
        ? await readFile(summaryFile, 'utf8')
        : flagValue(args, '--summary')
      if (!project || !colleague || !summary) {
        console.error(
          'Usage: glade-board delegate --project <org/repo> --colleague <name> (--summary <text> | --summary-file <path>) [--workspace <path>] [--workspace-mode required|none|worktree] [--revision <oid>] [--machine <id>] [--json]',
        )
        process.exit(1)
      }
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
      const coord = createBoardCoordinator({ rootDir, configPath })
      const res = await coord.delegate({
        project,
        colleague,
        summary,
        workspace: flagValue(args, '--workspace'),
        workspaceMode,
        revision: flagValue(args, '--revision'),
        machine: flagValue(args, '--machine'),
        host: flagValue(args, '--host'),
        model: flagValue(args, '--model'),
        account: flagValue(args, '--account'),
        assignmentId: flagValue(args, '--assignment-id'),
      })
      if (args.includes('--json')) {
        console.log(JSON.stringify(res, null, 2))
        if ('status' in res) process.exit(1)
      } else if ('status' in res) {
        console.error(`Refused (${res.code}): ${res.message}`)
        console.error(`  ${res.remediation}`)
        process.exit(1)
      } else {
        console.log(`Delegated thread ${res.threadId} -> ${res.colleague}`)
        console.log(`  Assignment: ${res.assignmentId}`)
        console.log(`  Channel:    ${res.channel}`)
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
      const coord = createBoardCoordinator({ rootDir, configPath })
      const view = await coord.inspect(threadId)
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
        console.log(
          `Thread ${view.threadId} · state=${view.progress.state}${machine}${elapsed}`,
        )
        console.log(
          `  Assignments: ${String(view.assignments.length)} · Deliveries: ${String(view.deliveries.length)} · Verdicts: ${String(view.verdicts.length)} · Reviews: ${String(view.reviews.length)}`,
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
