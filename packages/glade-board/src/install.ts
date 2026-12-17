import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { resolveLocalBoardPaths } from './local.ts'

const execFileAsync = promisify(execFile)

export const MANAGED_BOARD_PACKAGE = '@gladeai/agent-plugins-board'
export const MANAGED_STATE_SCHEMA_VERSION = 1

/**
 * How many installed versions to keep on disk. The active version is always
 * retained; the rest are rollback targets.
 */
export const MANAGED_VERSIONS_TO_KEEP = 3

export const DEFAULT_REGISTRY = 'https://registry.npmjs.org'

export interface ManagedInstallPaths {
  /** Shared glade-board home (`~/.local/share/glade-board` or `%LOCALAPPDATA%`). */
  readonly rootDir: string
  /** Installed package trees, one directory per version. */
  readonly versionsDir: string
  /** Staging area for in-progress installs (same filesystem, so renames are atomic). */
  readonly stagingDir: string
  /** Pointer describing which version the launcher runs. */
  readonly stateFile: string
  /** Directory holding the `glade-board` launcher. */
  readonly launcherDir: string
  /** The launcher itself. */
  readonly launcherPath: string
}

export interface ManagedInstallState {
  readonly schemaVersion: number
  readonly version: string
  readonly cliPath: string
  readonly nodePath: string
  readonly installedAt: string
}

/**
 * Directory that receives the `glade-board` launcher.
 *
 * On POSIX systems the default home uses `~/.local/bin`, the established
 * per-user binary directory that is usually already on `PATH`, so installing
 * never has to edit shell startup files. Windows has no such convention, so the
 * launcher lives in the managed root and `ensureLauncherOnPath` adds it to the
 * user `PATH`.
 *
 * An explicit `rootDir` (from `--dir`) keeps its launcher inside that home.
 * Otherwise running a command against a scratch home would rewrite the real
 * user's launcher to point at it, leaving the login service on a dead path.
 */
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

/**
 * Resolve the managed install layout. Versions live in sibling directories and
 * a small pointer file names the active one, so switching versions is two tiny
 * atomic file writes rather than a directory rename. That keeps updates safe on
 * Windows, where renaming a directory whose files are open fails with EBUSY.
 */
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
    stagingDir: join(root, 'staging'),
    stateFile: join(root, 'current.json'),
    launcherDir,
    launcherPath: join(
      launcherDir,
      platform === 'win32' ? 'glade-board.cmd' : 'glade-board',
    ),
  }
}

export function isStrictSemver(value: string): boolean {
  // Anchored and applied to the *untrimmed* value on purpose: a version with
  // surrounding whitespace is a caller bug, and accepting it here would let a
  // sloppy `--version " 1.2.3 "` install something unexpected.
  return /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)
}

/**
 * Compare two `major.minor.patch` versions. Returns a negative number when `a`
 * is older than `b`, zero when equal, positive when newer.
 */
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

/** Directory that holds the extracted npm package for one version. */
export function versionInstallDir(
  paths: ManagedInstallPaths,
  version: string,
): string {
  return join(paths.versionsDir, version)
}

export function cliPathForVersion(
  paths: ManagedInstallPaths,
  version: string,
): string {
  return join(
    versionInstallDir(paths, version),
    'node_modules',
    ...MANAGED_BOARD_PACKAGE.split('/'),
    'dist',
    'cli.js',
  )
}

export async function readManagedInstallState(
  paths: ManagedInstallPaths,
): Promise<ManagedInstallState | null> {
  let raw: string
  try {
    raw = await readFile(paths.stateFile, 'utf8')
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const state = parsed as Partial<ManagedInstallState>
  if (
    typeof state.version !== 'string' ||
    typeof state.cliPath !== 'string' ||
    typeof state.nodePath !== 'string'
  ) {
    return null
  }
  return {
    schemaVersion: state.schemaVersion ?? MANAGED_STATE_SCHEMA_VERSION,
    version: state.version,
    cliPath: state.cliPath,
    nodePath: state.nodePath,
    installedAt: state.installedAt ?? '',
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK)
    return true
  } catch {
    return false
  }
}

