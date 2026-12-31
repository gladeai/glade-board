import { createHash } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runSubprocess } from './subprocess.ts'
import { resolveGladeWorkerBinary } from './worker-bin.ts'

/** Maximum v1 checkpoint bundle size accepted for Board attachment upload (4 MB). */
export const MAX_CHECKPOINT_BUNDLE_BYTES = 4 * 1024 * 1024

const BLOCKED_SECRET_PATTERNS = [
  /(^|\/)id_(rsa|ed25519|ecdsa)$/i,
  /\.pem$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.key$/i,
] as const

const ALLOWED_ENV_TEMPLATE_BASENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
  '.env.schema',
])

export function isBlockedSecretPath(relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/')
  if (BLOCKED_SECRET_PATTERNS.some((re) => re.test(normalized))) {
    return true
  }
  const lower = normalized.toLowerCase()
  const basename = lower.slice(lower.lastIndexOf('/') + 1)
  if (basename === '.env') return true
  if (basename.startsWith('.env.')) {
    const isTemplate =
      ALLOWED_ENV_TEMPLATE_BASENAMES.has(basename) ||
      basename.endsWith('.example') ||
      basename.endsWith('.sample') ||
      basename.endsWith('.template')
    return !isTemplate
  }
  return false
}

export function slugifyProject(projectName: string): string {
  return projectName.toLowerCase().replace(/[^a-z0-9_-]/g, '-')
}

export function checkpointPinRefForKey(key: string): string {
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 12)
  const safe = key
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 16)
    .replace(/^[_-]+|[_-]+$/g, '')
  const label = safe.length > 0 ? `${safe}-${hash}` : `cp-${hash}`
  return `refs/glade/checkpoints/${label}`
}

export function resolveWorktreeRoot(gladeRootDir: string): string {
  // Keep Windows worktree paths short to avoid MAX_PATH issues with node_modules.
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA
    if (localAppData) return join(localAppData, 'gbw')
  }
  return join(gladeRootDir, 'worktrees')
}

export function resolveCacheClonePath(
  gladeRootDir: string,
  projectName: string,
): string {
  return join(gladeRootDir, 'git-cache', `${slugifyProject(projectName)}.git`)
}

function nextTmpPath(prefix: string, suffix: string): string {
  const id = `${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`
  return join(tmpdir(), `${prefix}-${id}${suffix}`)
}

export class CheckpointExportError extends Error {
  readonly failedExportTreeOid: string

  constructor(message: string, failedExportTreeOid: string) {
    super(message)
    this.failedExportTreeOid = failedExportTreeOid
  }
}

async function runWorkerWorktree<T>(
  args: readonly string[],
  opts: {
    readonly binaryPath?: string | undefined
    readonly signal?: AbortSignal | undefined
  } = {},
): Promise<T> {
  const binaryPath = await resolveGladeWorkerBinary({
    explicitPath: opts.binaryPath,
  })
  const res = await runSubprocess(binaryPath, ['worktree', ...args, '--json'], {
    env: process.env,
    signal: opts.signal,
  })
  if (res.code !== 0) {
    if (args[0] === 'export') {
      let failure:
        | { error?: unknown; failedExportTreeOid?: unknown }
        | undefined
      try {
        failure = JSON.parse(res.stderr) as typeof failure
      } catch {
        // Older workers and early CLI failures return plain text.
      }
      if (typeof failure?.error === 'string') {
        if (typeof failure.failedExportTreeOid === 'string') {
          throw new CheckpointExportError(
            failure.error,
            failure.failedExportTreeOid,
          )
        }
        throw new Error(failure.error)
      }
    }
    throw new Error(
      res.stderr.trim() ||
        res.stdout.trim() ||
        `glade-worker worktree ${args[0] ?? ''} failed (exit ${String(res.code)})`,
    )
  }
  return JSON.parse(res.stdout) as T
}

/**
 * Ensure a supervisor-owned bare cache clone exists for `projectName`, seeded
 * from `sourceRepoPath` (the worker's trusted local checkout). The bare clone
 * keeps Git metadata and credentials outside the worker's writable sandbox.
 */
export async function ensureBareCacheClone(opts: {
  readonly gladeRootDir: string
  readonly projectName: string
  readonly sourceRepoPath: string
  readonly signal?: AbortSignal | undefined
}): Promise<string> {
  const res = await runWorkerWorktree<{ readonly bareDir: string }>(
    [
      'ensure-cache',
      '--project',
      opts.projectName,
      '--repo',
      opts.sourceRepoPath,
      '--glade-root',
      opts.gladeRootDir,
    ],
    { signal: opts.signal },
  )
  return res.bareDir
}

