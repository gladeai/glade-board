import type { Board as VercelBoard } from '@vercel/board'
import {
  claimedNativeCancelReason,
  MAX_TAINT_SOURCES,
  type AssignmentOrigin,
  type AssignmentReviewer,
  type ReviewDecision,
  type TranscriptTaintV1,
} from '@gladeai/glade-board-protocol/collaboration'

export type BoardThreadDisposition =
  | 'accepted'
  | 'rejected'
  | 'needs_followup'
  | 'consumed'
  | 'canceled_by_coordinator'
  | 'canceled_externally'
  | 'cancellation_pending'
  | 'worker_failed'
  | 'outstanding'

export type BoardThreadCancelOrigin = 'coordinator' | 'external'

export interface BoardThreadSummary {
  readonly threadId: string
  readonly channel: string
  readonly project: string
  readonly colleague?: string | undefined
  readonly machine?: string | undefined
  readonly workspace?: string | undefined
  readonly workspaceMode?: 'required' | 'none' | 'worktree' | undefined
  readonly origin?: AssignmentOrigin | undefined
  readonly reviewer?: AssignmentReviewer | undefined
  readonly transcriptTaint?: TranscriptTaintV1 | undefined
  readonly predecessorThreadId?: string | undefined
  readonly latestDecision?: ReviewDecision | undefined
  readonly disposition: BoardThreadDisposition
  readonly cancelOrigin?: BoardThreadCancelOrigin | undefined
  readonly state: string
  readonly blockKind?: string | undefined
  readonly replies: number
  readonly createdAt: string
  readonly updatedAt: string
  readonly headline: string
}

export interface ListBoardThreadsOptions {
  /** Logical project name (e.g. `gladeai/agent-plugins`) or channel slug. */
  readonly project?: string | undefined
  /**
   * Filter by lifecycle bucket:
   * - `'active'`: only `claimed` and `ready` tasks currently running or queued
   * - `'open'`: all non-settled tasks (`ready`, `claimed`, `blocked`, `waiting`)
   * - `'recent'`: open tasks plus recent `completed`, `failed`, and `canceled` tasks
   * - `'completed'` | `'failed'` | `'canceled'` | `'all'`
   */
  readonly state?:
    | 'active'
    | 'open'
    | 'recent'
    | 'completed'
    | 'failed'
    | 'canceled'
    | 'all'
    | undefined
  readonly limit?: number | undefined
}

export function projectChannelName(project: string): string {
  const trimmed = project.trim()
  if (trimmed.startsWith('delegation/')) return trimmed
  return `delegation/${trimmed.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`
}

