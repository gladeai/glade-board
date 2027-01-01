import {
  defineProtocol,
  protocolBoardSchemas,
  type ProtocolSchema,
} from './protocol.ts'
import { scrubSecretsFromText } from './session-secrets.ts'

export { scrubSecretsFromText }

// ---------------------------------------------------------------------------
// Core portable SessionProvider contracts (RFC 0006, browser-safe)
// ---------------------------------------------------------------------------

export interface SessionRef {
  readonly machineId: string
  readonly host: string
  readonly nativeId: string
}

export type SessionStatus = 'running' | 'awaiting_input' | 'failed' | 'idle'

export type SessionActivity = 'running' | 'idle' | 'ended'

export type TurnOutcome =
  | 'completed'
  | 'failed'
  | 'aborted'
  | 'timed_out'
  | 'truncated'
  | 'unknown'

export interface PendingPromptProjection {
  readonly kind: 'ask_user' | 'permission' | 'desktop_handoff'
  readonly toolCallId?: string
  readonly title: string
  readonly options?: readonly string[]
  readonly multiSelect?: boolean
  readonly raisedAt: string
}

export interface SessionBlocker {
  readonly kind:
    | 'prompt'
    | 'error'
    | 'retry_loop'
    | 'delivery_wedged'
    | 'delegate_waiting'
  readonly summary: string
  readonly retryCount?: number
}

export interface EndingEvidence {
  readonly source:
    | 'ahp_local_turns'
    | 'copilot_sdk_jsonl'
    | 'codex_rollout'
    | 'claude_jsonl'
    | 'antigravity_db'
  readonly turnId?: string
  readonly recordedAt: string
  readonly supersedesPriorTurns: true
}

export interface SessionEndingProjection {
  readonly activity: SessionActivity
  readonly lastTurnOutcome: TurnOutcome
  readonly pendingPrompt?: PendingPromptProjection
  readonly blocker?: SessionBlocker
  readonly evidence: EndingEvidence
}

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
  /**
   * Machine-local `.code-workspace` path when opened from a multi-root VS Code workspace.
   * Strictly a local provenance/open-target hint; stripped before wire publishing.
   */
  readonly workspaceFile?: string | undefined
  readonly nativeHref?: string | undefined
}

export interface LocalSessionSummary {
  readonly host: string
  readonly nativeId: string
  readonly hostLabel: string
  readonly title: string
  readonly project?: string | undefined
  /** Canonical `owner/repo` slugs across all roots of a multi-root workspace (omitted for single-repo sessions). */
  readonly projects?: readonly string[] | undefined
  readonly status: SessionStatus
  readonly ending?: SessionEndingProjection | undefined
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
  inspectSession?(
    refOrHost: SessionRef | string,
    nativeIdOrOptions?: string | InspectSessionOptions,
    options?: InspectSessionOptions,
  ): Promise<SessionInspectResult>
  searchSessions?(options: SearchSessionsOptions): Promise<SessionSearchResult>
}

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
export const MAX_SESSION_PROJECTS = 32

export function isCanonicalRepoSlug(
  value: string | undefined,
): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (trimmed.length > 256 || !REPO_SLUG_RE.test(trimmed)) return false
  const [owner, repo] = trimmed.split('/')
  return owner !== '.' && owner !== '..' && repo !== '.' && repo !== '..'
}

function cleanWireProjects(
  projects: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!Array.isArray(projects) || projects.length === 0) return undefined
  const seen = new Set<string>()
  const cleaned: string[] = []
  for (const item of projects) {
    if (!isCanonicalRepoSlug(item)) continue
    const trimmed = item.trim()
    const key = trimmed.toLowerCase()
    if (cleaned.length < MAX_SESSION_PROJECTS && !seen.has(key)) {
      seen.add(key)
      cleaned.push(trimmed)
    }
  }
  return cleaned.length >= 2 ? cleaned : undefined
}

/**
 * Strip machine-local paths/URIs before publishing a SessionSummary onto a shared Board channel.
 * The summaries tier withholds free-text summary, status, prompt and blocker details,
 * and replaces non-`org/repo` directory basenames with the fixed `hostLabel`.
 */
