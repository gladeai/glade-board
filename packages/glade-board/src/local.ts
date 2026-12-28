import { spawn } from 'node:child_process'
import { openSync } from 'node:fs'
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { board as createVercelBoard } from '@vercel/board'
import { ensureCollaborationSchemas } from './index.ts'
import { isMissingTargetsConfigError, loadTargetsConfig } from './targets.ts'

export interface LocalBoardPaths {
  readonly rootDir: string
  readonly boardDir: string
  readonly stateFile: string
  readonly logFile: string
}

export interface LocalBoardState {
  readonly url: string
  readonly inspectorUrl: string
  readonly port: number
  readonly pid: number
  readonly boardDir: string
  readonly startedAt: string
}

export interface LocalBoardOptions {
  readonly rootDir?: string | undefined
  readonly port?: number | undefined
  readonly host?: string | undefined
  readonly tailscaleHost?: string | undefined
  readonly configPath?: string | undefined
  readonly binaryPath?: string | undefined
  /** Optional probe override for deterministic hosted-team status testing. */
  readonly probeTeamBoard?: ((team: string) => Promise<void>) | undefined
}

export const DEFAULT_LOCAL_BOARD_PORT = 4100

/**
 * Resolve the user-private directory for the singleton personal Local Board
 * across macOS, Linux, and Windows.
 */
export function resolveLocalBoardPaths(rootDir?: string): LocalBoardPaths {
  const base =
    rootDir ??
    process.env.GLADE_BOARD_HOME ??
    (process.platform === 'win32'
      ? join(
          process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'),
          'glade-board',
        )
      : join(
          process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'),
          'glade-board',
        ))
  return {
    rootDir: base,
    boardDir: join(base, 'board'),
    stateFile: join(base, 'server.json'),
    logFile: join(base, 'board.log'),
  }
}

export async function isBoardReachable(
  url: string,
  timeoutMs = 1500,
): Promise<boolean> {
  try {
    const res = await fetch(url, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    })
    return res.ok
  } catch {
    return false
  }
}

export async function readLocalBoardState(
  paths: LocalBoardPaths,
): Promise<LocalBoardState | null> {
  try {
    const raw = await readFile(paths.stateFile, 'utf8')
    const parsed = JSON.parse(raw) as Partial<LocalBoardState>
    if (
      typeof parsed.url === 'string' &&
      typeof parsed.pid === 'number' &&
      typeof parsed.port === 'number' &&
      typeof parsed.boardDir === 'string'
    ) {
      return {
        url: parsed.url,
        inspectorUrl:
          parsed.inspectorUrl ?? parsed.url.replace(/\/api\/board\/?$/, ''),
        port: parsed.port,
        pid: parsed.pid,
        boardDir: parsed.boardDir,
        startedAt: parsed.startedAt ?? '',
      }
    }
    return null
  } catch {
    return null
  }
}

function resolveVbCliPath(): string {
  const require = createRequire(import.meta.url)
  const pkgPath = require.resolve('@vercel/board/package.json')
  return join(pkgPath, '..', 'dist', 'cli.mjs')
}

export type LocalBoardStatus =
  | {
      readonly running: true
      readonly source: 'env' | 'team' | 'managed'
      readonly url: string
      readonly inspectorUrl: string
      readonly team?: string | undefined
      readonly pid?: number | undefined
      readonly boardDir?: string | undefined
      readonly logFile?: string | undefined
    }
  | {
      readonly running: false
      readonly source?: 'team' | 'env' | 'managed' | 'config' | undefined
      readonly team?: string | undefined
      readonly url?: string | undefined
      readonly error?: string | undefined
      readonly hint?: string | undefined
      readonly stalePid?: number | undefined
      readonly stateFile: string
      readonly logFile: string
    }

/**
 * Inspect whether a Board is reachable via `GLADE_BOARD_TEAM` (hosted Vercel
 * Board via `vercel login`), `BOARD_URL`, or the managed local singleton
 * `vb serve` process. Performs no mutations.
 */
