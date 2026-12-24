import { existsSync } from 'node:fs'
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveLocalBoardPaths } from './local.ts'
import { withResourceGcLock } from './resources.ts'
import { runSubprocess } from './subprocess.ts'
import type { BoardThreadDisposition, BoardThreadSummary } from './threads.ts'
import { resolveGladeWorkerBinary } from './worker-bin.ts'

/** Default RFC 0007 `read-to-settle` consumption grace window (60 minutes). */
export const DEFAULT_CONSUMPTION_GRACE_MS = 60 * 60 * 1000

const OPERATION_ID_RE = /^[0-9a-f]{64}$/

const SETTLED_DISPOSITIONS: ReadonlySet<BoardThreadDisposition> = new Set([
  'accepted',
  'rejected',
  'canceled_by_coordinator',
  'canceled_externally',
  'worker_failed',
])

export interface ActionRef {
  readonly version: 1
  readonly operation: string
  readonly key: string
  readonly kind: 'start' | 'continue'
}

export interface GcCandidate {
  readonly threadKey: string
  readonly actionStore: string
  readonly session: string
  readonly anchor: ActionRef
  readonly workspace?: string | undefined
  readonly workspaceExists: boolean
  readonly provider?: string | undefined
  readonly actionCount: number
  readonly allLocalTerminal: boolean
  readonly latestMtimeMs: number
}

export type GcDecisionStatus =
  | 'eligible'
  | 'disposed'
  | 'already-disposed'
  | 'not-found'
  | 'skipped'

export interface GcCandidateResult {
  readonly threadKey: string
  readonly session: string
  readonly workspace?: string | undefined
  readonly workspaceExists: boolean
  readonly status: GcDecisionStatus
  readonly code?: string | undefined
  readonly reason?: string | undefined
  readonly restartedProfile?: boolean | undefined
  readonly boardDisposition?: BoardThreadDisposition | 'missing' | undefined
}

export interface GcReport {
  readonly mode: 'dry-run' | 'apply'
  readonly rootDir: string
  readonly runsDir: string
  readonly filters: {
    readonly deadCwdOnly: boolean
    readonly olderThanMs?: number | undefined
    readonly allowRestartedProfile: boolean
    readonly limit?: number | undefined
  }
  readonly boardConnected: boolean
  readonly scannedStores: number
  readonly scannedSessions: number
  readonly counts: {
    readonly eligible: number
    readonly disposed: number
    readonly alreadyDisposed: number
    readonly notFound: number
    readonly skipped: number
  }
  readonly skipBreakdown: Readonly<Record<string, number>>
  readonly results: readonly GcCandidateResult[]
}

export interface ActionDisposeReply {
  readonly status: GcDecisionStatus
  readonly code?: string | undefined
  readonly reason?: string | undefined
  readonly session?: string | null | undefined
  readonly restartedProfile?: boolean | undefined
}

export interface RunAhpGcOptions {
  readonly rootDir?: string | undefined
  readonly apply?: boolean | undefined
  readonly deadCwdOnly?: boolean | undefined
  readonly olderThanMs?: number | undefined
  readonly allowRestartedProfile?: boolean | undefined
  readonly limit?: number | undefined
  readonly binaryPath?: string | undefined
  readonly nowMs?: number | undefined
  readonly consumptionGraceMs?: number | undefined
  /**
   * Injectable Board thread reader. Returns `null` when the Board is
   * unreachable (which causes Phase 1 GC to fail closed and skip candidates).
   */
  readonly loadBoardThreads: () => Promise<readonly BoardThreadSummary[] | null>
  /** Injectable worker invocation for deterministic testing. */
  readonly invokeDispose?: (req: {
    readonly actionStore: string
    readonly action: ActionRef
    readonly dryRun: boolean
    readonly allowRestartedProfile: boolean
    readonly binaryPath?: string | undefined
  }) => Promise<ActionDisposeReply>
}

