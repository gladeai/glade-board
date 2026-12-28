import {
  defineProtocol,
  protocolBoardSchemas,
  type ProtocolSchema,
} from './protocol.ts'

// ---------------------------------------------------------------------------
// Core portable SessionProvider contracts (RFC 0006, browser-safe)
// ---------------------------------------------------------------------------

export interface SessionRef {
  readonly machineId: string
  readonly host: string
  readonly nativeId: string
}

export type SessionStatus = 'running' | 'awaiting_input' | 'failed' | 'idle'

export type SessionOriginKind =
  | 'interactive'
  | 'side_chat'
  | 'delegated_worker'
  | 'subagent'
  | 'probe'

export type SessionForkKind =
  | 'side_chat'
  | 'bootstrap'
  | 'subagent'
  | 'delegate'

export interface LocalSessionRef {
  readonly host: string
  readonly nativeId: string
  readonly machineId?: string | undefined
}

export interface LocalSessionLineage {
  readonly parentRef?: LocalSessionRef | undefined
  readonly continuedFromRef?: LocalSessionRef | undefined
  readonly forkKind?: SessionForkKind | undefined
}

export interface SessionLineage {
  readonly parentRef?: SessionRef | undefined
  readonly continuedFromRef?: SessionRef | undefined
  readonly forkKind?: SessionForkKind | undefined
}

export interface SessionCapabilities {
  readonly transcript: boolean
  readonly stream: boolean
  readonly reply: boolean
  readonly approvals: boolean
  readonly archive?: boolean | undefined
}

export interface LocalSessionMetadata {
  readonly cwd?: string | undefined
  readonly workspacePaths?: readonly string[] | undefined
  readonly nativeHref?: string | undefined
}

export interface LocalSessionSummary {
  readonly host: string
  readonly nativeId: string
  readonly hostLabel: string
  readonly title: string
  readonly project?: string | undefined
  readonly status: SessionStatus
  readonly statusDetail?: string | undefined
  readonly updatedAt: string
  readonly createdAt?: string | undefined
  readonly model?: string | undefined
  readonly summary?: string | undefined
  readonly capabilities: SessionCapabilities
  /** Explicit origin classification to suppress non-interactive worker/subagent noise. */
  readonly originKind?: SessionOriginKind | undefined
  readonly nonInteractive?: boolean | undefined
  /** Cross-harness continuation and fork lineage (sideChat, /bootstrap-*, subagent). */
  readonly lineage?: LocalSessionLineage | undefined
  /** Duration in ms of the most recent completed assistant turn (when observable). */
  readonly lastTurnDurationMs?: number | undefined
  /** Consecutive error/retry count since the latest user prompt (when observable). */
  readonly errorRetryCount?: number | undefined
  /** Strictly machine-local; must be stripped before publishing onto Board. */
  readonly local?: LocalSessionMetadata | undefined
}

export interface SessionSummary extends Omit<
  LocalSessionSummary,
  'host' | 'nativeId' | 'lineage'
> {
  readonly ref: SessionRef
  readonly lineage?: SessionLineage | undefined
}

export type WireSessionSummary = Omit<SessionSummary, 'local'>

export type TranscriptTurnRole =
  | 'user'
  | 'assistant'
  | 'system'
  | 'activity'
  | 'work'
  | 'question'

export interface QuestionPromptItem {
  readonly question: string
  readonly options: readonly string[]
  readonly multiSelect?: boolean | undefined
  readonly answer?: string | undefined
}

export interface QuestionBlockMeta {
  readonly pending: boolean
  readonly items: readonly QuestionPromptItem[]
}

export interface WorkStepSummary {
  readonly id: string
  readonly kind: 'focus' | 'edit' | 'read' | 'command' | 'subagent' | 'tool'
  readonly label: string
  readonly detail?: string | undefined
  readonly at: string
}

export interface ChecklistStep {
  readonly title: string
  readonly status: 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed'
}

export interface WorkBlockMeta {
  /** Human-readable headline (e.g. Antigravity update_focus phrase or tool rollup). */
  readonly headline: string
  readonly startedAt: string
  readonly endedAt?: string | undefined
  readonly stepCount: number
  readonly steps: readonly WorkStepSummary[]
  readonly checklist?: readonly ChecklistStep[] | undefined
}

export interface UserQuoteSegment {
  readonly quote?: string | undefined
  readonly text: string
}

export interface TranscriptTurn {
  readonly id: string
  readonly role: TranscriptTurnRole
  readonly author: string
  readonly at: string
  readonly text: string
  readonly status?: 'running' | 'completed' | 'failed' | undefined
  readonly work?: WorkBlockMeta | undefined
  /** Structured ask_question prompt + optional user answer. */
  readonly question?: QuestionBlockMeta | undefined
  /** Structured user reply segments when a turn replies inline to one or more @[Quote] blocks. */
  readonly segments?: readonly UserQuoteSegment[] | undefined
  readonly meta?:
    | {
        readonly command?: string | undefined
        readonly exitCode?: number | null | undefined
        readonly threadId?: string | undefined
        readonly colleague?: string | undefined
      }
    | undefined
}

export interface LocalTranscriptPage {
  readonly host: string
  readonly nativeId: string
  readonly turns: readonly TranscriptTurn[]
  readonly totalTurns?: number | undefined
  readonly hasMore: boolean
  readonly nextCursor?: string | undefined
  readonly tailCursor?: string | undefined
  readonly truncated?: boolean | undefined
  readonly updatedAt: string
}

export interface TranscriptPage extends Omit<
  LocalTranscriptPage,
  'host' | 'nativeId'
> {
  readonly ref: SessionRef
}

export type TranscriptResult<P = TranscriptPage> =
  | { readonly status: 'ok'; readonly page: P }
  | { readonly status: 'not_found' }
  | { readonly status: 'refused'; readonly reason: string }
  | { readonly status: 'offline'; readonly reason: string }
  | { readonly status: 'error'; readonly reason: string }

export interface ProviderDiagnostic {
  readonly source: string
  readonly code: 'unavailable' | 'locked' | 'timeout' | 'error'
  readonly message: string
}

export interface ListSessionsOptions {
  readonly maxAgeMs?: number | undefined
  readonly limit?: number | undefined
  readonly nowMs?: number | undefined
}

export interface ReadTranscriptOptions {
  readonly limit?: number | undefined
  readonly before?: string | undefined
  readonly after?: string | undefined
  readonly includeActivity?: boolean | undefined
}

export interface SessionProvider {
  readonly host: string
  readonly hostLabel: string
  readonly capabilities: SessionCapabilities