export async function localBoardStatus(
  options: LocalBoardOptions = {},
): Promise<LocalBoardStatus> {
  const paths = resolveLocalBoardPaths(options.rootDir)
  const explicitEnvTeam = process.env.GLADE_BOARD_TEAM?.trim() || undefined
  const explicitEnvUrl = process.env.BOARD_URL?.trim() || undefined

  let configTeam: string | undefined
  let configUrl: string | undefined
  if (!explicitEnvTeam && !explicitEnvUrl) {
    try {
      const cfg = await loadTargetsConfig(
        options.configPath,
        options.binaryPath ? { binaryPath: options.binaryPath } : undefined,
      )
      configTeam = cfg.board?.team
      configUrl = cfg.board?.url
    } catch (err) {
      if (!isMissingTargetsConfigError(err)) {
        // Fail closed: only a missing targets.toml falls through to local
        // server.json. Invalid TOML or a missing/broken glade-worker binary
        // must surface its real error rather than misreporting "stopped".
        const detail = err instanceof Error ? err.message : String(err)
        return {
          running: false,
          source: 'config',
          error: detail,
          hint: 'Fix targets.toml or verify the glade-board / glade-worker binary (check GLADE_WORKER_BIN or run `glade-board doctor`).',
          stateFile: paths.stateFile,
          logFile: paths.logFile,
        }
      }
    }
  }

  const envTeam = explicitEnvTeam || configTeam
  if (envTeam) {
    try {
      if (options.probeTeamBoard) {
        await options.probeTeamBoard(envTeam)
      } else {
        const raw = createVercelBoard({ team: envTeam })
        await raw.me()
      }
      return {
        running: true,
        source: 'team',
        url: `vercel-team://${envTeam}`,
        inspectorUrl: `https://vercel.com/${envTeam}/~/board`,
        team: envTeam,
      }
    } catch (err) {
      // Fail closed: when a hosted team Board is explicitly configured, never
      // silently drop down to a leftover local SQLite Board, and preserve the
      // hosted auth/reachability failure so callers report the real error.
      const detail = err instanceof Error ? err.message : String(err)
      return {
        running: false,
        source: 'team',
        team: envTeam,
        url: `vercel-team://${envTeam}`,
        error: detail,
        hint: `Authenticate with Vercel (\`vercel login\`) or verify access to team "${envTeam}".`,
        stateFile: paths.stateFile,
        logFile: paths.logFile,
      }
    }
  }

  const envUrl = explicitEnvUrl || configUrl
  if (envUrl && envUrl.length > 0) {
    const reachable = await isBoardReachable(envUrl)
    if (reachable) {
      return {
        running: true,
        source: 'env',
        url: envUrl,
        inspectorUrl: envUrl.replace(/\/api\/board\/?$/, ''),
      }
    }
    return {
      running: false,
      source: 'env',
      url: envUrl,
      error: `Configured Board URL "${envUrl}" is unreachable.`,
      hint: 'Verify the Board server is running or update BOARD_URL / [board].url in targets.toml.',
      stateFile: paths.stateFile,
      logFile: paths.logFile,
    }
  }

  const state = await readLocalBoardState(paths)
  if (state && (await isBoardReachable(state.url))) {
    return {
      running: true,
      source: 'managed',
      url: state.url,
      inspectorUrl: state.inspectorUrl,
      pid: state.pid,
      boardDir: state.boardDir,
      logFile: paths.logFile,
    }
  }

  return {
    running: false,
    ...(state ? { stalePid: state.pid } : {}),
    stateFile: paths.stateFile,
    logFile: paths.logFile,
  }
}

/**
 * Start (or reuse) the explicit singleton local `vb serve` instance on a fixed
 * port, wait until `/api/board` responds, persist `server.json` (`0600`), and
 * ensure the six `glade.*@1` schemas are registered.
 */