export function parseDurationMs(raw: string): number {
  const trimmed = raw.trim().toLowerCase()
  const match = /^(\d+)(s|m|h|d)$/.exec(trimmed)
  if (!match) {
    throw new Error(
      `Invalid duration "${raw}". Expected a positive integer with unit s, m, h, or d (e.g. 60m, 24h, 7d).`,
    )
  }
  const value = Number(match[1])
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Duration must be a positive integer: "${raw}"`)
  }
  const unit = match[2]
  const multiplier =
    unit === 's'
      ? 1000
      : unit === 'm'
        ? 60 * 1000
        : unit === 'h'
          ? 60 * 60 * 1000
          : 24 * 60 * 60 * 1000
  return value * multiplier
}

export interface ParsedGcCliArgs {
  readonly apply: boolean
  readonly deadCwdOnly: boolean
  readonly olderThanMs?: number | undefined
  readonly allowRestartedProfile: boolean
  readonly limit?: number | undefined
  readonly json: boolean
}

export function parseGcCliArgs(args: readonly string[]): ParsedGcCliArgs {
  let apply = false
  let deadCwdOnly = false
  let olderThanMs: number | undefined
  let allowRestartedProfile = false
  let limit: number | undefined
  let json = false

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--dir' || arg === '--config' || arg === '--binary') {
      i += 1
      continue
    }
    if (arg === '--apply') {
      apply = true
      continue
    }
    if (arg === '--dead-cwd-only') {
      deadCwdOnly = true
      continue
    }
    if (arg === '--allow-restarted-profile') {
      allowRestartedProfile = true
      continue
    }
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--older-than') {
      const value = args[i + 1]
      if (!value || value.startsWith('--')) {
        throw new Error('--older-than requires a duration (e.g. 60m, 24h, 7d).')
      }
      olderThanMs = parseDurationMs(value)
      i += 1
      continue
    }
    if (arg === '--limit') {
      const value = args[i + 1]
      if (!value || value.startsWith('--')) {
        throw new Error('--limit requires a positive integer.')
      }
      const parsed = Number(value)
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--limit must be a positive integer (got "${value}").`)
      }
      limit = parsed
      i += 1
      continue
    }
    throw new Error(`Unknown gc argument: ${arg}`)
  }

  return {
    apply,
    deadCwdOnly,
    olderThanMs,
    allowRestartedProfile,
    limit,
    json,
  }
}

interface RawActionRecord {
  readonly request?: {
    readonly kind?: unknown
  }
  readonly route?: {
    readonly workspace?: unknown
    readonly provider?: unknown
  }
  readonly session?: unknown
  readonly progress?: {
    readonly stage?: unknown
  }
  readonly terminal?: unknown
}

interface RawJournalRecord {
  readonly actions?: Readonly<Record<string, RawActionRecord>>
}

function safeThreadKey(threadId: string): string {
  return threadId.replace(/[^a-zA-Z0-9_-]/g, '_')
}

function isLocalActionTerminal(action: RawActionRecord): boolean {
  if (action.terminal !== null && action.terminal !== undefined) {
    return true
  }
  const stage = action.progress?.stage
  return stage === 'closed' || stage === 'rejected'
}

/**
 * Discover AHP session candidates strictly from local
 * `<runsDir>/threads/<threadKey>/ahp-action-store` journals.
 * Never infers ownership from `agent-host.db` or `~/.copilot/`.
 */