async function writeFileAtomic(
  path: string,
  content: string,
  mode?: number,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp-${String(process.pid)}-${randomUUID()}`
  await writeFile(tmp, content, mode !== undefined ? { mode } : {})
  await rename(tmp, path)
}

/**
 * Confirm that an install tree really contains the expected published package
 * before it is promoted. This guard keeps a mistyped, truncated, or substituted
 * download from ever becoming the running CLI.
 */
export async function verifyInstalledPackage(
  installDir: string,
  expectedVersion: string,
): Promise<{ readonly cliPath: string; readonly version: string }> {
  const packageDir = join(
    installDir,
    'node_modules',
    ...MANAGED_BOARD_PACKAGE.split('/'),
  )
  // Refuse symlinks at the package root or CLI entrypoint so a corrupted or
  // tampered install tree can never redirect execution outside versionsDir.
  const pkgDirStat = await lstat(packageDir).catch(() => null)
  if (!pkgDirStat || !pkgDirStat.isDirectory() || pkgDirStat.isSymbolicLink()) {
    throw new Error(
      `Installed package at ${packageDir} is missing or is a symbolic link.`,
    )
  }
  const pkgJsonPath = join(packageDir, 'package.json')
  let raw: string
  try {
    raw = await readFile(pkgJsonPath, 'utf8')
  } catch {
    throw new Error(
      `Installed package is missing ${pkgJsonPath}. The install is incomplete.`,
    )
  }
  let pkg: { readonly name?: unknown; readonly version?: unknown }
  try {
    pkg = JSON.parse(raw) as {
      readonly name?: unknown
      readonly version?: unknown
    }
  } catch {
    throw new Error(`Package metadata at ${pkgJsonPath} is not valid JSON.`)
  }
  if (pkg.name !== MANAGED_BOARD_PACKAGE) {
    throw new Error(
      `Installed package at ${pkgJsonPath} is "${String(pkg.name)}", expected "${MANAGED_BOARD_PACKAGE}".`,
    )
  }
  if (pkg.version !== expectedVersion) {
    throw new Error(
      `Installed package version is "${String(pkg.version)}", expected "${expectedVersion}".`,
    )
  }
  const cliPath = join(packageDir, 'dist', 'cli.js')
  const cliStat = await lstat(cliPath).catch(() => null)
  if (!cliStat || !cliStat.isFile() || cliStat.isSymbolicLink()) {
    throw new Error(
      `Installed package is missing its CLI entrypoint at ${cliPath}.`,
    )
  }
  return { cliPath, version: expectedVersion }
}

function posixLauncher(nodePath: string, cliPath: string): string {
  const quote = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`
  return `#!/bin/sh
# Generated by glade-board. Rewritten on update; edit nothing here.
default_node=${quote(nodePath)}
node_bin="\${GLADE_BOARD_NODE:-$default_node}"
cli=${quote(cliPath)}
if [ ! -f "$cli" ]; then
  echo "glade-board: managed install is missing $cli" >&2
  echo "glade-board: reinstall with: npx -y --prefer-online ${MANAGED_BOARD_PACKAGE}@latest setup" >&2
  exit 1
fi
exec "$node_bin" "$cli" "$@"
`
}

function escapeBatchValue(value: string): string {
  // Batch expands %VAR% even inside double quotes; doubling `%` keeps it literal.
  return value.replaceAll('%', '%%')
}

function windowsLauncher(nodePath: string, cliPath: string): string {
  const safeNode = escapeBatchValue(nodePath)
  const safeCli = escapeBatchValue(cliPath)
  return [
    '@echo off',
    'setlocal',
    'rem Generated by glade-board. Rewritten on update; edit nothing here.',
    `if not defined GLADE_BOARD_NODE set "GLADE_BOARD_NODE=${safeNode}"`,
    `if not exist "${safeCli}" (`,
    `  echo glade-board: managed install is missing "${safeCli}" 1>&2`,
    `  echo glade-board: reinstall with: npx -y --prefer-online ${MANAGED_BOARD_PACKAGE}@latest setup 1>&2`,
    '  exit /b 1',
    ')',
    `"%GLADE_BOARD_NODE%" "${safeCli}" %*`,
    '',
  ].join('\r\n')
}

export function renderLauncher(opts: {
  readonly nodePath: string
  readonly cliPath: string
  readonly platform?: NodeJS.Platform | undefined
}): string {
  const platform = opts.platform ?? process.platform
  return platform === 'win32'
    ? windowsLauncher(opts.nodePath, opts.cliPath)
    : posixLauncher(opts.nodePath, opts.cliPath)
}

