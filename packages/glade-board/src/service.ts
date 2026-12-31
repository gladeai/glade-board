import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runSubprocess } from './subprocess.ts'
import { findWorkerBinarySync, resolveGladeWorkerBinary } from './worker-bin.ts'

export const MAC_LAUNCHD_LABEL = 'com.gladeai.glade-board'
export const WIN_TASK_NAME = 'GladeBoardSupervisor'

export interface InstallBoardServiceResult {
  readonly installed: boolean
  readonly location: string
  readonly label: string
  readonly note?: string | undefined
  readonly warning?: string | undefined
}

export interface UninstallBoardServiceResult {
  readonly uninstalled: boolean
  readonly location: string
  readonly label: string
  readonly note?: string | undefined
}

export interface BoardServiceStatusResult {
  readonly installed: boolean
  readonly running: boolean
  readonly platform: string
  readonly label: string
  readonly location: string
  readonly detail: string
  readonly warning?: string | undefined
}

export interface RestartBoardServiceResult {
  readonly restarted: boolean
  readonly migrated: boolean
  readonly detail: string
}

export interface SyncBoardServiceRegistrationResult {
  readonly synced: boolean
  readonly updated: boolean
  readonly detail: string
}

interface WorkerInstallJson extends InstallBoardServiceResult {
  readonly registerScript?: string | undefined
  readonly restartScript?: string | undefined
}

interface WorkerRestartJson extends RestartBoardServiceResult {
  readonly registerScript?: string | undefined
  readonly restartScript?: string | undefined
}

interface WorkerSyncRegistrationJson extends SyncBoardServiceRegistrationResult {
  readonly registerScript?: string | undefined
}

async function runWorkerServiceJson<T>(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  explicitBin?: string | undefined,
): Promise<T> {
  const bin = await resolveGladeWorkerBinary({ env, explicitPath: explicitBin })
  const res = await runSubprocess(bin, ['service', ...args, '--json'], { env })
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim()
    throw new Error(
      detail ||
        `glade-worker service ${args[0] ?? ''} exited with code ${String(res.code)}`,
    )
  }
  return JSON.parse(res.stdout) as T
}

export function buildMacLaunchdPlist(opts: {
  readonly nodePath: string
  readonly cliPath: string
  readonly configPath?: string | undefined
  readonly remote: boolean
  readonly stdoutLog: string
  readonly stderrLog: string
  readonly pathEnv: string
  readonly homeDir: string
  readonly workingDir: string
  readonly gladeBoardHome?: string | undefined
  /**
   * Managed launcher that always resolves to the active installed version.
   *
   * Pointing the LaunchAgent at the launcher rather than at a version-specific
   * `cli.js` is what makes updates invisible to launchd: `glade-board update`
   * rewrites the launcher, the service restarts, and the plist never changes.
   */
  readonly launcherPath?: string | undefined
}): string {
  const bin = findWorkerBinarySync()
  if (!bin) {
    const explicit =
      process.env.GLADE_WORKER_BIN?.trim() ||
      process.env.AGENT_DELEGATION_BIN?.trim()
    throw new Error(
      explicit
        ? `Configured glade-worker binary at "${explicit}" does not exist or is not executable (cannot render macOS LaunchAgent plist).`
        : 'Could not locate glade-worker binary to render macOS LaunchAgent plist.',
    )
  }
  const args = [
    'service',
    'render-plist',
    '--node',
    opts.nodePath,
    '--cli',
    opts.cliPath,
    '--stdout-log',
    opts.stdoutLog,
    '--stderr-log',
    opts.stderrLog,
    '--path-env',
    opts.pathEnv,
    '--home-dir',
    opts.homeDir,
    '--working-dir',
    opts.workingDir,
    opts.remote ? '--remote' : '--with-workers',
  ]
  if (opts.launcherPath) args.push('--launcher', opts.launcherPath)
  if (opts.configPath) args.push('--config', opts.configPath)
  if (opts.gladeBoardHome) args.push('--glade-board-home', opts.gladeBoardHome)
  return execFileSync(bin, args, {
    encoding: 'utf8',
    windowsHide: true,
  })
}