  listSessions(
    options?: ListSessionsOptions,
  ): Promise<readonly LocalSessionSummary[]>
  readTranscript(
    nativeId: string,
    options?: ReadTranscriptOptions,
  ): Promise<TranscriptResult<LocalTranscriptPage>>

  archiveSession?(nativeId: string, archived: boolean): Promise<void>
}

export interface SessionRegistry {
  readonly machineId: string
  listSessions(options?: ListSessionsOptions): Promise<{
    readonly sessions: readonly SessionSummary[]
    readonly diagnostics: readonly ProviderDiagnostic[]
  }>
  readTranscript(
    refOrHost: SessionRef | string,
    nativeIdOrOptions?: string | ReadTranscriptOptions,
    options?: ReadTranscriptOptions,
  ): Promise<TranscriptResult>
}

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

export function isCanonicalRepoSlug(
  value: string | undefined,
): value is string {
  return typeof value === 'string' && REPO_SLUG_RE.test(value.trim())
}

/**
 * Strip machine-local paths/URIs before publishing a SessionSummary onto a shared Board channel.
 * When `tier === 'summaries'`, also withholds free-text `summary` and `statusDetail` and
 * replaces non-`org/repo` directory basenames with the fixed `hostLabel`.
 */
export function redactSessionSummaryForWire(
  summary: SessionSummary,
  options?: { readonly tier?: 'summaries' | 'transcripts' | undefined },
): WireSessionSummary {
  const { local: _local, ...wire } = summary
  if (options?.tier === 'summaries') {
    const {
      summary: _freeSummary,
      statusDetail: _statusDetail,
      ...tiered
    } = wire
    return {
      ...tiered,
      project: isCanonicalRepoSlug(wire.project)
        ? wire.project.trim()
        : wire.hostLabel,
    }
  }
  return wire
}

function parseIndexCursor(cursor: string): number | null {
  const m = cursor.match(/^idx:(\d+)$/)
  if (!m) return null
  const n = Number(m[1])
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

/**
 * Slice a full oldest->newest turn array using start-anchored `idx:<n>` cursors so
 * backward pagination (`before`) stays stable as live turns append, and forward
 * incremental polling (`after`) fetches only newly appended turns.
 */
export function paginateLocalTranscriptTurns(
  host: string,
  nativeId: string,
  allTurns: readonly TranscriptTurn[],
  updatedAt: string,
  options?: ReadTranscriptOptions,
): TranscriptResult<LocalTranscriptPage> {
  const limit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 40)))

  if (options?.after !== undefined) {
    const start = parseIndexCursor(options.after)
    if (start === null) {
      return { status: 'error', reason: 'Invalid "after" cursor.' }
    }
    const clampedStart = Math.min(start, allTurns.length)
    const end = Math.min(allTurns.length, clampedStart + limit)
    const turns = allTurns.slice(clampedStart, end)
    return {
      status: 'ok',
      page: {
        host,
        nativeId,
        turns,
        totalTurns: allTurns.length,
        hasMore: clampedStart > 0,
        ...(clampedStart > 0 ? { nextCursor: `idx:${clampedStart}` } : {}),
        tailCursor: `idx:${end}`,
        updatedAt,
      },
    }
  }

  let end = allTurns.length
  if (options?.before !== undefined) {
    const parsed = parseIndexCursor(options.before)
    if (parsed === null) {
      return { status: 'error', reason: 'Invalid "before" cursor.' }
    }
    end = Math.min(end, parsed)
  }
  const start = Math.max(0, end - limit)
  const turns = allTurns.slice(start, end)
  const hasMore = start > 0
  return {
    status: 'ok',
    page: {
      host,
      nativeId,
      turns,
      totalTurns: allTurns.length,
      hasMore,
      ...(hasMore ? { nextCursor: `idx:${start}` } : {}),
      tailCursor: `idx:${end}`,
      updatedAt,
    },
  }
}

// ---------------------------------------------------------------------------
// Isolated `sessions/` wire protocol frames (RFC 0006)
// ---------------------------------------------------------------------------

export const SESSIONS_PRESENCE_CHANNEL = 'sessions/presence' as const
export const SESSIONS_RPC_CHANNEL = 'sessions/rpc' as const
export const SESSIONS_TRIAGE_CHANNEL = 'sessions/triage' as const
export const SESSIONS_FOCUS_DECK_CHANNEL = 'sessions/focus-deck' as const

export const GLADE_SESSIONS_SCHEMA = 'glade.sessions@1' as const
export const GLADE_SESSION_TRANSCRIPT_REQUEST_SCHEMA =
  'glade.session-transcript-request@1' as const
export const GLADE_SESSION_TRANSCRIPT_PAGE_SCHEMA =
  'glade.session-transcript-page@1' as const
export const GLADE_SESSION_TRIAGE_SCHEMA = 'glade.session-triage@1' as const
export const GLADE_FOCUS_DECK_SCHEMA = 'glade.focus-deck@1' as const

export type SessionShareMode = 'off' | 'summaries' | 'transcripts'

export const SESSION_READER_PROFILE = 'session-reader' as const

const SESSION_SHARE_ORDER: Readonly<Record<SessionShareMode, number>> = {
  off: 0,
  summaries: 1,
  transcripts: 2,
}

export function minSessionShareMode(
  a: SessionShareMode,
  b: SessionShareMode,
): SessionShareMode {
  return SESSION_SHARE_ORDER[a] <= SESSION_SHARE_ORDER[b] ? a : b
}

export interface SessionTranscriptRequesterV1 {
  readonly kind: 'agent'
  readonly host?: string | undefined
  readonly machineId?: string | undefined
  readonly sessionId?: string | undefined
}

export interface GladeSessionsV1 {
  readonly machineId: string
  readonly publishedAt: string
  readonly ttlMs: number
  /** Effective remote agent policy (`min(share, agentReads)`). Absent -> 'off'. */
  readonly agentReads?: SessionShareMode | undefined
  readonly sessions: readonly WireSessionSummary[]
}

export interface GladeSessionTranscriptRequestV1 {
  readonly requestId: string
  readonly targetMachineId: string
  readonly host: string
  readonly nativeId: string
  readonly limit: number
  readonly before?: string | undefined
  readonly after?: string | undefined
  readonly includeActivity?: boolean | undefined
  /** Self-asserted, audit-only metadata stamped by `session-reader` MCP clients. */
  readonly requestedBy?: SessionTranscriptRequesterV1 | undefined
  readonly requestedAt: string
}

export interface GladeSessionTranscriptAttachment {
  readonly id: string
  readonly encoding: 'gzip+json'
  readonly sha256: string
  readonly compressedBytes: number
  readonly uncompressedBytes: number
}