/**
 * Point the launcher and `current.json` at one installed version. Both writes
 * replace small files atomically, so switching versions never has to move a
 * directory that a running process holds open.
 */
export async function activateManagedBoard(opts: {
  readonly paths: ManagedInstallPaths
  readonly version: string
  readonly nodePath?: string | undefined
  readonly now?: Date | undefined
  readonly platform?: NodeJS.Platform | undefined
}): Promise<ManagedInstallState> {
  const { paths, version } = opts
  const platform = opts.platform ?? process.platform
  const nodePath = opts.nodePath ?? process.execPath
  const cliPath = cliPathForVersion(paths, version)
  const installed = await stat(cliPath).catch(() => null)
  if (!installed) {
    throw new Error(
      `Cannot activate ${version}: ${cliPath} is not installed. Run a managed install first.`,
    )
  }
  // Record the pointer before rewriting the launcher so an interrupted update
  // still leaves a state file that `glade-board status` can report honestly.
  const state: ManagedInstallState = {
    schemaVersion: MANAGED_STATE_SCHEMA_VERSION,
    version,
    cliPath,
    nodePath,
    installedAt: (opts.now ?? new Date()).toISOString(),
  }
  await writeFileAtomic(
    paths.stateFile,
    `${JSON.stringify(state, null, 2)}\n`,
    0o600,
  )
  await writeFileAtomic(
    paths.launcherPath,
    renderLauncher({ nodePath, cliPath, platform }),
    platform === 'win32' ? 0o644 : 0o755,
  )
  return state
}

export interface ManagedInstallResult {
  readonly version: string
  readonly cliPath: string
  readonly installDir: string
  /** True when the version was already present and nothing was downloaded. */
  readonly reused: boolean
}

export type NpmRunner = (args: readonly string[]) => Promise<void>

async function defaultNpmRunner(args: readonly string[]): Promise<void> {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  // Strip npm script-enabling env vars so a caller's environment cannot
  // silently re-enable lifecycle scripts or inject an untrusted userconfig.
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.npm_config_ignore_scripts
  env.npm_config_ignore_scripts = 'true'
  try {
    await execFileAsync(npm, [...args], {
      cwd: homedir(),
      env,
      shell: process.platform === 'win32',
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    })
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim()
    const detail = stderr || (err instanceof Error ? err.message : String(err))
    throw new Error(`npm ${args.join(' ')} failed:\n${detail}`, { cause: err })
  }
}

/**
 * Install one exact published version into the managed prefix.
 *
 * The caller must already have resolved the version to a strict
 * `major.minor.patch` string. Lifecycle scripts are disabled: installing a
 * package must never run arbitrary code as a side effect.
 */
export async function installManagedBoard(opts: {
  readonly paths: ManagedInstallPaths
  readonly version: string
  readonly npm?: NpmRunner | undefined
  readonly force?: boolean | undefined
}): Promise<ManagedInstallResult> {
  const { paths, version } = opts
  if (!isStrictSemver(version)) {
    throw new Error(
      `Refusing to install "${version}": expected a strict major.minor.patch version.`,
    )
  }
  const installDir = versionInstallDir(paths, version)
  const cliPath = cliPathForVersion(paths, version)

  if (!opts.force && (await pathExists(cliPath))) {
    await verifyInstalledPackage(installDir, version)
    return { version, cliPath, installDir, reused: true }
  }

  const runNpm = opts.npm ?? defaultNpmRunner
  await mkdir(paths.versionsDir, { recursive: true, mode: 0o700 })
  await mkdir(paths.stagingDir, { recursive: true, mode: 0o700 })
  const staging = join(paths.stagingDir, `${version}-${randomUUID()}`)
  await mkdir(staging, { recursive: true, mode: 0o700 })

  try {
    await runNpm([
      'install',
      '--prefix',
      staging,
      '--no-save',
      '--no-audit',
      '--no-fund',
      '--ignore-scripts',
      '--loglevel',
      'error',
      `${MANAGED_BOARD_PACKAGE}@${version}`,
    ])
    await verifyInstalledPackage(staging, version)
    // Promote the staged tree. The only thing that can already sit at this path
    // is the same version being reinstalled, which was just verified or is
    // being replaced deliberately.
    if (await pathExists(installDir)) {
      await rm(installDir, { recursive: true, force: true })
    }
    await rename(staging, installDir)
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined)
  }

  await verifyInstalledPackage(installDir, version)
  return { version, cliPath, installDir, reused: false }
}

