import { execFileSync } from 'node:child_process'
import { accessSync, constants, readFileSync } from 'node:fs'
import { access, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseToml } from 'smol-toml'

export const SUPPORTED_RELEASE_PLATFORMS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
  'win32-x64',
  'win32-arm64',
] as const

export type SupportedPlatformKey = (typeof SUPPORTED_RELEASE_PLATFORMS)[number]

export function releasePlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): SupportedPlatformKey | null {
  const key = `${platform}-${arch}`
  if ((SUPPORTED_RELEASE_PLATFORMS as readonly string[]).includes(key)) {
    return key as SupportedPlatformKey
  }
  return null
}

export function boardBinaryFilename(
  platform: NodeJS.Platform = process.platform,
): 'glade-board.exe' | 'glade-board' {
  return platform === 'win32' ? 'glade-board.exe' : 'glade-board'
}

export function workerBinaryFilename(
  platform: NodeJS.Platform = process.platform,
): 'glade-worker.exe' | 'glade-worker' {
  return platform === 'win32' ? 'glade-worker.exe' : 'glade-worker'
}

function nativeBinaryFilenames(
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  return [boardBinaryFilename(platform), workerBinaryFilename(platform)]
}

function isExecutableFileSync(
  path: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    accessSync(path, platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function isExecutableFile(
  path: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  try {
    await access(path, platform === 'win32' ? constants.F_OK : constants.X_OK)
    return true
  } catch {
    return false
  }
}

function parseCargoConfigTargetDir(
  raw: string,
  configPath: string,
): string | null {
  const parsed = parseToml(raw) as {
    readonly build?: { readonly 'target-dir'?: unknown }
  }
  const targetDir = parsed.build?.['target-dir']
  if (typeof targetDir === 'string' && targetDir.trim().length > 0) {
    const trimmed = targetDir.trim()
    if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
      return join(homedir(), trimmed.slice(2))
    }
    return resolve(dirname(dirname(configPath)), trimmed)
  }
  return null
}

function readCargoConfigTargetDirSync(configPath: string): string | null {
  try {
    return parseCargoConfigTargetDir(
      readFileSync(configPath, 'utf8'),
      configPath,
    )
  } catch {
    return null
  }
}

async function readCargoConfigTargetDir(
  configPath: string,
): Promise<string | null> {
  try {
    return parseCargoConfigTargetDir(
      await readFile(configPath, 'utf8'),
      configPath,
    )
  } catch {
    return null
  }
}

function resolveManagedRootFromEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  explicitManagedRoot?: string | null | undefined,
): string | null {
  if (explicitManagedRoot === null) return null
  if (explicitManagedRoot && explicitManagedRoot.trim().length > 0) {
    return resolve(explicitManagedRoot)
  }
  const fromEnv =
    env.GLADE_BOARD_MANAGED_ROOT?.trim() || env.GLADE_BOARD_HOME?.trim()
  if (fromEnv) return resolve(fromEnv)
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim()
    if (localAppData) return join(localAppData, 'glade-board')
    const userProfile = env.USERPROFILE?.trim()
    if (userProfile) return join(userProfile, 'AppData', 'Local', 'glade-board')
    return null
  }
  const xdgData = env.XDG_DATA_HOME?.trim()
  if (xdgData) return join(xdgData, 'glade-board')
  const home = env.HOME?.trim()
  if (home) return join(home, '.local', 'share', 'glade-board')
  return null
}

function siblingBinaryCandidates(
  resolveFrom: string | URL,
  platform: NodeJS.Platform,
): string[] {
  let baseFile: string
  try {
    baseFile =
      resolveFrom instanceof URL || resolveFrom.startsWith('file://')
        ? fileURLToPath(resolveFrom)
        : resolve(resolveFrom)
  } catch {
    return []
  }
  const dir = dirname(baseFile)
  const names = nativeBinaryFilenames(platform)
  const out: string[] = []
  // Bundled archive layouts:
  // - <ver>/runtime/dist/worker-bin.js -> <ver>/bin/glade-board(.exe)
  // - <ver>/runtime/cli.mjs            -> <ver>/bin/glade-board(.exe)
  // - <ver>/bin/glade-board(.exe)
  for (const rel of [join('..', '..', 'bin'), join('..', 'bin'), 'bin', '.']) {
    for (const name of names) {
      out.push(resolve(dir, rel, name))
    }
  }
  return out
}

