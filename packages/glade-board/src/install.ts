import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { resolveLocalBoardPaths } from './local.ts'
import { runSubprocess } from './subprocess.ts'
import { resolveGladeWorkerBinary } from './worker-bin.ts'

export const MANAGED_BOARD_PACKAGE = '@gladeai/glade-board'
export const MANAGED_STATE_SCHEMA_VERSION = 2
export const MANAGED_VERSIONS_TO_KEEP = 3

export type InstallOrigin = 'managed' | 'package-manager' | 'local-dev'

export interface ManagedInstallPaths {
  readonly rootDir: string
  readonly versionsDir: string
  readonly stateFile: string
  readonly launcherDir: string
  readonly launcherPath: string
}

export interface ManagedInstallState {
  readonly schemaVersion: number
  readonly version: string
  readonly origin?: InstallOrigin | undefined
  readonly packageManager?: string | undefined
  readonly upgradeHint?: string | undefined
  readonly binaryPath?: string | undefined
  readonly cliPath: string
  readonly nodePath: string
  readonly installedAt: string
  readonly sourceSha?: string | undefined
  readonly sourceDirty?: boolean | undefined
}

export interface ManagedInstallStatus {
  readonly rootDir: string
  readonly launcherDir: string
  readonly launcherPath: string
  readonly launcherExists: boolean
  readonly launcherOnPath: boolean
  readonly origin: InstallOrigin
  readonly packageManager?: string | undefined
  readonly upgradeHint?: string | undefined
  readonly active: ManagedInstallState | null
  readonly installedVersions: readonly string[]
}

export interface UpgradeManagedBoardResult {
  readonly version: string
  readonly previousVersion: string | null
  readonly changed: boolean
  readonly reusedExisting: boolean
  readonly origin: InstallOrigin
  readonly rootDir: string
  readonly launcherDir: string
  readonly launcherPath: string
  readonly launcherOnPath: boolean
  readonly pathChangeReason?: string | undefined
  readonly binaryPath?: string | undefined
  readonly nodePath?: string | undefined
  readonly cliPath?: string | undefined
  readonly pruned: readonly string[]
}

export interface EnsureManagedInstallResult {
  readonly ensured: boolean
  readonly installedNow: boolean
  readonly skipped: boolean
  readonly origin: InstallOrigin
  readonly packageManager?: string | undefined
  readonly upgradeHint?: string | undefined
  readonly version?: string | undefined
  readonly rootDir: string
  readonly launcherDir: string
  readonly launcherPath: string
  readonly launcherOnPath: boolean
  readonly warning?: string | undefined
}

export class PackageManagerManagedError extends Error {
  readonly code = 'package_manager_managed' as const
  readonly packageManager?: string | undefined
  readonly upgradeHint: string

  constructor(opts: {
    readonly packageManager?: string | undefined
    readonly upgradeHint?: string | undefined
    readonly message?: string | undefined
  }) {
    const pm = opts.packageManager ?? 'package manager'
    const hint = opts.upgradeHint ?? `upgrade glade-board with ${pm}`
    super(opts.message ?? `Installed via ${pm}; run \`${hint}\` to upgrade.`)
    this.name = 'PackageManagerManagedError'
    this.packageManager = opts.packageManager
    this.upgradeHint = hint
  }
}

export function isStrictSemver(value: string): boolean {
  return /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)
}

/**
 * Extract the leading `major.minor.patch` from either strict semver (`0.5.3`)
 * or a local-dev tag (`0.5.3-dev.1bc87bd`).
 */
export function extractBaseSemver(value: string | undefined): string | null {
  if (!value) return null
  const match =
    /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:$|-)/.exec(
      value.trim(),
    )
  return match ? match[1]! : null
}

export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] =>
    v
      .trim()
      .replace(/^v/, '')
      .split('.')
      .map((p) => Number.parseInt(p, 10) || 0)
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < 3; i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

export function resolveLauncherDir(
  rootDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32' || rootDir !== undefined) {
    return join(resolveLocalBoardPaths(rootDir).rootDir, 'bin')
  }
  const xdgBin = process.env.XDG_BIN_HOME
  if (xdgBin && xdgBin.trim()) return xdgBin.trim()
  return join(homedir(), '.local', 'bin')
}

