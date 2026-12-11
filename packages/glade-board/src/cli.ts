#!/usr/bin/env node
import {
  DEFAULT_LOCAL_BOARD_PORT,
  localBoardStatus,
  readLocalBoardLogs,
  resolveLocalBoardPaths,
  startLocalBoard,
  stopLocalBoard,
} from './local.ts'
import { loadTargetsToml, resolveTargetsTomlPath } from './targets.ts'

function printHelp(): void {
  console.log(`glade-board — manage the singleton local Board for Glade delegation

Commands:
  up [--port <port>] [--dir <home>] [--tailscale <host>]   Start the singleton local Board and register glade.*@1 schemas
  status [--dir <home>]                                    Show whether BOARD_URL or the local Board is running
  logs [--dir <home>] [--lines <n>]                        Print recent local Board server logs
  stop [--dir <home>]                                      Stop the managed local Board cleanly
  targets [--config <path>]                                List configured targets from targets.toml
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
  default:
    console.error(`Unknown command: ${command}`)
    printHelp()
    process.exit(1)
}