export interface MaterializedWorktree {
  readonly bareDir: string
  readonly worktreeDir: string
  readonly baseOid: string
  readonly treeOid: string
  readonly pinnedRef?: string | undefined
}

export interface CheckpointChainHop {
  readonly bundleBytes: Uint8Array
  readonly sha256?: string | undefined
  readonly commitOid: string
}

/**
 * Materialize a fresh detached worktree for a single attempt at `revision`
 * (or the cache clone's HEAD if omitted), optionally applying an inbound thin
 * Git bundle checkpoint (`inputBundleBytes`) or a multi-hop ancestor chain
 * (`inputCheckpointChain`, oldest -> newest).
 */
export async function materializeAttemptWorktree(opts: {
  readonly gladeRootDir: string
  readonly projectName: string
  readonly sourceRepoPath: string
  readonly attemptKey: string
  readonly revision?: string | undefined
  readonly inputBundleBytes?: Uint8Array | undefined
  readonly inputSha256?: string | undefined
  readonly inputCommitOid?: string | undefined
  readonly inputCheckpointChain?: readonly CheckpointChainHop[] | undefined
  readonly pinRef?: string | undefined
  readonly binaryPath?: string | undefined
  readonly signal?: AbortSignal | undefined
}): Promise<MaterializedWorktree> {
  const tmpFiles: string[] = []
  try {
    const args = [
      'materialize',
      '--project',
      opts.projectName,
      '--repo',
      opts.sourceRepoPath,
      '--glade-root',
      opts.gladeRootDir,
      '--attempt-key',
      opts.attemptKey,
    ]
    if (opts.revision?.trim()) {
      args.push('--base-commit', opts.revision.trim())
    }
    if (opts.pinRef?.trim()) {
      args.push('--pin-ref', opts.pinRef.trim())
    }
    if (opts.inputCheckpointChain && opts.inputCheckpointChain.length > 0) {
      const entries: {
        readonly bundlePath: string
        readonly sha256?: string | undefined
        readonly commitOid: string
      }[] = []
      for (let i = 0; i < opts.inputCheckpointChain.length; i += 1) {
        const hop = opts.inputCheckpointChain[i]!
        const hopPath = nextTmpPath(`glade-in-hop-${String(i)}`, '.bundle')
        await writeFile(hopPath, hop.bundleBytes, { mode: 0o600 })
        tmpFiles.push(hopPath)
        entries.push({
          bundlePath: hopPath,
          ...(hop.sha256 ? { sha256: hop.sha256 } : {}),
          commitOid: hop.commitOid,
        })
      }
      const chainManifestPath = nextTmpPath('glade-in-chain', '.json')
      await writeFile(chainManifestPath, JSON.stringify(entries), {
        mode: 0o600,
      })
      tmpFiles.push(chainManifestPath)
      args.push('--bundle-chain', chainManifestPath)
    } else if (opts.inputBundleBytes && opts.inputBundleBytes.byteLength > 0) {
      const tmpBundle = nextTmpPath('glade-in', '.bundle')
      await writeFile(tmpBundle, opts.inputBundleBytes, { mode: 0o600 })
      tmpFiles.push(tmpBundle)
      args.push('--bundle-path', tmpBundle)
      if (opts.inputSha256) {
        args.push('--bundle-sha256', opts.inputSha256)
      }
      if (opts.inputCommitOid) {
        args.push('--snapshot-commit', opts.inputCommitOid)
      }
    }
    return await runWorkerWorktree<MaterializedWorktree>(args, {
      binaryPath: opts.binaryPath,
      signal: opts.signal,
    })
  } finally {
    for (const file of tmpFiles) {
      await rm(file, { force: true }).catch(() => undefined)
    }
  }
}

export interface ExportedCheckpoint {
  readonly baseOid: string
  readonly commitOid: string
  readonly treeOid: string
  readonly sha256: string
  readonly files: readonly string[]
  readonly diffstat: string
  readonly bundleBytes: Uint8Array
  readonly pinnedRef?: string | undefined
}

interface WorkerExportResponse {
  readonly changed: boolean
  readonly baseOid: string
  readonly commitOid?: string | undefined
  readonly treeOid?: string | undefined
  readonly sha256?: string | undefined
  readonly pinnedRef?: string | undefined
  readonly files: readonly string[]
  readonly diffstat: string
}