function extractAssignmentMeta(msg: {
  readonly text?: unknown
  readonly blocks?: unknown
}): {
  readonly projectName?: string | undefined
  readonly colleague?: string | undefined
  readonly machine?: string | undefined
  readonly workspace?: string | undefined
  readonly workspaceMode?: 'required' | 'none' | 'worktree' | undefined
  readonly origin?: AssignmentOrigin | undefined
  readonly reviewer?: AssignmentReviewer | undefined
  readonly transcriptTaint?: TranscriptTaintV1 | undefined
  readonly predecessorThreadId?: string | undefined
} {
  const blocks = Array.isArray(msg.blocks)
    ? (msg.blocks as readonly {
        readonly schema?: unknown
        readonly data?: unknown
      }[])
    : []
  for (const b of blocks) {
    if (
      b.schema === 'glade.assignment' &&
      typeof b.data === 'object' &&
      b.data !== null
    ) {
      const data = b.data as {
        readonly origin?: {
          readonly kind?: unknown
          readonly host?: unknown
          readonly sessionId?: unknown
          readonly label?: unknown
        }
        readonly reviewer?: unknown
        readonly transcriptTaint?: {
          readonly ingestedForeignTranscript?: unknown
          readonly sources?: unknown
          readonly omittedSources?: unknown
        }
        readonly project?: {
          readonly name?: unknown
          readonly workspace?: unknown
          readonly workspaceMode?: unknown
        }
        readonly target?: {
          readonly profile?: unknown
          readonly constraints?: { readonly machine?: unknown }
        }
        readonly predecessor?: {
          readonly threadId?: unknown
        }
      }
      const origin: AssignmentOrigin | undefined =
        data.origin &&
        (data.origin.kind === 'human' || data.origin.kind === 'agent')
          ? {
              kind: data.origin.kind,
              ...(typeof data.origin.host === 'string' && data.origin.host
                ? { host: data.origin.host }
                : {}),
              ...(typeof data.origin.sessionId === 'string' &&
              data.origin.sessionId
                ? { sessionId: data.origin.sessionId }
                : {}),
              ...(typeof data.origin.label === 'string' && data.origin.label
                ? { label: data.origin.label }
                : {}),
            }
          : undefined
      const reviewer: AssignmentReviewer | undefined =
        data.reviewer === 'human' || data.reviewer === 'coordinator'
          ? data.reviewer
          : undefined
      let transcriptTaint: TranscriptTaintV1 | undefined
      if (
        data.transcriptTaint?.ingestedForeignTranscript === true &&
        Array.isArray(data.transcriptTaint.sources)
      ) {
        const validSources = data.transcriptTaint.sources
          .filter(
            (s): s is { machineId: string; host: string; nativeId: string } =>
              typeof s === 'object' &&
              s !== null &&
              typeof (s as { machineId?: unknown }).machineId === 'string' &&
              typeof (s as { host?: unknown }).host === 'string' &&
              typeof (s as { nativeId?: unknown }).nativeId === 'string',
          )
          .map((s) => ({
            machineId: s.machineId.trim(),
            host: s.host.trim(),
            nativeId: s.nativeId.trim(),
          }))
          .filter(
            (s) =>
              s.machineId.length > 0 &&
              s.host.length > 0 &&
              s.nativeId.length > 0,
          )
        const sources = validSources.slice(0, MAX_TAINT_SOURCES)
        const extraOmitted = Math.max(
          0,
          validSources.length - MAX_TAINT_SOURCES,
        )
        const baseOmitted =
          typeof data.transcriptTaint.omittedSources === 'number' &&
          Number.isInteger(data.transcriptTaint.omittedSources) &&
          data.transcriptTaint.omittedSources > 0
            ? data.transcriptTaint.omittedSources
            : 0
        const omittedSources = baseOmitted + extraOmitted
        if (sources.length > 0) {
          transcriptTaint = {
            ingestedForeignTranscript: true,
            sources,
            ...(omittedSources > 0 ? { omittedSources } : {}),
          }
        }
      }
      const colleague =
        typeof data.target?.profile === 'string' && data.target.profile.trim()
          ? data.target.profile.trim()
          : undefined
      const workspace =
        typeof data.project?.workspace === 'string' &&
        data.project.workspace.trim()
          ? data.project.workspace.trim()
          : undefined
      const predecessorThreadId =
        typeof data.predecessor?.threadId === 'string' &&
        data.predecessor.threadId.trim()
          ? data.predecessor.threadId.trim()
          : undefined
      return {
        projectName:
          typeof data.project?.name === 'string'
            ? data.project.name
            : undefined,
        ...(colleague ? { colleague } : {}),
        machine:
          typeof data.target?.constraints?.machine === 'string'
            ? data.target.constraints.machine
            : undefined,
        ...(workspace ? { workspace } : {}),
        workspaceMode:
          data.project?.workspaceMode === 'none' ||
          data.project?.workspaceMode === 'required' ||
          data.project?.workspaceMode === 'worktree'
            ? data.project.workspaceMode
            : undefined,
        ...(origin ? { origin } : {}),
        ...(reviewer ? { reviewer } : {}),
        ...(transcriptTaint ? { transcriptTaint } : {}),
        ...(predecessorThreadId ? { predecessorThreadId } : {}),
      }
    }
  }
  return {}
}

function extractLatestDeliveryMachine(
  msg: {
    readonly blocks?: unknown
  } | null,
): string | undefined {
  if (!msg || !Array.isArray(msg.blocks)) return undefined
  for (const b of msg.blocks as readonly {
    readonly schema?: unknown
    readonly data?: unknown
  }[]) {
    if (
      b.schema === 'glade.delivery' &&
      typeof b.data === 'object' &&
      b.data !== null
    ) {
      const m = (
        b.data as { readonly attested?: { readonly machine?: unknown } }
      ).attested?.machine
      if (typeof m === 'string' && m.length > 0) return m
    }
  }
  return undefined
}

function parseReviewDecision(value: unknown): ReviewDecision | undefined {
  return value === 'accepted' ||
    value === 'rejected' ||
    value === 'needs_followup'
    ? value
    : undefined
}