export async function installWindowsBoardService(
  opts: {
    readonly rootDir: string
    readonly startupDir: string
    readonly configPath?: string | undefined
    readonly remote: boolean
    /** Managed launcher; keeps the task off the evictable `_npx` cache. */
    readonly launcherPath?: string | undefined
    /** Optional overrides for deterministic stale-PATH verification. */
    readonly processPath?: string | undefined
    readonly userPath?: string | undefined
  },
  runPowerShell?: (script: string) => Promise<string>,
): Promise<InstallBoardServiceResult> {
  const baseArgs = [
    'install',
    '--platform',
    'win32',
    '--dir',
    resolve(opts.rootDir),
    '--startup-dir',
    resolve(opts.startupDir),
    opts.remote ? '--remote' : '--with-workers',
  ]
  if (opts.launcherPath) {
    baseArgs.push('--launcher', resolve(opts.launcherPath))
  }
  if (opts.configPath) {
    baseArgs.push('--config', resolve(opts.configPath))
  }
  if (opts.processPath !== undefined) {
    baseArgs.push('--process-path', opts.processPath)
  }
  if (opts.userPath !== undefined) {
    baseArgs.push('--user-path', opts.userPath)
  }

  if (!runPowerShell) {
    const res = await runWorkerServiceJson<WorkerInstallJson>(baseArgs)
    return {
      installed: res.installed,
      location: res.location,
      label: res.label,
      ...(res.note !== undefined ? { note: res.note } : {}),
      ...(res.warning !== undefined ? { warning: res.warning } : {}),
    }
  }

  const planned = await runWorkerServiceJson<WorkerInstallJson>([
    ...baseArgs,
    '--emit-scripts',
  ])
  if (!planned.registerScript || !planned.restartScript) {
    return {
      installed: planned.installed,
      location: planned.location,
      label: planned.label,
      ...(planned.note !== undefined ? { note: planned.note } : {}),
      ...(planned.warning !== undefined ? { warning: planned.warning } : {}),
    }
  }

  try {
    await runPowerShell(planned.registerScript)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    const fallback = await runWorkerServiceJson<WorkerInstallJson>([
      ...baseArgs,
      '--startup-fallback',
      '--fallback-reason',
      reason,
    ])
    return {
      installed: fallback.installed,
      location: fallback.location,
      label: fallback.label,
      ...(fallback.note !== undefined ? { note: fallback.note } : {}),
      ...(fallback.warning !== undefined ? { warning: fallback.warning } : {}),
    }
  }

  const state = (await runPowerShell(planned.restartScript)).trim()
  return {
    installed: true,
    location: `Scheduled Task: ${WIN_TASK_NAME}`,
    label:
      state === 'Running'
        ? 'Scheduled Task running'
        : `Scheduled Task installed (state: ${state || 'unknown'}). See glade-board logs.`,
    ...(planned.warning !== undefined ? { warning: planned.warning } : {}),
  }
}

/**
 * Restart the installed login service so it picks up the active managed
 * version, migrating legacy direct-`cli.js` / `npx` / `supervisor.vbs` service
 * definitions onto `launcherPath` and the native supervisor first when detected.
 */
export async function restartBoardService(
  opts: {
    readonly rootDir?: string | undefined
    readonly configPath?: string | undefined
    readonly launcherPath?: string | undefined
    readonly workerBin?: string | undefined
    readonly force?: boolean | undefined
    readonly drainTimeoutMs?: number | undefined
    readonly platform?: NodeJS.Platform | undefined
    readonly runPowerShell?: ((script: string) => Promise<string>) | undefined
  } = {},
): Promise<RestartBoardServiceResult> {
  const platform = opts.platform ?? process.platform
  const args = ['restart', '--platform', platform]
  if (opts.rootDir) args.push('--dir', resolve(opts.rootDir))
  if (opts.configPath) args.push('--config', resolve(opts.configPath))
  if (opts.launcherPath) args.push('--launcher', resolve(opts.launcherPath))
  if (opts.force) args.push('--force')
  if (opts.drainTimeoutMs !== undefined) {
    args.push(
      '--drain-timeout-ms',
      String(Math.max(0, Math.floor(opts.drainTimeoutMs))),
    )
  }

  if (platform === 'win32' && opts.runPowerShell) {
    const res = await runWorkerServiceJson<WorkerRestartJson>([
      ...args,
      '--emit-scripts',
    ])
    if (!res.registerScript && !res.restartScript) {
      return {
        restarted: res.restarted,
        migrated: res.migrated,
        detail: res.detail,
      }
    }
    try {
      if (res.registerScript) {
        await opts.runPowerShell(res.registerScript)
      }
      const state = res.restartScript
        ? (await opts.runPowerShell(res.restartScript)).trim()
        : ''
      const label =
        state === 'Running'
          ? 'Scheduled Task running'
          : `Scheduled Task ${state || 'unknown'}`
      return {
        restarted: state === 'Running',
        migrated: res.migrated,
        detail: res.migrated ? `Windows service migrated (${label})` : label,
      }
    } catch (err) {
      return {
        restarted: false,
        migrated: res.migrated,
        detail: err instanceof Error ? err.message : String(err),
      }
    }
  }

  const res = await runWorkerServiceJson<WorkerRestartJson>(
    args,
    process.env,
    opts.workerBin,
  )
  return {
    restarted: res.restarted,
    migrated: res.migrated,
    detail: res.detail,
  }
}