function managedInstallCandidatesFromRaw(
  rawState: string,
  managedRoot: string,
  platform: NodeJS.Platform,
): string[] {
  try {
    const parsed = JSON.parse(rawState) as {
      readonly version?: unknown
      readonly binaryPath?: unknown
    }
    const candidates: string[] = []
    if (
      typeof parsed.binaryPath === 'string' &&
      parsed.binaryPath.trim().length > 0
    ) {
      candidates.push(parsed.binaryPath.trim())
    }
    if (
      typeof parsed.version === 'string' &&
      parsed.version.trim().length > 0
    ) {
      for (const name of nativeBinaryFilenames(platform)) {
        candidates.push(
          join(managedRoot, 'versions', parsed.version.trim(), 'bin', name),
        )
      }
    }
    return candidates
  } catch {
    return []
  }
}

function readManagedInstallCandidatesSync(
  managedRoot: string,
  platform: NodeJS.Platform,
): string[] {
  try {
    const raw = readFileSync(join(managedRoot, 'current.json'), 'utf8')
    return managedInstallCandidatesFromRaw(raw, managedRoot, platform)
  } catch {
    return []
  }
}

async function readManagedInstallCandidates(
  managedRoot: string,
  platform: NodeJS.Platform,
): Promise<string[]> {
  try {
    const raw = await readFile(join(managedRoot, 'current.json'), 'utf8')
    return managedInstallCandidatesFromRaw(raw, managedRoot, platform)
  } catch {
    return []
  }
}

