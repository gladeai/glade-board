import type {
  CollaborationThreadView,
  GladeCheckpointRef,
} from '@gladeai/glade-board-protocol/collaboration'

export interface ResolveCheckpointChainOptions {
  readonly target: GladeCheckpointRef
  readonly thread?: CollaborationThreadView | undefined
  readonly readThread?:
    | ((threadId: string) => Promise<CollaborationThreadView>)
    | undefined
  /**
   * Optional maximum round index on `thread` to consider (used by
   * `fetchThreadCheckpoint` when fetching an earlier round on the same thread).
   */
  readonly maxVerdictRound?: number | undefined
}

/**
 * Reconstruct the ordered ancestor checkpoint chain (`oldest -> ... -> target`)
 * across the current thread's assignments/verdicts and any linked predecessor
 * threads (`predecessor.threadId`).
 *
 * Shared by both `glade-board fetch` (`checkpoint-cli.ts`) and worker worktree
 * materialization (`executor.ts`) so cold continuations and cross-machine
 * fetches hydrate multi-hop thin bundles identically against an empty cache.
 */
export async function resolveCheckpointChain(
  opts: ResolveCheckpointChainOptions,
): Promise<readonly GladeCheckpointRef[]> {
  const byCommit = new Map<string, GladeCheckpointRef>()
  byCommit.set(opts.target.commitOid, opts.target)

  const visitedThreads = new Set<string>()
  const pendingPredecessors: string[] = []

  const indexThread = (
    view: CollaborationThreadView,
    maxVerdictRound?: number,
  ) => {
    visitedThreads.add(view.threadId)
    for (const a of view.assignments) {
      const ic = a.data.project.inputCheckpoint
      if (ic && !byCommit.has(ic.commitOid)) {
        byCommit.set(ic.commitOid, ic)
      }
      const predId = a.data.predecessor?.threadId
      if (predId && !visitedThreads.has(predId)) {
        pendingPredecessors.push(predId)
      }
    }
    for (let idx = 0; idx < view.verdicts.length; idx += 1) {
      if (maxVerdictRound !== undefined && idx + 1 > maxVerdictRound) {
        break
      }
      const vc = view.verdicts[idx]?.data.checkpoint
      if (vc && !byCommit.has(vc.commitOid)) {
        byCommit.set(vc.commitOid, vc)
      }
    }
  }

  if (opts.thread) {
    indexThread(opts.thread, opts.maxVerdictRound)
  }

  if (opts.readThread) {
    while (pendingPredecessors.length > 0) {
      const predId = pendingPredecessors.shift()!
      if (visitedThreads.has(predId)) continue
      visitedThreads.add(predId)
      try {
        const predView = await opts.readThread(predId)
        indexThread(predView)
      } catch {
        // Stop walking unreachable ancestor threads; unbundle will fail-closed
        // if a prerequisite commit is missing from both origin and local cache.
      }
    }
  }

  const chain: GladeCheckpointRef[] = [opts.target]
  const seen = new Set<string>([opts.target.commitOid])
  let cursor = opts.target
  while (byCommit.has(cursor.baseOid) && !seen.has(cursor.baseOid)) {
    const parent = byCommit.get(cursor.baseOid)!
    chain.unshift(parent)
    seen.add(parent.commitOid)
    cursor = parent
  }

  return chain
}