/**
 * Non-disruptively synchronize the Windows Scheduled Task manifest and task
 * registration onto the stable outer `glade-boardw.exe` launcher (without
 * stopping or killing the running supervisor process). No-op on non-Windows.
 */
export async function syncBoardServiceRegistration(
  opts: {
    readonly rootDir?: string | undefined
    readonly launcherPath?: string | undefined
    readonly platform?: NodeJS.Platform | undefined
    readonly runPowerShell?: ((script: string) => Promise<string>) | undefined
  } = {},
): Promise<SyncBoardServiceRegistrationResult> {
  const platform = opts.platform ?? process.platform
  const args = ['sync-registration', '--platform', platform]
  if (opts.rootDir) args.push('--dir', resolve(opts.rootDir))
  if (opts.launcherPath) args.push('--launcher', resolve(opts.launcherPath))

  if (platform === 'win32' && opts.runPowerShell) {
    const res = await runWorkerServiceJson<WorkerSyncRegistrationJson>([
      ...args,
      '--emit-scripts',
    ])
    if (!res.registerScript) {
      return {
        synced: res.synced,
        updated: res.updated,
        detail: res.detail,
      }
    }
    try {
      await opts.runPowerShell(res.registerScript)
      return {
        synced: true,
        updated: res.updated,
        detail: res.detail,
      }
    } catch (err) {
      return {
        synced: false,
        updated: res.updated,
        detail: err instanceof Error ? err.message : String(err),
      }
    }
  }

  const res = await runWorkerServiceJson<WorkerSyncRegistrationJson>(args)
  return {
    synced: res.synced,
    updated: res.updated,
    detail: res.detail,
  }
}

/**
 * Install and start the background login supervisor service for the current OS:
 * - macOS: user LaunchAgent (`~/Library/LaunchAgents/com.gladeai.glade-board.plist`)
 * - Windows: user Scheduled Task (`GladeBoardSupervisor`) backed by `glade-worker service run-supervisor`
 */
export async function installBoardService(opts: {
  readonly configPath?: string | undefined
  readonly remote: boolean
  readonly rootDir?: string | undefined
  readonly cliPath?: string | undefined
  /**
   * Stable managed launcher to run the service through.
   *
   * Without it the LaunchAgent or Scheduled Task would point at whichever
   * `cli.js` happened to run `setup`, including npm's `_npx` cache entry that
   * npm is free to evict. The service survives updates only when it targets the
   * launcher, which is rewritten in place by `glade-board update`.
   */
  readonly launcherPath?: string | undefined
}): Promise<InstallBoardServiceResult> {
  const cliPath =
    opts.cliPath ?? fileURLToPath(new URL('./cli.js', import.meta.url))
  const args = [
    'install',
    '--node',
    process.execPath,
    '--cli',
    cliPath,
    opts.remote ? '--remote' : '--with-workers',
  ]
  if (opts.rootDir) args.push('--dir', resolve(opts.rootDir))
  if (opts.configPath) args.push('--config', resolve(opts.configPath))
  if (opts.launcherPath) args.push('--launcher', resolve(opts.launcherPath))

  const res = await runWorkerServiceJson<WorkerInstallJson>(args)
  return {
    installed: res.installed,
    location: res.location,
    label: res.label,
    ...(res.note !== undefined ? { note: res.note } : {}),
    ...(res.warning !== undefined ? { warning: res.warning } : {}),
  }
}

export async function uninstallBoardService(
  opts: {
    readonly rootDir?: string | undefined
    readonly platform?: NodeJS.Platform | undefined
  } = {},
): Promise<UninstallBoardServiceResult> {
  const args = ['uninstall']
  if (opts.platform) args.push('--platform', opts.platform)
  if (opts.rootDir) args.push('--dir', resolve(opts.rootDir))
  return runWorkerServiceJson<UninstallBoardServiceResult>(args)
}

export async function getBoardServiceStatus(
  opts: {
    readonly rootDir?: string | undefined
    readonly launcherPath?: string | undefined
    readonly platform?: NodeJS.Platform | undefined
  } = {},
): Promise<BoardServiceStatusResult> {
  const args = ['status']
  if (opts.platform) args.push('--platform', opts.platform)
  if (opts.rootDir) args.push('--dir', resolve(opts.rootDir))
  if (opts.launcherPath) args.push('--launcher', resolve(opts.launcherPath))
  return runWorkerServiceJson<BoardServiceStatusResult>(args)
}
