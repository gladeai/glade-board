import { execFileSync } from 'node:child_process'
import { accessSync, constants, readFileSync } from 'node:fs'
import { access, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseToml } from 'smol-toml'

export const SUPPORTED_PLATFORM_PACKAGES = {
  'darwin-arm64': '@gladeai/glade-board-darwin-arm64',
  'darwin-x64': '@gladeai/glade-board-darwin-x64',
  'linux-x64': '@gladeai/glade-board-linux-x64',
  'win32-x64': '@gladeai/glade-board-win32-x64',
  'win32-arm64': '@gladeai/glade-board-win32-arm64',
} as const

export type SupportedPlatformKey = keyof typeof SUPPORTED_PLATFORM_PACKAGES

export function workerBinaryFilename(
  platform: NodeJS.Platform = process.platform,
): 'glade-worker.exe' | 'glade-worker' {
  return platform === 'win32' ? 'glade-worker.exe' : 'glade-worker'
}

/**
 * Map a Node `(platform, arch)` pair to its lockstep optionalDependency
 * package name, or `null` when no prebuilt npm platform package exists.
 */
export function platformPackageName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  const key = `${platform}-${arch}`
  if (key in SUPPORTED_PLATFORM_PACKAGES) {
    return SUPPORTED_PLATFORM_PACKAGES[key as SupportedPlatformKey]
  }
  return null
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
    return parseCargoConfigTargetDir(readFileSync(configPath, 'utf8'), configPath)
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

function resolvePlatformPackageBinary(
  pkgName: string,
  filename: string,
  resolveFrom: string | URL,
): string | null {
  try {
    const require = createRequire(resolveFrom)
    const pkgJsonPath = require.resolve(`${pkgName}/package.json`)
    return join(dirname(pkgJsonPath), 'bin', filename)
  } catch {
    return null
  }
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
  /** Module URL/path used for `createRequire` package resolution. */
  readonly resolveFrom?: string | URL | undefined
  /** Repository root override for Cargo dev-build lookup. */
  readonly repoRoot?: string | undefined
  /**
   * Allow falling back to `glade-worker` / legacy `agent-delegation` on PATH
   * when no explicit override, platform package, or local Cargo build exists.
   * Defaults to `true`.
   */
  readonly allowPathFallback?: boolean | undefined
  /** Optional custom PATH lookup hook for deterministic testing. */
  readonly lookupOnPath?:
    | ((names: readonly string[]) => string | null)
    | undefined
}

/**
 * Synchronously locate an installed lockstep platform binary or local Cargo
 * build of `glade-worker`, returning `null` if none exists on disk.
 */
export function findWorkerBinarySync(
  options: ResolveGladeWorkerBinaryOptions | string = {},
): string | null {
  const opts: ResolveGladeWorkerBinaryOptions =
    typeof options === 'string' ? { explicitPath: options } : options
  const env = opts.env ?? process.env
  const platform = opts.platform ?? process.platform
  const arch = opts.arch ?? process.arch
  const filename = workerBinaryFilename(platform)
  const legacyFilename =
    platform === 'win32' ? 'agent-delegation.exe' : 'agent-delegation'

  const explicitOverride =
    opts.explicitPath?.trim() ||
    env.GLADE_WORKER_BIN?.trim() ||
    env.AGENT_DELEGATION_BIN?.trim()
  if (explicitOverride) {
    return isExecutableFileSync(explicitOverride, platform)
      ? explicitOverride
      : null
  }

  const pkgName = platformPackageName(platform, arch)
  if (pkgName) {
    const resolveFrom = opts.resolveFrom ?? import.meta.url
    const pkgBin = resolvePlatformPackageBinary(pkgName, filename, resolveFrom)
    if (pkgBin && isExecutableFileSync(pkgBin, platform)) {
      return pkgBin
    }
  }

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
      for (const binName of [filename, legacyFilename]) {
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
 * Resolve the local `glade-worker` native binary without ever downloading
 * binaries at runtime.
 *
 * Resolution order:
 * 1. Explicit override argument (`explicitPath`) or env `GLADE_WORKER_BIN`
 *    (with legacy fallback `AGENT_DELEGATION_BIN`).
 * 2. Installed lockstep npm platform package `@gladeai/glade-board-<os>-<arch>`
 *    (`bin/glade-worker` or `bin/glade-worker.exe`) resolved via `createRequire`.
 * 3. Local dev Cargo build fallback (`CARGO_TARGET_DIR`, `~/.cargo/config.toml`
 *    `build.target-dir`, or `<repoRoot>/target/{release,debug}/glade-worker`).
 * 4. Optional `PATH` lookup for `glade-worker` (or legacy `agent-delegation`).
 */
export async function resolveGladeWorkerBinary(
  options: ResolveGladeWorkerBinaryOptions = {},
): Promise<string> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const filename = workerBinaryFilename(platform)
  const legacyFilename =
    platform === 'win32' ? 'agent-delegation.exe' : 'agent-delegation'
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
        'Check --binary / GLADE_WORKER_BIN (or unset it to use the bundled platform package).',
    )
  }

  // 2. Installed lockstep npm platform package
  const pkgName = platformPackageName(platform, arch)
  if (pkgName) {
    const resolveFrom = options.resolveFrom ?? import.meta.url
    const pkgBin = resolvePlatformPackageBinary(pkgName, filename, resolveFrom)
    if (pkgBin) {
      checked.push(pkgBin)
      if (await isExecutableFile(pkgBin, platform)) {
        return pkgBin
      }
    }
  }

  // 3. Local dev Cargo build fallback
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
      for (const binName of [filename, legacyFilename]) {
        const candidate = join(targetDir, profile, binName)
        checked.push(candidate)
        if (await isExecutableFile(candidate, platform)) {
          return candidate
        }
      }
    }
  }

  // 4. Optional PATH fallback (dev / custom installs)
  if (options.allowPathFallback !== false) {
    const names = ['glade-worker', 'agent-delegation']
    const found = options.lookupOnPath
      ? options.lookupOnPath(names)
      : findOnPath(names, platform, env)
    if (found) {
      return found
    }
  }

  const pkgHint = pkgName
    ? `Expected optional dependency ${pkgName} (install without --omit=optional, or reinstall @gladeai/glade-board).`
    : `No prebuilt @gladeai/glade-board platform package is published for ${platform}/${arch}.`
  const checkedNote =
    checked.length > 0 ? `\n  Checked: ${checked.slice(0, 4).join(', ')}` : ''
  throw new Error(
    `Could not locate the glade-worker native binary for ${platform}/${arch}. ${pkgHint} ` +
      'For local development, run `cargo build --release -p glade-worker` or set GLADE_WORKER_BIN=/path/to/glade-worker.' +
      checkedNote,
  )
}