/**
 * Delete old installed versions, always keeping the active one. Removal is best
 * effort: a leftover directory is harmless, while failing an update because one
 * is held open would not be.
 */
export async function pruneManagedVersions(
  paths: ManagedInstallPaths,
  opts: { readonly activeVersion: string; readonly keep?: number | undefined },
): Promise<readonly string[]> {
  const keep = Math.max(1, opts.keep ?? MANAGED_VERSIONS_TO_KEEP)
  let entries: string[]
  try {
    const dirents = await readdir(paths.versionsDir, { withFileTypes: true })
    entries = dirents.filter((d) => d.isDirectory()).map((d) => d.name)
  } catch {
    return []
  }
  const ordered = entries
    .filter(isStrictSemver)
    .sort((a, b) => compareVersions(b, a))
  const retained = new Set<string>([opts.activeVersion])
  for (const version of ordered) {
    if (retained.size >= keep) break
    retained.add(version)
  }
  const removed: string[] = []
  for (const version of ordered) {
    if (retained.has(version)) continue
    try {
      await rm(versionInstallDir(paths, version), {
        recursive: true,
        force: true,
      })
      removed.push(version)
    } catch {
      // Held open by a running process; a later update retries.
    }
  }
  return removed
}

/**
 * Resolve the current `latest` dist-tag, preferring `npm view` so the user's
 * registry, proxy, and auth configuration all apply. Falls back to the public
 * registry over HTTPS.
 */
export async function fetchLatestPublishedVersion(
  opts: {
    readonly packageName?: string | undefined
    readonly registryUrl?: string | undefined
    readonly timeoutMs?: number | undefined
    /** Skip shelling out to `npm view` (e.g. for fast status hints). */
    readonly httpOnly?: boolean | undefined
  } = {},
): Promise<string | undefined> {
  const packageName = opts.packageName ?? MANAGED_BOARD_PACKAGE
  if (!opts.httpOnly) {
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    try {
      const { stdout } = await execFileAsync(
        npm,
        ['view', packageName, 'dist-tags.latest', '--json'],
        {
          shell: process.platform === 'win32',
          windowsHide: true,
          timeout: opts.timeoutMs ?? 30_000,
        },
      )
      const parsed: unknown = JSON.parse(stdout.trim() || 'null')
      if (typeof parsed === 'string' && isStrictSemver(parsed))
        return parsed.trim()
    } catch {
      // Fall through to the registry request.
    }
  }

  const base = (opts.registryUrl ?? DEFAULT_REGISTRY).replace(/\/+$/, '')
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 10_000)
  try {
    const res = await fetch(
      `${base}/${encodeURIComponent(packageName)}/latest`,
      {
        signal: ctrl.signal,
        headers: { accept: 'application/json' },
      },
    )
    if (!res.ok) return undefined
    const data = (await res.json()) as { readonly version?: unknown }
    return typeof data.version === 'string' && isStrictSemver(data.version)
      ? data.version
      : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Turn a requested version (an explicit version or `latest`) into the concrete
 * version to install, refusing anything that is not a strict published semver.
 * Dist-tags, ranges, git URLs, and file paths are rejected on purpose: they
 * would let a caller point an install at arbitrary code.
 */
export async function resolveTargetVersion(opts: {
  readonly requested?: string | undefined
  readonly latest?: (() => Promise<string | undefined>) | undefined
}): Promise<string> {
  const requested = opts.requested?.trim()
  if (requested && requested !== 'latest') {
    if (!isStrictSemver(requested)) {
      throw new Error(
        `Invalid --version "${requested}": expected an exact published version such as 0.14.0. ` +
          'Dist-tags, ranges, git URLs, and file paths are not accepted.',
      )
    }
    return requested
  }
  const latest = await (opts.latest ?? (() => fetchLatestPublishedVersion()))()
  if (!latest) {
    throw new Error(
      `Could not resolve the latest ${MANAGED_BOARD_PACKAGE} version from the npm registry. ` +
        'Pass --version <x.y.z> to choose one explicitly.',
    )
  }
  return latest
}

export interface ManagedInstallStatus {
  readonly rootDir: string
  readonly launcherPath: string
  readonly active?: ManagedInstallState | undefined
  readonly versions: readonly string[]
  readonly launcherOnPath: boolean
}

/**
 * Describe the managed install without touching disk. `glade-board status` must
 * stay a read-only command.
 */
export async function managedInstallStatus(
  opts: {
    readonly rootDir?: string | undefined
    readonly pathEnv?: string | undefined
  } = {},
): Promise<ManagedInstallStatus> {
  const paths = resolveManagedInstallPaths(opts.rootDir)
  const active = await readManagedInstallState(paths)
  let versions: string[] = []
  try {
    const dirents = await readdir(paths.versionsDir, { withFileTypes: true })
    versions = dirents
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .filter(isStrictSemver)
      .sort((a, b) => compareVersions(b, a))
  } catch {
    versions = []
  }
  return {
    rootDir: paths.rootDir,
    launcherPath: paths.launcherPath,
    active: active ?? undefined,
    versions,
    launcherOnPath: isDirOnPath(paths.launcherDir, opts.pathEnv),
  }
}

export function isDirOnPath(
  dir: string,
  pathEnv?: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const raw = pathEnv ?? process.env.PATH ?? ''
  const delimiter = platform === 'win32' ? ';' : ':'
  const target = dir.replace(/[/\\]+$/, '')
  const normalize = (v: string) => (platform === 'win32' ? v.toLowerCase() : v)
  return raw
    .split(delimiter)
    .filter(Boolean)
    .some(
      (entry) => normalize(entry.replace(/[/\\]+$/, '')) === normalize(target),
    )
}

/**
 * Add the launcher directory to the persistent user `PATH` on Windows.
 *
 * Windows has no `~/.local/bin` convention, so a managed install is only
 * reachable from a new terminal once the user `PATH` names it. The change is
 * scoped to the user environment, never the machine, and is skipped when the
 * directory is already present.
 */
export async function ensureLauncherOnPath(opts: {
  readonly launcherDir: string
  readonly pathEnv?: string | undefined
}): Promise<{
  readonly changed: boolean
  readonly reason?: string | undefined
}> {
  if (process.platform !== 'win32') {
    return { changed: false, reason: 'not-windows' }
  }
  if (isDirOnPath(opts.launcherDir, opts.pathEnv)) {
    return { changed: false, reason: 'already-present' }
  }
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$dir = '${opts.launcherDir.replaceAll("'", "''")}'`,
    "$current = [Environment]::GetEnvironmentVariable('Path', 'User')",
    'if ([string]::IsNullOrEmpty($current)) { $next = $dir } else {',
    "  $parts = $current.Split(';') | Where-Object { $_ -ne '' }",
    "  if ($parts -contains $dir) { 'present'; exit 0 }",
    "  $next = ($parts + $dir) -join ';'",
    '}',
    "[Environment]::SetEnvironmentVariable('Path', $next, 'User')",
    "'changed'",
  ].join('\n')
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true },
    )
    return { changed: stdout.trim().endsWith('changed') }
  } catch (err) {
    return {
      changed: false,
      reason: err instanceof Error ? err.message : String(err),
    }
  }
}

