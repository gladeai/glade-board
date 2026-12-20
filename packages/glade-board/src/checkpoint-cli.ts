import type { BoardHandle } from '@gladeai/glade-board-protocol/board'
import {
  readCollaborationThread,
  type GladeCheckpointRef,
} from '@gladeai/glade-board-protocol/collaboration'
import { runSubprocess } from './subprocess.ts'
import {
  loadTargetsConfig,
  resolveProjectPolicy,
  type TargetsConfig,
} from './targets.ts'
import { importCheckpointBundle } from './worktree.ts'

export interface FetchCheckpointOptions {
  readonly handle: BoardHandle
  readonly threadId: string
  readonly round?: number | undefined
  readonly refName?: string | undefined
  readonly repoPath?: string | undefined
  readonly configPath?: string | undefined
  readonly localConfig?: TargetsConfig | undefined
  readonly signal?: AbortSignal | undefined
}

export interface FetchCheckpointResult {
  readonly threadId: string
  readonly projectName: string
  readonly round: number
  readonly repoPath: string
  readonly refName: string
  readonly checkpoint: GladeCheckpointRef
}

export interface PublishCheckpointOptions extends FetchCheckpointOptions {
  readonly branch?: string | undefined
  readonly createPr?: boolean | undefined
  readonly prTitle?: string | undefined
  readonly prBody?: string | undefined
}

export interface PublishCheckpointResult extends FetchCheckpointResult {
  readonly branch: string
  readonly prUrl?: string | undefined
}

async function resolveTargetRepoAndPolicy(opts: {
  readonly projectName: string
  readonly repoPath?: string | undefined
  readonly configPath?: string | undefined
  readonly localConfig?: TargetsConfig | undefined
}) {
  let cfg = opts.localConfig
  if (!cfg && opts.configPath) {
    try {
      cfg = await loadTargetsConfig(opts.configPath)
    } catch {
      // ignore missing config when caller passed explicit --repo
    }
  }
  const policy = cfg ? resolveProjectPolicy(cfg, opts.projectName) : undefined
  const repoPath = opts.repoPath ?? policy?.workspace ?? process.cwd()
  return { repoPath, policy }
}

/**
 * Download and verify a Board verdict's thin Git bundle checkpoint and import
 * it into `refs/glade/<threadId>/r<round>` (or an explicit `--ref`) without
 * modifying the active working tree.
 */