export function resolveManagedInstallPaths(
  rootDir?: string,
  opts: {
    readonly launcherDir?: string | undefined
    readonly platform?: NodeJS.Platform | undefined
  } = {},
): ManagedInstallPaths {
  const platform = opts.platform ?? process.platform
  const root = resolve(resolveLocalBoardPaths(rootDir).rootDir)
  const launcherDir = resolve(
    opts.launcherDir ?? resolveLauncherDir(rootDir, platform),
  )
  return {
    rootDir: root,
    versionsDir: join(root, 'versions'),
    stateFile: join(root, 'current.json'),
    launcherDir,
    launcherPath: join(
      launcherDir,
      platform === 'win32' ? 'glade-board.exe' : 'glade-board',
    ),
  }
}

export function displayPath(path: string, home: string = homedir()): string {
  if (
    home &&
    (path === home ||
      path.startsWith(`${home}/`) ||
      path.startsWith(`${home}\\`))
  ) {
    return `~${path.slice(home.length)}`
  }
  return path
}

export async function readManagedInstallState(
  paths: ManagedInstallPaths,
): Promise<ManagedInstallState | null> {
  try {
    const parsed = JSON.parse(
      await readFile(paths.stateFile, 'utf8'),
    ) as Partial<ManagedInstallState>
    if (
      typeof parsed.version !== 'string' ||
      typeof parsed.cliPath !== 'string' ||
      typeof parsed.nodePath !== 'string'
    ) {
      return null
    }
    return {
      schemaVersion: parsed.schemaVersion ?? MANAGED_STATE_SCHEMA_VERSION,
      version: parsed.version,
      origin: parsed.origin,
      packageManager: parsed.packageManager,
      upgradeHint: parsed.upgradeHint,
      binaryPath: parsed.binaryPath,
      cliPath: parsed.cliPath,
      nodePath: parsed.nodePath,
      installedAt: parsed.installedAt ?? '',
      sourceSha: parsed.sourceSha,
      sourceDirty: parsed.sourceDirty,
    }
  } catch {
    return null
  }
}

export function classifyRuntimeOrigin(
  entryPath: string,
  paths: ManagedInstallPaths,
): 'managed' | 'npx' | 'checkout' | 'external' {
  const normalized = resolve(entryPath).replaceAll('\\', '/')
  const versionsPrefix = `${resolve(paths.versionsDir).replaceAll('\\', '/')}/`
  if (normalized.startsWith(versionsPrefix)) return 'managed'
  if (normalized.includes('/_npx/')) return 'npx'
  if (normalized.includes('/packages/glade-board/')) return 'checkout'
  return 'external'
}

export function formatStatusUpdateHint(opts: {
  readonly currentVersion?: string | undefined
  readonly latestVersion?: string | undefined
  readonly origin?: InstallOrigin | undefined
  readonly upgradeHint?: string | undefined
}): string | undefined {
  if (opts.origin === 'local-dev') {
    const base = extractBaseSemver(opts.currentVersion)
    const newerRelease =
      opts.latestVersion &&
      isStrictSemver(opts.latestVersion) &&
      (!base || compareVersions(opts.latestVersion, base) > 0)
        ? ` (release ${opts.latestVersion} available)`
        : ''
    return `local-dev override ${opts.currentVersion ?? ''}${newerRelease} — temporary; run \`glade-board update\` to return to the release channel`.trim()
  }
  if (
    !opts.currentVersion ||
    !opts.latestVersion ||
    !isStrictSemver(opts.currentVersion) ||
    !isStrictSemver(opts.latestVersion) ||
    compareVersions(opts.latestVersion, opts.currentVersion) <= 0
  ) {
    return undefined
  }
  if (opts.origin === 'package-manager') {
    const hint =
      opts.upgradeHint ?? 'upgrade glade-board with your package manager'
    return `${opts.currentVersion} → ${opts.latestVersion} available (${hint})`
  }
  return `${opts.currentVersion} → ${opts.latestVersion} available (glade-board update)`
}