export interface GladeSessionTranscriptPageV1 {
  readonly requestId: string
  readonly machineId: string
  readonly status: 'ok' | 'not_found' | 'refused' | 'error'
  readonly page?: TranscriptPage | undefined
  readonly attachment?: GladeSessionTranscriptAttachment | undefined
  readonly truncated?: boolean | undefined
  readonly error?: string | undefined
  readonly respondedAt: string
}

export interface GladeSessionTriageV1 {
  readonly ref: SessionRef
  readonly archived: boolean
  readonly archivedAtUpdatedAt: string
  readonly recordedAt: string
}

export type FocusClusterDomain = 'work' | 'personal' | 'dual' | 'meta'
export type FocusClusterState = 'active' | 'cooled' | 'parked'
export type WatchpointKind = 'pr_event' | 'date' | 'note'

export interface FocusVision {
  readonly id: string
  readonly title: string
  readonly thesis?: string | undefined
}

export interface FocusClusterExoAnchor {
  readonly projectKey: string
  readonly entityId: string
}

export interface FocusCluster {
  readonly id: string
  readonly title: string
  readonly cognitiveFrame: string
  readonly visionIds: readonly string[]
  readonly projectKeys: readonly string[]
  readonly domain: FocusClusterDomain
  readonly state: FocusClusterState
  readonly lastActiveAt: string
  readonly exoAnchors?: readonly FocusClusterExoAnchor[] | undefined
  readonly updatedAt: string
}

export type ClusterAssignments = Readonly<Record<string, string>>

export interface WorkstreamWatchpoint {
  readonly id: string
  readonly workstreamKey: string
  readonly clusterId?: string | undefined
  readonly kind: WatchpointKind
  readonly label: string
  readonly prRef?: string | undefined
  readonly wakeAt?: string | undefined
  readonly createdAt: string
  readonly firedAt?: string | undefined
  readonly firedReason?: string | undefined
}

/**
 * Owner-scoped portable Focus Deck state synced via `sessions/focus-deck` (`noSync: true`).
 * Machine-local workspace file paths (`*.code-workspace`) are intentionally excluded.
 */
export interface GladeFocusDeckV1 {
  readonly revision: number
  readonly visions: readonly FocusVision[]
  readonly clusters: readonly FocusCluster[]
  readonly clusterAssignments: ClusterAssignments
  readonly watchpoints: readonly WorkstreamWatchpoint[]
  readonly updatedAt: string
  readonly updatedByMachineId?: string | undefined
}

function makeSchema<T>(
  jsonSchema: Readonly<Record<string, unknown>>,
  validate: (input: unknown) => T | string,
): ProtocolSchema<T> {
  return {
    '~standard': {
      version: 1,
      vendor: '@gladeai/glade-board-protocol',
      validate(value: unknown) {
        const res = validate(value)
        if (typeof res === 'string') {
          return { issues: [{ message: res }] }
        }
        return { value: res }
      },
      jsonSchema: {
        input: () => ({ ...jsonSchema }),
        output: () => ({ ...jsonSchema }),
      },
    },
  }
}

function asObj(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null
}

export const MIN_SESSION_PRESENCE_TTL_MS = 1_000
export const MAX_SESSION_PRESENCE_TTL_MS = 86_400_000
export const MAX_SESSION_PRESENCE_ITEMS = 60
export const MAX_SESSION_ATTACHMENT_COMPRESSED_BYTES = 2 * 1024 * 1024
export const MAX_SESSION_ATTACHMENT_UNCOMPRESSED_BYTES = 16 * 1024 * 1024

const VALID_SESSION_STATUSES = new Set<SessionStatus>([
  'running',
  'awaiting_input',
  'failed',
  'idle',
])

const VALID_ORIGIN_KINDS = new Set<SessionOriginKind>([
  'interactive',
  'side_chat',
  'delegated_worker',
  'subagent',
  'probe',
])

const VALID_FORK_KINDS = new Set<SessionForkKind>([
  'side_chat',
  'bootstrap',
  'subagent',
  'delegate',
])

const VALID_TURN_ROLES = new Set<TranscriptTurnRole>([
  'user',
  'assistant',
  'system',
  'activity',
  'work',
  'question',
])

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

function reqBoundedStr(
  obj: Record<string, unknown>,
  key: string,
  minLen: number,
  maxLen: number,
): string | null {
  const v = obj[key]
  if (typeof v !== 'string') return null
  const trimmed = v.trim()
  if (trimmed.length < minLen || v.length > maxLen) return null
  return v
}

function isValidSessionRef(v: unknown): v is SessionRef {
  const o = asObj(v)
  return Boolean(
    o &&
    reqBoundedStr(o, 'machineId', 1, 128) &&
    reqBoundedStr(o, 'host', 1, 64) &&
    reqBoundedStr(o, 'nativeId', 1, 128),
  )
}

function isValidCapabilities(v: unknown): v is SessionCapabilities {
  const o = asObj(v)
  if (!o) return false
  return (
    typeof o.transcript === 'boolean' &&
    typeof o.stream === 'boolean' &&
    typeof o.reply === 'boolean' &&
    typeof o.approvals === 'boolean' &&
    (o.archive === undefined || typeof o.archive === 'boolean')
  )
}

function isValidWireSessionSummary(
  v: unknown,
  expectedMachineId: string,
): v is WireSessionSummary {
  const so = asObj(v)
  if (!so) return false
  if ('local' in so && so.local !== undefined) return false
  if (!isValidSessionRef(so.ref)) return false
  if (so.ref.machineId !== expectedMachineId) return false
  if (!reqBoundedStr(so, 'hostLabel', 1, 64)) return false
  if (!reqBoundedStr(so, 'title', 1, 512)) return false
  if (
    typeof so.status !== 'string' ||
    !VALID_SESSION_STATUSES.has(so.status as SessionStatus)
  ) {
    return false
  }
  if (!reqBoundedStr(so, 'updatedAt', 10, 64)) return false
  if (!isValidCapabilities(so.capabilities)) return false
  if (
    so.project !== undefined &&
    (typeof so.project !== 'string' || so.project.length > 256)
  ) {
    return false
  }
  if (
    so.statusDetail !== undefined &&
    (typeof so.statusDetail !== 'string' || so.statusDetail.length > 512)
  ) {
    return false
  }
  if (
    so.summary !== undefined &&
    (typeof so.summary !== 'string' || so.summary.length > 1024)
  ) {
    return false
  }
  if (
    so.createdAt !== undefined &&
    (typeof so.createdAt !== 'string' || so.createdAt.length > 64)
  ) {
    return false
  }
  if (
    so.model !== undefined &&
    (typeof so.model !== 'string' || so.model.length > 128)
  ) {
    return false
  }
  if (
    so.originKind !== undefined &&
    (typeof so.originKind !== 'string' ||
      !VALID_ORIGIN_KINDS.has(so.originKind as SessionOriginKind))
  ) {
    return false
  }
  if (
    so.nonInteractive !== undefined &&
    typeof so.nonInteractive !== 'boolean'
  ) {
    return false
  }
  if (so.lineage !== undefined) {
    const lin = asObj(so.lineage)
    if (!lin) return false
    if (lin.parentRef !== undefined && !isValidSessionRef(lin.parentRef)) {
      return false
    }
    if (
      lin.continuedFromRef !== undefined &&
      !isValidSessionRef(lin.continuedFromRef)
    ) {
      return false
    }
    if (
      lin.forkKind !== undefined &&
      (typeof lin.forkKind !== 'string' ||
        !VALID_FORK_KINDS.has(lin.forkKind as SessionForkKind))
    ) {
      return false
    }
  }
  if (
    so.lastTurnDurationMs !== undefined &&
    (typeof so.lastTurnDurationMs !== 'number' ||
      !Number.isFinite(so.lastTurnDurationMs) ||
      so.lastTurnDurationMs < 0)
  ) {
    return false
  }
  if (
    so.errorRetryCount !== undefined &&
    (typeof so.errorRetryCount !== 'number' ||
      !Number.isInteger(so.errorRetryCount) ||
      so.errorRetryCount < 0)
  ) {
    return false
  }
  return true
}

