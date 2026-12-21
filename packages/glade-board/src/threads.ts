import type { Board as VercelBoard } from '@vercel/board'
import type {
  AssignmentOrigin,
  AssignmentReviewer,
  ReviewDecision,
} from '@gladeai/glade-board-protocol/collaboration'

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
  readonly predecessorThreadId?: string | undefined
  readonly latestDecision?: ReviewDecision | undefined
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
        readonly createdAt: string
        readonly editedAt?: string | null
        readonly task?: {
          readonly state?: string
          readonly for?: string | null
          readonly blocked?: { readonly kind?: string | null } | null
        } | null
      }
      readonly replies: number
      readonly last: {
        readonly id: string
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
        ...(meta.predecessorThreadId
          ? { predecessorThreadId: meta.predecessorThreadId }
          : {}),
        ...(latestDecision ? { latestDecision } : {}),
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