export async function discoverLocalAhpCandidates(runsDir: string): Promise<{
  readonly scannedStores: number
  readonly candidates: readonly GcCandidate[]
}> {
  const threadsDir = join(runsDir, 'threads')
  let threadEntries: readonly string[]
  try {
    threadEntries = (await readdir(threadsDir)).sort()
  } catch {
    return { scannedStores: 0, candidates: [] }
  }

  let scannedStores = 0
  const candidates: GcCandidate[] = []

  for (const threadKey of threadEntries) {
    const actionStore = join(threadsDir, threadKey, 'ahp-action-store')
    let opEntries: readonly string[]
    try {
      opEntries = (await readdir(actionStore)).sort()
    } catch {
      continue
    }
    scannedStores += 1

    const bySession = new Map<
      string,
      {
        anchor: ActionRef
        workspace?: string | undefined
        provider?: string | undefined
        actionCount: number
        allLocalTerminal: boolean
        latestMtimeMs: number
      }
    >()

    for (const opId of opEntries) {
      if (!OPERATION_ID_RE.test(opId)) continue
      const recordPath = join(actionStore, opId, 'record.json')
      let raw: string
      let mtimeMs: number
      try {
        const [content, st] = await Promise.all([
          readFile(recordPath, 'utf8'),
          stat(recordPath),
        ])
        raw = content
        mtimeMs = st.mtimeMs
      } catch {
        continue
      }
      let parsed: RawJournalRecord
      try {
        parsed = JSON.parse(raw) as RawJournalRecord
      } catch {
        continue
      }
      const actions = parsed.actions
      if (!actions || typeof actions !== 'object') continue

      for (const [key, action] of Object.entries(actions)) {
        if (
          typeof action.session !== 'string' ||
          !action.session.startsWith('ahp-session:/')
        ) {
          continue
        }
        const kind = action.request?.kind
        if (kind !== 'start' && kind !== 'continue') continue

        const workspace =
          typeof action.route?.workspace === 'string' &&
          action.route.workspace.length > 0
            ? action.route.workspace
            : undefined
        const provider =
          typeof action.route?.provider === 'string' &&
          action.route.provider.length > 0
            ? action.route.provider
            : undefined
        const terminal = isLocalActionTerminal(action)
        const ref: ActionRef = {
          version: 1,
          operation: opId,
          key,
          kind,
        }

        const existing = bySession.get(action.session)
        if (!existing) {
          bySession.set(action.session, {
            anchor: ref,
            workspace,
            provider,
            actionCount: 1,
            allLocalTerminal: terminal,
            latestMtimeMs: mtimeMs,
          })
        } else {
          existing.actionCount += 1
          existing.allLocalTerminal = existing.allLocalTerminal && terminal
          if (mtimeMs > existing.latestMtimeMs) {
            existing.latestMtimeMs = mtimeMs
          }
          if (!existing.workspace && workspace) {
            existing.workspace = workspace
          }
          if (!existing.provider && provider) {
            existing.provider = provider
          }
        }
      }
    }

    for (const [session, info] of bySession.entries()) {
      const workspaceExists = info.workspace
        ? existsSync(info.workspace)
        : false
      candidates.push({
        threadKey,
        actionStore,
        session,
        anchor: info.anchor,
        workspace: info.workspace,
        workspaceExists,
        provider: info.provider,
        actionCount: info.actionCount,
        allLocalTerminal: info.allLocalTerminal,
        latestMtimeMs: info.latestMtimeMs,
      })
    }
  }

  return { scannedStores, candidates }
}

interface BoardLineageVerdict {
  readonly eligible: boolean
  readonly code?: string | undefined
  readonly reason?: string | undefined
  readonly boardDisposition: BoardThreadDisposition | 'missing'
}

