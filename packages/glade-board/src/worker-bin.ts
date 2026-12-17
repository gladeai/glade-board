import { accessSync, constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { managedAgentDelegationPath } from './provision.ts'

const WORKER_BIN_NAME =
  process.platform === 'win32' ? 'glade-worker.exe' : 'glade-worker'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))

function isExecutableFileSync(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/**
 * Candidate paths for the native `glade-worker` binary during development,
 * tests, and packaged installs.
 *
 * Integration seam for platform-specific optionalDependencies packages
 * (`@gladeai/glade-board-<os>-<arch>`): insert resolved package binary paths
 * ahead of the Cargo development fallbacks below.
 */
function buildWorkerBinaryCandidates(
  explicitPath?: string,
  rootDir?: string,
): string[] {
  const repoRoot = resolve(MODULE_DIR, '..', '..', '..')
  const cargoTargetDir =
    process.env.CARGO_TARGET_DIR ||
    (process.platform === 'darwin'
      ? join(homedir(), 'Library', 'Caches', 'cargo-target')
      : undefined)

  const candidates = [
    explicitPath,
    process.env.GLADE_WORKER_BIN,
    process.env.AGENT_DELEGATION_BIN,
    cargoTargetDir ? join(cargoTargetDir, 'debug', WORKER_BIN_NAME) : undefined,
    cargoTargetDir
      ? join(cargoTargetDir, 'release', WORKER_BIN_NAME)
      : undefined,
    join(repoRoot, 'target', 'debug', WORKER_BIN_NAME),
    join(repoRoot, 'target', 'release', WORKER_BIN_NAME),
    join(
      repoRoot,
      'crates',
      'glade-worker',
      'target',
      'debug',
      WORKER_BIN_NAME,
    ),
    join(
      repoRoot,
      'crates',
      'glade-worker',
      'target',
      'release',
      WORKER_BIN_NAME,
    ),
    managedAgentDelegationPath(rootDir),
  ]

  return candidates.filter(
    (v): v is string => typeof v === 'string' && v.length > 0,
  )
}

/**
 * Synchronously locate an installed or freshly built `glade-worker` binary,
 * returning `null` if none exists on disk (e.g. before a Cargo build).
 */
export function findWorkerBinarySync(
  explicitPath?: string,
  rootDir?: string,
): string | null {
  for (const candidate of buildWorkerBinaryCandidates(explicitPath, rootDir)) {
    if (isExecutableFileSync(candidate)) {
      return candidate
    }
  }
  return null
}

/**
 * Asynchronously resolve the native `glade-worker` (or legacy
 * `agent-delegation`) binary path, falling back to bare PATH lookup.
 */
export async function resolveWorkerBinary(
  explicitPath?: string,
  rootDir?: string,
): Promise<string> {
  for (const candidate of buildWorkerBinaryCandidates(explicitPath, rootDir)) {
    if (await isExecutableFile(candidate)) {
      return candidate
    }
  }
  return 'glade-worker'
}
