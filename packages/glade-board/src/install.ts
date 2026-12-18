import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, posix, resolve, win32 } from 'node:path'
import { promisify } from 'node:util'
import { resolveLocalBoardPaths } from './local.ts'

const execFileAsync = promisify(execFile)

export const MANAGED_BOARD_PACKAGE = '@gladeai/glade-board'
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

export interface NpmInvocation {
  readonly file: string
  readonly prefixArgs: readonly string[]
  readonly shell: boolean
  readonly env: NodeJS.ProcessEnv
}

/**
 * Return a shallow copy of `env` with `dir` prepended to `PATH` (if not
 * already present). On Windows, preserves the existing case-insensitive `Path`
 * key and collapses duplicate casing variants so `CreateProcess` sees one entry.
 */
export function prependDirToEnvPath(
  env: NodeJS.ProcessEnv,
  dir: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env }
  const trimmed = dir.trim()
  if (!trimmed || trimmed === '.') return copy

  const isWin = platform === 'win32'
  const sep = isWin ? ';' : ':'
  const pathKeys = isWin
    ? Object.keys(copy).filter((k) => k.toLowerCase() === 'path')
    : Object.keys(copy).filter((k) => k === 'PATH')
  const primaryKey = pathKeys[0] ?? (isWin ? 'Path' : 'PATH')
  const existingParts: string[] = []
  for (const key of pathKeys) {
    const val = copy[key]
    if (typeof val === 'string' && val.length > 0) {
      existingParts.push(...val.split(sep).filter((p) => p.length > 0))
    }
    if (key !== primaryKey) {
      delete copy[key]
    }
  }

  const normalize = (entry: string): string => {
    const stripped = entry.replace(/^"+|"+$/g, '')
    if (isWin) {
      return stripped.replace(/[\\/]+$/, '').toLowerCase()
    }
    return stripped.length > 1 ? stripped.replace(/\/+$/, '') : stripped
  }

  const targetNorm = normalize(trimmed)
  const alreadyPresent = existingParts.some(
    (entry) => normalize(entry) === targetNorm,
  )
  if (alreadyPresent) {
    if (pathKeys.length > 1) {
      copy[primaryKey] = existingParts.join(sep)
    }
    return copy
  }

  copy[primaryKey] =
    existingParts.length > 0
      ? `${trimmed}${sep}${existingParts.join(sep)}`
      : trimmed
  return copy
}

/**
 * Resolve how to invoke `npm` reliably even inside a login service (Windows
 * Scheduled Task or macOS LaunchAgent) whose `PATH` does not include the
 * directory holding `process.execPath`.
 *
 * Resolution order:
 * 1. Bundled `npm-cli.js` beside `nodePath` (or its symlink target), invoked
 *    directly via `nodePath` with `shell: false` — avoids both `PATH` lookup
 *    and `cmd.exe` quoting pitfalls when Node lives under a spaced directory
 *    such as `C:\Program Files\nodejs`.
 * 2. Sibling `npm` / `npm.cmd` beside `nodePath` (handles shims like Volta or
 *    Scoop that do not colocate `node_modules/npm`).
 * 3. Bare `npm` / `npm.cmd` fallback, still with `dirname(nodePath)` on `PATH`.
 */