function evaluateBoardLineage(
  threadKey: string,
  threads: readonly BoardThreadSummary[],
  opts: {
    readonly allowMissingWithFilter: boolean
    readonly nowMs: number
    readonly consumptionGraceMs: number
  },
): BoardLineageVerdict {
  const bySafeId = new Map<string, BoardThreadSummary>()
  const childrenBySafeParent = new Map<string, BoardThreadSummary[]>()

  for (const thread of threads) {
    const safeId = safeThreadKey(thread.threadId)
    bySafeId.set(safeId, thread)
    if (thread.predecessorThreadId) {
      const parentSafe = safeThreadKey(thread.predecessorThreadId)
      const list = childrenBySafeParent.get(parentSafe)
      if (list) list.push(thread)
      else childrenBySafeParent.set(parentSafe, [thread])
    }
  }

  const root = bySafeId.get(threadKey)

  // Collect transitive descendants of `threadKey` (even if root was pruned,
  // any successor referencing `threadKey` blocks disposal).
  const descendants: BoardThreadSummary[] = []
  const visited = new Set<string>([threadKey])
  const queue: string[] = [threadKey]
  while (queue.length > 0) {
    const current = queue.shift()!
    const children = childrenBySafeParent.get(current) ?? []
    for (const child of children) {
      const childSafe = safeThreadKey(child.threadId)
      if (!visited.has(childSafe)) {
        visited.add(childSafe)
        descendants.push(child)
        queue.push(childSafe)
      }
    }
  }

  const checkThreadSettled = (
    thread: BoardThreadSummary,
    isSuccessor: boolean,
  ): {
    readonly ok: boolean
    readonly code?: string
    readonly reason?: string
  } => {
    if (SETTLED_DISPOSITIONS.has(thread.disposition)) {
      return { ok: true }
    }
    if (thread.disposition === 'consumed') {
      const updatedMs = Date.parse(thread.updatedAt)
      if (
        Number.isFinite(updatedMs) &&
        opts.nowMs - updatedMs >= opts.consumptionGraceMs
      ) {
        return { ok: true }
      }
      return {
        ok: false,
        code: 'within_consumption_grace',
        reason: `Board thread ${thread.threadId} was consumed within the 60m read-to-settle grace window.`,
      }
    }
    return {
      ok: false,
      code: isSuccessor ? 'board_successor_active' : 'board_thread_active',
      reason: isSuccessor
        ? `Linked successor Board thread ${thread.threadId} is still ${thread.disposition}.`
        : `Board thread ${thread.threadId} is still ${thread.disposition}.`,
    }
  }

  for (const child of descendants) {
    const verdict = checkThreadSettled(child, true)
    if (!verdict.ok) {
      return {
        eligible: false,
        code: verdict.code,
        reason: verdict.reason,
        boardDisposition: root?.disposition ?? 'missing',
      }
    }
  }

  if (!root) {
    if (opts.allowMissingWithFilter) {
      return {
        eligible: true,
        boardDisposition: 'missing',
      }
    }
    return {
      eligible: false,
      code: 'board_state_missing',
      reason:
        'Board thread record not found; pass --dead-cwd-only or --older-than after verifying no active successor.',
      boardDisposition: 'missing',
    }
  }

  const rootVerdict = checkThreadSettled(root, false)
  if (!rootVerdict.ok) {
    return {
      eligible: false,
      code: rootVerdict.code,
      reason: rootVerdict.reason,
      boardDisposition: root.disposition,
    }
  }

  return {
    eligible: true,
    boardDisposition: root.disposition,
  }
}