async function runInstallWorkerJson<T>(
  args: readonly string[],
  opts: {
    readonly workerBin?: string | undefined
    readonly env?: NodeJS.ProcessEnv | undefined
    readonly timeoutMs?: number | undefined
  } = {},
): Promise<T> {
  const env = opts.env ?? process.env
  const bin = await resolveGladeWorkerBinary({
    explicitPath: opts.workerBin,
    env,
  })
  const res = await runSubprocess(bin, ['install', ...args, '--json'], {
    env,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  })
  if (res.code !== 0) {
    const detail = res.stderr.trim() || res.stdout.trim()
    throw new Error(
      detail ||
        `glade-worker install ${args[0] ?? ''} exited with code ${String(res.code)}`,
    )
  }
  return JSON.parse(res.stdout) as T
}

export async function managedInstallStatus(
  opts: {
    readonly rootDir?: string | undefined
    readonly launcherDir?: string | undefined
    readonly platform?: string | undefined
    readonly origin?: InstallOrigin | undefined
    readonly packageManager?: string | undefined
    readonly upgradeHint?: string | undefined
    readonly workerBin?: string | undefined
    readonly env?: NodeJS.ProcessEnv | undefined
  } = {},
): Promise<ManagedInstallStatus> {
  const args = ['status']
  if (opts.rootDir) args.push('--dir', resolve(opts.rootDir))
  if (opts.launcherDir) args.push('--launcher-dir', resolve(opts.launcherDir))
  if (opts.platform) args.push('--platform', opts.platform)
  if (opts.origin) args.push('--origin', opts.origin)
  if (opts.packageManager) args.push('--package-manager', opts.packageManager)
  if (opts.upgradeHint) args.push('--upgrade-hint', opts.upgradeHint)
  const raw = await runInstallWorkerJson<
    Omit<ManagedInstallStatus, 'active'> & {
      readonly active?: ManagedInstallState | null
    }
  >(args, opts)
  return { ...raw, active: raw.active ?? null }
}

interface WorkerUpgradeJson {
  readonly changed: boolean
  readonly skipped: boolean
  readonly code?: string | undefined
  readonly origin: InstallOrigin
  readonly packageManager?: string | undefined
  readonly upgradeHint?: string | undefined
  readonly message?: string | undefined
  readonly version: string
  readonly previousVersion?: string | null | undefined
  readonly reusedExisting: boolean
  readonly rootDir: string
  readonly launcherDir: string
  readonly launcherPath: string
  readonly launcherOnPath: boolean
  readonly pathChangeReason?: string | undefined
  readonly binaryPath?: string | undefined
  readonly nodePath?: string | undefined
  readonly cliPath?: string | undefined
  readonly pruned: readonly string[]
}

export async function upgradeManagedBoard(
  opts: {
    readonly rootDir?: string | undefined
    readonly launcherDir?: string | undefined
    readonly requestedVersion?: string | undefined
    readonly allowDowngrade?: boolean | undefined
    readonly releaseBaseUrl?: string | undefined
    readonly platform?: string | undefined
    readonly origin?: InstallOrigin | undefined
    readonly packageManager?: string | undefined
    readonly upgradeHint?: string | undefined
    readonly workerBin?: string | undefined
    readonly env?: NodeJS.ProcessEnv | undefined
  } = {},
): Promise<UpgradeManagedBoardResult> {
  const args = ['upgrade', '--no-service']
  if (opts.rootDir) args.push('--dir', resolve(opts.rootDir))
  if (opts.launcherDir) args.push('--launcher-dir', resolve(opts.launcherDir))
  if (opts.requestedVersion) args.push('--version', opts.requestedVersion)
  if (opts.allowDowngrade) args.push('--allow-downgrade')
  if (opts.releaseBaseUrl) args.push('--release-base-url', opts.releaseBaseUrl)
  if (opts.platform) args.push('--platform', opts.platform)
  if (opts.origin) args.push('--origin', opts.origin)
  if (opts.packageManager) args.push('--package-manager', opts.packageManager)
  if (opts.upgradeHint) args.push('--upgrade-hint', opts.upgradeHint)

  const res = await runInstallWorkerJson<WorkerUpgradeJson>(args, opts)
  if (res.skipped && res.code === 'package_manager_managed') {
    throw new PackageManagerManagedError({
      packageManager: res.packageManager,
      upgradeHint: res.upgradeHint,
      message: res.message,
    })
  }
  return {
    version: res.version,
    previousVersion: res.previousVersion ?? null,
    changed: res.changed,
    reusedExisting: res.reusedExisting,
    origin: res.origin,
    rootDir: res.rootDir,
    launcherDir: res.launcherDir,
    launcherPath: res.launcherPath,
    launcherOnPath: res.launcherOnPath,
    pathChangeReason: res.pathChangeReason,
    binaryPath: res.binaryPath,
    nodePath: res.nodePath,
    cliPath: res.cliPath,
    pruned: res.pruned,
  }
}

