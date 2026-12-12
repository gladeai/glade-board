#!/usr/bin/env node
import { join } from 'node:path'
import { board as createVercelBoard } from '@vercel/board'
import {
  createAgentDelegationExecutor,
  resolveAgentDelegationBinary,
} from './executor.ts'
import { createVercelBoardHandle } from './index.ts'
import {
  DEFAULT_LOCAL_BOARD_PORT,
  localBoardStatus,
  readLocalBoardLogs,
  requireBoardUrl,
  resolveLocalBoardPaths,
  startLocalBoard,
  stopLocalBoard,
} from './local.ts'
import { runBoardMcpServer } from './mcp.ts'
import { loadTargetsToml, resolveTargetsTomlPath } from './targets.ts'
import { createFileClaimStore, runWorkerTask } from './worker.ts'

function printHelp(): void {
  console.log(`glade-board — manage the singleton local Board and delegation worker

Commands:
  up [--port <port>] [--dir <home>] [--tailscale <host>]          Start the singleton local Board and register glade.*@1 schemas
  status [--dir <home>]                                           Show whether BOARD_URL or the local Board is running
  logs [--dir <home>] [--lines <n>]                               Print recent local Board server logs
  stop [--dir <home>]                                             Stop the managed local Board cleanly
  targets [--config <path>]                                       List configured targets from targets.toml
  worker --target <name> [--channel <ch>] [--binary <path>]       Watch the Board and execute tasks for a target (--once for 1 task)
  mcp [--dir <home>] [--config <path>]                            Run the stdio MCP server for Board delegation callers
`)
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name)
  if (idx === -1 || idx + 1 >= args.length) return undefined
  return args[idx + 1]
}

const args = process.argv.slice(2)
const command = args[0]

if (!command || command === '--help' || command === '-h') {
  printHelp()
  process.exit(0)
}

const rootDir = flagValue(args, '--dir')

switch (command) {
  case 'up': {
    const portStr = flagValue(args, '--port')
    const port = portStr ? Number(portStr) : DEFAULT_LOCAL_BOARD_PORT
    const tailscaleHost = flagValue(args, '--tailscale')
    const state = await startLocalBoard({ rootDir, port, tailscaleHost })
    console.log(`Local Board running (pid ${state.pid})`)
    console.log(`  BOARD_URL: ${state.url}`)
    console.log(`  Inspector: ${state.inspectorUrl}`)
    console.log(`  Data dir:  ${state.boardDir}`)
    break
  }
  case 'status': {
    const status = await localBoardStatus({ rootDir })
    if (status.running) {
      console.log(`running (${status.source})`)
      console.log(`  BOARD_URL: ${status.url}`)
      console.log(`  Inspector: ${status.inspectorUrl}`)
      if (status.pid) console.log(`  PID:       ${status.pid}`)
      if (status.logFile) console.log(`  Log file:  ${status.logFile}`)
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
  case 'targets': {
    const configPath = resolveTargetsTomlPath(flagValue(args, '--config'))
    const targets = await loadTargetsToml(configPath)
    console.log(`Targets in ${configPath} (${targets.length}):`)
    for (const t of targets) {
      if (t.kind === 'saved_assignment') {
        console.log(`  - ${t.name} [${t.backend}, saved assignment]`)
      } else {
        const model = t.model ? ` model=${t.model}` : ''
        const projects = t.projects ? ` projects=${t.projects.join(',')}` : ''
        console.log(
          `  - ${t.name} [${t.backend}, colleague${model}${projects}]`,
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
    const targets = await loadTargetsToml(configPath)
    const target = targets.find((t) => t.name === targetName)
    if (!target) {
      console.error(
        `Target "${targetName}" not found in ${configPath}. Available: ${targets.map((t) => t.name).join(', ') || '(none)'}`,
      )
      process.exit(1)
    }
    const binaryPath = await resolveAgentDelegationBinary(
      flagValue(args, '--binary'),
    )
    const boardUrl = await requireBoardUrl({ rootDir })
    process.env.BOARD_URL = boardUrl
    const raw = createVercelBoard()
    const handle = createVercelBoardHandle(raw)
    const paths = resolveLocalBoardPaths(rootDir)
    const claimStore = createFileClaimStore(join(paths.rootDir, 'claims'))
    const executor = createAgentDelegationExecutor({
      target,
      binaryPath,
      runsDir: join(paths.rootDir, 'runs'),
      configPath,
      defaultWorkspace: process.cwd(),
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
      await claimStore.save({
        taskId,
        profile: executor.profile,
        epoch: next.epoch,
        token: next.token,
        assignmentId: 'pending',
        attemptId: `att-${Date.now()}`,
        claimedAt: new Date().toISOString(),
      })
      console.log(`[glade-board worker] claimed task #${taskId}`)
      const outcome = await runWorkerTask({
        board: handle,
        taskId,
        executor,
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