export async function startLocalBoard(
  options: LocalBoardOptions = {},
): Promise<LocalBoardState> {
  const paths = resolveLocalBoardPaths(options.rootDir)
  const existing = await readLocalBoardState(paths)
  if (existing && (await isBoardReachable(existing.url))) {
    return existing
  }

  const port = options.port ?? DEFAULT_LOCAL_BOARD_PORT
  const url = `http://127.0.0.1:${port}/api/board`
  const inspectorUrl = `http://127.0.0.1:${port}`

  if (await isBoardReachable(url)) {
    throw new Error(
      `A board is already listening on ${url}, but it is not managed by ${paths.stateFile}. Set BOARD_URL=${url} or pick a different port.`,
    )
  }

  await mkdir(paths.rootDir, { recursive: true, mode: 0o700 })
  await mkdir(paths.boardDir, { recursive: true, mode: 0o700 })

  const cliPath = resolveVbCliPath()
  const args = [
    cliPath,
    'serve',
    '--no-open',
    '--port',
    String(port),
    '--dir',
    paths.boardDir,
  ]
  if (options.tailscaleHost) {
    args.push('--tailscale', options.tailscaleHost)
  }

  const logFd = openSync(paths.logFile, 'a', 0o600)
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env },
    windowsHide: true,
  })
  child.unref()

  const pid = child.pid
  if (!pid) {
    throw new Error('Failed to spawn local vb serve process.')
  }

  const deadline = Date.now() + 15_000
  let ready = false
  while (Date.now() < deadline) {
    if (await isBoardReachable(url, 500)) {
      try {
        // Confirm the local vb serve token file has finished flushing before
        // issuing authenticated schema calls (avoids a startup race on Windows).
        await connectBoardAtUrl(url).raw.me()
        ready = true
        break
      } catch {
        // Token file not yet readable; keep polling within the startup budget.
      }
    }
    await new Promise((r) => setTimeout(r, 150))
  }

  if (!ready) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // ignore
    }
    const recentLog = await readLocalBoardLogs(paths, 40)
    throw new Error(
      `Local vb serve did not become ready at ${url} within 15s.\nRecent log (${paths.logFile}):\n${recentLog}`,
    )
  }

  const state: LocalBoardState = {
    url,
    inspectorUrl,
    port,
    pid,
    boardDir: paths.boardDir,
    startedAt: new Date().toISOString(),
  }
  await writeFile(paths.stateFile, JSON.stringify(state, null, 2) + '\n', {
    mode: 0o600,
  })

  // Register glade.*@1 schemas idempotently against the running local board.
  const { raw } = connectBoardAtUrl(url)
  await ensureCollaborationSchemas(raw)

  return state
}

/**
 * Bind a `@vercel/board` client and `BoardHandle` to an explicit board URL
 * without leaking `BOARD_URL` mutations across callers.
 */
export function connectBoardAtUrl(url: string): {
  readonly url: string
  readonly inspectorUrl: string
  readonly raw: ReturnType<typeof createVercelBoard>
} {
  if (url.startsWith('vercel-team://')) {
    const team = url.slice('vercel-team://'.length)
    return {
      url,
      inspectorUrl: `https://vercel.com/${team}/~/board`,
      raw: createVercelBoard({ team }),
    }
  }
  const prevUrl = process.env.BOARD_URL
  process.env.BOARD_URL = url
  try {
    return {
      url,
      inspectorUrl: url.replace(/\/api\/board\/?$/, ''),
      raw: createVercelBoard(),
    }
  } finally {
    if (prevUrl === undefined) delete process.env.BOARD_URL
    else process.env.BOARD_URL = prevUrl
  }
}

/**
 * Stop the managed local `vb serve` singleton cleanly (`SIGTERM`, waiting up
 * to 5s for `close()` to remove its token file before removing `server.json`).
 */