/**
 * Snapshot all changes made in `worktreeDir` relative to `baseOid` using a
 * temporary `GIT_INDEX_FILE` (`git add -A` + `git commit-tree`) and export a
 * thin Git bundle (`baseOid..commitOid`). Returns `null` if no files changed.
 *
 * Refuses obvious secret files (`.env`, private keys) and bundles over 4 MB.
 */
export async function exportWorktreeCheckpoint(opts: {
  readonly bareDir: string
  readonly worktreeDir: string
  readonly baseOid: string
  readonly message: string
  readonly pinRef?: string | undefined
  readonly maxBytes?: number | undefined
  readonly binaryPath?: string | undefined
  readonly signal?: AbortSignal | undefined
}): Promise<ExportedCheckpoint | null> {
  const tmpBundle = nextTmpPath('glade-out', '.bundle')
  try {
    const args = [
      'export',
      '--bare-dir',
      opts.bareDir,
      '--attempt-dir',
      opts.worktreeDir,
      '--base-commit',
      opts.baseOid,
      '--bundle-out',
      tmpBundle,
      '--message',
      opts.message,
    ]
    if (opts.pinRef?.trim()) {
      args.push('--pin-ref', opts.pinRef.trim())
    }
    if (opts.maxBytes !== undefined) {
      args.push('--max-bytes', String(opts.maxBytes))
    }
    const res = await runWorkerWorktree<WorkerExportResponse>(args, {
      binaryPath: opts.binaryPath,
      signal: opts.signal,
    })
    if (!res.changed || !res.commitOid || !res.treeOid || !res.sha256) {
      return null
    }
    const bundleBytes = new Uint8Array(await readFile(tmpBundle))
    return {
      baseOid: res.baseOid,
      commitOid: res.commitOid,
      treeOid: res.treeOid,
      sha256: res.sha256,
      files: res.files,
      diffstat: res.diffstat,
      bundleBytes,
      ...(res.pinnedRef ? { pinnedRef: res.pinnedRef } : {}),
    }
  } finally {
    await rm(tmpBundle, { force: true }).catch(() => undefined)
  }
}

export interface UnpinnedCheckpointResult {
  readonly unpinned: boolean
  readonly refName: string
}

/**
 * Remove a pinned checkpoint ref (`refs/glade/checkpoints/...`) from `bareDir`.
 * Idempotent when the ref is already absent.
 */
export async function unpinCheckpointRef(opts: {
  readonly bareDir: string
  readonly refName: string
  readonly binaryPath?: string | undefined
  readonly signal?: AbortSignal | undefined
}): Promise<UnpinnedCheckpointResult> {
  return runWorkerWorktree<UnpinnedCheckpointResult>(
    ['unpin', '--bare-dir', opts.bareDir, '--ref', opts.refName],
    {
      binaryPath: opts.binaryPath,
      signal: opts.signal,
    },
  )
}

export interface WorktreeTreeVerification {
  readonly matches: boolean
  readonly actualTreeOid: string
  readonly expectedTreeOid: string
}

/**
 * Compute the current Git tree OID of `worktreeDir` using an isolated temporary
 * index and compare it against `expectedTreeOid` (or `baseCommit^{tree}`).
 */
export async function verifyWorktreeTree(opts: {
  readonly bareDir: string
  readonly worktreeDir: string
  readonly expectedTreeOid?: string | undefined
  readonly baseCommit?: string | undefined
  readonly binaryPath?: string | undefined
  readonly signal?: AbortSignal | undefined
}): Promise<WorktreeTreeVerification> {
  const args = [
    'verify-tree',
    '--bare-dir',
    opts.bareDir,
    '--attempt-dir',
    opts.worktreeDir,
  ]
  if (opts.expectedTreeOid?.trim()) {
    args.push('--expected-tree', opts.expectedTreeOid.trim())
  }
  if (opts.baseCommit?.trim()) {
    args.push('--base-commit', opts.baseCommit.trim())
  }
  return runWorkerWorktree<WorktreeTreeVerification>(args, {
    binaryPath: opts.binaryPath,
    signal: opts.signal,
  })
}

export interface LocalWorktreeSnapshot {
  readonly changed: boolean
  readonly baseOid: string
  readonly headOid: string
  readonly checkpoint?: ExportedCheckpoint | undefined
}