export async function ensureManagedInstall(
  opts: {
    readonly rootDir?: string | undefined
    readonly launcherDir?: string | undefined
    readonly minimumVersion?: string | undefined
    readonly releaseBaseUrl?: string | undefined
    readonly platform?: string | undefined
    readonly verbose?: boolean | undefined
    readonly workerBin?: string | undefined
    readonly env?: NodeJS.ProcessEnv | undefined
  } = {},
): Promise<EnsureManagedInstallResult> {
  const paths = resolveManagedInstallPaths(opts.rootDir, {
    launcherDir: opts.launcherDir,
  })
  const args = ['ensure']
  if (opts.rootDir) args.push('--dir', resolve(opts.rootDir))
  if (opts.launcherDir) args.push('--launcher-dir', resolve(opts.launcherDir))
  if (opts.minimumVersion) args.push('--min-version', opts.minimumVersion)
  if (opts.releaseBaseUrl) args.push('--release-base-url', opts.releaseBaseUrl)
  if (opts.platform) args.push('--platform', opts.platform)

  try {
    const res = await runInstallWorkerJson<EnsureManagedInstallResult>(
      args,
      opts,
    )
    if (opts.verbose && res.version) {
      console.log(
        `[glade-board] managed install: ${displayPath(res.rootDir)} (${res.version})`,
      )
    }
    return res
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return {
      ensured: false,
      installedNow: false,
      skipped: false,
      origin: 'managed',
      rootDir: paths.rootDir,
      launcherDir: paths.launcherDir,
      launcherPath: paths.launcherPath,
      launcherOnPath: false,
      warning: `could not verify managed install at ${displayPath(paths.rootDir)}: ${detail}`,
    }
  }
}

export async function fetchLatestReleaseVersion(
  opts: {
    readonly releaseBaseUrl?: string | undefined
    readonly timeoutMs?: number | undefined
    readonly workerBin?: string | undefined
    readonly env?: NodeJS.ProcessEnv | undefined
  } = {},
): Promise<string | undefined> {
  const args = ['latest']
  if (opts.releaseBaseUrl) args.push('--release-base-url', opts.releaseBaseUrl)
  try {
    const res = await runInstallWorkerJson<{ readonly version: string }>(args, {
      workerBin: opts.workerBin,
      env: opts.env,
      timeoutMs: opts.timeoutMs ?? 5000,
    })
    return isStrictSemver(res.version) ? res.version : undefined
  } catch {
    return undefined
  }
}

export async function resolveTargetVersion(
  opts: {
    readonly requested?: string | undefined
    readonly releaseBaseUrl?: string | undefined
    readonly latest?: (() => Promise<string | undefined>) | undefined
    readonly workerBin?: string | undefined
  } = {},
): Promise<string> {
  if (opts.requested !== undefined) {
    if (!isStrictSemver(opts.requested)) {
      throw new Error(
        `Invalid version "${opts.requested}": expected strict major.minor.patch (e.g. 0.5.0).`,
      )
    }
    return opts.requested
  }
  const latest = opts.latest
    ? await opts.latest()
    : await fetchLatestReleaseVersion({
        releaseBaseUrl: opts.releaseBaseUrl,
        workerBin: opts.workerBin,
      })
  if (!latest || !isStrictSemver(latest)) {
    throw new Error(
      'Could not resolve the latest glade-board release from GitHub Releases. Pass --version <x.y.z> explicitly.',
    )
  }
  return latest
}
