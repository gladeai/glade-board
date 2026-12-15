import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runSubprocess } from './subprocess.ts'

/** Maximum v1 checkpoint bundle size accepted for Board attachment upload (4 MB). */
export const MAX_CHECKPOINT_BUNDLE_BYTES = 4 * 1024 * 1024

const NULL_HOOKS_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null'

const BLOCKED_SECRET_PATTERNS = [
  /(^|\/)\.env($|\.)/i,
  /(^|\/)id_(rsa|ed25519|ecdsa)$/i,
  /\.pem$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.key$/i,
] as const

export function isBlockedSecretPath(relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/')
  return BLOCKED_SECRET_PATTERNS.some((re) => re.test(normalized))
}

/**
 * Run Git strictly outside any worker-writable `.git` config:
 * disables hooks, fsmonitor, and enables Windows long paths.
 */
async function runHardenedGit(
  args: readonly string[],
  opts: {
    readonly cwd?: string | undefined
    readonly env?: NodeJS.ProcessEnv | undefined
    readonly signal?: AbortSignal | undefined
  } = {},
): Promise<string> {
  const fullArgs = [
    '-c',
    `core.hooksPath=${NULL_HOOKS_PATH}`,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.longpaths=true',
    '-c',
    'core.autocrlf=false',
    ...args,
  ]
  const res = await runSubprocess('git', fullArgs, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    signal: opts.signal,
  })
  if (res.code !== 0) {
    throw new Error(
      `git ${args.slice(0, 4).join(' ')} failed (exit ${String(res.code)}): ${res.stderr.trim() || res.stdout.trim()}`,
    )
  }
  return res.stdout.trim()
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

export function slugifyProject(projectName: string): string {
  return projectName.toLowerCase().replace(/[^a-z0-9_-]/g, '-')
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
  const bareDir = resolveCacheClonePath(opts.gladeRootDir, opts.projectName)
  await mkdir(join(opts.gladeRootDir, 'git-cache'), {
    recursive: true,
    mode: 0o700,
  })

  if (!(await isDir(bareDir))) {
    await runHardenedGit(
      ['clone', '--bare', '--no-hardlinks', opts.sourceRepoPath, bareDir],
      { signal: opts.signal },
    )
  }

  // Refresh from local source checkout first, then from its origin remote if present.
  await runHardenedGit(
    [
      '--git-dir',
      bareDir,
      'fetch',
      '--quiet',
      opts.sourceRepoPath,
      '+refs/heads/*:refs/remotes/local/*',
    ],
    { signal: opts.signal },
  ).catch(() => undefined)

  const originUrl = await runHardenedGit(
    ['-C', opts.sourceRepoPath, 'remote', 'get-url', 'origin'],
    { signal: opts.signal },
  ).catch(() => '')
  if (originUrl) {
    await runHardenedGit(
      [
        '--git-dir',
        bareDir,
        'fetch',
        '--quiet',
        originUrl,
        '+refs/heads/*:refs/remotes/origin/*',
      ],
      { signal: opts.signal },
    ).catch(() => undefined)
  }

  return bareDir
}

export interface MaterializedWorktree {
  readonly bareDir: string
  readonly worktreeDir: string
  readonly baseOid: string
}

