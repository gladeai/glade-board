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
  /** Strictly machine-local; must be stripped before publishing onto Board. */
  readonly local?: LocalSessionMetadata | undefined
}

export interface SessionSummary extends Omit<
  LocalSessionSummary,
  'host' | 'nativeId'
> {
  readonly ref: SessionRef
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

/**
 * Strip machine-local paths/URIs before publishing a SessionSummary onto a shared Board channel.
 */
export function redactSessionSummaryForWire(
  summary: SessionSummary,
): WireSessionSummary {
  const { local: _local, ...wire } = summary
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

export const GLADE_SESSIONS_SCHEMA = 'glade.sessions@1' as const
export const GLADE_SESSION_TRANSCRIPT_REQUEST_SCHEMA =
  'glade.session-transcript-request@1' as const
export const GLADE_SESSION_TRANSCRIPT_PAGE_SCHEMA =
  'glade.session-transcript-page@1' as const
export const GLADE_SESSION_TRIAGE_SCHEMA = 'glade.session-triage@1' as const

export interface GladeSessionsV1 {
  readonly machineId: string
  readonly publishedAt: string
  readonly ttlMs: number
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

function reqStr(obj: Record<string, unknown>, key: string): string | null {
  const v = obj[key]
  return typeof v === 'string' && v.trim().length > 0 ? v : null
}

function isValidSessionRef(v: unknown): v is SessionRef {
  const o = asObj(v)
  return Boolean(
    o && reqStr(o, 'machineId') && reqStr(o, 'host') && reqStr(o, 'nativeId'),
  )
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
      ttlMs: { type: 'integer', minimum: 1000, maximum: 86_400_000 },
      sessions: { type: 'array', maxItems: 60, items: { type: 'object' } },
    },
  },
  (input) => {
    const o = asObj(input)
    if (!o) return 'Expected glade.sessions@1 object.'
    const machineId = reqStr(o, 'machineId')
    const publishedAt = reqStr(o, 'publishedAt')
    const ttlMs = o.ttlMs
    if (!machineId) return 'machineId is required.'
    if (!publishedAt) return 'publishedAt is required.'
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs < 1000) {
      return 'ttlMs must be >= 1000.'
    }
    if (!Array.isArray(o.sessions)) return 'sessions must be an array.'
    for (const s of o.sessions) {
      const so = asObj(s)
      if (!so || !isValidSessionRef(so.ref) || !reqStr(so, 'title')) {
        return 'Each session entry must carry a valid ref and title.'
      }
      if ('local' in so && so.local !== undefined) {
        return 'Wire session summaries must not include machine-local metadata.'
      }
    }
    return {
      machineId,
      publishedAt,
      ttlMs,
      sessions: o.sessions as readonly WireSessionSummary[],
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
        requestedAt: { type: 'string', minLength: 10, maxLength: 64 },
      },
    },
    (input) => {
      const o = asObj(input)
      if (!o) return 'Expected glade.session-transcript-request@1 object.'
      const requestId = reqStr(o, 'requestId')
      const targetMachineId = reqStr(o, 'targetMachineId')
      const host = reqStr(o, 'host')
      const nativeId = reqStr(o, 'nativeId')
      const requestedAt = reqStr(o, 'requestedAt')
      const limit = o.limit
      if (
        !requestId ||
        !targetMachineId ||
        !host ||
        !nativeId ||
        !requestedAt
      ) {
        return 'Missing required session transcript request fields.'
      }
      if (
        typeof limit !== 'number' ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100
      ) {
        return 'limit must be an integer between 1 and 100.'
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
            id: { type: 'string', minLength: 1 },
            encoding: { type: 'string', enum: ['gzip+json'] },
            sha256: { type: 'string', minLength: 64, maxLength: 64 },
            compressedBytes: { type: 'integer', minimum: 1 },
            uncompressedBytes: { type: 'integer', minimum: 1 },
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
      const requestId = reqStr(o, 'requestId')
      const machineId = reqStr(o, 'machineId')
      const respondedAt = reqStr(o, 'respondedAt')
      const status = o.status
      if (!requestId || !machineId || !respondedAt) {
        return 'Missing required session transcript page fields.'
      }
      if (
        status !== 'ok' &&
        status !== 'not_found' &&
        status !== 'refused' &&
        status !== 'error'
      ) {
        return 'Invalid status in session transcript page.'
      }
      return {
        requestId,
        machineId,
        status,
        ...(o.page !== undefined ? { page: o.page as TranscriptPage } : {}),
        ...(o.attachment !== undefined
          ? { attachment: o.attachment as GladeSessionTranscriptAttachment }
          : {}),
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
    const archivedAtUpdatedAt = reqStr(o, 'archivedAtUpdatedAt')
    const recordedAt = reqStr(o, 'recordedAt')
    if (!archivedAtUpdatedAt || !recordedAt) {
      return 'archivedAtUpdatedAt and recordedAt are required.'
    }
    return {
      ref: o.ref,
      archived: o.archived,
      archivedAtUpdatedAt,
      recordedAt,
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
  },
  initial: () => ({ frames: 0 }),
  reduce: (state) => ({ frames: state.frames + 1 }),
})

export const SESSION_BOARD_SCHEMAS = protocolBoardSchemas(gladeSessionsProtocol)