export async function fetchThreadCheckpoint(
  opts: FetchCheckpointOptions,
): Promise<FetchCheckpointResult> {
  if (!opts.handle.download) {
    throw new Error(
      'BoardHandle does not support download(); cannot fetch checkpoint bundle.',
    )
  }
  const thread = await opts.handle.readThread(opts.threadId)
  const view = readCollaborationThread(thread)
  const projectName = view.assignments.at(-1)?.data.project.name ?? 'unknown'

  const verdictsWithCheckpoint = view.verdicts
    .map((v, idx) => ({ round: idx + 1, verdict: v }))
    .filter(
      (
        entry,
      ): entry is {
        round: number
        verdict: (typeof view.verdicts)[number] & {
          data: { checkpoint: GladeCheckpointRef }
        }
      } => entry.verdict.data.checkpoint !== undefined,
    )

  if (verdictsWithCheckpoint.length === 0) {
    throw new Error(
      `Thread "${opts.threadId}" has no verdict with a worktree checkpoint.`,
    )
  }

  const chosen = opts.round
    ? verdictsWithCheckpoint.find((e) => e.round === opts.round)
    : verdictsWithCheckpoint.at(-1)
  if (!chosen) {
    throw new Error(
      `Round ${String(opts.round)} on thread "${opts.threadId}" has no worktree checkpoint.`,
    )
  }

  const { repoPath } = await resolveTargetRepoAndPolicy({
    projectName,
    repoPath: opts.repoPath,
    configPath: opts.configPath,
    localConfig: opts.localConfig,
  })
  const safeThread = opts.threadId.replace(/[^a-zA-Z0-9_-]/g, '_')
  const refName =
    opts.refName?.trim() || `refs/glade/${safeThread}/r${String(chosen.round)}`
  const checkpoint = chosen.verdict.data.checkpoint

  // Reconstruct any ancestor checkpoint chain on this thread (for example an
  // inbound `--dirty` checkpoint `base -> input` followed by `input -> r1`, or
  // multi-round continuations `base -> r1 -> r2`) so importing on any machine
  // that only shares `origin`'s base commit succeeds without missing
  // prerequisite objects.
  const byCommit = new Map<string, GladeCheckpointRef>()
  for (const a of view.assignments) {
    const ic = a.data.project.inputCheckpoint
    if (ic) byCommit.set(ic.commitOid, ic)
  }
  for (const v of verdictsWithCheckpoint) {
    if (v.round <= chosen.round) {
      byCommit.set(
        v.verdict.data.checkpoint.commitOid,
        v.verdict.data.checkpoint,
      )
    }
  }
  // Walk linked predecessor threads (RFC 0007) so multi-round worktree
  // checkpoint chains import cleanly on any machine sharing only `origin`.
  const visitedThreads = new Set<string>([opts.threadId])
  const pendingPredecessors: string[] = []
  for (const a of view.assignments) {
    const predId = a.data.predecessor?.threadId
    if (predId && !visitedThreads.has(predId)) {
      pendingPredecessors.push(predId)
    }
  }
  while (pendingPredecessors.length > 0) {
    const predId = pendingPredecessors.shift()!
    if (visitedThreads.has(predId)) continue
    visitedThreads.add(predId)
    try {
      const predView = readCollaborationThread(
        await opts.handle.readThread(predId),
      )
      for (const a of predView.assignments) {
        const ic = a.data.project.inputCheckpoint
        if (ic && !byCommit.has(ic.commitOid)) byCommit.set(ic.commitOid, ic)
        const nextPred = a.data.predecessor?.threadId
        if (nextPred && !visitedThreads.has(nextPred)) {
          pendingPredecessors.push(nextPred)
        }
      }
      for (const v of predView.verdicts) {
        const vc = v.data.checkpoint
        if (vc && !byCommit.has(vc.commitOid)) byCommit.set(vc.commitOid, vc)
      }
    } catch {
      // Stop walking if an ancestor thread is unreachable; local import will fail-closed if missing.
    }
  }
  const chain: GladeCheckpointRef[] = [checkpoint]
  const seen = new Set<string>([checkpoint.commitOid])
  let cursor = checkpoint
  while (byCommit.has(cursor.baseOid) && !seen.has(cursor.baseOid)) {
    const parent = byCommit.get(cursor.baseOid)!
    chain.unshift(parent)
    seen.add(parent.commitOid)
    cursor = parent
  }

  for (let i = 0; i < chain.length - 1; i += 1) {
    const ancestor = chain[i]!
    const hasAncestor = await runSubprocess(
      'git',
      ['-C', repoPath, 'cat-file', '-t', ancestor.commitOid],
      { env: process.env, signal: opts.signal },
    )
    if (hasAncestor.code === 0 && hasAncestor.stdout.trim() === 'commit') {
      continue
    }
    const ancestorBytes = await opts.handle.download(ancestor.attachmentId)
    await importCheckpointBundle({
      targetRepoPath: repoPath,
      bundleBytes: ancestorBytes,
      expectedSha256: ancestor.sha256,
      expectedCommitOid: ancestor.commitOid,
      refName: `refs/glade/${safeThread}/ancestor-${ancestor.commitOid.slice(0, 12)}`,
      signal: opts.signal,
    })
  }

  const bundleBytes = await opts.handle.download(checkpoint.attachmentId)

  await importCheckpointBundle({
    targetRepoPath: repoPath,
    bundleBytes,
    expectedSha256: checkpoint.sha256,
    expectedCommitOid: checkpoint.commitOid,
    refName,
    signal: opts.signal,
  })

  return {
    threadId: opts.threadId,
    projectName,
    round: chosen.round,
    repoPath,
    refName,
    checkpoint,
  }
}