function extractLatestDecision(
  labels: Readonly<Record<string, string>> | undefined,
  last: { readonly blocks?: unknown } | null,
): ReviewDecision | undefined {
  const fromLabel = parseReviewDecision(labels?.['glade.decision'])
  if (fromLabel) return fromLabel
  if (!last || !Array.isArray(last.blocks)) return undefined
  for (const b of last.blocks as readonly {
    readonly schema?: unknown
    readonly data?: unknown
  }[]) {
    if (
      b.schema === 'glade.review' &&
      typeof b.data === 'object' &&
      b.data !== null
    ) {
      const decision = parseReviewDecision(
        (b.data as { readonly decision?: unknown }).decision,
      )
      if (decision) return decision
    }
  }
  return undefined
}

interface SummaryAuthor {
  readonly actor?: string | undefined
  readonly principal?: string | undefined
  readonly profile?: string | null | undefined
}

interface SummaryBlock {
  readonly schema?: unknown
  readonly version?: unknown
  readonly data?: unknown
}

function sameSummaryAuthor(
  a: SummaryAuthor | undefined,
  b: SummaryAuthor | undefined,
): boolean {
  const aPrincipal = a?.principal ?? a?.actor ?? ''
  const bPrincipal = b?.principal ?? b?.actor ?? ''
  const aActor = a?.actor ?? aPrincipal
  const bActor = b?.actor ?? bPrincipal
  const aProfile = a?.profile ?? null
  const bProfile = b?.profile ?? null
  return Boolean(
    aPrincipal &&
    aActor &&
    aPrincipal !== 'unknown' &&
    aPrincipal === bPrincipal &&
    aActor === bActor &&
    aProfile === bProfile,
  )
}

function matchesSummaryOrigin(
  origin: AssignmentOrigin | undefined,
  caller: { readonly host?: unknown; readonly sessionId?: unknown } | undefined,
): boolean {
  const host = typeof caller?.host === 'string' ? caller.host.trim() : ''
  const sessionId =
    typeof caller?.sessionId === 'string' ? caller.sessionId.trim() : ''
  return Boolean(
    host &&
    sessionId &&
    origin?.host?.toLowerCase() === host.toLowerCase() &&
    origin.sessionId === sessionId,
  )
}

function extractVerifiedCancel(
  rootBy: SummaryAuthor | undefined,
  meta: {
    readonly origin?: AssignmentOrigin | undefined
    readonly reviewer?: AssignmentReviewer | undefined
  },
  last: {
    readonly id: string
    readonly by?: SummaryAuthor | undefined
    readonly noSync?: boolean | undefined
    readonly blocks?: unknown
  } | null,
):
  | {
      readonly messageId: string
      readonly assignmentId: string
      readonly previousState: 'ready' | 'claimed' | 'blocked'
      readonly reason: string
    }
  | undefined {
  if (!last || !last.noSync || !Array.isArray(last.blocks)) return undefined
  if (meta.reviewer !== 'coordinator' || meta.origin?.kind !== 'agent') {
    return undefined
  }
  if (!sameSummaryAuthor(rootBy, last.by)) return undefined
  for (const b of last.blocks as readonly SummaryBlock[]) {
    if (
      b.schema === 'glade.cancel' &&
      (b.version === undefined || b.version === 1 || b.version === 2) &&
      typeof b.data === 'object' &&
      b.data !== null
    ) {
      const data = b.data as {
        readonly assignmentId?: unknown
        readonly reason?: unknown
        readonly previousState?: unknown
        readonly previousBlockKind?: unknown
        readonly coordinator?: {
          readonly host?: unknown
          readonly sessionId?: unknown
        }
      }
      if (
        typeof data.assignmentId !== 'string' ||
        data.assignmentId.trim().length === 0
      ) {
        continue
      }
      if (typeof data.reason !== 'string' || data.reason.trim().length === 0) {
        continue
      }
      const previousState =
        data.previousState === 'ready' ||
        data.previousState === 'claimed' ||
        data.previousState === 'blocked'
          ? data.previousState
          : undefined
      const validPrevious =
        previousState === 'ready' || previousState === 'claimed'
          ? !data.previousBlockKind
          : previousState === 'blocked' &&
            typeof data.previousBlockKind === 'string' &&
            data.previousBlockKind.length > 0
      if (!previousState || !validPrevious) continue
      if (!matchesSummaryOrigin(meta.origin, data.coordinator)) continue
      return {
        messageId: last.id,
        assignmentId: data.assignmentId,
        previousState,
        reason: data.reason,
      }
    }
  }
  return undefined
}