/**
 * Materialize a fresh detached worktree for a single attempt at `revision`
 * (or the cache clone's HEAD if omitted), optionally applying an inbound thin
 * Git bundle checkpoint (`inputBundleBytes`).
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
  readonly signal?: AbortSignal | undefined
}): Promise<MaterializedWorktree> {
  const bareDir = await ensureBareCacheClone({
    gladeRootDir: opts.gladeRootDir,
    projectName: opts.projectName,
    sourceRepoPath: opts.sourceRepoPath,
    signal: opts.signal,
  })

  let targetOid = opts.revision?.trim()
  if (targetOid) {
    // Verify the exact commit exists in the bare cache (fetching by OID if needed).
    const verified = await runHardenedGit(
      ['--git-dir', bareDir, 'cat-file', '-t', targetOid],
      { signal: opts.signal },
    ).catch(() => '')
    if (verified !== 'commit') {
      const originUrl = await runHardenedGit(
        ['-C', opts.sourceRepoPath, 'remote', 'get-url', 'origin'],
        { signal: opts.signal },
      ).catch(() => '')
      if (originUrl) {
        await runHardenedGit(
          ['--git-dir', bareDir, 'fetch', '--quiet', originUrl, targetOid],
          { signal: opts.signal },
        ).catch(() => undefined)
      }
      const recheck = await runHardenedGit(
        ['--git-dir', bareDir, 'cat-file', '-t', targetOid],
        { signal: opts.signal },
      ).catch(() => '')
      if (recheck !== 'commit') {
        throw new Error(
          `Requested project revision "${targetOid}" not found in local repository or origin remote.`,
        )
      }
    }
  } else {
    targetOid = await runHardenedGit(
      ['-C', opts.sourceRepoPath, 'rev-parse', 'HEAD'],
      { signal: opts.signal },
    ).catch(() =>
      runHardenedGit(['--git-dir', bareDir, 'rev-parse', 'HEAD'], {
        signal: opts.signal,
      }),
    )
    const hasTarget = await runHardenedGit(
      ['--git-dir', bareDir, 'cat-file', '-t', targetOid],
      { signal: opts.signal },
    ).catch(() => '')
    if (hasTarget !== 'commit') {
      await runHardenedGit(
        ['--git-dir', bareDir, 'fetch', '--quiet', opts.sourceRepoPath, 'HEAD'],
        { signal: opts.signal },
      )
    }
  }

  let checkoutOid = targetOid
  if (opts.inputBundleBytes && opts.inputBundleBytes.byteLength > 0) {
    if (opts.inputSha256) {
      const actual = createHash('sha256')
        .update(opts.inputBundleBytes)
        .digest('hex')
      if (actual !== opts.inputSha256) {
        throw new Error(
          `Inbound checkpoint SHA-256 mismatch: expected ${opts.inputSha256}, got ${actual}.`,
        )
      }
    }
    const tmpBundle = join(
      tmpdir(),
      `glade-in-${opts.attemptKey.replace(/[^a-zA-Z0-9_-]/g, '_')}.bundle`,
    )
    await writeFile(tmpBundle, opts.inputBundleBytes, { mode: 0o600 })
    try {
      await runHardenedGit(
        ['--git-dir', bareDir, 'bundle', 'unbundle', tmpBundle],
        { signal: opts.signal },
      )
      if (opts.inputCommitOid) {
        const t = await runHardenedGit(
          ['--git-dir', bareDir, 'cat-file', '-t', opts.inputCommitOid],
          { signal: opts.signal },
        )
        if (t !== 'commit') {
          throw new Error(
            `Inbound checkpoint commit "${opts.inputCommitOid}" missing after unbundle.`,
          )
        }
        checkoutOid = opts.inputCommitOid
      }
    } finally {
      await rm(tmpBundle, { force: true })
    }
  }

  const wtRoot = resolveWorktreeRoot(opts.gladeRootDir)
  await mkdir(wtRoot, { recursive: true, mode: 0o700 })
  const safeKey = opts.attemptKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32)
  const worktreeDir = join(wtRoot, safeKey)
  await rm(worktreeDir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  })

  // Materialize files via hardened --git-dir / --work-tree checkout so no
  // writable `.git` metadata lives inside the sandboxed worker directory.
  await mkdir(worktreeDir, { recursive: true, mode: 0o700 })
  await runHardenedGit(
    [
      '--git-dir',
      bareDir,
      '--work-tree',
      worktreeDir,
      'checkout',
      '--force',
      checkoutOid,
      '--',
      '.',
    ],
    { signal: opts.signal },
  )

  return { bareDir, worktreeDir, baseOid: checkoutOid }
}

export interface ExportedCheckpoint {
  readonly baseOid: string
  readonly commitOid: string
  readonly treeOid: string
  readonly sha256: string
  readonly files: readonly string[]
  readonly diffstat: string
  readonly bundleBytes: Uint8Array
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
  readonly signal?: AbortSignal | undefined
}): Promise<ExportedCheckpoint | null> {
  const tmpId = `${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`
  const tmpIndex = join(tmpdir(), `glade-idx-${tmpId}`)
  const tmpBundle = join(tmpdir(), `glade-out-${tmpId}.bundle`)
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_INDEX_FILE: tmpIndex,
    GIT_AUTHOR_NAME: 'glade-board',
    GIT_AUTHOR_EMAIL: 'glade-board@local',
    GIT_COMMITTER_NAME: 'glade-board',
    GIT_COMMITTER_EMAIL: 'glade-board@local',
  }

  try {
    // Seed temporary index from baseOid, then stage the entire worktree state.
    await runHardenedGit(
      ['--git-dir', opts.bareDir, 'read-tree', opts.baseOid],
      {
        env: gitEnv,
        signal: opts.signal,
      },
    )
    await runHardenedGit(
      ['--git-dir', opts.bareDir, '--work-tree', opts.worktreeDir, 'add', '-A'],
      { env: gitEnv, signal: opts.signal },
    )
    const treeOid = await runHardenedGit(
      ['--git-dir', opts.bareDir, 'write-tree'],
      { env: gitEnv, signal: opts.signal },
    )
    const baseTreeOid = await runHardenedGit(
      ['--git-dir', opts.bareDir, 'rev-parse', `${opts.baseOid}^{tree}`],
      { env: gitEnv, signal: opts.signal },
    )
    if (treeOid === baseTreeOid) {
      return null
    }

    const changedRaw = await runHardenedGit(
      [
        '--git-dir',
        opts.bareDir,
        'diff-tree',
        '--no-commit-id',
        '--name-only',
        '-r',
        opts.baseOid,
        treeOid,
      ],
      { env: gitEnv, signal: opts.signal },
    )
    const files = changedRaw
      .split(/\r?\n/)
      .map((f) => f.trim())
      .filter((f) => f.length > 0)

    const blocked = files.filter(isBlockedSecretPath)
    if (blocked.length > 0) {
      throw new Error(
        `Refusing to export checkpoint containing potential secret file(s): ${blocked.join(', ')}`,
      )
    }

    const commitOid = await runHardenedGit(
      [
        '--git-dir',
        opts.bareDir,
        'commit-tree',
        treeOid,
        '-p',
        opts.baseOid,
        '-m',
        opts.message,
      ],
      { env: gitEnv, signal: opts.signal },
    )

    // Pin a temporary ref so `git bundle create` includes commitOid cleanly.
    const tmpRef = `refs/glade/tmp/${tmpId}`
    await runHardenedGit(
      ['--git-dir', opts.bareDir, 'update-ref', tmpRef, commitOid],
      { env: gitEnv, signal: opts.signal },
    )
    try {
      const diffstat = await runHardenedGit(
        ['--git-dir', opts.bareDir, 'diff', '--stat', opts.baseOid, commitOid],
        { env: gitEnv, signal: opts.signal },
      )
      await runHardenedGit(
        [
          '--git-dir',
          opts.bareDir,
          'bundle',
          'create',
          tmpBundle,
          `${opts.baseOid}..${tmpRef}`,
        ],
        { env: gitEnv, signal: opts.signal },
      )
      const bundleBytes = new Uint8Array(await readFile(tmpBundle))
      if (bundleBytes.byteLength > MAX_CHECKPOINT_BUNDLE_BYTES) {
        throw new Error(
          `Checkpoint bundle (${String(bundleBytes.byteLength)} bytes) exceeds v1 4 MB attachment limit.`,
        )
      }
      const sha256 = createHash('sha256').update(bundleBytes).digest('hex')
      return {
        baseOid: opts.baseOid,
        commitOid,
        treeOid,
        sha256,
        files,
        diffstat,
        bundleBytes,
      }
    } finally {
      await runHardenedGit(
        ['--git-dir', opts.bareDir, 'update-ref', '-d', tmpRef],
        { env: gitEnv },
      ).catch(() => undefined)
    }
  } finally {
    await rm(tmpIndex, { force: true })
    await rm(tmpBundle, { force: true })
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
  readonly signal?: AbortSignal | undefined
}): Promise<string> {
  if (opts.expectedSha256) {
    const actual = createHash('sha256').update(opts.bundleBytes).digest('hex')
    if (actual !== opts.expectedSha256) {
      throw new Error(
        `Checkpoint SHA-256 mismatch: expected ${opts.expectedSha256}, got ${actual}.`,
      )
    }
  }
  const tmpBundle = join(
    tmpdir(),
    `glade-import-${String(process.pid)}-${String(Date.now())}.bundle`,
  )
  await writeFile(tmpBundle, opts.bundleBytes, { mode: 0o600 })
  try {
    await runHardenedGit(
      ['-C', opts.targetRepoPath, 'bundle', 'unbundle', tmpBundle],
      { signal: opts.signal },
    )
    const objType = await runHardenedGit(
      ['-C', opts.targetRepoPath, 'cat-file', '-t', opts.expectedCommitOid],
      { signal: opts.signal },
    )
    if (objType !== 'commit') {
      throw new Error(
        `Expected commit "${opts.expectedCommitOid}" not found after unbundling.`,
      )
    }
    await runHardenedGit(
      [
        '-C',
        opts.targetRepoPath,
        'update-ref',
        opts.refName,
        opts.expectedCommitOid,
      ],
      { signal: opts.signal },
    )
    return opts.expectedCommitOid
  } finally {
    await rm(tmpBundle, { force: true })
  }
}