/**
 * Where the currently running CLI came from. The distinction matters because an
 * `npx` launch lives in a cache directory that npm may evict at any time, so a
 * login service must never be pointed at it.
 */
export type RuntimeOrigin = 'npx' | 'managed' | 'checkout' | 'unknown'

export function classifyRuntimeOrigin(
  cliPath: string,
  paths: ManagedInstallPaths,
): RuntimeOrigin {
  const normalized = cliPath.replaceAll('\\', '/')
  const managedRoot = paths.versionsDir.replaceAll('\\', '/')
  // Managed first: its path also looks like a node_modules install.
  if (normalized.startsWith(`${managedRoot}/`)) return 'managed'
  if (/\/_npx\//.test(normalized)) return 'npx'
  // A checkout is either the package itself (`dist/cli.js`) or a dependency
  // symlink inside a consuming repo's node_modules.
  if (
    normalized.includes('/agent-plugins-board/dist/cli.js') ||
    normalized.includes('/node_modules/@gladeai/agent-plugins-board/')
  ) {
    return 'checkout'
  }
  return 'unknown'
}

/** Read the `version` field out of a package.json, or undefined when unreadable. */
export async function readPackageVersion(
  packageJsonPath: string,
): Promise<string | undefined> {
  try {
    const raw = await readFile(packageJsonPath, 'utf8')
    const parsed = JSON.parse(raw) as { readonly version?: unknown }
    return typeof parsed.version === 'string' ? parsed.version : undefined
  } catch {
    return undefined
  }
}

/**
 * Home-relative form of a path, so messages do not print the user's full home
 * directory. Returns the path unchanged when it is outside the home directory.
 */
export function displayPath(path: string): string {
  const home = homedir()
  if (path === home) return '~'
  if (path.startsWith(`${home}/`) || path.startsWith(`${home}\\`)) {
    return `~${path.slice(home.length)}`
  }
  return path
}

export interface EnsuredManagedInstall {
  /**
   * Launcher the login service should run, or `undefined` when no managed
   * install could be established. `undefined` is a real answer, not a failure
   * state to hide: the service then falls back to `npx`, which works but
   * depends on npm's cache surviving.
   */
  readonly launcherPath: string | undefined
  readonly version: string | undefined
  readonly installedNow: boolean
  /** Set when a managed install was wanted but could not be created. */
  readonly warning: string | undefined
}

/**
 * Make sure this machine has a managed install to point the login service at.
 *
 * `setup` runs from wherever the user invoked it — usually `npx`, whose cache
 * directory npm may evict at any time. Handing that path to a LaunchAgent or
 * Scheduled Task produces a service that breaks weeks later for no visible
 * reason, so setup first establishes a stable install and the service targets
 * the launcher instead.
 *
 * This is deliberately forgiving. A first-run machine with no network still
 * gets a working `setup`; it just keeps the `npx` fallback and is told why.
 * Re-running `setup` later upgrades in place because `upgradeManagedBoard`
 * reuses a version that is already on disk.
 */
export async function ensureManagedInstall(
  opts: {
    readonly rootDir?: string | undefined
    readonly launcherDir?: string | undefined
    /**
     * Version of the CLI running `setup`. When an existing managed install is
     * older than `minimumVersion` (for instance, the user ran
     * `npx @gladeai/agent-plugins-board@0.15.0 setup` over a `0.14.0` install),
     * `ensureManagedInstall` upgrades the managed install to at least that
     * version instead of leaving the machine pinned to the older copy.
     */
    readonly minimumVersion?: string | undefined
    readonly verbose?: boolean | undefined
    readonly log?: ((line: string) => void) | undefined
    readonly npm?: NpmRunner | undefined
    readonly latest?: (() => Promise<string | undefined>) | undefined
  } = {},
): Promise<EnsuredManagedInstall> {
  const log = opts.log ?? ((line: string) => console.log(line))
  const paths = resolveManagedInstallPaths(
    opts.rootDir,
    opts.launcherDir !== undefined ? { launcherDir: opts.launcherDir } : {},
  )

  const existing = await readManagedInstallState(paths)
  const existingValid =
    existing &&
    (await pathExists(existing.cliPath)) &&
    (await readPackageVersionAt(existing.cliPath)) === existing.version
  const needsUpgrade =
    Boolean(opts.minimumVersion) &&
    isStrictSemver(opts.minimumVersion!) &&
    (!existingValid ||
      compareVersions(opts.minimumVersion!, existing!.version) > 0)

  if (existingValid && !needsUpgrade) {
    // Re-activate so a clobbered launcher is repaired without downloading.
    await activateManagedBoard({ paths, version: existing.version }).catch(
      () => undefined,
    )
    if (opts.verbose) {
      log(
        `[glade-board] managed install already present: ${displayPath(paths.rootDir)} (${existing.version})`,
      )
    }
    return {
      launcherPath: paths.launcherPath,
      version: existing.version,
      installedNow: false,
      warning: undefined,
    }
  }

  try {
    // `upgradeManagedBoard` reads the recorded state itself and refuses a
    // downgrade, so a stale registry response can never move a machine back.
    const outcome = await upgradeManagedBoard({
      rootDir: opts.rootDir,
      launcherDir: opts.launcherDir,
      ...(opts.npm !== undefined ? { npm: opts.npm } : {}),
      ...(opts.latest !== undefined ? { latest: opts.latest } : {}),
    })
    log(
      `[glade-board] managed install: ${displayPath(paths.rootDir)} (${outcome.version})`,
    )
    return {
      launcherPath: paths.launcherPath,
      version: outcome.version,
      installedNow: true,
      warning: undefined,
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    // If an existing valid install is already on disk, keep using it rather
    // than falling back to npx when the machine happens to be offline.
    if (existingValid) {
      await activateManagedBoard({ paths, version: existing.version }).catch(
        () => undefined,
      )
      return {
        launcherPath: paths.launcherPath,
        version: existing.version,
        installedNow: false,
        warning: `could not upgrade managed install from ${existing.version}: ${detail}. Keeping existing managed install.`,
      }
    }
    return {
      launcherPath: undefined,
      version: undefined,
      installedNow: false,
      warning:
        `could not create a managed install at ${displayPath(paths.rootDir)}: ${detail}. ` +
        'The login service will run the CLI through npx for now; re-run setup to fix it.',
    }
  }
}

/**
 * Refresh the pinned `agent-delegation` binary using the newly installed
 * `glade-board` package's own `DEFAULT_AGENT_DELEGATION_VERSION`, rather than
 * whichever older CLI invoked `update`.
 */
export async function readPinnedDelegationVersion(
  cliPath: string,
): Promise<string | undefined> {
  try {
    const provisionPath = join(dirname(cliPath), 'provision.js')
    const raw = await readFile(provisionPath, 'utf8')
    const match =
      /DEFAULT_AGENT_DELEGATION_VERSION\s*=\s*['"](v?\d+\.\d+\.\d+)['"]/.exec(
        raw,
      )
    return match?.[1]
  } catch {
    return undefined
  }
}

/** Version of the package whose `dist/cli.js` sits at `cliPath`, if readable. */
async function readPackageVersionAt(
  cliPath: string,
): Promise<string | undefined> {
  return readPackageVersion(join(dirname(dirname(cliPath)), 'package.json'))
}

export interface ManagedUpgradeOutcome {
  readonly previousVersion?: string | undefined
  readonly version: string
  readonly cliPath: string
  readonly changed: boolean
  readonly reusedExisting: boolean
  readonly launcherOnPath: boolean
  readonly pathChangeReason?: string | undefined
  readonly pruned: readonly string[]
}

/**
 * Install, activate, and prune in one step. This is the whole local update,
 * kept here so `setup`, `update`, and the fleet path all reach the same state
 * through the same code.
 *
 * `allowDowngrade` exists because an unattended caller must never be able to
 * move a machine backwards just by asking; only a human running the command
 * locally should be able to do that.
 */
export async function upgradeManagedBoard(
  opts: {
    readonly rootDir?: string | undefined
    readonly launcherDir?: string | undefined
    readonly requestedVersion?: string | undefined
    readonly allowDowngrade?: boolean | undefined
    readonly force?: boolean | undefined
    readonly latest?: (() => Promise<string | undefined>) | undefined
    readonly npm?: NpmRunner | undefined
    readonly platform?: NodeJS.Platform | undefined
  } = {},
): Promise<ManagedUpgradeOutcome> {
  const platform = opts.platform ?? process.platform
  const paths = resolveManagedInstallPaths(opts.rootDir, {
    ...(opts.launcherDir !== undefined
      ? { launcherDir: opts.launcherDir }
      : {}),
    platform,
  })
  const before = await readManagedInstallState(paths)
  const target = await resolveTargetVersion({
    requested: opts.requestedVersion,
    ...(opts.latest !== undefined ? { latest: opts.latest } : {}),
  })

  if (
    before &&
    !opts.allowDowngrade &&
    !opts.force &&
    compareVersions(target, before.version) < 0
  ) {
    throw new Error(
      `Refusing to downgrade from ${before.version} to ${target}. ` +
        'Re-run with --allow-downgrade if that is really what you want.',
    )
  }

  const installed = await installManagedBoard({
    paths,
    version: target,
    ...(opts.force !== undefined ? { force: opts.force } : {}),
    ...(opts.npm !== undefined ? { npm: opts.npm } : {}),
  })
  await activateManagedBoard({ paths, version: target, platform })
  const pathResult =
    platform === 'win32'
      ? await ensureLauncherOnPath({ launcherDir: paths.launcherDir })
      : { changed: false, reason: 'not-windows' as string | undefined }
  const pruned = await pruneManagedVersions(paths, { activeVersion: target })

  return {
    ...(before?.version !== undefined
      ? { previousVersion: before.version }
      : {}),
    version: target,
    cliPath: installed.cliPath,
    changed: before?.version !== target,
    reusedExisting: installed.reused,
    launcherOnPath: isDirOnPath(paths.launcherDir, undefined, platform),
    ...(pathResult.reason !== undefined
      ? { pathChangeReason: pathResult.reason }
      : {}),
    pruned,
  }
}