function isValidTranscriptTurn(v: unknown): v is TranscriptTurn {
  const o = asObj(v)
  if (!o) return false
  if (typeof o.id !== 'string' || o.id.length === 0 || o.id.length > 256) {
    return false
  }
  if (
    typeof o.role !== 'string' ||
    !VALID_TURN_ROLES.has(o.role as TranscriptTurnRole)
  ) {
    return false
  }
  if (typeof o.author !== 'string' || o.author.length > 128) return false
  if (typeof o.at !== 'string' || o.at.length > 64) return false
  if (typeof o.text !== 'string') return false
  if (
    o.status !== undefined &&
    o.status !== 'running' &&
    o.status !== 'completed' &&
    o.status !== 'failed'
  ) {
    return false
  }
  if (o.work !== undefined) {
    const w = asObj(o.work)
    if (
      !w ||
      typeof w.headline !== 'string' ||
      typeof w.startedAt !== 'string' ||
      typeof w.stepCount !== 'number' ||
      !Array.isArray(w.steps)
    ) {
      return false
    }
    for (const step of w.steps) {
      const s = asObj(step)
      if (
        !s ||
        typeof s.id !== 'string' ||
        typeof s.kind !== 'string' ||
        typeof s.label !== 'string' ||
        typeof s.at !== 'string' ||
        (s.detail !== undefined && typeof s.detail !== 'string')
      ) {
        return false
      }
    }
    if (w.checklist !== undefined) {
      if (!Array.isArray(w.checklist)) return false
      for (const item of w.checklist) {
        const c = asObj(item)
        if (!c || typeof c.title !== 'string' || typeof c.status !== 'string') {
          return false
        }
      }
    }
  }
  if (o.question !== undefined) {
    const q = asObj(o.question)
    if (!q || typeof q.pending !== 'boolean' || !Array.isArray(q.items)) {
      return false
    }
    for (const item of q.items) {
      const qi = asObj(item)
      if (
        !qi ||
        typeof qi.question !== 'string' ||
        !Array.isArray(qi.options) ||
        !qi.options.every((opt) => typeof opt === 'string') ||
        (qi.answer !== undefined && typeof qi.answer !== 'string')
      ) {
        return false
      }
    }
  }
  if (o.segments !== undefined) {
    if (!Array.isArray(o.segments)) return false
    for (const seg of o.segments) {
      const sg = asObj(seg)
      if (
        !sg ||
        typeof sg.text !== 'string' ||
        (sg.quote !== undefined && typeof sg.quote !== 'string')
      ) {
        return false
      }
    }
  }
  if (o.meta !== undefined) {
    const m = asObj(o.meta)
    if (
      !m ||
      (m.command !== undefined && typeof m.command !== 'string') ||
      (m.exitCode !== undefined &&
        m.exitCode !== null &&
        typeof m.exitCode !== 'number') ||
      (m.threadId !== undefined && typeof m.threadId !== 'string') ||
      (m.colleague !== undefined && typeof m.colleague !== 'string')
    ) {
      return false
    }
  }
  return true
}

export function validateTranscriptPage(v: unknown): TranscriptPage | null {
  const o = asObj(v)
  if (!o) return null
  if (!isValidSessionRef(o.ref)) return null
  if (!Array.isArray(o.turns) || o.turns.length > 500) return null
  for (const t of o.turns) {
    if (!isValidTranscriptTurn(t)) return null
  }
  if (typeof o.hasMore !== 'boolean') return null
  if (!reqBoundedStr(o, 'updatedAt', 10, 64)) return null
  if (
    o.totalTurns !== undefined &&
    (typeof o.totalTurns !== 'number' ||
      !Number.isInteger(o.totalTurns) ||
      o.totalTurns < 0)
  ) {
    return null
  }
  if (
    o.nextCursor !== undefined &&
    (typeof o.nextCursor !== 'string' || o.nextCursor.length > 128)
  ) {
    return null
  }
  if (
    o.tailCursor !== undefined &&
    (typeof o.tailCursor !== 'string' || o.tailCursor.length > 128)
  ) {
    return null
  }
  if (o.truncated !== undefined && typeof o.truncated !== 'boolean') {
    return null
  }
  return {
    ref: {
      machineId: o.ref.machineId,
      host: o.ref.host,
      nativeId: o.ref.nativeId,
    },
    turns: o.turns,
    ...(o.totalTurns !== undefined ? { totalTurns: o.totalTurns } : {}),
    hasMore: o.hasMore,
    ...(o.nextCursor !== undefined ? { nextCursor: o.nextCursor } : {}),
    ...(o.tailCursor !== undefined ? { tailCursor: o.tailCursor } : {}),
    ...(o.truncated !== undefined ? { truncated: o.truncated } : {}),
    updatedAt: o.updatedAt as string,
  }
}