export async function stopLocalBoard(
  options: LocalBoardOptions = {},
): Promise<{ readonly stopped: boolean; readonly pid?: number | undefined }> {
  const paths = resolveLocalBoardPaths(options.rootDir)
  const state = await readLocalBoardState(paths)
  if (!state) {
    return { stopped: false }
  }

  let signaled = false
  try {
    process.kill(state.pid, 'SIGTERM')
    signaled = true
  } catch {
    // Already exited
  }

  if (signaled) {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      if (!(await isBoardReachable(state.url, 300))) break
      await new Promise((r) => setTimeout(r, 150))
    }
  }

  await rm(paths.stateFile, { force: true })
  return { stopped: signaled, pid: state.pid }
}

export async function readLocalBoardLogs(
  paths: LocalBoardPaths,
  tailLines = 80,
): Promise<string> {
  return readLogTail(paths.logFile, tailLines)
}

async function readLogTail(path: string, count: number): Promise<string> {
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error('Log line count must be a non-negative integer.')
  }
  if (!count) return ''
  let file
  try {
    file = await open(path, 'r')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw err
  }

  try {
    let end = (await file.stat()).size
    const chunks: Buffer[] = []
    let newlines = 0
    while (end > 0 && newlines <= count) {
      const start = Math.max(0, end - 8192)
      const buffer = Buffer.alloc(end - start)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, start)
      const chunk = buffer.subarray(0, bytesRead)
      chunks.push(chunk)
      for (const byte of chunk) if (byte === 10) newlines++
      end = start
    }
    const text = Buffer.concat(chunks.reverse()).toString('utf8')
    const lines = text.split('\n')
    const terminated = text.endsWith('\n')
    if (terminated) lines.pop()
    return lines.slice(-count).join('\n') + (terminated ? '\n' : '')
  } finally {
    await file.close()
  }
}

/** Include service logs even when the Board itself is hosted elsewhere. */
export async function readBoardLogs(
  paths: LocalBoardPaths,
  tailLines = 80,
): Promise<string> {
  const files = [
    paths.logFile,
    ...['supervisor.log', 'supervisor.stdout.log', 'supervisor.stderr.log'].map(
      (name) => join(paths.rootDir, name),
    ),
  ]
  const logs = await Promise.all(
    files.map(async (path) => ({
      path,
      text: await readLogTail(path, tailLines),
    })),
  )
  const present = logs.filter((log) => log.text.length > 0)
  if (present.length === 1) return present[0]!.text
  return present
    .map(
      (log) =>
        `==> ${basename(log.path)} <==\n${log.text}${log.text.endsWith('\n') ? '' : '\n'}`,
    )
    .join('\n')
}

/**
 * Require a reachable Board URL (either `BOARD_URL` or the managed local
 * singleton). Fails fast with an actionable error instead of silently spawning
 * racing background servers.
 */
export async function requireBoardUrl(
  options: LocalBoardOptions = {},
): Promise<string> {
  const status = await localBoardStatus(options)
  if (status.running) return status.url
  if (status.source === 'team') {
    const teamLabel = status.team ?? 'configured team'
    const detail = status.error ? `: ${status.error}` : ''
    const hint =
      status.hint ??
      `Authenticate with Vercel (\`vercel login\`) or verify access to team "${teamLabel}".`
    throw new Error(
      `Hosted Vercel Board for team "${teamLabel}" is unreachable or unauthorized${detail}. ${hint}`,
    )
  }
  if (status.source === 'config') {
    const detail = status.error ?? 'failed to load targets.toml'
    const hint = status.hint ? ` ${status.hint}` : ''
    throw new Error(
      `Could not determine Board connection from targets.toml: ${detail}.${hint}`,
    )
  }
  if (status.source === 'env') {
    const detail =
      status.error ??
      `Configured Board URL "${status.url ?? 'BOARD_URL'}" is unreachable.`
    const hint = status.hint ? ` ${status.hint}` : ''
    throw new Error(`${detail}${hint}`)
  }
  throw new Error(
    `No local Board is running (checked BOARD_URL and ${status.stateFile}). Start one explicitly with: glade-board up`,
  )
}