export function redactSessionSummaryForWire(
  summary: SessionSummary,
  options?: { readonly tier?: 'summaries' | 'transcripts' | undefined },
): WireSessionSummary {
  const { local: _local, ending, projects, ...rest } = summary
  const cleanedProjects = cleanWireProjects(projects)
  const wire = {
    ...rest,
    ...(cleanedProjects !== undefined ? { projects: cleanedProjects } : {}),
    ...(rest.statusDetail !== undefined
      ? { statusDetail: cleanEndingText(rest.statusDetail, 512) }
      : {}),
    ...(isValidSessionEnding(ending)
      ? {
          status: statusForEnding(ending),
          ending: cleanSessionEnding(ending, options?.tier === 'summaries'),
        }
      : {}),
  }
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
export const GLADE_SESSIONS_V2_SCHEMA = 'glade.sessions@2' as const
export const GLADE_SESSION_TRANSCRIPT_REQUEST_SCHEMA =
  'glade.session-transcript-request@1' as const
export const GLADE_SESSION_TRANSCRIPT_PAGE_SCHEMA =
  'glade.session-transcript-page@1' as const
export const GLADE_SESSION_INSPECT_REQUEST_SCHEMA =
  'glade.session-inspect-request@1' as const
export const GLADE_SESSION_INSPECT_RESPONSE_SCHEMA =
  'glade.session-inspect-response@1' as const
export const GLADE_SESSION_TRIAGE_SCHEMA = 'glade.session-triage@1' as const
export const GLADE_FOCUS_DECK_SCHEMA = 'glade.focus-deck@1' as const

// ---------------------------------------------------------------------------
// Non-linear session inspection & search contracts (RFC 0012, browser-safe)
// ---------------------------------------------------------------------------

export const SESSION_INSPECT_HANDLE_RE =
  /^h:(?:turn|tool|step|sidecar):[A-Za-z0-9._:-]{1,96}$/
export const MAX_SESSION_INSPECT_HANDLE_LENGTH = 128
export const SESSION_INSPECT_CURSOR_RE = /^(?:turn|idx|byte):\d{1,20}$/
export const DEFAULT_SESSION_INSPECT_MAX_CHARS = 16_000
export const MIN_SESSION_INSPECT_MAX_CHARS = 4_000
export const MAX_SESSION_INSPECT_MAX_CHARS = 32_000
export const MAX_SESSION_INSPECT_TURN_SPAN = 100
export const DEFAULT_SESSION_SEARCH_LIMIT = 15
export const MAX_SESSION_SEARCH_LIMIT = 50
export const DEFAULT_SESSION_SEARCH_MAX_AGE_HOURS = 72
export const MAX_SESSION_SEARCH_MAX_AGE_HOURS = 8_760
export const MAX_SESSION_SEARCH_QUERY_CHARS = 256

export type InspectIncludeActivity = 'summary' | 'full' | 'none'
export type SessionSearchScope = 'prose' | 'tools' | 'errors' | 'all'
export type InspectSessionMode = 'orient' | 'turns' | 'page' | 'handle'

export interface InspectSessionOptions {
  readonly turns?: string | undefined
  readonly before?: string | undefined
  readonly handle?: string | undefined
  readonly limit?: number | undefined
  readonly offsetChars?: number | undefined
  readonly includeActivity?: InspectIncludeActivity | undefined
  readonly maxChars?: number | undefined
}

export interface SearchSessionsOptions {
  readonly query: string
  readonly regex?: boolean | undefined
  readonly machineId?: string | undefined
  readonly host?: string | undefined
  readonly nativeId?: string | undefined
  readonly scope?: SessionSearchScope | undefined
  readonly limit?: number | undefined
  readonly maxAgeHours?: number | undefined
  readonly maxChars?: number | undefined
  readonly deadlineMs?: number | undefined
}

export interface InspectStats {
  readonly totalTurns: number
  readonly userPrompts: number
  readonly toolCalls: number
  readonly errorCount: number
  readonly checkpointCount: number
  readonly binaryAssetCount: number
  readonly sourceBytes: number
}

export interface PromptLandmark {
  readonly turn: number
  readonly at: string
  readonly preview: string
}

export interface EditedFileLandmark {
  readonly path: string
  readonly edits: number
  readonly lastTurn: number
}

export interface ErrorLandmark {
  readonly turn: number
  readonly kind: string
  readonly exitCode?: number | undefined
  readonly preview: string
  readonly handle?: string | undefined
}

export interface CheckpointLandmark {
  readonly turn: number
  readonly preview: string
  readonly handle?: string | undefined
}

export interface RefLandmark {
  readonly ref: string
  readonly turn: number
}

export interface SidecarStub {
  readonly handle: string
  readonly name: string
  readonly bytes: number
}

export interface BinaryAssetStub {
  readonly turn: number
  readonly mimeType: string
  readonly bytes: number
}

export interface BinaryAssetsSummary {
  readonly count: number
  readonly totalBytes: number
  readonly recent?: readonly BinaryAssetStub[] | undefined
}

export interface InspectOutline {
  readonly prompts: readonly PromptLandmark[]
  readonly omittedPrompts?: number | undefined
  readonly editedFiles: readonly EditedFileLandmark[]
  readonly omittedEditedFiles?: number | undefined
  readonly errors: readonly ErrorLandmark[]
  readonly omittedErrors?: number | undefined
  readonly checkpoints: readonly CheckpointLandmark[]
  readonly omittedCheckpoints?: number | undefined
  readonly refs: readonly RefLandmark[]
  readonly omittedRefs?: number | undefined
  readonly sidecars: readonly SidecarStub[]
  readonly assets: BinaryAssetsSummary
}

export interface InspectActivityStep {
  readonly kind: WorkStepSummary['kind']
  readonly label: string
  readonly path?: string | undefined
  readonly detail?: string | undefined
  readonly failed?: boolean | undefined
  readonly exitCode?: number | undefined
  readonly handle?: string | undefined
}

export interface InspectTurn {
  readonly turnNumber: number
  readonly role: TranscriptTurnRole
  readonly author: string
  readonly at: string
  readonly text: string
  readonly activitySummary?: string | undefined
  readonly activity?: readonly InspectActivityStep[] | undefined
  readonly handles?: readonly string[] | undefined
}

export interface SessionInspectOkBase {
  readonly status: 'ok'
  readonly untrusted: true
  readonly source: SessionRef
  readonly mode: InspectSessionMode
  readonly truncated: boolean
  readonly updatedAt: string
}

export interface SessionInspectOrientPayload extends SessionInspectOkBase {
  readonly mode: 'orient'
  readonly includeActivity: InspectIncludeActivity
  readonly stats: InspectStats
  readonly outline: InspectOutline
  readonly tail: readonly InspectTurn[]
  readonly hasMore: boolean
  readonly nextCursor?: string | undefined
}

export interface SessionInspectTurnsSlicePayload extends SessionInspectOkBase {
  readonly mode: 'turns' | 'page'
  readonly includeActivity: InspectIncludeActivity
  readonly totalTurns: number
  readonly turns: readonly InspectTurn[]
  readonly hasMore: boolean
  readonly nextCursor?: string | undefined
}

export interface SessionInspectHandlePayload extends SessionInspectOkBase {
  readonly mode: 'handle'
  readonly handle: string
  readonly kind: string
  readonly totalChars: number
  readonly offsetChars: number
  readonly hasMore: boolean
  readonly nextOffsetChars?: number | undefined
  readonly content: string
}

export type SessionInspectOkPayload =
  | SessionInspectOrientPayload
  | SessionInspectTurnsSlicePayload
  | SessionInspectHandlePayload

export type SessionInspectFailureStatus =
  | 'not_found'
  | 'refused'
  | 'offline'
  | 'error'

export interface SessionInspectFailure {
  readonly status: SessionInspectFailureStatus
  readonly code: string
  readonly message?: string | undefined
}

export type SessionInspectResult =
  | SessionInspectOkPayload
  | SessionInspectFailure

export interface SessionSearchHit {
  readonly source: SessionRef
  readonly turn?: number | undefined
  readonly field: string
  readonly excerpt: string
  readonly handle?: string | undefined
}

export interface SessionSearchOkPayload {
  readonly status: 'ok'
  readonly untrusted: true
  readonly truncated: boolean
  readonly hits: readonly SessionSearchHit[]
}

export type SessionSearchResult = SessionSearchOkPayload | SessionInspectFailure

export type SessionInspectWirePayload =
  | SessionInspectOkPayload
  | SessionSearchOkPayload

export type SessionInspectOpV1 =
  | {
      readonly kind: 'orient'
      readonly host: string
      readonly nativeId: string
      readonly limit?: number | undefined
      readonly includeActivity?: InspectIncludeActivity | undefined
      readonly maxChars?: number | undefined
    }
  | {
      readonly kind: 'turns'
      readonly host: string
      readonly nativeId: string
      readonly turns: string
      readonly includeActivity?: InspectIncludeActivity | undefined
      readonly maxChars?: number | undefined
    }
  | {
      readonly kind: 'page'
      readonly host: string
      readonly nativeId: string
      readonly before: string
      readonly limit?: number | undefined
      readonly includeActivity?: InspectIncludeActivity | undefined
      readonly maxChars?: number | undefined
    }
  | {
      readonly kind: 'handle'
      readonly host: string
      readonly nativeId: string
      readonly handle: string
      readonly offsetChars?: number | undefined
      readonly maxChars?: number | undefined
    }
  | {
      readonly kind: 'search'
      readonly query: string
      readonly regex?: boolean | undefined
      readonly host?: string | undefined
      readonly nativeId?: string | undefined
      readonly scope?: SessionSearchScope | undefined
      readonly limit?: number | undefined
      readonly maxAgeHours?: number | undefined
      readonly maxChars?: number | undefined
    }

export interface GladeSessionInspectRequestV1 {
  readonly requestId: string
  readonly targetMachineId: string
  readonly op: SessionInspectOpV1
  /** Self-asserted, audit-only metadata for agent readers; never trusted for auth. */
  readonly requestedBy?: SessionTranscriptRequesterV1 | undefined
  readonly requestedAt: string
}

export interface GladeSessionInspectResponseV1 {
  readonly requestId: string
  readonly machineId: string
  readonly status: 'ok' | 'not_found' | 'refused' | 'error'
  /** Inline inspection or search payload when <= 6 KiB. */
  readonly result?: SessionInspectWirePayload | undefined
  /** Gzipped JSON Board attachment when serialized payload > 6 KiB. */
  readonly attachment?: GladeSessionTranscriptAttachment | undefined
  readonly truncated?: boolean | undefined
  readonly error?: string | undefined
  readonly respondedAt: string
}

export function isValidSessionInspectHandle(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_SESSION_INSPECT_HANDLE_LENGTH &&
    SESSION_INSPECT_HANDLE_RE.test(value)
  )
}