function validateTranscriptAttachment(
  v: unknown,
): GladeSessionTranscriptAttachment | null {
  const o = asObj(v)
  if (!o) return null
  const id = reqBoundedStr(o, 'id', 1, 256)
  const sha256 = reqBoundedStr(o, 'sha256', 64, 64)
  if (!id || !sha256 || !SHA256_HEX_RE.test(sha256)) return null
  if (o.encoding !== 'gzip+json') return null
  const compressedBytes = o.compressedBytes
  const uncompressedBytes = o.uncompressedBytes
  if (
    typeof compressedBytes !== 'number' ||
    !Number.isInteger(compressedBytes) ||
    compressedBytes < 1 ||
    compressedBytes > MAX_SESSION_ATTACHMENT_COMPRESSED_BYTES
  ) {
    return null
  }
  if (
    typeof uncompressedBytes !== 'number' ||
    !Number.isInteger(uncompressedBytes) ||
    uncompressedBytes < 1 ||
    uncompressedBytes > MAX_SESSION_ATTACHMENT_UNCOMPRESSED_BYTES
  ) {
    return null
  }
  return {
    id,
    encoding: 'gzip+json',
    sha256,
    compressedBytes,
    uncompressedBytes,
  }
}

const sessionRefJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['machineId', 'host', 'nativeId'],
  properties: {
    machineId: { type: 'string', minLength: 1, maxLength: 128 },
    host: { type: 'string', minLength: 1, maxLength: 64 },
    nativeId: { type: 'string', minLength: 1, maxLength: 128 },
  },
} as const

export const gladeSessionsFrameSchema = makeSchema<GladeSessionsV1>(
  {
    type: 'object',
    additionalProperties: false,
    required: ['machineId', 'publishedAt', 'ttlMs', 'sessions'],
    properties: {
      machineId: { type: 'string', minLength: 1, maxLength: 128 },
      publishedAt: { type: 'string', minLength: 10, maxLength: 64 },
      ttlMs: {
        type: 'integer',
        minimum: MIN_SESSION_PRESENCE_TTL_MS,
        maximum: MAX_SESSION_PRESENCE_TTL_MS,
      },
      agentReads: {
        type: 'string',
        enum: ['off', 'summaries', 'transcripts'],
      },
      sessions: {
        type: 'array',
        maxItems: MAX_SESSION_PRESENCE_ITEMS,
        items: { type: 'object' },
      },
    },
  },
  (input) => {
    const o = asObj(input)
    if (!o) return 'Expected glade.sessions@1 object.'
    const machineId = reqBoundedStr(o, 'machineId', 1, 128)
    const publishedAt = reqBoundedStr(o, 'publishedAt', 10, 64)
    const ttlMs = o.ttlMs
    if (!machineId) return 'machineId is required (1..128 chars).'
    if (!publishedAt) return 'publishedAt is required (10..64 chars).'
    if (
      typeof ttlMs !== 'number' ||
      !Number.isInteger(ttlMs) ||
      ttlMs < MIN_SESSION_PRESENCE_TTL_MS ||
      ttlMs > MAX_SESSION_PRESENCE_TTL_MS
    ) {
      return `ttlMs must be an integer between ${MIN_SESSION_PRESENCE_TTL_MS} and ${MAX_SESSION_PRESENCE_TTL_MS}.`
    }
    let agentReads: SessionShareMode | undefined
    if (o.agentReads !== undefined) {
      if (
        o.agentReads !== 'off' &&
        o.agentReads !== 'summaries' &&
        o.agentReads !== 'transcripts'
      ) {
        return 'agentReads must be "off", "summaries", or "transcripts".'
      }
      agentReads = o.agentReads
    }
    if (
      !Array.isArray(o.sessions) ||
      o.sessions.length > MAX_SESSION_PRESENCE_ITEMS
    ) {
      return `sessions must be an array of at most ${MAX_SESSION_PRESENCE_ITEMS} entries.`
    }
    const cleanSessions: WireSessionSummary[] = []
    for (const s of o.sessions) {
      if (!isValidWireSessionSummary(s, machineId)) {
        return 'Each wire session entry must carry a valid ref matching machineId, required fields, and no local metadata.'
      }
      cleanSessions.push({
        ref: {
          machineId: s.ref.machineId,
          host: s.ref.host,
          nativeId: s.ref.nativeId,
        },
        hostLabel: s.hostLabel,
        title: s.title,
        ...(s.project !== undefined ? { project: s.project } : {}),
        status: s.status,
        ...(s.statusDetail !== undefined
          ? { statusDetail: s.statusDetail }
          : {}),
        updatedAt: s.updatedAt,
        ...(s.createdAt !== undefined ? { createdAt: s.createdAt } : {}),
        ...(s.model !== undefined ? { model: s.model } : {}),
        ...(s.summary !== undefined ? { summary: s.summary } : {}),
        capabilities: {
          transcript: s.capabilities.transcript,
          stream: s.capabilities.stream,
          reply: s.capabilities.reply,
          approvals: s.capabilities.approvals,
          ...(s.capabilities.archive !== undefined
            ? { archive: s.capabilities.archive }
            : {}),
        },
        ...(s.originKind !== undefined ? { originKind: s.originKind } : {}),
        ...(s.nonInteractive !== undefined
          ? { nonInteractive: s.nonInteractive }
          : {}),
        ...(s.lineage !== undefined
          ? {
              lineage: {
                ...(s.lineage.parentRef !== undefined
                  ? {
                      parentRef: {
                        machineId: s.lineage.parentRef.machineId,
                        host: s.lineage.parentRef.host,
                        nativeId: s.lineage.parentRef.nativeId,
                      },
                    }
                  : {}),
                ...(s.lineage.continuedFromRef !== undefined
                  ? {
                      continuedFromRef: {
                        machineId: s.lineage.continuedFromRef.machineId,
                        host: s.lineage.continuedFromRef.host,
                        nativeId: s.lineage.continuedFromRef.nativeId,
                      },
                    }
                  : {}),
                ...(s.lineage.forkKind !== undefined
                  ? { forkKind: s.lineage.forkKind }
                  : {}),
              },
            }
          : {}),
        ...(s.lastTurnDurationMs !== undefined
          ? { lastTurnDurationMs: s.lastTurnDurationMs }
          : {}),
        ...(s.errorRetryCount !== undefined
          ? { errorRetryCount: s.errorRetryCount }
          : {}),
      })
    }
    return {
      machineId,
      publishedAt,
      ttlMs,
      ...(agentReads !== undefined ? { agentReads } : {}),
      sessions: cleanSessions,
    }
  },
)