/**
 * Explicitly promote a fetched Board checkpoint to a new remote branch on
 * `origin` (never overwriting an existing remote branch), honoring per-project
 * `[projects.*].publish` policy (`"never"` refuses; default `"on-request"`).
 * Optionally opens a GitHub PR via `gh pr create` when `createPr` is true.
 */
export async function publishThreadCheckpoint(
  opts: PublishCheckpointOptions,
): Promise<PublishCheckpointResult> {
  const fetched = await fetchThreadCheckpoint(opts)
  const { policy } = await resolveTargetRepoAndPolicy({
    projectName: fetched.projectName,
    repoPath: fetched.repoPath,
    configPath: opts.configPath,
    localConfig: opts.localConfig,
  })
  if (policy?.publish === 'never') {
    throw new Error(
      `Project "${fetched.projectName}" has publish = "never" in targets.toml; refusing to push checkpoint to remote.`,
    )
  }

  const safeThread = fetched.threadId.replace(/[^a-zA-Z0-9_-]/g, '_')
  const branch = opts.branch?.trim() || `glade/${safeThread}`

  // Refuse to overwrite an existing remote branch.
  const lsRemote = await runSubprocess(
    'git',
    ['-C', fetched.repoPath, 'ls-remote', '--heads', 'origin', branch],
    { env: process.env, signal: opts.signal },
  )
  if (lsRemote.code !== 0) {
    throw new Error(
      `git ls-remote origin failed (exit ${String(lsRemote.code)}): ${lsRemote.stderr.trim() || lsRemote.stdout.trim()}`,
    )
  }
  if (lsRemote.stdout.trim().length > 0) {
    throw new Error(
      `Remote branch "${branch}" already exists on origin; pass a fresh --branch <name> to avoid overwriting.`,
    )
  }

  const pushRes = await runSubprocess(
    'git',
    [
      '-C',
      fetched.repoPath,
      'push',
      'origin',
      `${fetched.refName}:refs/heads/${branch}`,
    ],
    { env: process.env, signal: opts.signal },
  )
  if (pushRes.code !== 0) {
    throw new Error(
      `git push origin ${branch} failed (exit ${String(pushRes.code)}): ${pushRes.stderr.trim() || pushRes.stdout.trim()}`,
    )
  }

  let prUrl: string | undefined
  if (opts.createPr) {
    const title =
      opts.prTitle?.trim() ||
      `glade checkpoint: ${fetched.projectName} (${fetched.threadId})`
    const body =
      opts.prBody?.trim() ||
      [
        `Promoted from Board thread \`${fetched.threadId}\` (round ${String(fetched.round)}).`,
        '',
        `- Commit: \`${fetched.checkpoint.commitOid}\` (base \`${fetched.checkpoint.baseOid}\`)`,
        `- Files (${String(fetched.checkpoint.files.length)}): ${fetched.checkpoint.files.join(', ')}`,
      ].join('\n')
    const ghRes = await runSubprocess(
      'gh',
      ['pr', 'create', '--head', branch, '--title', title, '--body', body],
      { cwd: fetched.repoPath, env: process.env, signal: opts.signal },
    )
    if (ghRes.code !== 0) {
      throw new Error(
        `Branch "${branch}" pushed, but \`gh pr create\` failed (exit ${String(ghRes.code)}): ${ghRes.stderr.trim() || ghRes.stdout.trim()}`,
      )
    }
    prUrl = ghRes.stdout.trim()
  }

  return {
    ...fetched,
    branch,
    ...(prUrl ? { prUrl } : {}),
  }
}