export function isValidSessionInspectCursor(value: unknown): value is string {
  if (typeof value !== 'string' || !SESSION_INSPECT_CURSOR_RE.test(value)) {
    return false
  }
  if (value.startsWith('turn:')) {
    const n = Number(value.slice(5))
    return Number.isSafeInteger(n) && n >= 1
  }
  return true
}

export function parseSessionTurnRange(
  raw: string,
): { readonly start: number; readonly end: number } | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 48) return null
  const parts = trimmed.split('..')
  if (parts.length > 2) return null
  const parsePos = (s: string): number | null => {
    const t = s.trim()
    if (!/^\d{1,12}$/.test(t)) return null
    const n = Number(t)
    return Number.isSafeInteger(n) && n >= 1 ? n : null
  }
  if (parts.length === 1) {
    const n = parsePos(parts[0]!)
    return n !== null ? { start: n, end: n } : null
  }
  const start = parsePos(parts[0]!)
  const end = parsePos(parts[1]!)
  if (start === null || end === null || end < start) return null
  if (end - start + 1 > MAX_SESSION_INSPECT_TURN_SPAN) return null
  return { start, end }
}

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

/** Same known fields as late @1 peers, with an open Board registration. */
export type GladeSessionsV2 = GladeSessionsV1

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

const VALID_WORK_STEP_KINDS = new Set<WorkStepSummary['kind']>([
  'focus',
  'edit',
  'read',
  'command',
  'subagent',
  'tool',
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

const SESSION_ACTIVITIES = new Set<SessionActivity>([
  'running',
  'idle',
  'ended',
])
const TURN_OUTCOMES = new Set<TurnOutcome>([
  'completed',
  'failed',
  'aborted',
  'timed_out',
  'truncated',
  'unknown',
])
const PROMPT_KINDS = new Set<PendingPromptProjection['kind']>([
  'ask_user',
  'permission',
  'desktop_handoff',
])
const BLOCKER_KINDS = new Set<SessionBlocker['kind']>([
  'prompt',
  'error',
  'retry_loop',
  'delivery_wedged',
  'delegate_waiting',
])
const EVIDENCE_SOURCES = new Set<EndingEvidence['source']>([
  'ahp_local_turns',
  'copilot_sdk_jsonl',
  'codex_rollout',
  'claude_jsonl',
  'antigravity_db',
])

function isEndingTimestamp(v: unknown): boolean {
  if (
    typeof v !== 'string' ||
    v.length > 64 ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.test(
      v,
    )
  )
    return false
  // Date.parse normalizes February 30 and other impossible calendar dates.
  const date = v.slice(0, 10)
  return (
    Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().startsWith(date)
  )
}

function isOptionalEndingId(v: unknown): boolean {
  return (
    v === undefined ||
    (typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(v))
  )
}

function isValidSessionEnding(v: unknown): v is SessionEndingProjection {
  const ending = asObj(v)
  if (
    !ending ||
    !SESSION_ACTIVITIES.has(ending.activity as SessionActivity) ||
    !TURN_OUTCOMES.has(ending.lastTurnOutcome as TurnOutcome)
  )
    return false
  const evidence = asObj(ending.evidence)
  if (
    !evidence ||
    !EVIDENCE_SOURCES.has(evidence.source as EndingEvidence['source']) ||
    !isOptionalEndingId(evidence.turnId) ||
    !isEndingTimestamp(evidence.recordedAt) ||
    evidence.supersedesPriorTurns !== true
  )
    return false
  if (ending.pendingPrompt !== undefined) {
    const prompt = asObj(ending.pendingPrompt)
    if (
      !prompt ||
      !PROMPT_KINDS.has(prompt.kind as PendingPromptProjection['kind']) ||
      !isOptionalEndingId(prompt.toolCallId) ||
      !reqBoundedStr(prompt, 'title', 1, 512) ||
      !isEndingTimestamp(prompt.raisedAt) ||
      (prompt.multiSelect !== undefined &&
        typeof prompt.multiSelect !== 'boolean')
    )
      return false
    if (prompt.options !== undefined) {
      if (!Array.isArray(prompt.options) || prompt.options.length > 32)
        return false
      for (const option of prompt.options) {
        if (typeof option !== 'string' || option.length > 160 || !option.trim())
          return false
      }
    }
  }
  if (ending.blocker !== undefined) {
    const blocker = asObj(ending.blocker)
    if (
      !blocker ||
      !BLOCKER_KINDS.has(blocker.kind as SessionBlocker['kind']) ||
      !reqBoundedStr(blocker, 'summary', 1, 512) ||
      (blocker.retryCount !== undefined &&
        (typeof blocker.retryCount !== 'number' ||
          !Number.isSafeInteger(blocker.retryCount) ||
          blocker.retryCount < 0))
    )
      return false
  }
  return true
}

// Keep legacy readers in sync with the worker's SessionEndingProjection::status.
function statusForEnding(ending: SessionEndingProjection): SessionStatus {
  if (ending.pendingPrompt) return 'awaiting_input'
  if (
    ending.lastTurnOutcome === 'failed' ||
    ending.lastTurnOutcome === 'timed_out'
  )
    return 'failed'
  return ending.activity === 'running' ? 'running' : 'idle'
}

function cleanEndingText(text: string, limit: number): string {
  // Mask local paths (including quoted names with spaces) before limiting expanded replacements.
  return scrubSecretsFromText(text)
    .replace(
      /(?:\bfile:\/+|\b[A-Z]:[\\/]|\\\\|(?<![\w/])(?:~|\.\.?)?\/(?![/\s]))[^\r\n"'`<>]+/gi,
      '[REDACTED_PATH]',
    )
    .slice(0, limit)
    .replace(/[\uD800-\uDBFF]$/, '')
}

function cleanSessionEnding(
  ending: SessionEndingProjection,
  summariesOnly = false,
): SessionEndingProjection {
  const { pendingPrompt: prompt, blocker, evidence } = ending
  return {
    activity: ending.activity,
    lastTurnOutcome: ending.lastTurnOutcome,
    evidence: {
      source: evidence.source,
      ...(evidence.turnId !== undefined &&
      scrubSecretsFromText(evidence.turnId) === evidence.turnId
        ? { turnId: evidence.turnId }
        : {}),
      recordedAt: evidence.recordedAt,
      supersedesPriorTurns: true,
    },
    ...(prompt
      ? {
          pendingPrompt: {
            kind: prompt.kind,
            ...(prompt.toolCallId !== undefined &&
            scrubSecretsFromText(prompt.toolCallId) === prompt.toolCallId
              ? { toolCallId: prompt.toolCallId }
              : {}),
            title: summariesOnly
              ? prompt.kind
              : cleanEndingText(prompt.title, 512),
            ...(!summariesOnly && prompt.options !== undefined
              ? {
                  options: prompt.options.map((option) =>
                    cleanEndingText(option, 160),
                  ),
                }
              : {}),
            ...(prompt.multiSelect !== undefined
              ? { multiSelect: prompt.multiSelect }
              : {}),
            raisedAt: prompt.raisedAt,
          },
        }
      : {}),
    ...(blocker
      ? {
          blocker: {
            kind: blocker.kind,
            summary: summariesOnly
              ? blocker.kind
              : cleanEndingText(blocker.summary, 512),
            ...(blocker.retryCount !== undefined
              ? { retryCount: blocker.retryCount }
              : {}),
          },
        }
      : {}),
  }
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
  if (so.ending !== undefined && !isValidSessionEnding(so.ending)) return false
  if (!reqBoundedStr(so, 'updatedAt', 10, 64)) return false
  if (!isValidCapabilities(so.capabilities)) return false
  if (
    so.project !== undefined &&
    (typeof so.project !== 'string' || so.project.length > 256)
  ) {
    return false
  }
  if (so.projects !== undefined) {
    if (
      !Array.isArray(so.projects) ||
      so.projects.length > MAX_SESSION_PROJECTS ||
      !so.projects.every(
        (p) =>
          typeof p === 'string' &&
          p.length <= 256 &&
          p === p.trim() &&
          isCanonicalRepoSlug(p),
      )
    ) {
      return false
    }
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

function makeSessionsFrameSchema(version: 1 | 2) {
  const jsonSchema = {
    type: 'object',
    additionalProperties: version === 2,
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
        items:
          version === 2
            ? { type: 'object', additionalProperties: true }
            : { type: 'object' },
      },
    },
  }

  function validate(input: unknown): GladeSessionsV1 | string {
    const o = asObj(input)
    if (!o) return `Expected glade.sessions@${version} object.`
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
      const cleanedProjects = cleanWireProjects(s.projects)
      cleanSessions.push({
        ref: {
          machineId: s.ref.machineId,
          host: s.ref.host,
          nativeId: s.ref.nativeId,
        },
        hostLabel: s.hostLabel,
        title: s.title,
        ...(s.project !== undefined ? { project: s.project } : {}),
        ...(cleanedProjects !== undefined ? { projects: cleanedProjects } : {}),
        status: s.ending ? statusForEnding(s.ending) : s.status,
        ...(s.ending !== undefined
          ? { ending: cleanSessionEnding(s.ending) }
          : {}),
        ...(s.statusDetail !== undefined
          ? { statusDetail: cleanEndingText(s.statusDetail, 512) }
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
  }

  return makeSchema<GladeSessionsV1>(jsonSchema, validate)
}

export const gladeSessionsFrameSchema = makeSessionsFrameSchema(1)
export const gladeSessionsV2FrameSchema = makeSessionsFrameSchema(2)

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

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0
}

function isPosInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1
}

function isInspectIncludeActivity(v: unknown): v is InspectIncludeActivity {
  return v === 'summary' || v === 'full' || v === 'none'
}

function isSessionSearchScope(v: unknown): v is SessionSearchScope {
  return v === 'prose' || v === 'tools' || v === 'errors' || v === 'all'
}

function validateSessionRefObj(v: unknown): SessionRef | null {
  const o = asObj(v)
  if (!o) return null
  const machineId = reqBoundedStr(o, 'machineId', 1, 128)
  const host = reqBoundedStr(o, 'host', 1, 64)
  const nativeId = reqBoundedStr(o, 'nativeId', 1, 128)
  if (!machineId || !host || !nativeId) return null
  return { machineId, host, nativeId }
}

function validateInspectActivityStep(v: unknown): InspectActivityStep | null {
  const o = asObj(v)
  if (!o) return null
  if (
    typeof o.kind !== 'string' ||
    !VALID_WORK_STEP_KINDS.has(o.kind as WorkStepSummary['kind'])
  ) {
    return null
  }
  if (typeof o.label !== 'string' || o.label.length > 1000) return null
  if (
    o.path !== undefined &&
    (typeof o.path !== 'string' || o.path.length > 1000)
  ) {
    return null
  }
  if (
    o.detail !== undefined &&
    (typeof o.detail !== 'string' || o.detail.length > 16_000)
  ) {
    return null
  }
  if (o.failed !== undefined && typeof o.failed !== 'boolean') return null
  if (
    o.exitCode !== undefined &&
    (typeof o.exitCode !== 'number' || !Number.isInteger(o.exitCode))
  ) {
    return null
  }
  if (o.handle !== undefined && !isValidSessionInspectHandle(o.handle)) {
    return null
  }
  return {
    kind: o.kind as WorkStepSummary['kind'],
    label: o.label,
    ...(typeof o.path === 'string' ? { path: o.path } : {}),
    ...(typeof o.detail === 'string' ? { detail: o.detail } : {}),
    ...(typeof o.failed === 'boolean' ? { failed: o.failed } : {}),
    ...(typeof o.exitCode === 'number' ? { exitCode: o.exitCode } : {}),
    ...(typeof o.handle === 'string' ? { handle: o.handle } : {}),
  }
}

function validateInspectTurn(v: unknown): InspectTurn | null {
  const o = asObj(v)
  if (!o) return null
  if (!isPosInt(o.turnNumber)) return null
  if (
    typeof o.role !== 'string' ||
    !VALID_TURN_ROLES.has(o.role as TranscriptTurnRole)
  ) {
    return null
  }
  if (typeof o.author !== 'string' || o.author.length > 256) return null
  if (typeof o.at !== 'string' || o.at.length > 64) return null
  if (typeof o.text !== 'string' || o.text.length > 64_000) return null
  if (
    o.activitySummary !== undefined &&
    (typeof o.activitySummary !== 'string' || o.activitySummary.length > 2000)
  ) {
    return null
  }
  let activity: InspectActivityStep[] | undefined
  if (o.activity !== undefined) {
    if (!Array.isArray(o.activity) || o.activity.length > 200) return null
    activity = []
    for (const step of o.activity) {
      const valid = validateInspectActivityStep(step)
      if (!valid) return null
      activity.push(valid)
    }
  }
  let handles: string[] | undefined
  if (o.handles !== undefined) {
    if (!Array.isArray(o.handles) || o.handles.length > 64) return null
    handles = []
    for (const h of o.handles) {
      if (!isValidSessionInspectHandle(h)) return null
      handles.push(h)
    }
  }
  return {
    turnNumber: o.turnNumber,
    role: o.role as TranscriptTurnRole,
    author: o.author,
    at: o.at,
    text: o.text,
    ...(typeof o.activitySummary === 'string'
      ? { activitySummary: o.activitySummary }
      : {}),
    ...(activity !== undefined ? { activity } : {}),
    ...(handles !== undefined && handles.length > 0 ? { handles } : {}),
  }
}

function validateInspectStats(v: unknown): InspectStats | null {
  const o = asObj(v)
  if (!o) return null
  if (
    !isNonNegInt(o.totalTurns) ||
    !isNonNegInt(o.userPrompts) ||
    !isNonNegInt(o.toolCalls) ||
    !isNonNegInt(o.errorCount) ||
    !isNonNegInt(o.checkpointCount) ||
    !isNonNegInt(o.binaryAssetCount) ||
    !isNonNegInt(o.sourceBytes)
  ) {
    return null
  }
  return {
    totalTurns: o.totalTurns,
    userPrompts: o.userPrompts,
    toolCalls: o.toolCalls,
    errorCount: o.errorCount,
    checkpointCount: o.checkpointCount,
    binaryAssetCount: o.binaryAssetCount,
    sourceBytes: o.sourceBytes,
  }
}

function validateInspectOutline(v: unknown): InspectOutline | null {
  const o = asObj(v)
  if (!o) return null
  if (
    !Array.isArray(o.prompts) ||
    !Array.isArray(o.editedFiles) ||
    !Array.isArray(o.errors) ||
    !Array.isArray(o.checkpoints) ||
    !Array.isArray(o.refs) ||
    !Array.isArray(o.sidecars)
  ) {
    return null
  }
  if (
    o.prompts.length > 100 ||
    o.editedFiles.length > 100 ||
    o.errors.length > 100 ||
    o.checkpoints.length > 100 ||
    o.refs.length > 200 ||
    o.sidecars.length > 100
  ) {
    return null
  }
  const optNonNeg = (key: string): number | undefined | null => {
    const val = o[key]
    if (val === undefined) return undefined
    return isNonNegInt(val) ? val : null
  }
  const omittedPrompts = optNonNeg('omittedPrompts')
  const omittedEditedFiles = optNonNeg('omittedEditedFiles')
  const omittedErrors = optNonNeg('omittedErrors')
  const omittedCheckpoints = optNonNeg('omittedCheckpoints')
  const omittedRefs = optNonNeg('omittedRefs')
  if (
    omittedPrompts === null ||
    omittedEditedFiles === null ||
    omittedErrors === null ||
    omittedCheckpoints === null ||
    omittedRefs === null
  ) {
    return null
  }

  const prompts: PromptLandmark[] = []
  for (const item of o.prompts) {
    const p = asObj(item)
    if (
      !p ||
      !isPosInt(p.turn) ||
      typeof p.at !== 'string' ||
      p.at.length > 64 ||
      typeof p.preview !== 'string' ||
      p.preview.length > 2000
    ) {
      return null
    }
    prompts.push({ turn: p.turn, at: p.at, preview: p.preview })
  }

  const editedFiles: EditedFileLandmark[] = []
  for (const item of o.editedFiles) {
    const f = asObj(item)
    if (
      !f ||
      typeof f.path !== 'string' ||
      f.path.length === 0 ||
      f.path.length > 1000 ||
      !isPosInt(f.edits) ||
      !isPosInt(f.lastTurn)
    ) {
      return null
    }
    editedFiles.push({ path: f.path, edits: f.edits, lastTurn: f.lastTurn })
  }

  const errors: ErrorLandmark[] = []
  for (const item of o.errors) {
    const e = asObj(item)
    if (
      !e ||
      !isPosInt(e.turn) ||
      typeof e.kind !== 'string' ||
      e.kind.length > 256 ||
      typeof e.preview !== 'string' ||
      e.preview.length > 2000
    ) {
      return null
    }
    if (
      e.exitCode !== undefined &&
      (typeof e.exitCode !== 'number' || !Number.isInteger(e.exitCode))
    ) {
      return null
    }
    if (e.handle !== undefined && !isValidSessionInspectHandle(e.handle)) {
      return null
    }
    errors.push({
      turn: e.turn,
      kind: e.kind,
      ...(typeof e.exitCode === 'number' ? { exitCode: e.exitCode } : {}),
      preview: e.preview,
      ...(typeof e.handle === 'string' ? { handle: e.handle } : {}),
    })
  }

  const checkpoints: CheckpointLandmark[] = []
  for (const item of o.checkpoints) {
    const c = asObj(item)
    if (
      !c ||
      !isPosInt(c.turn) ||
      typeof c.preview !== 'string' ||
      c.preview.length > 2000
    ) {
      return null
    }
    if (c.handle !== undefined && !isValidSessionInspectHandle(c.handle)) {
      return null
    }
    checkpoints.push({
      turn: c.turn,
      preview: c.preview,
      ...(typeof c.handle === 'string' ? { handle: c.handle } : {}),
    })
  }

  const refs: RefLandmark[] = []
  for (const item of o.refs) {
    const r = asObj(item)
    if (
      !r ||
      typeof r.ref !== 'string' ||
      r.ref.length === 0 ||
      r.ref.length > 256 ||
      !isPosInt(r.turn)
    ) {
      return null
    }
    refs.push({ ref: r.ref, turn: r.turn })
  }

  const sidecars: SidecarStub[] = []
  for (const item of o.sidecars) {
    const s = asObj(item)
    if (
      !s ||
      !isValidSessionInspectHandle(s.handle) ||
      typeof s.name !== 'string' ||
      s.name.length === 0 ||
      s.name.length > 256 ||
      !isNonNegInt(s.bytes)
    ) {
      return null
    }
    sidecars.push({ handle: s.handle, name: s.name, bytes: s.bytes })
  }

  const assetsObj = asObj(o.assets)
  if (
    !assetsObj ||
    !isNonNegInt(assetsObj.count) ||
    !isNonNegInt(assetsObj.totalBytes)
  ) {
    return null
  }
  let recent: BinaryAssetStub[] | undefined
  if (assetsObj.recent !== undefined) {
    if (!Array.isArray(assetsObj.recent) || assetsObj.recent.length > 32) {
      return null
    }
    recent = []
    for (const item of assetsObj.recent) {
      const a = asObj(item)
      if (
        !a ||
        !isPosInt(a.turn) ||
        typeof a.mimeType !== 'string' ||
        a.mimeType.length > 128 ||
        !isNonNegInt(a.bytes)
      ) {
        return null
      }
      recent.push({ turn: a.turn, mimeType: a.mimeType, bytes: a.bytes })
    }
  }

  return {
    prompts,
    ...(omittedPrompts !== undefined && omittedPrompts > 0
      ? { omittedPrompts }
      : {}),
    editedFiles,
    ...(omittedEditedFiles !== undefined && omittedEditedFiles > 0
      ? { omittedEditedFiles }
      : {}),
    errors,
    ...(omittedErrors !== undefined && omittedErrors > 0
      ? { omittedErrors }
      : {}),
    checkpoints,
    ...(omittedCheckpoints !== undefined && omittedCheckpoints > 0
      ? { omittedCheckpoints }
      : {}),
    refs,
    ...(omittedRefs !== undefined && omittedRefs > 0 ? { omittedRefs } : {}),
    sidecars,
    assets: {
      count: assetsObj.count,
      totalBytes: assetsObj.totalBytes,
      ...(recent !== undefined && recent.length > 0 ? { recent } : {}),
    },
  }
}

export function validateSessionInspectPayload(
  v: unknown,
  expectedKind?: SessionInspectOpV1['kind'],
): SessionInspectWirePayload | null {
  const o = asObj(v)
  if (!o) return null
  if (o.status !== 'ok' || o.untrusted !== true) return null
  if (typeof o.truncated !== 'boolean') return null

  // Search payload has no `mode` field; it has `hits`.
  if (o.mode === undefined) {
    if (expectedKind !== undefined && expectedKind !== 'search') return null
    if (!Array.isArray(o.hits) || o.hits.length > MAX_SESSION_SEARCH_LIMIT) {
      return null
    }
    const hits: SessionSearchHit[] = []
    for (const item of o.hits) {
      const h = asObj(item)
      if (!h) return null
      const source = validateSessionRefObj(h.source)
      if (!source) return null
      if (h.turn !== undefined && !isPosInt(h.turn)) return null
      if (typeof h.field !== 'string' || h.field.length > 64) return null
      if (typeof h.excerpt !== 'string' || h.excerpt.length > 8_000) {
        return null
      }
      if (h.handle !== undefined && !isValidSessionInspectHandle(h.handle)) {
        return null
      }
      hits.push({
        source,
        ...(typeof h.turn === 'number' ? { turn: h.turn } : {}),
        field: h.field,
        excerpt: h.excerpt,
        ...(typeof h.handle === 'string' ? { handle: h.handle } : {}),
      })
    }
    return {
      status: 'ok',
      untrusted: true,
      truncated: o.truncated,
      hits,
    }
  }

  const source = validateSessionRefObj(o.source)
  const updatedAt = reqBoundedStr(o, 'updatedAt', 1, 64)
  if (!source || !updatedAt) return null

  if (o.mode === 'orient') {
    if (expectedKind !== undefined && expectedKind !== 'orient') return null
    if (!isInspectIncludeActivity(o.includeActivity)) return null
    const stats = validateInspectStats(o.stats)
    const outline = validateInspectOutline(o.outline)
    if (!stats || !outline) return null
    if (!Array.isArray(o.tail) || o.tail.length > 100) return null
    const tail: InspectTurn[] = []
    for (const item of o.tail) {
      const valid = validateInspectTurn(item)
      if (!valid) return null
      tail.push(valid)
    }
    if (typeof o.hasMore !== 'boolean') return null
    if (
      o.nextCursor !== undefined &&
      !isValidSessionInspectCursor(o.nextCursor)
    ) {
      return null
    }
    return {
      status: 'ok',
      untrusted: true,
      source,
      mode: 'orient',
      truncated: o.truncated,
      updatedAt,
      includeActivity: o.includeActivity,
      stats,
      outline,
      tail,
      hasMore: o.hasMore,
      ...(typeof o.nextCursor === 'string' ? { nextCursor: o.nextCursor } : {}),
    }
  }

  if (o.mode === 'turns' || o.mode === 'page') {
    if (expectedKind !== undefined && expectedKind !== o.mode) return null
    if (!isInspectIncludeActivity(o.includeActivity)) return null
    if (!isNonNegInt(o.totalTurns)) return null
    if (!Array.isArray(o.turns) || o.turns.length > 100) return null
    const turns: InspectTurn[] = []
    for (const item of o.turns) {
      const valid = validateInspectTurn(item)
      if (!valid) return null
      turns.push(valid)
    }
    if (typeof o.hasMore !== 'boolean') return null
    if (
      o.nextCursor !== undefined &&
      !isValidSessionInspectCursor(o.nextCursor)
    ) {
      return null
    }
    return {
      status: 'ok',
      untrusted: true,
      source,
      mode: o.mode,
      truncated: o.truncated,
      updatedAt,
      includeActivity: o.includeActivity,
      totalTurns: o.totalTurns,
      turns,
      hasMore: o.hasMore,
      ...(typeof o.nextCursor === 'string' ? { nextCursor: o.nextCursor } : {}),
    }
  }

  if (o.mode === 'handle') {
    if (expectedKind !== undefined && expectedKind !== 'handle') return null
    if (!isValidSessionInspectHandle(o.handle)) return null
    if (
      typeof o.kind !== 'string' ||
      o.kind.length === 0 ||
      o.kind.length > 32
    ) {
      return null
    }
    if (!isNonNegInt(o.totalChars) || !isNonNegInt(o.offsetChars)) return null
    if (typeof o.hasMore !== 'boolean') return null
    if (o.nextOffsetChars !== undefined && !isNonNegInt(o.nextOffsetChars)) {
      return null
    }
    if (typeof o.content !== 'string' || o.content.length > 128_000) {
      return null
    }
    return {
      status: 'ok',
      untrusted: true,
      source,
      mode: 'handle',
      truncated: o.truncated,
      updatedAt,
      handle: o.handle,
      kind: o.kind,
      totalChars: o.totalChars,
      offsetChars: o.offsetChars,
      hasMore: o.hasMore,
      ...(typeof o.nextOffsetChars === 'number'
        ? { nextOffsetChars: o.nextOffsetChars }
        : {}),
      content: o.content,
    }
  }

  return null
}

export function validateSessionInspectOp(
  v: unknown,
): SessionInspectOpV1 | string {
  const o = asObj(v)
  if (!o || typeof o.kind !== 'string') {
    return 'op must be an object with a valid kind.'
  }

  const parseMaxChars = (): number | undefined | null => {
    if (o.maxChars === undefined) return undefined
    if (
      typeof o.maxChars !== 'number' ||
      !Number.isInteger(o.maxChars) ||
      o.maxChars < MIN_SESSION_INSPECT_MAX_CHARS ||
      o.maxChars > MAX_SESSION_INSPECT_MAX_CHARS
    ) {
      return null
    }
    return o.maxChars
  }

  const maxChars = parseMaxChars()
  if (maxChars === null) {
    return `op.maxChars must be an integer between ${MIN_SESSION_INSPECT_MAX_CHARS} and ${MAX_SESSION_INSPECT_MAX_CHARS}.`
  }

  if (o.kind === 'search') {
    if (
      typeof o.query !== 'string' ||
      o.query.trim().length === 0 ||
      o.query.length > MAX_SESSION_SEARCH_QUERY_CHARS
    ) {
      return `search op requires non-empty query <= ${MAX_SESSION_SEARCH_QUERY_CHARS} chars.`
    }
    if (o.regex !== undefined && typeof o.regex !== 'boolean') {
      return 'search op.regex must be a boolean.'
    }
    const host =
      o.host !== undefined ? reqBoundedStr(o, 'host', 1, 64) : undefined
    if (o.host !== undefined && !host) {
      return 'search op.host must be 1..64 chars.'
    }
    const nativeId =
      o.nativeId !== undefined
        ? reqBoundedStr(o, 'nativeId', 1, 128)
        : undefined
    if (o.nativeId !== undefined && !nativeId) {
      return 'search op.nativeId must be 1..128 chars.'
    }
    if (o.scope !== undefined && !isSessionSearchScope(o.scope)) {
      return 'search op.scope must be prose, tools, errors, or all.'
    }
    if (
      o.limit !== undefined &&
      (typeof o.limit !== 'number' ||
        !Number.isInteger(o.limit) ||
        o.limit < 1 ||
        o.limit > MAX_SESSION_SEARCH_LIMIT)
    ) {
      return `search op.limit must be an integer between 1 and ${MAX_SESSION_SEARCH_LIMIT}.`
    }
    if (
      o.maxAgeHours !== undefined &&
      (typeof o.maxAgeHours !== 'number' ||
        !Number.isFinite(o.maxAgeHours) ||
        o.maxAgeHours < 1 ||
        o.maxAgeHours > MAX_SESSION_SEARCH_MAX_AGE_HOURS)
    ) {
      return `search op.maxAgeHours must be between 1 and ${MAX_SESSION_SEARCH_MAX_AGE_HOURS}.`
    }
    return {
      kind: 'search',
      query: o.query,
      ...(typeof o.regex === 'boolean' ? { regex: o.regex } : {}),
      ...(host ? { host } : {}),
      ...(nativeId ? { nativeId } : {}),
      ...(o.scope !== undefined ? { scope: o.scope } : {}),
      ...(typeof o.limit === 'number' ? { limit: o.limit } : {}),
      ...(typeof o.maxAgeHours === 'number'
        ? { maxAgeHours: o.maxAgeHours }
        : {}),
      ...(maxChars !== undefined ? { maxChars } : {}),
    }
  }

  const host = reqBoundedStr(o, 'host', 1, 64)
  const nativeId = reqBoundedStr(o, 'nativeId', 1, 128)
  if (!host || !nativeId) {
    return `${o.kind} op requires bounded host and nativeId.`
  }

  if (o.kind === 'handle') {
    if (!isValidSessionInspectHandle(o.handle)) {
      return 'handle op requires a syntactically valid handle token.'
    }
    if (o.offsetChars !== undefined && !isNonNegInt(o.offsetChars)) {
      return 'handle op.offsetChars must be a non-negative integer.'
    }
    return {
      kind: 'handle',
      host,
      nativeId,
      handle: o.handle,
      ...(typeof o.offsetChars === 'number'
        ? { offsetChars: o.offsetChars }
        : {}),
      ...(maxChars !== undefined ? { maxChars } : {}),
    }
  }

  if (
    o.includeActivity !== undefined &&
    !isInspectIncludeActivity(o.includeActivity)
  ) {
    return 'op.includeActivity must be summary, full, or none.'
  }

  if (o.kind === 'orient') {
    if (
      o.limit !== undefined &&
      (typeof o.limit !== 'number' ||
        !Number.isInteger(o.limit) ||
        o.limit < 1 ||
        o.limit > 100)
    ) {
      return 'orient op.limit must be an integer between 1 and 100.'
    }
    return {
      kind: 'orient',
      host,
      nativeId,
      ...(typeof o.limit === 'number' ? { limit: o.limit } : {}),
      ...(o.includeActivity !== undefined
        ? { includeActivity: o.includeActivity }
        : {}),
      ...(maxChars !== undefined ? { maxChars } : {}),
    }
  }

  if (o.kind === 'turns') {
    if (
      typeof o.turns !== 'string' ||
      parseSessionTurnRange(o.turns) === null
    ) {
      return 'turns op requires a valid 1-based turn or range (max span 100).'
    }
    return {
      kind: 'turns',
      host,
      nativeId,
      turns: o.turns.trim(),
      ...(o.includeActivity !== undefined
        ? { includeActivity: o.includeActivity }
        : {}),
      ...(maxChars !== undefined ? { maxChars } : {}),
    }
  }

  if (o.kind === 'page') {
    if (!isValidSessionInspectCursor(o.before)) {
      return 'page op requires a valid before cursor.'
    }
    if (
      o.limit !== undefined &&
      (typeof o.limit !== 'number' ||
        !Number.isInteger(o.limit) ||
        o.limit < 1 ||
        o.limit > 100)
    ) {
      return 'page op.limit must be an integer between 1 and 100.'
    }
    return {
      kind: 'page',
      host,
      nativeId,
      before: o.before,
      ...(typeof o.limit === 'number' ? { limit: o.limit } : {}),
      ...(o.includeActivity !== undefined
        ? { includeActivity: o.includeActivity }
        : {}),
      ...(maxChars !== undefined ? { maxChars } : {}),
    }
  }

  return 'op.kind must be orient, turns, page, handle, or search.'
}

export const gladeSessionInspectRequestSchema =
  makeSchema<GladeSessionInspectRequestV1>(
    {
      type: 'object',
      additionalProperties: false,
      required: ['requestId', 'targetMachineId', 'op', 'requestedAt'],
      properties: {
        requestId: { type: 'string', minLength: 4, maxLength: 128 },
        targetMachineId: { type: 'string', minLength: 1, maxLength: 128 },
        op: { type: 'object' },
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
      if (!o) return 'Expected glade.session-inspect-request@1 object.'
      const requestId = reqBoundedStr(o, 'requestId', 4, 128)
      const targetMachineId = reqBoundedStr(o, 'targetMachineId', 1, 128)
      const requestedAt = reqBoundedStr(o, 'requestedAt', 10, 64)
      if (!requestId || !targetMachineId || !requestedAt) {
        return 'Missing or out-of-bounds required session inspect request fields.'
      }
      const op = validateSessionInspectOp(o.op)
      if (typeof op === 'string') return op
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
        op,
        ...(requestedBy ? { requestedBy } : {}),
        requestedAt,
      }
    },
  )

export const gladeSessionInspectResponseSchema =
  makeSchema<GladeSessionInspectResponseV1>(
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
        result: { type: 'object' },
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
      if (!o) return 'Expected glade.session-inspect-response@1 object.'
      const requestId = reqBoundedStr(o, 'requestId', 4, 128)
      const machineId = reqBoundedStr(o, 'machineId', 1, 128)
      const respondedAt = reqBoundedStr(o, 'respondedAt', 10, 64)
      const status = o.status
      if (!requestId || !machineId || !respondedAt) {
        return 'Missing or out-of-bounds required session inspect response fields.'
      }
      if (
        status !== 'ok' &&
        status !== 'not_found' &&
        status !== 'refused' &&
        status !== 'error'
      ) {
        return 'Invalid status in session inspect response.'
      }
      let result: SessionInspectWirePayload | undefined
      if (o.result !== undefined) {
        const validated = validateSessionInspectPayload(o.result)
        if (!validated) {
          return 'Invalid inline session inspect payload.'
        }
        result = validated
      }
      let attachment: GladeSessionTranscriptAttachment | undefined
      if (o.attachment !== undefined) {
        const validated = validateTranscriptAttachment(o.attachment)
        if (!validated) {
          return 'Invalid session inspect attachment metadata.'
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
        ...(result !== undefined ? { result } : {}),
        ...(attachment !== undefined ? { attachment } : {}),
        ...(typeof o.truncated === 'boolean' ? { truncated: o.truncated } : {}),
        ...(typeof o.error === 'string' ? { error: o.error } : {}),
        respondedAt,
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
    'session-inspect-request': {
      schema: gladeSessionInspectRequestSchema,
      description:
        'Owner-authenticated non-linear session inspection or single-machine search request (RFC 0012).',
      noSync: true,
    },
    'session-inspect-response': {
      schema: gladeSessionInspectResponseSchema,
      description:
        'Bounded non-linear session inspection or search reply (inline JSON or gzip Board attachment).',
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

// Only presence advances to @2; RPC, triage and focus-deck stay on @1.
export const gladeSessionsV2Protocol = defineProtocol({
  name: 'glade',
  version: 2,
  frames: {
    sessions: {
      ...gladeSessionsProtocol.frames.sessions,
      schema: gladeSessionsV2FrameSchema,
    },
  },
  initial: gladeSessionsProtocol.initial,
  reduce: (state) => ({ frames: state.frames + 1 }),
})

export const SESSION_BOARD_SCHEMAS = Object.freeze([
  ...protocolBoardSchemas(gladeSessionsProtocol),
  ...protocolBoardSchemas(gladeSessionsV2Protocol),
])