export const gladeSessionTranscriptRequestSchema =
  makeSchema<GladeSessionTranscriptRequestV1>(
    {
      type: 'object',
      additionalProperties: false,
      required: [
        'requestId',
        'targetMachineId',
        'host',
        'nativeId',
        'limit',
        'requestedAt',
      ],
      properties: {
        requestId: { type: 'string', minLength: 4, maxLength: 128 },
        targetMachineId: { type: 'string', minLength: 1, maxLength: 128 },
        host: { type: 'string', minLength: 1, maxLength: 64 },
        nativeId: { type: 'string', minLength: 1, maxLength: 128 },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        before: { type: 'string', maxLength: 128 },
        after: { type: 'string', maxLength: 128 },
        includeActivity: { type: 'boolean' },
        requestedBy: {
          type: 'object',
          additionalProperties: false,
          required: ['kind'],
          properties: {
            kind: { type: 'string', enum: ['agent'] },
            host: { type: 'string', minLength: 1, maxLength: 64 },
            machineId: { type: 'string', minLength: 1, maxLength: 128 },
            sessionId: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
        requestedAt: { type: 'string', minLength: 10, maxLength: 64 },
      },
    },
    (input) => {
      const o = asObj(input)
      if (!o) return 'Expected glade.session-transcript-request@1 object.'
      const requestId = reqBoundedStr(o, 'requestId', 4, 128)
      const targetMachineId = reqBoundedStr(o, 'targetMachineId', 1, 128)
      const host = reqBoundedStr(o, 'host', 1, 64)
      const nativeId = reqBoundedStr(o, 'nativeId', 1, 128)
      const requestedAt = reqBoundedStr(o, 'requestedAt', 10, 64)
      const limit = o.limit
      if (
        !requestId ||
        !targetMachineId ||
        !host ||
        !nativeId ||
        !requestedAt
      ) {
        return 'Missing or out-of-bounds required session transcript request fields.'
      }
      if (
        typeof limit !== 'number' ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100
      ) {
        return 'limit must be an integer between 1 and 100.'
      }
      if (
        o.before !== undefined &&
        (typeof o.before !== 'string' || o.before.length > 128)
      ) {
        return 'before must be a string <= 128 chars.'
      }
      if (
        o.after !== undefined &&
        (typeof o.after !== 'string' || o.after.length > 128)
      ) {
        return 'after must be a string <= 128 chars.'
      }
      if (
        o.includeActivity !== undefined &&
        typeof o.includeActivity !== 'boolean'
      ) {
        return 'includeActivity must be a boolean.'
      }
      let requestedBy: SessionTranscriptRequesterV1 | undefined
      if (o.requestedBy !== undefined) {
        const rb = asObj(o.requestedBy)
        if (!rb || rb.kind !== 'agent') {
          return 'requestedBy must be an object with kind "agent".'
        }
        const rbHost =
          rb.host !== undefined ? reqBoundedStr(rb, 'host', 1, 64) : undefined
        if (rb.host !== undefined && !rbHost) {
          return 'requestedBy.host must be 1..64 chars.'
        }
        const rbMachine =
          rb.machineId !== undefined
            ? reqBoundedStr(rb, 'machineId', 1, 128)
            : undefined
        if (rb.machineId !== undefined && !rbMachine) {
          return 'requestedBy.machineId must be 1..128 chars.'
        }
        const rbSession =
          rb.sessionId !== undefined
            ? reqBoundedStr(rb, 'sessionId', 1, 128)
            : undefined
        if (rb.sessionId !== undefined && !rbSession) {
          return 'requestedBy.sessionId must be 1..128 chars.'
        }
        requestedBy = {
          kind: 'agent',
          ...(rbHost ? { host: rbHost } : {}),
          ...(rbMachine ? { machineId: rbMachine } : {}),
          ...(rbSession ? { sessionId: rbSession } : {}),
        }
      }
      return {
        requestId,
        targetMachineId,
        host,
        nativeId,
        limit,
        ...(typeof o.before === 'string' ? { before: o.before } : {}),
        ...(typeof o.after === 'string' ? { after: o.after } : {}),
        ...(typeof o.includeActivity === 'boolean'
          ? { includeActivity: o.includeActivity }
          : {}),
        ...(requestedBy ? { requestedBy } : {}),
        requestedAt,
      }
    },
  )

export const gladeSessionTranscriptPageSchema =
  makeSchema<GladeSessionTranscriptPageV1>(
    {
      type: 'object',
      additionalProperties: false,
      required: ['requestId', 'machineId', 'status', 'respondedAt'],
      properties: {
        requestId: { type: 'string', minLength: 4, maxLength: 128 },
        machineId: { type: 'string', minLength: 1, maxLength: 128 },
        status: {
          type: 'string',
          enum: ['ok', 'not_found', 'refused', 'error'],
        },
        page: { type: 'object' },
        attachment: {
          type: 'object',
          additionalProperties: false,
          required: [
            'id',
            'encoding',
            'sha256',
            'compressedBytes',
            'uncompressedBytes',
          ],
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 256 },
            encoding: { type: 'string', enum: ['gzip+json'] },
            sha256: { type: 'string', minLength: 64, maxLength: 64 },
            compressedBytes: {
              type: 'integer',
              minimum: 1,
              maximum: MAX_SESSION_ATTACHMENT_COMPRESSED_BYTES,
            },
            uncompressedBytes: {
              type: 'integer',
              minimum: 1,
              maximum: MAX_SESSION_ATTACHMENT_UNCOMPRESSED_BYTES,
            },
          },
        },
        truncated: { type: 'boolean' },
        error: { type: 'string', maxLength: 1000 },
        respondedAt: { type: 'string', minLength: 10, maxLength: 64 },
      },
    },
    (input) => {
      const o = asObj(input)
      if (!o) return 'Expected glade.session-transcript-page@1 object.'
      const requestId = reqBoundedStr(o, 'requestId', 4, 128)
      const machineId = reqBoundedStr(o, 'machineId', 1, 128)
      const respondedAt = reqBoundedStr(o, 'respondedAt', 10, 64)
      const status = o.status
      if (!requestId || !machineId || !respondedAt) {
        return 'Missing or out-of-bounds required session transcript page fields.'
      }
      if (
        status !== 'ok' &&
        status !== 'not_found' &&
        status !== 'refused' &&
        status !== 'error'
      ) {
        return 'Invalid status in session transcript page.'
      }
      let page: TranscriptPage | undefined
      if (o.page !== undefined) {
        const validated = validateTranscriptPage(o.page)
        if (!validated) {
          return 'Invalid inline transcript page payload.'
        }
        page = validated
      }
      let attachment: GladeSessionTranscriptAttachment | undefined
      if (o.attachment !== undefined) {
        const validated = validateTranscriptAttachment(o.attachment)
        if (!validated) {
          return 'Invalid transcript attachment metadata.'
        }
        attachment = validated
      }
      if (o.truncated !== undefined && typeof o.truncated !== 'boolean') {
        return 'truncated must be a boolean.'
      }
      if (
        o.error !== undefined &&
        (typeof o.error !== 'string' || o.error.length > 1000)
      ) {
        return 'error must be a string <= 1000 chars.'
      }
      return {
        requestId,
        machineId,
        status,
        ...(page !== undefined ? { page } : {}),
        ...(attachment !== undefined ? { attachment } : {}),
        ...(typeof o.truncated === 'boolean' ? { truncated: o.truncated } : {}),
        ...(typeof o.error === 'string' ? { error: o.error } : {}),
        respondedAt,
      }
    },
  )