function extractLatestVerdictOutcome(
  last: { readonly blocks?: unknown } | null,
): string | undefined {
  if (!last || !Array.isArray(last.blocks)) return undefined
  for (const b of last.blocks as readonly SummaryBlock[]) {
    if (
      b.schema === 'glade.verdict' &&
      (b.version === undefined || b.version === 1) &&
      typeof b.data === 'object' &&
      b.data !== null
    ) {
      const outcome = (b.data as { readonly outcome?: unknown }).outcome
      if (typeof outcome === 'string') return outcome
    }
  }
  return undefined
}

function hasReceiptBlock(last: { readonly blocks?: unknown } | null): boolean {
  if (!last || !Array.isArray(last.blocks)) return false
  for (const b of last.blocks as readonly SummaryBlock[]) {
    if (
      b.schema === 'glade.receipt' &&
      (b.version === undefined || b.version === 1) &&
      typeof b.data === 'object' &&
      b.data !== null
    ) {
      return true
    }
  }
  return false
}

function deriveSummaryDisposition(input: {
  readonly task: {
    readonly state: string
    readonly blocked?:
      | {
          readonly kind?: string | null | undefined
          readonly reason?: string | null | undefined
        }
      | null
      | undefined
    readonly result?: string | null | undefined
    readonly reason?: string | null | undefined
  }
  readonly rootBy: SummaryAuthor | undefined
  readonly meta: {
    readonly origin?: AssignmentOrigin | undefined
    readonly reviewer?: AssignmentReviewer | undefined
  }
  readonly last: {
    readonly id: string
    readonly by?: SummaryAuthor | undefined
    readonly noSync?: boolean | undefined
    readonly blocks?: unknown
  } | null
  readonly latestDecision: ReviewDecision | undefined
}): {
  readonly disposition: BoardThreadDisposition
  readonly cancelOrigin?: BoardThreadCancelOrigin | undefined
} {
  const { task, rootBy, meta, last, latestDecision } = input
  const verifiedCancel = extractVerifiedCancel(rootBy, meta, last)

  if (task.state === 'canceled') {
    const expectedReason = verifiedCancel
      ? verifiedCancel.previousState === 'claimed'
        ? claimedNativeCancelReason(
            verifiedCancel.assignmentId,
            verifiedCancel.reason,
          )
        : `[glade.cancel@1:${verifiedCancel.messageId}] ${verifiedCancel.reason}`
      : undefined
    if (expectedReason && task.reason === expectedReason) {
      return {
        disposition: 'canceled_by_coordinator',
        cancelOrigin: 'coordinator',
      }
    }
    return {
      disposition: 'canceled_externally',
      cancelOrigin: 'external',
    }
  }

  if (
    task.blocked?.kind === 'cancel_pending' ||
    (task.state === 'blocked' && verifiedCancel !== undefined)
  ) {
    return {
      disposition: 'cancellation_pending',
      cancelOrigin: 'coordinator',
    }
  }

  if (latestDecision) {
    return { disposition: latestDecision }
  }

  const latestVerdictOutcome = extractLatestVerdictOutcome(last)
  if (
    task.state === 'failed' ||
    latestVerdictOutcome === 'failed' ||
    latestVerdictOutcome === 'constraint_mismatch'
  ) {
    return { disposition: 'worker_failed' }
  }

  if (
    hasReceiptBlock(last) ||
    (task.state === 'completed' && task.result === 'Consumed via board_inspect')
  ) {
    return { disposition: 'consumed' }
  }

  return { disposition: 'outstanding' }
}

function extractHeadline(text: unknown, fallbackId: string): string {
  if (typeof text !== 'string') return `Board #${fallbackId}`
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith('```'))
  if (!line) return `Board #${fallbackId}`
  return line.length > 100 ? `${line.slice(0, 97)}...` : line
}

/**
 * List delegation threads from a `@vercel/board` instance so any host (MCP
 * caller, `glade-board status`, or another machine) can see active work and
 * recent handoffs on a project without polling individual thread IDs.
 */