async function defaultInvokeActionDispose(req: {
  readonly actionStore: string
  readonly action: ActionRef
  readonly dryRun: boolean
  readonly allowRestartedProfile: boolean
  readonly binaryPath?: string | undefined
}): Promise<ActionDisposeReply> {
  const binaryPath = await resolveGladeWorkerBinary({
    explicitPath: req.binaryPath,
  })
  const dir = await mkdtemp(join(tmpdir(), 'glade-dispose-'))
  try {
    const reqPath = join(dir, 'dispose-req.json')
    await writeFile(
      reqPath,
      JSON.stringify({
        action: req.action,
        dryRun: req.dryRun,
        allowRestartedProfile: req.allowRestartedProfile,
      }),
      { mode: 0o600 },
    )
    const res = await runSubprocess(
      binaryPath,
      ['action', 'dispose', req.actionStore, reqPath],
      { env: process.env },
    )
    const trimmed = res.stdout.trim()
    if (trimmed.length > 0) {
      try {
        return JSON.parse(trimmed) as ActionDisposeReply
      } catch {
        // Fall through to error handling below.
      }
    }
    return {
      status: 'skipped',
      code: 'worker_dispose_failed',
      reason:
        res.stderr.trim() ||
        trimmed ||
        `glade-worker action dispose exited with code ${String(res.code)}`,
    }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * Conservative, AHP-only garbage collector (dry-run by default).
 *
 * Enforces three independent predicates before disposing any session:
 * 1. Positive local creation provenance (`runs/threads/<key>/ahp-action-store`).
 * 2. Authoritative Board settlement with no live linked successor.
 * 3. Reservation-held host verification & disposal via `glade-worker action dispose`.
 *
 * Never modifies or deletes `runs/` transcript archives.
 */
export async function runAhpGc(opts: RunAhpGcOptions): Promise<GcReport> {
  const paths = resolveLocalBoardPaths(opts.rootDir)
  const apply = opts.apply === true
  if (apply) {
    const locked = await withResourceGcLock(paths.rootDir, () =>
      runAhpGcUnlocked(opts, paths.rootDir),
    )
    if (!locked.acquired) {
      throw new Error(
        'Another glade-board gc or supervisor reaper pass holds resources/.gc.lock; retry shortly.',
      )
    }
    return locked.value
  }
  return runAhpGcUnlocked(opts, paths.rootDir)
}

async function runAhpGcUnlocked(
  opts: RunAhpGcOptions,
  resolvedRootDir: string,
): Promise<GcReport> {
  const runsDir = join(resolvedRootDir, 'runs')
  const apply = opts.apply === true
  const deadCwdOnly = opts.deadCwdOnly === true
  const allowRestartedProfile = opts.allowRestartedProfile === true
  const nowMs = opts.nowMs ?? Date.now()
  const consumptionGraceMs =
    opts.consumptionGraceMs ?? DEFAULT_CONSUMPTION_GRACE_MS
  const invokeDispose = opts.invokeDispose ?? defaultInvokeActionDispose

  const { scannedStores, candidates } =
    await discoverLocalAhpCandidates(runsDir)
  const boardThreads = await opts.loadBoardThreads()
  const boardConnected = boardThreads !== null

  const results: GcCandidateResult[] = []
  let actionableHandled = 0

  for (const candidate of candidates) {
    if (deadCwdOnly && candidate.workspaceExists) {
      results.push({
        threadKey: candidate.threadKey,
        session: candidate.session,
        workspace: candidate.workspace,
        workspaceExists: candidate.workspaceExists,
        status: 'skipped',
        code: 'workspace_still_exists',
        reason:
          'Filtered out by --dead-cwd-only (workspace directory still exists).',
      })
      continue
    }

    if (
      opts.olderThanMs !== undefined &&
      nowMs - candidate.latestMtimeMs < opts.olderThanMs
    ) {
      results.push({
        threadKey: candidate.threadKey,
        session: candidate.session,
        workspace: candidate.workspace,
        workspaceExists: candidate.workspaceExists,
        status: 'skipped',
        code: 'newer_than_threshold',
        reason: 'Filtered out by --older-than threshold.',
      })
      continue
    }

    if (!candidate.allLocalTerminal) {
      results.push({
        threadKey: candidate.threadKey,
        session: candidate.session,
        workspace: candidate.workspace,
        workspaceExists: candidate.workspaceExists,
        status: 'skipped',
        code: 'non_terminal_action',
        reason:
          'Local action journal has at least one non-terminal or uncertain action.',
      })
      continue
    }

    if (!boardConnected) {
      results.push({
        threadKey: candidate.threadKey,
        session: candidate.session,
        workspace: candidate.workspace,
        workspaceExists: candidate.workspaceExists,
        status: 'skipped',
        code: 'board_unreachable',
        reason:
          'Authoritative Board state is unreachable; skipping disposal to avoid touching active threads.',
      })
      continue
    }

    const lineage = evaluateBoardLineage(candidate.threadKey, boardThreads, {
      allowMissingWithFilter: deadCwdOnly || opts.olderThanMs !== undefined,
      nowMs,
      consumptionGraceMs,
    })
    if (!lineage.eligible) {
      results.push({
        threadKey: candidate.threadKey,
        session: candidate.session,
        workspace: candidate.workspace,
        workspaceExists: candidate.workspaceExists,
        status: 'skipped',
        code: lineage.code,
        reason: lineage.reason,
        boardDisposition: lineage.boardDisposition,
      })
      continue
    }

    if (opts.limit !== undefined && actionableHandled >= opts.limit) {
      results.push({
        threadKey: candidate.threadKey,
        session: candidate.session,
        workspace: candidate.workspace,
        workspaceExists: candidate.workspaceExists,
        status: 'skipped',
        code: 'limit_reached',
        reason: `Skipped because --limit ${String(opts.limit)} was reached.`,
        boardDisposition: lineage.boardDisposition,
      })
      continue
    }

    const reply = await invokeDispose({
      actionStore: candidate.actionStore,
      action: candidate.anchor,
      dryRun: !apply,
      allowRestartedProfile,
      binaryPath: opts.binaryPath,
    })

    if (reply.status === 'eligible' || reply.status === 'disposed') {
      actionableHandled += 1
    }

    results.push({
      threadKey: candidate.threadKey,
      session: candidate.session,
      workspace: candidate.workspace,
      workspaceExists: candidate.workspaceExists,
      status: reply.status,
      code: reply.code,
      reason: reply.reason,
      restartedProfile: reply.restartedProfile,
      boardDisposition: lineage.boardDisposition,
    })
  }

  let eligible = 0
  let disposed = 0
  let alreadyDisposed = 0
  let notFound = 0
  let skipped = 0
  const skipBreakdown: Record<string, number> = {}

  for (const r of results) {
    if (r.status === 'eligible') eligible += 1
    else if (r.status === 'disposed') disposed += 1
    else if (r.status === 'already-disposed') alreadyDisposed += 1
    else if (r.status === 'not-found') notFound += 1
    else {
      skipped += 1
      const key = r.code ?? 'unknown'
      skipBreakdown[key] = (skipBreakdown[key] ?? 0) + 1
    }
  }

  return {
    mode: apply ? 'apply' : 'dry-run',
    rootDir: resolvedRootDir,
    runsDir,
    filters: {
      deadCwdOnly,
      olderThanMs: opts.olderThanMs,
      allowRestartedProfile,
      limit: opts.limit,
    },
    boardConnected,
    scannedStores,
    scannedSessions: candidates.length,
    counts: {
      eligible,
      disposed,
      alreadyDisposed,
      notFound,
      skipped,
    },
    skipBreakdown,
    results,
  }
}

export function formatGcReport(report: GcReport): string {
  const lines: string[] = []
  lines.push(
    `glade-board gc (${report.mode}, AHP-only) — scanned ${String(report.scannedSessions)} session(s) across ${String(report.scannedStores)} store(s)`,
  )
  lines.push(
    `  Board state: ${report.boardConnected ? 'connected' : 'unreachable (fail-closed)'}`,
  )
  if (report.mode === 'dry-run') {
    lines.push(
      `  Eligible: ${String(report.counts.eligible)} | Already disposed: ${String(report.counts.alreadyDisposed)} | Not found on host: ${String(report.counts.notFound)} | Skipped: ${String(report.counts.skipped)}`,
    )
  } else {
    lines.push(
      `  Disposed: ${String(report.counts.disposed)} | Already disposed: ${String(report.counts.alreadyDisposed)} | Not found on host: ${String(report.counts.notFound)} | Skipped: ${String(report.counts.skipped)}`,
    )
  }

  const skipEntries = Object.entries(report.skipBreakdown).sort(
    (a, b) => b[1] - a[1],
  )
  if (skipEntries.length > 0) {
    lines.push('  Skip reasons:')
    for (const [code, count] of skipEntries) {
      lines.push(`    - ${code}: ${String(count)}`)
    }
  }

  if (
    !report.filters.allowRestartedProfile &&
    (report.skipBreakdown['editor_instance_restarted'] ?? 0) > 0
  ) {
    lines.push(
      '  Tip: legacy sessions whose VS Code instance restarted on the same CLI & profile can be dry-run verified with --allow-restarted-profile.',
    )
  }

  if (report.mode === 'dry-run' && report.counts.eligible > 0) {
    lines.push(
      '  Dry-run only — no host sessions were modified. Re-run with --apply during a quiescent window to dispose eligible sessions (runs/ transcripts are preserved).',
    )
  } else if (report.mode === 'apply') {
    lines.push(
      '  Note: local readable transcripts under runs/ were preserved intact.',
    )
  }

  return lines.join('\n')
}