export const gladeSessionTriageSchema = makeSchema<GladeSessionTriageV1>(
  {
    type: 'object',
    additionalProperties: false,
    required: ['ref', 'archived', 'archivedAtUpdatedAt', 'recordedAt'],
    properties: {
      ref: sessionRefJsonSchema,
      archived: { type: 'boolean' },
      archivedAtUpdatedAt: { type: 'string', minLength: 10, maxLength: 64 },
      recordedAt: { type: 'string', minLength: 10, maxLength: 64 },
    },
  },
  (input) => {
    const o = asObj(input)
    if (!o) return 'Expected glade.session-triage@1 object.'
    if (!isValidSessionRef(o.ref)) return 'Valid ref is required.'
    if (typeof o.archived !== 'boolean') return 'archived boolean is required.'
    const archivedAtUpdatedAt = reqBoundedStr(o, 'archivedAtUpdatedAt', 10, 64)
    const recordedAt = reqBoundedStr(o, 'recordedAt', 10, 64)
    if (!archivedAtUpdatedAt || !recordedAt) {
      return 'archivedAtUpdatedAt and recordedAt are required (10..64 chars).'
    }
    return {
      ref: {
        machineId: o.ref.machineId,
        host: o.ref.host,
        nativeId: o.ref.nativeId,
      },
      archived: o.archived,
      archivedAtUpdatedAt,
      recordedAt,
    }
  },
)

const VALID_FOCUS_CLUSTER_DOMAINS = new Set<FocusClusterDomain>([
  'work',
  'personal',
  'dual',
  'meta',
])

const VALID_FOCUS_CLUSTER_STATES = new Set<FocusClusterState>([
  'active',
  'cooled',
  'parked',
])

const VALID_WATCHPOINT_KINDS = new Set<WatchpointKind>([
  'pr_event',
  'date',
  'note',
])