export async function listBoardThreads(
  board: VercelBoard,
  opts: ListBoardThreadsOptions = {},
): Promise<readonly BoardThreadSummary[]> {
  const channel = opts.project
    ? projectChannelName(opts.project)
    : 'delegation/'
  const mode = opts.state ?? 'open'
  const limit = Math.max(1, Math.min(opts.limit ?? 20, 50))

  const queries: Promise<{
    readonly tasks?: readonly {
      readonly message: {
        readonly id: string
        readonly channel: string
        readonly text?: string
        readonly labels?: Readonly<Record<string, string>>
        readonly blocks?: unknown
        readonly by?: SummaryAuthor
        readonly createdAt: string
        readonly editedAt?: string | null
        readonly task?: {
          readonly state?: string
          readonly for?: string | null
          readonly blocked?: {
            readonly kind?: string | null
            readonly reason?: string | null
          } | null
          readonly result?: string | null
          readonly reason?: string | null
        } | null
      }
      readonly replies: number
      readonly last: {
        readonly id: string
        readonly by?: SummaryAuthor
        readonly noSync?: boolean
        readonly blocks?: unknown
        readonly createdAt: string
        readonly editedAt?: string | null
      } | null
    }[]
  }>[] = []

  if (mode === 'recent') {
    queries.push(
      board.tasks.list({ channel, state: 'open', limit, latest: true }),
      board.tasks.list({
        channel,
        state: 'completed',
        limit: Math.min(limit, 15),
        latest: true,
      }),
      board.tasks.list({
        channel,
        state: 'canceled',
        limit: Math.min(limit, 10),
        latest: true,
      }),
      board.tasks.list({
        channel,
        state: 'failed',
        limit: Math.min(limit, 10),
        latest: true,
      }),
    )
  } else if (mode === 'active') {
    queries.push(
      board.tasks.list({ channel, state: 'claimed', limit, latest: true }),
      board.tasks.list({ channel, state: 'ready', limit, latest: true }),
    )
  } else {
    queries.push(
      board.tasks.list({ channel, state: mode, limit, latest: true }),
    )
  }

  const pages = await Promise.all(queries)
  const seen = new Set<string>()
  const out: BoardThreadSummary[] = []

  for (const page of pages) {
    for (const entry of page.tasks ?? []) {
      const msg = entry.message
      if (
        !msg.channel.startsWith('delegation/') ||
        msg.channel === 'delegation/workers' ||
        msg.channel === 'delegation/policies'
      ) {
        continue
      }
      if (seen.has(msg.id)) continue
      seen.add(msg.id)

      const task = msg.task
      if (!task?.state) continue
      const meta = extractAssignmentMeta(msg)
      const latest = entry.last ?? msg
      const machine =
        extractLatestDeliveryMachine(entry.last) ??
        meta.machine ??
        msg.labels?.['glade.machine']
      const taskColleague =
        typeof task.for === 'string' ? task.for.split('+').at(-1) : undefined
      // Completed/settled tasks are reassigned to `+coordinator` on Board; prefer the
      // assigned colleague profile from the root `glade.assignment` block when available.
      const colleague =
        taskColleague && taskColleague !== 'coordinator'
          ? taskColleague
          : (meta.colleague ?? taskColleague)
      const latestDecision = extractLatestDecision(msg.labels, entry.last)
      const { disposition, cancelOrigin } = deriveSummaryDisposition({
        task: {
          state: task.state,
          blocked: task.blocked,
          result: task.result,
          reason: task.reason,
        },
        rootBy: msg.by,
        meta,
        last: entry.last,
        latestDecision,
      })
      const updatedAt = latest.editedAt ?? latest.createdAt ?? msg.createdAt

      out.push({
        threadId: msg.id,
        channel: msg.channel,
        project: meta.projectName ?? msg.channel.replace(/^delegation\//, ''),
        ...(colleague ? { colleague } : {}),
        ...(machine ? { machine } : {}),
        ...(meta.workspace ? { workspace: meta.workspace } : {}),
        ...(meta.workspaceMode ? { workspaceMode: meta.workspaceMode } : {}),
        ...(meta.origin ? { origin: meta.origin } : {}),
        ...(meta.reviewer ? { reviewer: meta.reviewer } : {}),
        ...(meta.transcriptTaint
          ? { transcriptTaint: meta.transcriptTaint }
          : {}),
        ...(meta.predecessorThreadId
          ? { predecessorThreadId: meta.predecessorThreadId }
          : {}),
        ...(latestDecision ? { latestDecision } : {}),
        disposition,
        ...(cancelOrigin ? { cancelOrigin } : {}),
        state: task.state,
        ...(task.blocked?.kind ? { blockKind: task.blocked.kind } : {}),
        replies: entry.replies,
        createdAt: msg.createdAt,
        updatedAt,
        headline: extractHeadline(msg.text, msg.id),
      })
    }
  }

  return out
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit)
}