interface WorkerSnapshotResponse {
  readonly changed: boolean
  readonly baseOid: string
  readonly headOid: string
  readonly commitOid?: string | undefined
  readonly treeOid?: string | undefined
  readonly sha256?: string | undefined
  readonly files: readonly string[]
  readonly diffstat: string
}

/**
 * Snapshot uncommitted edits (and any unpushed local commits above `baseOid`)
 * from a caller's local Git checkout or linked worktree using a temporary
 * `GIT_INDEX_FILE`, leaving the caller's index and working tree untouched.
 *
 * Refuses blocked secret paths (`.env`, private keys) and bundles over 4 MB.
 */
export async function snapshotLocalWorktreeCheckpoint(opts: {
  readonly repoPath: string
  readonly baseCommit?: string | undefined
  readonly trackedOnly?: boolean | undefined
  readonly message?: string | undefined
  readonly maxBytes?: number | undefined
  readonly binaryPath?: string | undefined
  readonly signal?: AbortSignal | undefined
}): Promise<LocalWorktreeSnapshot> {
  const tmpBundle = nextTmpPath('glade-snap', '.bundle')
  try {
    const args = [
      'snapshot',
      '--repo',
      opts.repoPath,
      '--bundle-out',
      tmpBundle,
    ]
    if (opts.baseCommit?.trim()) {
      args.push('--base-commit', opts.baseCommit.trim())
    }
    if (opts.trackedOnly) {
      args.push('--tracked-only')
    }
    if (opts.message?.trim()) {
      args.push('--message', opts.message.trim())
    }
    if (opts.maxBytes !== undefined) {
      args.push('--max-bytes', String(opts.maxBytes))
    }
    const res = await runWorkerWorktree<WorkerSnapshotResponse>(args, {
      binaryPath: opts.binaryPath,
      signal: opts.signal,
    })
    if (!res.changed || !res.commitOid || !res.treeOid || !res.sha256) {
      return {
        changed: false,
        baseOid: res.baseOid,
        headOid: res.headOid,
      }
    }
    const bundleBytes = new Uint8Array(await readFile(tmpBundle))
    return {
      changed: true,
      baseOid: res.baseOid,
      headOid: res.headOid,
      checkpoint: {
        baseOid: res.baseOid,
        commitOid: res.commitOid,
        treeOid: res.treeOid,
        sha256: res.sha256,
        files: res.files,
        diffstat: res.diffstat,
        bundleBytes,
      },
    }
  } finally {
    await rm(tmpBundle, { force: true }).catch(() => undefined)
  }
}

/**
 * Import a downloaded thin Git bundle into `targetRepoPath` under `refName`
 * (e.g. `refs/glade/<threadId>/r1`) without modifying the active working tree.
 */
export async function importCheckpointBundle(opts: {
  readonly targetRepoPath: string
  readonly bundleBytes: Uint8Array
  readonly expectedSha256?: string | undefined
  readonly expectedCommitOid: string
  readonly refName: string
  readonly force?: boolean | undefined
  readonly signal?: AbortSignal | undefined
}): Promise<string> {
  const tmpBundle = nextTmpPath('glade-import', '.bundle')
  await writeFile(tmpBundle, opts.bundleBytes, { mode: 0o600 })
  try {
    const args = [
      'import',
      '--repo',
      opts.targetRepoPath,
      '--bundle-path',
      tmpBundle,
      '--snapshot-commit',
      opts.expectedCommitOid,
      '--ref',
      opts.refName,
    ]
    if (opts.expectedSha256) {
      args.push('--bundle-sha256', opts.expectedSha256)
    }
    if (opts.force !== false) {
      args.push('--force')
    }
    const res = await runWorkerWorktree<{ readonly commitOid: string }>(args, {
      signal: opts.signal,
    })
    return res.commitOid
  } finally {
    await rm(tmpBundle, { force: true }).catch(() => undefined)
  }
}

export interface HeadInspection {
  readonly repoRoot: string
  readonly headOid: string
  readonly branch?: string | undefined
  readonly originUrl?: string | undefined
  readonly project?: string | undefined
  readonly dirty: boolean
}

/**
 * Inspect `HEAD`, branch, root, origin remote, and cleanliness for a local Git checkout.
 */
export async function inspectWorktreeHead(opts: {
  readonly repoPath: string
  readonly signal?: AbortSignal | undefined
}): Promise<HeadInspection> {
  return runWorkerWorktree<HeadInspection>(
    ['inspect-head', '--repo', opts.repoPath],
    { signal: opts.signal },
  )
}