function findOnPath(
  names: readonly string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | null {
  const locator = platform === 'win32' ? 'where.exe' : 'which'
  for (const name of names) {
    try {
      const out = execFileSync(locator, [name], {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      })
      const first = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      if (first) return first
    } catch {
      // Try next binary name.
    }
  }
  return null
}

export interface ResolveGladeWorkerBinaryOptions {
  /** Explicit CLI `--binary` override path. */
  readonly explicitPath?: string | undefined
  /** Environment dictionary (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv | undefined
  /** Platform override for deterministic testing. */
  readonly platform?: NodeJS.Platform | undefined
  /** CPU arch override for deterministic testing. */
  readonly arch?: string | undefined
  /** Module URL/path used for sibling binary lookup. */
  readonly resolveFrom?: string | URL | undefined
  /** Managed install root override (`null` disables `current.json` lookup). */
  readonly managedRoot?: string | null | undefined
  /** Repository root override for Cargo dev-build lookup. */
  readonly repoRoot?: string | undefined
  /**
   * Allow falling back to `glade-board` / `glade-worker` / legacy
   * `agent-delegation` on PATH when no explicit override, sibling/managed
   * install, or local Cargo build exists. Defaults to `true`.
   */
  readonly allowPathFallback?: boolean | undefined
  /** Optional custom PATH lookup hook for deterministic testing. */
  readonly lookupOnPath?:
    | ((names: readonly string[]) => string | null)
    | undefined
}

/**
 * Synchronously locate the native `glade-board` / `glade-worker` binary,
 * returning `null` if none exists on disk.
 */
export function findWorkerBinarySync(
  options: ResolveGladeWorkerBinaryOptions | string = {},
): string | null {
  const opts: ResolveGladeWorkerBinaryOptions =
    typeof options === 'string' ? { explicitPath: options } : options
  const env = opts.env ?? process.env
  const platform = opts.platform ?? process.platform

  // 1. Explicit override or env var
  const explicitOverride =
    opts.explicitPath?.trim() ||
    env.GLADE_WORKER_BIN?.trim() ||
    env.AGENT_DELEGATION_BIN?.trim()
  if (explicitOverride) {
    return isExecutableFileSync(explicitOverride, platform)
      ? explicitOverride
      : null
  }

  // 2. Sibling binary in self-contained release archive
  const resolveFrom = opts.resolveFrom ?? import.meta.url
  for (const candidate of siblingBinaryCandidates(resolveFrom, platform)) {
    if (isExecutableFileSync(candidate, platform)) {
      return candidate
    }
  }

  // 3. Soft launcher hint from the Rust outer launcher (falls through if pruned)
  const launcherHint = env.GLADE_LAUNCHER_WORKER_BIN?.trim()
  if (launcherHint && isExecutableFileSync(launcherHint, platform)) {
    return launcherHint
  }

  // 4. Active managed install (`current.json`) and outer launcher pointer
  const managedRoot = resolveManagedRootFromEnv(env, platform, opts.managedRoot)
  if (managedRoot) {
    for (const candidate of readManagedInstallCandidatesSync(
      managedRoot,
      platform,
    )) {
      if (isExecutableFileSync(candidate, platform)) {
        return candidate
      }
    }
  }
  const outerLauncher = env.GLADE_BOARD_LAUNCHER?.trim()
  if (outerLauncher && isExecutableFileSync(outerLauncher, platform)) {
    return outerLauncher
  }

  // 5. Local dev Cargo build fallback
  const cargoTargetDirs: string[] = []
  const envCargoTarget = env.CARGO_TARGET_DIR?.trim()
  if (envCargoTarget) cargoTargetDirs.push(resolve(envCargoTarget))
  const repoRoot =
    opts.repoRoot ?? fileURLToPath(new URL('../../..', import.meta.url))
  const repoCargoTarget = readCargoConfigTargetDirSync(
    join(repoRoot, '.cargo', 'config.toml'),
  )
  if (repoCargoTarget) cargoTargetDirs.push(repoCargoTarget)
  const cargoHome = env.CARGO_HOME?.trim() || join(homedir(), '.cargo')
  const homeCargoTarget = readCargoConfigTargetDirSync(
    join(cargoHome, 'config.toml'),
  )
  if (homeCargoTarget) cargoTargetDirs.push(homeCargoTarget)
  cargoTargetDirs.push(join(repoRoot, 'target'))

  const seenDirs = new Set<string>()
  for (const targetDir of cargoTargetDirs) {
    if (seenDirs.has(targetDir)) continue
    seenDirs.add(targetDir)
    for (const profile of ['release', 'debug'] as const) {
      for (const binName of nativeBinaryFilenames(platform)) {
        const candidate = join(targetDir, profile, binName)
        if (isExecutableFileSync(candidate, platform)) {
          return candidate
        }
      }
    }
  }

  return null
}

/**
 * Resolve the local native `glade-board` / `glade-worker` binary without ever
 * downloading binaries at runtime.
 *
 * Resolution order:
 * 1. Explicit override argument (`explicitPath`) or env `GLADE_WORKER_BIN`
 *    (with legacy fallback `AGENT_DELEGATION_BIN`) — strictly fail-closed.
 * 2. Sibling native binary in a self-contained release archive
 *    (`../bin/glade-board(.exe)` / `../../bin/glade-board(.exe)`).
 * 3. Soft launcher hint `GLADE_LAUNCHER_WORKER_BIN` set by the Rust outer
 *    launcher (falls through cleanly if that version was pruned).
 * 4. Active managed install (`current.json`) and `GLADE_BOARD_LAUNCHER`.
 * 5. Local dev Cargo build fallback (`CARGO_TARGET_DIR`,
 *    `<repoRoot>/.cargo/config.toml`, `~/.cargo/config.toml`, or
 *    `<repoRoot>/target/{release,debug}/{glade-board,glade-worker}`).
 * 6. Optional `PATH` lookup for `glade-board`, `glade-worker`, or legacy
 *    `agent-delegation`.
 */
export async function resolveGladeWorkerBinary(
  options: ResolveGladeWorkerBinaryOptions = {},
): Promise<string> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const checked: string[] = []

  // 1. Explicit override or env var
  const explicitOverride =
    options.explicitPath?.trim() ||
    env.GLADE_WORKER_BIN?.trim() ||
    env.AGENT_DELEGATION_BIN?.trim()
  if (explicitOverride) {
    if (await isExecutableFile(explicitOverride, platform)) {
      return explicitOverride
    }
    throw new Error(
      `Configured glade-worker binary at "${explicitOverride}" does not exist or is not executable. ` +
        'Check --binary / GLADE_WORKER_BIN (or unset it to use the installed glade-board binary).',
    )
  }

  // 2. Sibling binary in self-contained archive
  const resolveFrom = options.resolveFrom ?? import.meta.url
  for (const candidate of siblingBinaryCandidates(resolveFrom, platform)) {
    checked.push(candidate)
    if (await isExecutableFile(candidate, platform)) {
      return candidate
    }
  }

  // 3. Soft launcher hint from the Rust outer launcher (falls through if pruned)
  const launcherHint = env.GLADE_LAUNCHER_WORKER_BIN?.trim()
  if (launcherHint) {
    checked.push(launcherHint)
    if (await isExecutableFile(launcherHint, platform)) {
      return launcherHint
    }
  }

  // 4. Active managed install (`current.json`) and outer launcher pointer
  const managedRoot = resolveManagedRootFromEnv(
    env,
    platform,
    options.managedRoot,
  )
  if (managedRoot) {
    const managedCandidates = await readManagedInstallCandidates(
      managedRoot,
      platform,
    )
    for (const candidate of managedCandidates) {
      checked.push(candidate)
      if (await isExecutableFile(candidate, platform)) {
        return candidate
      }
    }
  }
  const outerLauncher = env.GLADE_BOARD_LAUNCHER?.trim()
  if (outerLauncher) {
    checked.push(outerLauncher)
    if (await isExecutableFile(outerLauncher, platform)) {
      return outerLauncher
    }
  }

  // 5. Local dev Cargo build fallback
  const cargoTargetDirs: string[] = []
  const envCargoTarget = env.CARGO_TARGET_DIR?.trim()
  if (envCargoTarget) {
    cargoTargetDirs.push(resolve(envCargoTarget))
  }
  const repoRoot =
    options.repoRoot ?? fileURLToPath(new URL('../../..', import.meta.url))
  const repoCargoTarget = await readCargoConfigTargetDir(
    join(repoRoot, '.cargo', 'config.toml'),
  )
  if (repoCargoTarget) cargoTargetDirs.push(repoCargoTarget)
  const cargoHome = env.CARGO_HOME?.trim() || join(homedir(), '.cargo')
  const homeCargoTarget = await readCargoConfigTargetDir(
    join(cargoHome, 'config.toml'),
  )
  if (homeCargoTarget) cargoTargetDirs.push(homeCargoTarget)
  cargoTargetDirs.push(join(repoRoot, 'target'))

  const seenDirs = new Set<string>()
  for (const targetDir of cargoTargetDirs) {
    if (seenDirs.has(targetDir)) continue
    seenDirs.add(targetDir)
    for (const profile of ['release', 'debug'] as const) {
      for (const binName of nativeBinaryFilenames(platform)) {
        const candidate = join(targetDir, profile, binName)
        checked.push(candidate)
        if (await isExecutableFile(candidate, platform)) {
          return candidate
        }
      }
    }
  }

  // 4. Optional PATH fallback
  if (options.allowPathFallback !== false) {
    const names = ['glade-board', 'glade-worker', 'agent-delegation']
    const found = options.lookupOnPath
      ? options.lookupOnPath(names)
      : findOnPath(names, platform, env)
    if (found) {
      return found
    }
  }

  const platformKey = releasePlatformKey(platform, arch)
  const installHint = platformKey
    ? `Install a self-contained glade-board release for ${platformKey} via install.sh / install.ps1.`
    : `No prebuilt glade-board release archive is published for ${platform}/${arch}.`
  const checkedNote =
    checked.length > 0 ? `\n  Checked: ${checked.slice(0, 4).join(', ')}` : ''
  throw new Error(
    `Could not locate the native glade-board / glade-worker binary for ${platform}/${arch}. ${installHint} ` +
      'For local development, run `cargo build --release -p glade-worker` or set GLADE_WORKER_BIN=/path/to/glade-board.' +
      checkedNote,
  )
}