export const gladeFocusDeckSchema = makeSchema<GladeFocusDeckV1>(
  {
    type: 'object',
    additionalProperties: false,
    required: [
      'revision',
      'visions',
      'clusters',
      'clusterAssignments',
      'watchpoints',
      'updatedAt',
    ],
    properties: {
      revision: { type: 'integer', minimum: 0 },
      visions: { type: 'array', maxItems: 12, items: { type: 'object' } },
      clusters: { type: 'array', maxItems: 32, items: { type: 'object' } },
      clusterAssignments: { type: 'object' },
      watchpoints: { type: 'array', maxItems: 100, items: { type: 'object' } },
      updatedAt: { type: 'string', minLength: 10, maxLength: 64 },
      updatedByMachineId: { type: 'string', minLength: 1, maxLength: 128 },
    },
  },
  (input) => {
    const o = asObj(input)
    if (!o) return 'Expected glade.focus-deck@1 object.'
    const revision = o.revision
    if (
      typeof revision !== 'number' ||
      !Number.isInteger(revision) ||
      revision < 0
    ) {
      return 'revision must be a non-negative integer.'
    }
    const updatedAt = reqBoundedStr(o, 'updatedAt', 10, 64)
    if (!updatedAt) return 'updatedAt is required (10..64 chars).'
    const updatedByMachineId =
      o.updatedByMachineId !== undefined
        ? reqBoundedStr(o, 'updatedByMachineId', 1, 128)
        : undefined
    if (o.updatedByMachineId !== undefined && !updatedByMachineId) {
      return 'updatedByMachineId must be 1..128 chars.'
    }
    if (!Array.isArray(o.visions) || o.visions.length > 12) {
      return 'visions must be an array of at most 12 entries.'
    }
    const visions: FocusVision[] = []
    for (const v of o.visions) {
      const vo = asObj(v)
      if (!vo) return 'Each vision must be an object.'
      const id = reqBoundedStr(vo, 'id', 1, 64)
      const title = reqBoundedStr(vo, 'title', 1, 120)
      if (!id || !title) return 'Each vision requires id and title.'
      if (
        vo.thesis !== undefined &&
        (typeof vo.thesis !== 'string' || vo.thesis.length > 500)
      ) {
        return 'vision.thesis must be a string <= 500 chars.'
      }
      visions.push({
        id,
        title,
        ...(typeof vo.thesis === 'string' ? { thesis: vo.thesis } : {}),
      })
    }

    if (!Array.isArray(o.clusters) || o.clusters.length > 32) {
      return 'clusters must be an array of at most 32 entries.'
    }
    const clusters: FocusCluster[] = []
    for (const c of o.clusters) {
      const co = asObj(c)
      if (!co) return 'Each cluster must be an object.'
      if ('workspaceFilePath' in co && co.workspaceFilePath !== undefined) {
        return 'Machine-local workspaceFilePath is forbidden on wire glade.focus-deck@1.'
      }
      const id = reqBoundedStr(co, 'id', 1, 64)
      const title = reqBoundedStr(co, 'title', 1, 120)
      const lastActiveAt = reqBoundedStr(co, 'lastActiveAt', 10, 64)
      const cUpdatedAt = reqBoundedStr(co, 'updatedAt', 10, 64)
      if (!id || !title || !lastActiveAt || !cUpdatedAt) {
        return 'Each cluster requires id, title, lastActiveAt, and updatedAt.'
      }
      if (
        typeof co.cognitiveFrame !== 'string' ||
        co.cognitiveFrame.length > 600
      ) {
        return 'cluster.cognitiveFrame must be a string <= 600 chars.'
      }
      if (
        typeof co.domain !== 'string' ||
        !VALID_FOCUS_CLUSTER_DOMAINS.has(co.domain as FocusClusterDomain)
      ) {
        return 'cluster.domain must be work, personal, dual, or meta.'
      }
      if (
        typeof co.state !== 'string' ||
        !VALID_FOCUS_CLUSTER_STATES.has(co.state as FocusClusterState)
      ) {
        return 'cluster.state must be active, cooled, or parked.'
      }
      if (
        !Array.isArray(co.visionIds) ||
        co.visionIds.length > 4 ||
        !co.visionIds.every(
          (vid) =>
            typeof vid === 'string' &&
            vid.trim().length > 0 &&
            vid.length <= 64,
        )
      ) {
        return 'cluster.visionIds must be an array of up to 4 vision IDs.'
      }
      if (
        !Array.isArray(co.projectKeys) ||
        co.projectKeys.length > 32 ||
        !co.projectKeys.every(
          (pk) =>
            typeof pk === 'string' && pk.trim().length > 0 && pk.length <= 160,
        )
      ) {
        return 'cluster.projectKeys must be an array of up to 32 project keys.'
      }
      let exoAnchors: FocusClusterExoAnchor[] | undefined
      if (co.exoAnchors !== undefined) {
        if (!Array.isArray(co.exoAnchors) || co.exoAnchors.length > 24) {
          return 'cluster.exoAnchors must be an array of at most 24 anchors.'
        }
        exoAnchors = []
        for (const a of co.exoAnchors) {
          const ao = asObj(a)
          if (!ao) return 'Each exoAnchor must be an object.'
          const projectKey = reqBoundedStr(ao, 'projectKey', 1, 160)
          const entityId = reqBoundedStr(ao, 'entityId', 1, 128)
          if (!projectKey || !entityId) {
            return 'Each exoAnchor requires projectKey and entityId.'
          }
          exoAnchors.push({ projectKey, entityId })
        }
      }
      clusters.push({
        id,
        title,
        cognitiveFrame: co.cognitiveFrame,
        visionIds: [...co.visionIds],
        projectKeys: [...co.projectKeys],
        domain: co.domain as FocusClusterDomain,
        state: co.state as FocusClusterState,
        lastActiveAt,
        ...(exoAnchors !== undefined ? { exoAnchors } : {}),
        updatedAt: cUpdatedAt,
      })
    }

    const rawAssignments = asObj(o.clusterAssignments)
    if (!rawAssignments) return 'clusterAssignments must be an object.'
    const assignmentEntries = Object.entries(rawAssignments)
    if (assignmentEntries.length > 400) {
      return 'clusterAssignments exceeds max 400 entries.'
    }
    const clusterAssignments: Record<string, string> = {}
    for (const [k, v] of assignmentEntries) {
      if (
        k.trim().length === 0 ||
        k.length > 160 ||
        typeof v !== 'string' ||
        v.trim().length === 0 ||
        v.length > 64
      ) {
        return 'clusterAssignments must map bounded keys (<=160) to cluster IDs (<=64).'
      }
      clusterAssignments[k] = v
    }

    if (!Array.isArray(o.watchpoints) || o.watchpoints.length > 100) {
      return 'watchpoints must be an array of at most 100 entries.'
    }
    const watchpoints: WorkstreamWatchpoint[] = []
    for (const wp of o.watchpoints) {
      const wo = asObj(wp)
      if (!wo) return 'Each watchpoint must be an object.'
      const id = reqBoundedStr(wo, 'id', 1, 64)
      const workstreamKey = reqBoundedStr(wo, 'workstreamKey', 1, 160)
      const label = reqBoundedStr(wo, 'label', 1, 240)
      const createdAt = reqBoundedStr(wo, 'createdAt', 10, 64)
      if (!id || !workstreamKey || !label || !createdAt) {
        return 'Each watchpoint requires id, workstreamKey, label, and createdAt.'
      }
      if (
        typeof wo.kind !== 'string' ||
        !VALID_WATCHPOINT_KINDS.has(wo.kind as WatchpointKind)
      ) {
        return 'watchpoint.kind must be pr_event, date, or note.'
      }
      const clusterId =
        wo.clusterId !== undefined
          ? reqBoundedStr(wo, 'clusterId', 1, 64)
          : undefined
      if (wo.clusterId !== undefined && !clusterId) {
        return 'watchpoint.clusterId must be 1..64 chars.'
      }
      const prRef =
        wo.prRef !== undefined ? reqBoundedStr(wo, 'prRef', 1, 160) : undefined
      if (wo.prRef !== undefined && !prRef) {
        return 'watchpoint.prRef must be 1..160 chars.'
      }
      const wakeAt =
        wo.wakeAt !== undefined
          ? reqBoundedStr(wo, 'wakeAt', 10, 64)
          : undefined
      if (wo.wakeAt !== undefined && !wakeAt) {
        return 'watchpoint.wakeAt must be 10..64 chars.'
      }
      const firedAt =
        wo.firedAt !== undefined
          ? reqBoundedStr(wo, 'firedAt', 10, 64)
          : undefined
      if (wo.firedAt !== undefined && !firedAt) {
        return 'watchpoint.firedAt must be 10..64 chars.'
      }
      if (
        wo.firedReason !== undefined &&
        (typeof wo.firedReason !== 'string' || wo.firedReason.length > 240)
      ) {
        return 'watchpoint.firedReason must be <= 240 chars.'
      }
      watchpoints.push({
        id,
        workstreamKey,
        ...(clusterId ? { clusterId } : {}),
        kind: wo.kind as WatchpointKind,
        label,
        ...(prRef ? { prRef } : {}),
        ...(wakeAt ? { wakeAt } : {}),
        createdAt,
        ...(firedAt ? { firedAt } : {}),
        ...(typeof wo.firedReason === 'string'
          ? { firedReason: wo.firedReason }
          : {}),
      })
    }

    return {
      revision,
      visions,
      clusters,
      clusterAssignments,
      watchpoints,
      updatedAt,
      ...(updatedByMachineId ? { updatedByMachineId } : {}),
    }
  },
)

export const gladeSessionsProtocol = defineProtocol({
  name: 'glade',
  version: 1,
  frames: {
    sessions: {
      schema: gladeSessionsFrameSchema,
      description:
        'TTL-bounded machine session presence snapshot (machine-local metadata stripped).',
      noSync: true,
    },
    'session-transcript-request': {
      schema: gladeSessionTranscriptRequestSchema,
      description:
        'Owner-authenticated on-demand transcript page request for a remote machine session.',
      noSync: true,
    },
    'session-transcript-page': {
      schema: gladeSessionTranscriptPageSchema,
      description:
        'Paginated normalized transcript reply (inline JSON or gzip Board attachment).',
      noSync: true,
    },
    'session-triage': {
      schema: gladeSessionTriageSchema,
      description:
        'Owner-scoped cross-machine archive/restore triage state for interactive sessions.',
      noSync: true,
    },
    'focus-deck': {
      schema: gladeFocusDeckSchema,
      description:
        'Owner-scoped cross-machine Focus Deck state (visions, clusters, assignments, and watchpoints; local paths excluded).',
      noSync: true,
    },
  },
  initial: () => ({ frames: 0 }),
  reduce: (state) => ({ frames: state.frames + 1 }),
})

export const SESSION_BOARD_SCHEMAS = protocolBoardSchemas(gladeSessionsProtocol)