export async function resolveNpmInvocation(
  opts: {
    readonly nodePath?: string | undefined
    readonly platform?: NodeJS.Platform | undefined
    readonly env?: NodeJS.ProcessEnv | undefined
    readonly exists?: ((path: string) => Promise<boolean>) | undefined
    readonly resolveRealPath?: ((path: string) => Promise<string>) | undefined
  } = {},
): Promise<NpmInvocation> {
  const platform = opts.platform ?? process.platform
  const isWin = platform === 'win32'
  const pathMod = isWin ? win32 : posix
  const nodePath = opts.nodePath ?? process.execPath
  const baseEnv = opts.env ?? process.env
  const exists = opts.exists ?? pathExists
  const resolveRealPath = opts.resolveRealPath ?? ((p: string) => realpath(p))

  const nodeDir = pathMod.dirname(nodePath)
  const searchDirs: string[] = [nodeDir]
  try {
    const resolved = await resolveRealPath(nodePath)
    const realDir = pathMod.dirname(resolved)
    if (
      realDir &&
      (isWin
        ? realDir.toLowerCase() !== nodeDir.toLowerCase()
        : realDir !== nodeDir)
    ) {
      searchDirs.push(realDir)
    }
  } catch {
    // Non-existent or virtual nodePath (e.g. in tests); stick with nodeDir.
  }

  const envWithNodeDir = prependDirToEnvPath(baseEnv, nodeDir, platform)

  // 1. Direct `node <npm-cli.js>` invocation (no shell, no PATH dependency).
  for (const dir of searchDirs) {
    const cliCandidates = isWin
      ? [pathMod.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')]
      : [
          pathMod.join(
            dir,
            '..',
            'lib',
            'node_modules',
            'npm',
            'bin',
            'npm-cli.js',
          ),
          pathMod.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        ]
    for (const candidate of cliCandidates) {
      if (await exists(candidate)) {
        return {
          file: nodePath,
          prefixArgs: [candidate],
          shell: false,
          env: envWithNodeDir,
        }
      }
    }
  }

  // 2. Sibling `npm.cmd` / `npm` shim beside node (Volta, Scoop, etc.).
  for (const dir of searchDirs) {
    const sibling = pathMod.join(dir, isWin ? 'npm.cmd' : 'npm')
    if (await exists(sibling)) {
      if (isWin) {
        // Putting `dir` first on PATH and calling bare `npm.cmd` avoids
        // `cmd.exe` quoting failures when `dir` contains spaces.
        const envWithShimDir = prependDirToEnvPath(
          envWithNodeDir,
          dir,
          platform,
        )
        return {
          file: 'npm.cmd',
          prefixArgs: [],
          shell: true,
          env: envWithShimDir,
        }
      }
      return {
        file: sibling,
        prefixArgs: [],
        shell: false,
        env: envWithNodeDir,
      }
    }
  }

  // 3. Fallback to PATH lookup with `nodeDir` prepended.
  return {
    file: isWin ? 'npm.cmd' : 'npm',
    prefixArgs: [],
    shell: isWin,
    env: envWithNodeDir,
  }
}

async function execNpm(
  args: readonly string[],
  opts: {
    readonly cwd?: string | undefined
    readonly env?: NodeJS.ProcessEnv | undefined
    readonly timeout?: number | undefined
    readonly maxBuffer?: number | undefined
  } = {},
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const inv = await resolveNpmInvocation({ env: opts.env })
  return await execFileAsync(inv.file, [...inv.prefixArgs, ...args], {
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
    env: inv.env,
    shell: inv.shell,
    windowsHide: true,
    ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
    ...(opts.maxBuffer !== undefined ? { maxBuffer: opts.maxBuffer } : {}),
  })
}

async function defaultNpmRunner(args: readonly string[]): Promise<void> {
  // Strip npm script-enabling env vars so a caller's environment cannot
  // silently re-enable lifecycle scripts or inject an untrusted userconfig.
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.npm_config_ignore_scripts
  env.npm_config_ignore_scripts = 'true'
  try {
    await execNpm(args, {
      cwd: homedir(),
      env,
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

export interface NpmReleasePolicy {
  /** Number of days configured via npm `min-release-age`, if active. */
  readonly minReleaseAgeDays?: number | undefined
  /** Absolute cutoff timestamp (ms) from npm `before` or `min-release-age`. */
  readonly beforeMs?: number | undefined
  /** Package names / simple prefixes from `min-release-age-exclude`. */
  readonly exclude: readonly string[]
  /** Human-readable policy label (e.g. `npm min-release-age=2d`). */
  readonly label?: string | undefined
}

export interface PublishedVersionAvailability {
  /** Published `latest` dist-tag (regardless of release-age policy). */
  readonly latest?: string | undefined
  /** ISO publish timestamp of `latest`, when known. */
  readonly latestPublishedAt?: string | undefined
  /** Newest strict semver version eligible under the user's npm policy. */
  readonly eligible?: string | undefined
  /** When `latest` is held back by `min-release-age` / `before`. */
  readonly held?:
    | {
        readonly version: string
        readonly publishedAt?: string | undefined
        readonly eligibleAfter?: string | undefined
        readonly policyLabel: string
      }
    | undefined
}

const MS_PER_DAY = 86_400_000

/**
 * Check whether `packageName` matches an entry in npm's
 * `min-release-age-exclude` list (exact match or simple `*` glob).
 */
export function isExcludedFromReleaseAge(
  packageName: string,
  exclude: readonly string[],
): boolean {
  for (const raw of exclude) {
    const pattern = raw.trim()
    if (!pattern) continue
    if (pattern === packageName) return true
    if (pattern.endsWith('/') && packageName.startsWith(pattern)) return true
    if (pattern.includes('*')) {
      const escaped = pattern
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replaceAll('*', '.*')
      if (new RegExp(`^${escaped}$`).test(packageName)) return true
    }
  }
  return false
}

/**
 * Parse `npm config get min-release-age min-release-age-exclude before` output
 * (or equivalent key=value lines) into a concrete cutoff policy.
 */
export function parseNpmReleasePolicy(
  rawConfig: string,
  nowMs: number = Date.now(),
): NpmReleasePolicy {
  const values = new Map<string, string>()
  for (const line of rawConfig.split(/\r?\n/)) {
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const key = line.slice(0, eq).trim()
    const val = line.slice(eq + 1).trim()
    if (key) values.set(key, val)
  }

  const rawExclude = values.get('min-release-age-exclude') ?? ''
  const exclude = rawExclude
    ? rawExclude
        .split(/[\s,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    : []

  const rawBefore = values.get('before')
  if (rawBefore && rawBefore !== 'null' && rawBefore !== 'undefined') {
    const parsed = Date.parse(rawBefore)
    if (Number.isFinite(parsed)) {
      return {
        beforeMs: parsed,
        exclude,
        label: `npm before=${new Date(parsed).toISOString().slice(0, 10)}`,
      }
    }
  }

  const rawAge = values.get('min-release-age')
  if (rawAge && rawAge !== 'null' && rawAge !== 'undefined') {
    const days = Number(rawAge)
    if (Number.isFinite(days) && days > 0) {
      return {
        minReleaseAgeDays: days,
        beforeMs: nowMs - days * MS_PER_DAY,
        exclude,
        label: `npm min-release-age=${String(days)}d`,
      }
    }
  }

  return { exclude }
}

/**
 * Read the user's effective npm release-age policy (`min-release-age`,
 * `min-release-age-exclude`, `before`) from `npm config`, respecting CLI env
 * overrides (`npm_config_min_release_age`, `npm_config_before`) and `~/.npmrc`.
 */
export async function readNpmReleasePolicy(
  opts: {
    readonly timeoutMs?: number | undefined
    readonly nowMs?: number | undefined
  } = {},
): Promise<NpmReleasePolicy> {
  const nowMs = opts.nowMs ?? Date.now()
  // Honor explicit env overrides synchronously when they clearly disable or
  // set the window (matching npm's own precedence: env > user ~/.npmrc).
  const envBefore =
    process.env.npm_config_before ?? process.env.NPM_CONFIG_BEFORE
  if (envBefore !== undefined && envBefore.trim() !== '') {
    const parsed = Date.parse(envBefore.trim())
    if (Number.isFinite(parsed)) {
      return {
        beforeMs: parsed,
        exclude: [],
        label: `npm before=${new Date(parsed).toISOString().slice(0, 10)}`,
      }
    }
  }
  const envAge =
    process.env.npm_config_min_release_age ??
    process.env.NPM_CONFIG_MIN_RELEASE_AGE
  if (envAge !== undefined && envAge.trim() !== '') {
    const days = Number(envAge.trim())
    if (Number.isFinite(days) && days <= 0) {
      return { exclude: [] }
    }
    if (Number.isFinite(days) && days > 0) {
      return {
        minReleaseAgeDays: days,
        beforeMs: nowMs - days * MS_PER_DAY,
        exclude: [],
        label: `npm min-release-age=${String(days)}d`,
      }
    }
  }

  try {
    const { stdout } = await execNpm(
      ['config', 'get', 'min-release-age', 'min-release-age-exclude', 'before'],
      {
        cwd: homedir(),
        timeout: opts.timeoutMs ?? 5_000,
      },
    )
    return parseNpmReleasePolicy(stdout, nowMs)
  } catch {
    return { exclude: [] }
  }
}

/**
 * Evaluate which published version is currently eligible under `policy`, and
 * whether `latest` is held back by a release-age / `before` cooldown window.
 */
export function evaluatePublishedAvailability(opts: {
  readonly latest?: string | undefined
  readonly publishTimes: Readonly<Record<string, string>>
  readonly policy: NpmReleasePolicy
  readonly packageName?: string | undefined
  readonly nowMs?: number | undefined
}): PublishedVersionAvailability {
  const packageName = opts.packageName ?? MANAGED_BOARD_PACKAGE
  const { latest, publishTimes, policy } = opts
  const latestPublishedAt = latest ? publishTimes[latest] : undefined

  const policyActive =
    policy.beforeMs !== undefined &&
    !isExcludedFromReleaseAge(packageName, policy.exclude)

  if (!policyActive) {
    return {
      ...(latest ? { latest, eligible: latest } : {}),
      ...(latestPublishedAt ? { latestPublishedAt } : {}),
    }
  }

  const cutoffMs = policy.beforeMs!
  const policyLabel = policy.label ?? 'npm release-age policy'

  const eligibleVersions = Object.entries(publishTimes)
    .filter(([v, iso]) => {
      if (!isStrictSemver(v)) return false
      const ts = Date.parse(iso)
      return Number.isFinite(ts) && ts <= cutoffMs
    })
    .map(([v]) => v)
    .sort((a, b) => compareVersions(b, a))

  const eligible = eligibleVersions[0]

  const latestTs = latestPublishedAt
    ? Date.parse(latestPublishedAt)
    : Number.NaN
  const latestHeld =
    Boolean(latest) && Number.isFinite(latestTs) && latestTs > cutoffMs

  if (latestHeld && latest) {
    const eligibleAfter =
      policy.minReleaseAgeDays !== undefined
        ? new Date(
            latestTs + policy.minReleaseAgeDays * MS_PER_DAY,
          ).toISOString()
        : undefined
    return {
      latest,
      ...(latestPublishedAt ? { latestPublishedAt } : {}),
      ...(eligible ? { eligible } : {}),
      held: {
        version: latest,
        ...(latestPublishedAt ? { publishedAt: latestPublishedAt } : {}),
        ...(eligibleAfter ? { eligibleAfter } : {}),
        policyLabel,
      },
    }
  }

  return {
    ...(latest ? { latest } : {}),
    ...(latestPublishedAt ? { latestPublishedAt } : {}),
    ...((eligible ?? latest) ? { eligible: eligible ?? latest } : {}),
  }
}

/**
 * Format an ISO timestamp as a short UTC date/time (`YYYY-MM-DD HH:MM UTC`)
 * for release-age cooldown notices.
 */
export function formatEligibleAfter(iso: string): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  const d = new Date(ms)
  const date = d.toISOString().slice(0, 10)
  const hhmm = d.toISOString().slice(11, 16)
  return `${date} ${hhmm} UTC`
}

/**
 * Inspect an npm install error to see whether it was caused by npm's
 * `min-release-age` / `before` policy (`ETARGET ... with a date before ...`).
 */
export function parseNpmReleaseAgeError(
  errorText: string,
): { readonly beforeDate: string } | null {
  const match =
    /No matching version found for [^\n]+ with a date before ([^\n.]+?)(?:\.|\n|$)/i.exec(
      errorText,
    )
  if (!match) return null
  return { beforeDate: match[1]!.trim() }
}

/**
 * Fetch published `latest` and per-version publish timestamps, then apply the
 * user's effective npm release-age policy (`min-release-age` / `before`).
 */
export async function fetchPublishedAvailability(
  opts: {
    readonly packageName?: string | undefined
    readonly registryUrl?: string | undefined
    readonly timeoutMs?: number | undefined
    readonly policy?: NpmReleasePolicy | undefined
    readonly nowMs?: number | undefined
  } = {},
): Promise<PublishedVersionAvailability> {
  const packageName = opts.packageName ?? MANAGED_BOARD_PACKAGE
  const policy =
    opts.policy ??
    (await readNpmReleasePolicy({
      timeoutMs: Math.min(opts.timeoutMs ?? 5_000, 5_000),
      nowMs: opts.nowMs,
    }))

  const base = (opts.registryUrl ?? DEFAULT_REGISTRY).replace(/\/+$/, '')
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 8_000)
  let latest: string | undefined
  let publishTimes: Record<string, string> = {}

  try {
    // Full packument gives `dist-tags.latest` and `time` in a single request.
    const res = await fetch(`${base}/${encodeURIComponent(packageName)}`, {
      signal: ctrl.signal,
      headers: { accept: 'application/json' },
    })
    if (res.ok) {
      const data = (await res.json()) as {
        readonly 'dist-tags'?: { readonly latest?: unknown }
        readonly time?: Record<string, unknown>
      }
      if (
        typeof data['dist-tags']?.latest === 'string' &&
        isStrictSemver(data['dist-tags'].latest)
      ) {
        latest = data['dist-tags'].latest
      }
      if (data.time && typeof data.time === 'object') {
        const cleaned: Record<string, string> = {}
        for (const [k, v] of Object.entries(data.time)) {
          if (typeof v === 'string') cleaned[k] = v
        }
        publishTimes = cleaned
      }
    }
  } catch {
    // Fall through to `npm view` below if public registry HTTPS failed.
  } finally {
    clearTimeout(timer)
  }

  if (!latest) {
    latest = await fetchLatestPublishedVersion({
      packageName,
      registryUrl: opts.registryUrl,
      timeoutMs: opts.timeoutMs,
    })
  }

  // If the public HTTPS request was unreachable (e.g. air-gapped or private
  // corporate mirror only), try `npm view <pkg> time --json` so the user's
  // configured npm registry/auth applies.
  if (Object.keys(publishTimes).length === 0 && policy.beforeMs !== undefined) {
    try {
      const { stdout } = await execNpm(
        ['view', packageName, 'time', '--json'],
        {
          cwd: homedir(),
          timeout: opts.timeoutMs ?? 8_000,
        },
      )
      const parsed: unknown = JSON.parse(stdout.trim() || 'null')
      const obj = Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed
      if (obj && typeof obj === 'object') {
        const cleaned: Record<string, string> = {}
        for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
          if (typeof v === 'string') cleaned[k] = v
        }
        publishTimes = cleaned
      }
    } catch {
      // Proceed with whatever metadata we have.
    }
  }

  return evaluatePublishedAvailability({
    latest,
    publishTimes,
    policy,
    packageName,
    nowMs: opts.nowMs,
  })
}

/**
 * Format the `glade-board status` update line, respecting npm's
 * `min-release-age` / `before` policy so users are told *why* a brand-new
 * version isn't installable yet instead of being nudged into a failing update.
 */
export function formatStatusUpdateHint(opts: {
  readonly currentVersion?: string | undefined
  readonly availability: PublishedVersionAvailability
}): string | undefined {
  const { currentVersion, availability } = opts
  if (!currentVersion || !isStrictSemver(currentVersion)) return undefined

  if (
    availability.eligible &&
    compareVersions(availability.eligible, currentVersion) > 0
  ) {
    const heldNote =
      availability.held &&
      compareVersions(availability.held.version, availability.eligible) > 0
        ? ` (${availability.held.version} held by ${availability.held.policyLabel})`
        : ''
    return `Update available: ${currentVersion} → ${availability.eligible}  (run: glade-board update)${heldNote}`
  }

  if (
    availability.held &&
    compareVersions(availability.held.version, currentVersion) > 0
  ) {
    const until = availability.held.eligibleAfter
      ? ` · eligible after ${formatEligibleAfter(availability.held.eligibleAfter)}`
      : ''
    return `${availability.held.version} published${until} (held by ${availability.held.policyLabel})`
  }

  return undefined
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
    try {
      const { stdout } = await execNpm(
        ['view', packageName, 'dist-tags.latest', '--json'],
        {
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
    normalized.includes('/glade-board/dist/cli.js') ||
    normalized.includes('/node_modules/@gladeai/glade-board/')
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
     * `npx @gladeai/glade-board@0.2.0 setup` over a `0.1.0` install),
     * `ensureManagedInstall` upgrades the managed install to at least that
     * version instead of leaving the machine pinned to the older copy.
     */
    readonly minimumVersion?: string | undefined
    readonly verbose?: boolean | undefined
    readonly log?: ((line: string) => void) | undefined
    readonly npm?: NpmRunner | undefined
    readonly latest?: (() => Promise<string | undefined>) | undefined
    readonly availability?:
      | (() => Promise<PublishedVersionAvailability>)
      | undefined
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
      ...(opts.availability !== undefined
        ? { availability: opts.availability }
        : {}),
    })
    log(
      `[glade-board] managed install: ${displayPath(paths.rootDir)} (${outcome.version})`,
    )
    if (
      outcome.heldVersion &&
      compareVersions(outcome.heldVersion.version, outcome.version) > 0
    ) {
      const until = outcome.heldVersion.eligibleAfter
        ? ` until ${formatEligibleAfter(outcome.heldVersion.eligibleAfter)}`
        : ''
      log(
        `[glade-board] note: ${outcome.heldVersion.version} is held by ${outcome.heldVersion.policyLabel}${until}; installed newest eligible version (${outcome.version}).`,
      )
    }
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
  /** Set when a newer `latest` exists but is held back by npm's release-age policy. */
  readonly heldVersion?:
    | {
        readonly version: string
        readonly eligibleAfter?: string | undefined
        readonly policyLabel: string
      }
    | undefined
}

/**
 * Thrown when an explicit `--version` (or the only available release) is
 * blocked by npm's local `min-release-age` / `before` policy. Callers can catch
 * this cleanly to explain the cooldown instead of dumping a raw `ETARGET` trace.
 */
export class ReleaseAgeBlockedError extends Error {
  readonly version: string
  readonly policyLabel: string
  readonly eligibleAfter?: string | undefined

  constructor(opts: {
    readonly version: string
    readonly policyLabel: string
    readonly eligibleAfter?: string | undefined
  }) {
    const until = opts.eligibleAfter
      ? ` until ${formatEligibleAfter(opts.eligibleAfter)}`
      : ''
    super(
      `${MANAGED_BOARD_PACKAGE}@${opts.version} is held by ${opts.policyLabel}${until}.`,
    )
    this.name = 'ReleaseAgeBlockedError'
    this.version = opts.version
    this.policyLabel = opts.policyLabel
    this.eligibleAfter = opts.eligibleAfter
  }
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
    readonly availability?:
      | (() => Promise<PublishedVersionAvailability>)
      | undefined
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

  const requestedTrimmed = opts.requestedVersion?.trim()
  const isImplicitLatest = !requestedTrimmed || requestedTrimmed === 'latest'
  let heldVersion: ManagedUpgradeOutcome['heldVersion']
  let target: string

  if (isImplicitLatest && opts.latest === undefined) {
    const avail = await (
      opts.availability ?? (() => fetchPublishedAvailability())
    )()
    if (avail.held) {
      heldVersion = {
        version: avail.held.version,
        ...(avail.held.eligibleAfter
          ? { eligibleAfter: avail.held.eligibleAfter }
          : {}),
        policyLabel: avail.held.policyLabel,
      }
    }
    if (avail.eligible) {
      // On a machine with `min-release-age`, if the active install is already
      // newer than the newest policy-eligible version, return cleanly without
      // downloading or raising a downgrade error.
      if (
        before &&
        !opts.allowDowngrade &&
        !opts.force &&
        compareVersions(avail.eligible, before.version) < 0
      ) {
        return {
          previousVersion: before.version,
          version: before.version,
          cliPath: before.cliPath,
          changed: false,
          reusedExisting: true,
          launcherOnPath: isDirOnPath(paths.launcherDir, undefined, platform),
          pruned: [],
          ...(heldVersion ? { heldVersion } : {}),
        }
      }
      target = avail.eligible
    } else if (avail.held) {
      throw new ReleaseAgeBlockedError({
        version: avail.held.version,
        policyLabel: avail.held.policyLabel,
        eligibleAfter: avail.held.eligibleAfter,
      })
    } else {
      target = await resolveTargetVersion({ requested: opts.requestedVersion })
    }
  } else {
    target = await resolveTargetVersion({
      requested: opts.requestedVersion,
      ...(opts.latest !== undefined ? { latest: opts.latest } : {}),
    })
  }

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

  let installed: ManagedInstallResult
  try {
    installed = await installManagedBoard({
      paths,
      version: target,
      ...(opts.force !== undefined ? { force: opts.force } : {}),
      ...(opts.npm !== undefined ? { npm: opts.npm } : {}),
    })
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err)
    const ageErr = parseNpmReleaseAgeError(text)
    if (ageErr) {
      // If an explicit version hit npm's release-age cutoff, enrich with the
      // policy label when available.
      throw new ReleaseAgeBlockedError({
        version: target,
        policyLabel: `npm release-age policy (cutoff ${ageErr.beforeDate})`,
      })
    }
    throw err
  }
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
    ...(heldVersion ? { heldVersion } : {}),
  }
}
