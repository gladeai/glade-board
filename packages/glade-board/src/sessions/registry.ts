import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { gunzipSync, gzipSync } from 'node:zlib'
import type { Board as VercelBoard } from '@vercel/board'
import { formatBoardBlock } from '@gladeai/glade-board-protocol/board'
import {
  DEFAULT_SESSION_INSPECT_MAX_CHARS,
  GLADE_FOCUS_DECK_SCHEMA,
  GLADE_SESSION_INSPECT_REQUEST_SCHEMA,
  GLADE_SESSION_INSPECT_RESPONSE_SCHEMA,
  GLADE_SESSION_TRANSCRIPT_PAGE_SCHEMA,
  GLADE_SESSION_TRANSCRIPT_REQUEST_SCHEMA,
  GLADE_SESSION_TRIAGE_SCHEMA,
  GLADE_SESSIONS_V2_SCHEMA,
  gladeFocusDeckSchema,
  gladeSessionInspectRequestSchema,
  gladeSessionInspectResponseSchema,
  gladeSessionsFrameSchema,
  gladeSessionsV2FrameSchema,
  gladeSessionTranscriptPageSchema,
  gladeSessionTranscriptRequestSchema,
  gladeSessionTriageSchema,
  MAX_SESSION_ATTACHMENT_COMPRESSED_BYTES,
  MAX_SESSION_ATTACHMENT_UNCOMPRESSED_BYTES,
  DEFAULT_SESSION_SEARCH_LIMIT,
  DEFAULT_SESSION_SEARCH_MAX_AGE_HOURS,
  minSessionShareMode,
  parseSessionTurnRange,
  redactSessionSummaryForWire,
  scrubSecretsFromText,
  SESSION_BOARD_SCHEMAS,
  SESSION_READER_PROFILE,
  SESSIONS_FOCUS_DECK_CHANNEL,
  SESSIONS_PRESENCE_CHANNEL,
  SESSIONS_RPC_CHANNEL,
  SESSIONS_TRIAGE_CHANNEL,
  validateSessionInspectOp,
  validateSessionInspectPayload,
  validateTranscriptPage,
  type GladeFocusDeckV1,
  type GladeSessionInspectRequestV1,
  type GladeSessionInspectResponseV1,
  type GladeSessionsV1,
  type GladeSessionsV2,
  type GladeSessionTranscriptAttachment,
  type GladeSessionTranscriptPageV1,
  type GladeSessionTranscriptRequestV1,
  type GladeSessionTriageV1,
  type InspectIncludeActivity,
  type InspectSessionOptions,
  type InspectTurn,
  type ListSessionsOptions,
  type ProviderDiagnostic,
  type ReadTranscriptOptions,
  type SearchSessionsOptions,
  type SessionInspectOpV1,
  type SessionInspectResult,
  type SessionInspectWirePayload,
  type SessionProvider,
  type SessionRef,
  type SessionRegistry,
  type SessionSearchHit,
  type SessionSearchResult,
  type SessionShareMode,
  type SessionSummary,
  type SessionTranscriptRequesterV1,
  type TranscriptPage,
  type TranscriptResult,
  type TranscriptTurn,
  type WireSessionSummary,
} from '@gladeai/glade-board-protocol/sessions'
import type { ProtocolSchema } from '@gladeai/glade-board-protocol/protocol'
import { defaultMachineId } from '../presence.ts'
import {
  readOwnerAndProfileChannelRecords,
  readOwnerChannelRecords,
  readOwnerThreadReplies,
} from '../records.ts'
import { runSubprocess } from '../subprocess.ts'
import { resolveGladeWorkerBinary } from '../worker-bin.ts'

export const DEFAULT_SESSION_PRESENCE_TTL_MS = 5 * 60_000
export const DEFAULT_SESSION_PRESENCE_MIN_PUBLISH_INTERVAL_MS = 15_000
export const SESSION_PRESENCE_READ_LIMIT = 200
export const DEFAULT_SESSION_RPC_TIMEOUT_MS = 10_000
export const DEFAULT_SESSION_SEARCH_RPC_TIMEOUT_MS = 25_000
export const DEFAULT_REMOTE_SEARCH_DEADLINE_MS = 15_000
export const DEFAULT_AGENT_READ_RATE_LIMIT = 20
export const DEFAULT_AGENT_READ_RATE_WINDOW_MS = 60_000
const MAX_INLINE_PAGE_BYTES = 6 * 1024
const MAX_BOARD_MESSAGE_CHARS = 9_200
const MAX_COMPRESSED_ATTACHMENT_BYTES = MAX_SESSION_ATTACHMENT_COMPRESSED_BYTES
const MAX_UNCOMPRESSED_ATTACHMENT_BYTES =
  MAX_SESSION_ATTACHMENT_UNCOMPRESSED_BYTES
const MAX_RPC_REQUEST_AGE_MS = 2 * 60_000
const MAX_FUTURE_CLOCK_SKEW_MS = 60_000
const TOMBSTONE_PRESENCE_TTL_MS = 1_000

const CANONICAL_SESSION_HOSTS: ReadonlySet<string> = new Set([
  'antigravity',
  'claude-code',
  'codex',
  'copilot',
  'vscode-copilot',
])
const SAFE_NATIVE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SAFE_CODEX_NATIVE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SAFE_CURSOR_RE = /^(?:idx|byte):\d{1,20}$/

const answeredRequestTimestamps = new WeakMap<
  Set<string>,
  Map<string, number>
>()
const agentReadRateTimestamps = new WeakMap<Set<string>, number[]>()

export type LocalSessionProviderName =
  | 'antigravity'
  | 'claude-code'
  | 'codex'
  | 'copilot'
  | 'vscode-copilot'

export type SessionWatchEvent =
  | { readonly type: 'session_upserted'; readonly session: SessionSummary }
  | { readonly type: 'session_removed'; readonly ref: SessionRef }
  | {
      readonly type: 'transcript_appended'
      readonly ref: SessionRef
      readonly turns: readonly TranscriptTurn[]
      readonly tailCursor: string
      readonly truncated?: boolean | undefined
    }
  | { readonly type: 'cursor'; readonly cursor: string; readonly at: string }
  | { readonly type: 'diagnostic'; readonly diagnostic: ProviderDiagnostic }

export interface LocalSessionsWorkerOptions {
  readonly machineId?: string | undefined
  readonly providers?: readonly LocalSessionProviderName[] | undefined
  readonly excludeClaudeSessionIds?: ReadonlySet<string> | undefined
  readonly excludeCodexThreadIds?: ReadonlySet<string> | undefined
  readonly excludeCopilotSessionIds?: ReadonlySet<string> | undefined
  readonly includeClaudeCode?: boolean | undefined
  readonly includeCopilot?: boolean | undefined
  readonly antigravityDbPath?: string | undefined
  readonly antigravityBrainDir?: string | undefined
  readonly claudeDir?: string | undefined
  readonly codexDir?: string | undefined
  readonly copilotDir?: string | undefined
  readonly gladeBoardHome?: string | undefined
  readonly gladeBoardRunsDir?: string | undefined
  readonly workerBinaryPath?: string | undefined
}

export interface WatchSessionsOptions extends LocalSessionsWorkerOptions {
  readonly since?: string | undefined
  readonly debounceMs?: number | undefined
  readonly rescanMs?: number | undefined
  readonly maxAgeMs?: number | undefined
  readonly nowMs?: number | undefined
  readonly limit?: number | undefined
  readonly signal?: AbortSignal | undefined
}

interface WorkerListSessionsResponse {
  readonly machineId: string
  readonly sessions: readonly SessionSummary[]
  readonly diagnostics: readonly ProviderDiagnostic[]
  readonly cursor: string
}

function buildWorkerCommonSessionArgs(
  machineId: string,
  options: LocalSessionsWorkerOptions,
): string[] {
  const args: string[] = ['--machine-id', machineId]

  if (options.providers && options.providers.length > 0) {
    for (const p of options.providers) {
      args.push('--provider', p)
    }
  } else if (
    options.includeClaudeCode === false ||
    options.includeCopilot === false
  ) {
    args.push('--provider', 'antigravity', '--provider', 'codex')
    if (options.includeClaudeCode !== false) {
      args.push('--provider', 'claude-code')
    }
    if (options.includeCopilot !== false) {
      args.push('--provider', 'copilot', '--provider', 'vscode-copilot')
    }
  }

  if (
    options.excludeClaudeSessionIds &&
    options.excludeClaudeSessionIds.size > 0
  ) {
    args.push(
      '--exclude-claude',
      [...options.excludeClaudeSessionIds].join(','),
    )
  }
  if (options.excludeCodexThreadIds && options.excludeCodexThreadIds.size > 0) {
    args.push('--exclude-codex', [...options.excludeCodexThreadIds].join(','))
  }
  if (
    options.excludeCopilotSessionIds &&
    options.excludeCopilotSessionIds.size > 0
  ) {
    args.push(
      '--exclude-copilot',
      [...options.excludeCopilotSessionIds].join(','),
    )
  }
  if (options.antigravityDbPath) {
    args.push('--antigravity-db', options.antigravityDbPath)
  }
  if (options.antigravityBrainDir) {
    args.push('--antigravity-brain-dir', options.antigravityBrainDir)
  }
  if (options.claudeDir) {
    args.push('--claude-dir', options.claudeDir)
  }
  if (options.codexDir) {
    args.push('--codex-dir', options.codexDir)
  }
  if (options.copilotDir) {
    args.push('--copilot-dir', options.copilotDir)
  }
  if (options.gladeBoardHome) {
    args.push('--glade-board-home', options.gladeBoardHome)
  }
  if (options.gladeBoardRunsDir) {
    args.push('--glade-board-runs-dir', options.gladeBoardRunsDir)
  }
  return args
}

export async function* watchSessions(
  options: WatchSessionsOptions = {},
): AsyncIterable<SessionWatchEvent> {
  if (options.signal?.aborted) return

  const machineId = options.machineId ?? defaultMachineId()
  const bin = await resolveGladeWorkerBinary({
    explicitPath: options.workerBinaryPath,
  })
  const args = [
    'sessions',
    'watch',
    '--json',
    ...buildWorkerCommonSessionArgs(machineId, options),
  ]
  if (options.since) args.push('--since', options.since)
  if (options.debounceMs !== undefined) {
    args.push('--debounce-ms', String(options.debounceMs))
  }
  if (options.rescanMs !== undefined) {
    args.push('--rescan-ms', String(options.rescanMs))
  }
  if (options.maxAgeMs !== undefined) {
    args.push('--max-age-ms', String(options.maxAgeMs))
  }
  if (options.nowMs !== undefined) {
    args.push('--now-ms', String(options.nowMs))
  }
  if (options.limit !== undefined) {
    args.push('--limit', String(options.limit))
  }

  const child = spawn(bin, args, {
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })

  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk
  })

  const closePromise = new Promise<{
    code: number | null
    signal: NodeJS.Signals | null
  }>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ code, signal }))
  })

  const onAbort = () => {
    try {
      child.kill('SIGTERM')
    } catch {
      // ignore
    }
  }
  if (options.signal?.aborted) {
    onAbort()
  } else if (options.signal) {
    options.signal.addEventListener('abort', onAbort, { once: true })
  }

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let loopCompleted = false
  try {
    for await (const rawLine of rl) {
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      yield JSON.parse(trimmed) as SessionWatchEvent
      if (options.signal?.aborted) break
    }
    loopCompleted = true
  } finally {
    rl.close()
    options.signal?.removeEventListener('abort', onAbort)
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
    }
  }

  const exit = await closePromise
  if (
    loopCompleted &&
    !options.signal?.aborted &&
    exit.code !== 0 &&
    exit.code !== null
  ) {
    throw new Error(
      stderr.trim() ||
        `glade-worker sessions watch exited with code ${String(exit.code)}`,
    )
  }
}

interface UploadedAttachmentRef {
  readonly id: string
  readonly name: string
  readonly type: string
  readonly size: number
}

async function uploadTranscriptAttachment(
  raw: VercelBoard,
  filename: string,
  compressed: Uint8Array,
): Promise<UploadedAttachmentRef | null> {
  const copy = new Uint8Array(compressed.byteLength)
  copy.set(compressed)
  if (typeof raw.upload === 'function') {
    const uploaded = await raw.upload({
      name: filename,
      data: copy,
      type: 'application/gzip',
    })
    return {
      id: uploaded.id,
      name: uploaded.name,
      type: uploaded.type,
      size: uploaded.size,
    }
  }
  const legacy = (
    raw as unknown as {
      attachments?: {
        upload(
          data: Uint8Array,
          opts: { filename: string; contentType: string },
        ): Promise<{ id: string }>
      }
    }
  ).attachments
  if (legacy && typeof legacy.upload === 'function') {
    const uploaded = await legacy.upload(copy, {
      filename,
      contentType: 'application/gzip',
    })
    return {
      id: uploaded.id,
      name: filename,
      type: 'application/gzip',
      size: copy.byteLength,
    }
  }
  return null
}

async function downloadTranscriptAttachment(
  raw: VercelBoard,
  id: string,
  maxBytes: number = MAX_COMPRESSED_ATTACHMENT_BYTES,
): Promise<Uint8Array | null> {
  if (typeof raw.download === 'function') {
    const res = await raw.download(id)
    if (!res.ok) {
      throw new Error(
        `Failed to download transcript attachment "${id}" (HTTP ${String(res.status)}).`,
      )
    }
    const contentLength = res.headers?.get?.('content-length')
    if (contentLength) {
      const parsedLen = Number(contentLength)
      if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
        throw new Error(
          `Transcript attachment "${id}" exceeds maximum compressed size (${String(maxBytes)} bytes).`,
        )
      }
    }
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined)
            throw new Error(
              `Transcript attachment "${id}" exceeds maximum compressed size (${String(maxBytes)} bytes).`,
            )
          }
          chunks.push(value)
        }
      } finally {
        reader.releaseLock()
      }
      const out = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        out.set(chunk, offset)
        offset += chunk.byteLength
      }
      return out
    }
    const data = new Uint8Array(await res.arrayBuffer())
    if (data.byteLength > maxBytes) {
      throw new Error(
        `Transcript attachment "${id}" exceeds maximum compressed size (${String(maxBytes)} bytes).`,
      )
    }
    return data
  }
  const legacy = (
    raw as unknown as {
      attachments?: {
        download(id: string): Promise<Uint8Array | ArrayBuffer>
      }
    }
  ).attachments
  if (legacy && typeof legacy.download === 'function') {
    const data = await legacy.download(id)
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
    if (bytes.byteLength > maxBytes) {
      throw new Error(
        `Transcript attachment "${id}" exceeds maximum compressed size (${String(maxBytes)} bytes).`,
      )
    }
    return bytes
  }
  return null
}

export function scrubWireSessionSummary(
  input: SessionSummary,
  tier?: 'summaries' | 'transcripts',
): WireSessionSummary {
  const summary = redactSessionSummaryForWire(input, { tier })
  return {
    ...summary,
    title: scrubSecretsFromText(summary.title),
    ...(summary.summary !== undefined
      ? { summary: scrubSecretsFromText(summary.summary) }
      : {}),
    ...(summary.statusDetail !== undefined
      ? { statusDetail: scrubSecretsFromText(summary.statusDetail) }
      : {}),
  }
}

export function scrubTranscriptPage(page: TranscriptPage): TranscriptPage {
  const turns: TranscriptTurn[] = page.turns.map((turn) => ({
    ...turn,
    text: scrubSecretsFromText(turn.text),
    ...(turn.work
      ? {
          work: {
            ...turn.work,
            headline: scrubSecretsFromText(turn.work.headline),
            steps: turn.work.steps.map((step) => ({
              ...step,
              label: scrubSecretsFromText(step.label),
              ...(step.detail !== undefined
                ? { detail: scrubSecretsFromText(step.detail) }
                : {}),
            })),
            ...(turn.work.checklist
              ? {
                  checklist: turn.work.checklist.map((item) => ({
                    ...item,
                    title: scrubSecretsFromText(item.title),
                  })),
                }
              : {}),
          },
        }
      : {}),
    ...(turn.question
      ? {
          question: {
            ...turn.question,
            items: turn.question.items.map((item) => ({
              ...item,
              question: scrubSecretsFromText(item.question),
              options: item.options.map((opt) => scrubSecretsFromText(opt)),
              ...(item.answer !== undefined
                ? { answer: scrubSecretsFromText(item.answer) }
                : {}),
            })),
          },
        }
      : {}),
    ...(turn.segments
      ? {
          segments: turn.segments.map((s) => ({
            ...(s.quote ? { quote: scrubSecretsFromText(s.quote) } : {}),
            text: scrubSecretsFromText(s.text),
          })),
        }
      : {}),
    ...(turn.meta
      ? {
          meta: {
            ...turn.meta,
            ...(turn.meta.command !== undefined
              ? { command: scrubSecretsFromText(turn.meta.command) }
              : {}),
          },
        }
      : {}),
  }))
  return { ...page, turns }
}

export function scrubInspectTurn(turn: InspectTurn): InspectTurn {
  return {
    ...turn,
    text: scrubSecretsFromText(turn.text),
    ...(turn.activitySummary !== undefined
      ? { activitySummary: scrubSecretsFromText(turn.activitySummary) }
      : {}),
    ...(turn.activity !== undefined
      ? {
          activity: turn.activity.map((step) => ({
            ...step,
            label: scrubSecretsFromText(step.label),
            ...(step.path !== undefined
              ? { path: scrubSecretsFromText(step.path) }
              : {}),
            ...(step.detail !== undefined
              ? { detail: scrubSecretsFromText(step.detail) }
              : {}),
          })),
        }
      : {}),
  }
}

export function scrubSessionInspectPayload<T extends SessionInspectWirePayload>(
  payload: T,
): T {
  if (!('mode' in payload)) {
    return {
      ...payload,
      hits: payload.hits.map((hit) => ({
        ...hit,
        excerpt: scrubSecretsFromText(hit.excerpt),
      })),
    }
  }
  if (payload.mode === 'orient') {
    return {
      ...payload,
      outline: {
        ...payload.outline,
        prompts: payload.outline.prompts.map((p) => ({
          ...p,
          preview: scrubSecretsFromText(p.preview),
        })),
        editedFiles: payload.outline.editedFiles.map((f) => ({
          ...f,
          path: scrubSecretsFromText(f.path),
        })),
        errors: payload.outline.errors.map((e) => ({
          ...e,
          preview: scrubSecretsFromText(e.preview),
        })),
        checkpoints: payload.outline.checkpoints.map((c) => ({
          ...c,
          preview: scrubSecretsFromText(c.preview),
        })),
        refs: payload.outline.refs.map((r) => ({
          ...r,
          ref: scrubSecretsFromText(r.ref),
        })),
        sidecars: payload.outline.sidecars.map((s) => ({
          ...s,
          name: scrubSecretsFromText(s.name),
        })),
      },
      tail: payload.tail.map(scrubInspectTurn),
    }
  }
  if (payload.mode === 'turns' || payload.mode === 'page') {
    return {
      ...payload,
      turns: payload.turns.map(scrubInspectTurn),
    }
  }
  if (payload.mode === 'handle') {
    return {
      ...payload,
      content: scrubSecretsFromText(payload.content),
    }
  }
  return payload
}

export interface RemoteSessionBridge {
  listRemoteSessions(options?: {
    readonly localMachineId: string
    readonly nowMs?: number | undefined
  }): Promise<{
    readonly sessions: readonly SessionSummary[]
    readonly diagnostics: readonly ProviderDiagnostic[]
  }>
  readRemoteTranscript(
    ref: SessionRef,
    options?: ReadTranscriptOptions,
  ): Promise<TranscriptResult>
  inspectRemoteSession?(
    ref: SessionRef,
    options?: InspectSessionOptions,
  ): Promise<SessionInspectResult>
  searchRemoteSessions?(
    options: SearchSessionsOptions,
  ): Promise<SessionSearchResult>
  readTriageMap?(options?: {
    readonly limit?: number | undefined
  }): Promise<ReadonlyMap<string, GladeSessionTriageV1>>
  publishTriage?(entry: GladeSessionTriageV1): Promise<void>
  readFocusDeck?(options?: {
    readonly limit?: number | undefined
  }): Promise<GladeFocusDeckV1 | null>
  publishFocusDeck?(deck: GladeFocusDeckV1): Promise<void>
}

export interface CreateSessionRegistryOptions extends LocalSessionsWorkerOptions {
  readonly localProviders?: readonly SessionProvider[] | undefined
  readonly remoteBridge?: RemoteSessionBridge | undefined
}

export function createSessionRegistry(
  options: CreateSessionRegistryOptions = {},
): SessionRegistry {
  const machineId = options.machineId ?? defaultMachineId()
  const customProviders = options.localProviders
  const byHost = customProviders
    ? new Map<string, SessionProvider>(customProviders.map((p) => [p.host, p]))
    : null

  return {
    machineId,

    async listSessions(opts?: ListSessionsOptions) {
      const diagnostics: ProviderDiagnostic[] = []
      const seen = new Set<string>()
      const sessions: SessionSummary[] = []

      if (customProviders) {
        const results = await Promise.allSettled(
          customProviders.map((p) => p.listSessions(opts)),
        )
        for (let i = 0; i < results.length; i++) {
          const res = results[i]!
          const provider = customProviders[i]!
          if (res.status === 'rejected') {
            const msg =
              res.reason instanceof Error
                ? res.reason.message
                : String(res.reason)
            diagnostics.push({
              source: `local:${provider.host}`,
              code: msg.includes('SQLITE_BUSY') ? 'locked' : 'error',
              message: msg,
            })
            continue
          }
          for (const item of res.value) {
            const dedupeKey = `${machineId}:${item.host}:${item.nativeId}`
            if (seen.has(dedupeKey)) continue
            seen.add(dedupeKey)
            const { host, nativeId, lineage, ...rest } = item
            sessions.push({
              ...rest,
              ...(lineage !== undefined
                ? {
                    lineage: {
                      ...(lineage.parentRef !== undefined
                        ? {
                            parentRef: {
                              machineId:
                                lineage.parentRef.machineId ?? machineId,
                              host: lineage.parentRef.host,
                              nativeId: lineage.parentRef.nativeId,
                            },
                          }
                        : {}),
                      ...(lineage.continuedFromRef !== undefined
                        ? {
                            continuedFromRef: {
                              machineId:
                                lineage.continuedFromRef.machineId ?? machineId,
                              host: lineage.continuedFromRef.host,
                              nativeId: lineage.continuedFromRef.nativeId,
                            },
                          }
                        : {}),
                      ...(lineage.forkKind !== undefined
                        ? { forkKind: lineage.forkKind }
                        : {}),
                    },
                  }
                : {}),
              ref: { machineId, host, nativeId },
            })
          }
        }
      } else {
        try {
          const bin = await resolveGladeWorkerBinary({
            explicitPath: options.workerBinaryPath,
          })
          const args = [
            'sessions',
            'list',
            '--json',
            ...buildWorkerCommonSessionArgs(machineId, options),
          ]
          if (opts?.maxAgeMs !== undefined) {
            args.push('--max-age-ms', String(opts.maxAgeMs))
          }
          if (opts?.nowMs !== undefined) {
            args.push('--now-ms', String(opts.nowMs))
          }
          if (opts?.limit !== undefined) {
            args.push('--limit', String(opts.limit))
          }
          const res = await runSubprocess(bin, args, { env: process.env })
          if (res.code !== 0) {
            throw new Error(
              res.stderr.trim() ||
                `glade-worker sessions list exited with code ${String(res.code)}`,
            )
          }
          const parsed = JSON.parse(res.stdout) as WorkerListSessionsResponse
          diagnostics.push(...parsed.diagnostics)
          for (const item of parsed.sessions) {
            const dedupeKey = `${item.ref.machineId}:${item.ref.host}:${item.ref.nativeId}`
            if (seen.has(dedupeKey)) continue
            seen.add(dedupeKey)
            sessions.push(item)
          }
        } catch (err) {
          diagnostics.push({
            source: 'local:glade-worker',
            code: 'error',
            message: err instanceof Error ? err.message : String(err),
          })
        }
      }

      if (options.remoteBridge) {
        try {
          const remote = await options.remoteBridge.listRemoteSessions({
            localMachineId: machineId,
            nowMs: opts?.nowMs,
          })
          diagnostics.push(...remote.diagnostics)
          for (const item of remote.sessions) {
            if (item.ref.machineId === machineId) continue
            const dedupeKey = `${item.ref.machineId}:${item.ref.host}:${item.ref.nativeId}`
            if (seen.has(dedupeKey)) continue
            seen.add(dedupeKey)
            sessions.push(item)
          }
        } catch (err) {
          diagnostics.push({
            source: 'remote:board',
            code: 'error',
            message: err instanceof Error ? err.message : String(err),
          })
        }
      }

      sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      return {
        sessions: sessions.slice(0, opts?.limit ?? 60),
        diagnostics,
      }
    },

    async readTranscript(
      refOrHost: SessionRef | string,
      nativeIdOrOptions?: string | ReadTranscriptOptions,
      maybeOptions?: ReadTranscriptOptions,
    ): Promise<TranscriptResult> {
      const ref: SessionRef =
        typeof refOrHost === 'string'
          ? {
              machineId,
              host: refOrHost,
              nativeId:
                typeof nativeIdOrOptions === 'string' ? nativeIdOrOptions : '',
            }
          : refOrHost
      const opts: ReadTranscriptOptions | undefined =
        typeof refOrHost === 'string'
          ? maybeOptions
          : typeof nativeIdOrOptions === 'object'
            ? nativeIdOrOptions
            : maybeOptions

      if (ref.machineId !== machineId) {
        if (!options.remoteBridge) {
          return {
            status: 'offline',
            reason: `Remote machine ${ref.machineId} is unreachable without a Board session bridge.`,
          }
        }
        return options.remoteBridge.readRemoteTranscript(ref, opts)
      }

      if (byHost) {
        const provider = byHost.get(ref.host)
        if (!provider) return { status: 'not_found' }
        const res = await provider.readTranscript(ref.nativeId, opts)
        if (res.status !== 'ok') return res
        const { host: h, nativeId: nid, ...rest } = res.page
        return {
          status: 'ok',
          page: {
            ...rest,
            ref: { machineId, host: h, nativeId: nid },
          },
        }
      }

      if (!CANONICAL_SESSION_HOSTS.has(ref.host)) {
        return { status: 'not_found' }
      }
      const idRe =
        ref.host === 'codex' ? SAFE_CODEX_NATIVE_ID_RE : SAFE_NATIVE_ID_RE
      if (!idRe.test(ref.nativeId)) {
        return { status: 'not_found' }
      }
      if (opts?.before !== undefined && !SAFE_CURSOR_RE.test(opts.before)) {
        return { status: 'error', reason: 'invalid_cursor' }
      }
      if (opts?.after !== undefined && !SAFE_CURSOR_RE.test(opts.after)) {
        return { status: 'error', reason: 'invalid_cursor' }
      }

      try {
        const bin = await resolveGladeWorkerBinary({
          explicitPath: options.workerBinaryPath,
        })
        const args = [
          'sessions',
          'read',
          '--json',
          ...buildWorkerCommonSessionArgs(machineId, options),
        ]
        if (opts?.limit !== undefined && Number.isFinite(opts.limit)) {
          const clamped = Math.max(1, Math.min(100, Math.floor(opts.limit)))
          args.push('--limit', String(clamped))
        }
        if (opts?.before) {
          args.push('--before', opts.before)
        }
        if (opts?.after) {
          args.push('--after', opts.after)
        }
        if (opts?.includeActivity === false) {
          args.push('--omit-work')
        } else if (opts?.includeActivity === true) {
          args.push('--include-activity')
        }
        args.push('--', ref.host, ref.nativeId)
        const res = await runSubprocess(bin, args, { env: process.env })
        if (res.code !== 0) {
          return {
            status: 'error',
            reason:
              res.stderr.trim() ||
              `glade-worker sessions read exited with code ${String(res.code)}`,
          }
        }
        return JSON.parse(res.stdout) as TranscriptResult
      } catch (err) {
        return {
          status: 'error',
          reason: err instanceof Error ? err.message : String(err),
        }
      }
    },

    async inspectSession(
      refOrHost: SessionRef | string,
      nativeIdOrOptions?: string | InspectSessionOptions,
      maybeOptions?: InspectSessionOptions,
    ): Promise<SessionInspectResult> {
      const ref: SessionRef =
        typeof refOrHost === 'string'
          ? {
              machineId,
              host: refOrHost,
              nativeId:
                typeof nativeIdOrOptions === 'string' ? nativeIdOrOptions : '',
            }
          : refOrHost
      const opts: InspectSessionOptions =
        typeof refOrHost === 'string'
          ? (maybeOptions ?? {})
          : typeof nativeIdOrOptions === 'object' && nativeIdOrOptions !== null
            ? nativeIdOrOptions
            : (maybeOptions ?? {})

      const validatedOp = buildValidatedInspectOp(ref.host, ref.nativeId, opts)
      if (typeof validatedOp === 'string') {
        return {
          status: 'refused',
          code: 'invalid_arguments',
          message: validatedOp,
        }
      }

      if (ref.machineId !== machineId) {
        if (!options.remoteBridge?.inspectRemoteSession) {
          return {
            status: 'offline',
            code: 'offline',
            message: `Remote machine ${ref.machineId} is unreachable without a Board session bridge.`,
          }
        }
        return options.remoteBridge.inspectRemoteSession(ref, opts)
      }

      if (byHost) {
        const provider = byHost.get(ref.host)
        if (!provider) return { status: 'not_found', code: 'not_found' }
        return synthesizeInspectFromProvider(
          machineId,
          provider,
          ref,
          validatedOp,
        )
      }

      if (!CANONICAL_SESSION_HOSTS.has(ref.host)) {
        return { status: 'not_found', code: 'not_found' }
      }
      const idRe =
        ref.host === 'codex' ? SAFE_CODEX_NATIVE_ID_RE : SAFE_NATIVE_ID_RE
      if (!idRe.test(ref.nativeId)) {
        return { status: 'not_found', code: 'not_found' }
      }

      try {
        const bin = await resolveGladeWorkerBinary({
          explicitPath: options.workerBinaryPath,
        })
        const args = [
          'sessions',
          'inspect',
          '--json',
          ...buildWorkerCommonSessionArgs(machineId, options),
        ]
        if (validatedOp.kind === 'turns') {
          args.push('--turns', validatedOp.turns)
        } else if (validatedOp.kind === 'page') {
          args.push('--before', validatedOp.before)
        } else if (validatedOp.kind === 'handle') {
          args.push('--handle', validatedOp.handle)
          if (validatedOp.offsetChars !== undefined) {
            args.push('--offset-chars', String(validatedOp.offsetChars))
          }
        }
        if (
          (validatedOp.kind === 'orient' || validatedOp.kind === 'page') &&
          validatedOp.limit !== undefined
        ) {
          args.push('--limit', String(validatedOp.limit))
        }
        if (
          validatedOp.kind !== 'handle' &&
          validatedOp.includeActivity !== undefined
        ) {
          args.push('--include-activity', validatedOp.includeActivity)
        }
        if (validatedOp.maxChars !== undefined) {
          args.push('--max-chars', String(validatedOp.maxChars))
        }
        args.push('--', ref.host, ref.nativeId)
        const res = await runSubprocess(bin, args, { env: process.env })
        if (res.code !== 0) {
          return {
            status: 'error',
            code: 'read_failed',
            message: 'Failed to inspect session.',
          }
        }
        const parsed = JSON.parse(res.stdout) as SessionInspectResult
        if (parsed.status === 'ok') {
          return scrubSessionInspectPayload(parsed)
        }
        return parsed
      } catch {
        return {
          status: 'error',
          code: 'read_failed',
          message: 'Failed to inspect session.',
        }
      }
    },

    async searchSessions(
      opts: SearchSessionsOptions,
    ): Promise<SessionSearchResult> {
      const validatedOp = buildValidatedSearchOp(opts)
      if (typeof validatedOp === 'string') {
        return {
          status: 'refused',
          code: 'invalid_arguments',
          message: validatedOp,
        }
      }
      const targetMachineId = opts.machineId?.trim() || machineId

      if (targetMachineId !== machineId) {
        if (!options.remoteBridge?.searchRemoteSessions) {
          return {
            status: 'offline',
            code: 'offline',
            message: `Remote machine ${targetMachineId} is unreachable without a Board session bridge.`,
          }
        }
        return options.remoteBridge.searchRemoteSessions({
          ...opts,
          machineId: targetMachineId,
        })
      }

      if (byHost) {
        return synthesizeSearchFromProviders(machineId, byHost, validatedOp)
      }

      try {
        const bin = await resolveGladeWorkerBinary({
          explicitPath: options.workerBinaryPath,
        })
        const args = [
          'sessions',
          'search',
          '--json',
          ...buildWorkerCommonSessionArgs(machineId, options),
          '--query',
          validatedOp.query,
        ]
        if (validatedOp.regex) {
          args.push('--regex')
        }
        if (validatedOp.host) {
          args.push('--host', validatedOp.host)
        }
        if (validatedOp.nativeId) {
          args.push('--native-id', validatedOp.nativeId)
        }
        if (validatedOp.scope) {
          args.push('--scope', validatedOp.scope)
        }
        if (validatedOp.limit !== undefined) {
          args.push('--limit', String(validatedOp.limit))
        }
        if (validatedOp.maxAgeHours !== undefined) {
          args.push(
            '--max-age-hours',
            String(Math.ceil(validatedOp.maxAgeHours)),
          )
        }
        if (validatedOp.maxChars !== undefined) {
          args.push('--max-chars', String(validatedOp.maxChars))
        }
        if (
          opts.deadlineMs !== undefined &&
          Number.isFinite(opts.deadlineMs) &&
          opts.deadlineMs >= 100
        ) {
          args.push('--deadline-ms', String(Math.floor(opts.deadlineMs)))
        }
        const res = await runSubprocess(bin, args, { env: process.env })
        if (res.code !== 0) {
          return {
            status: 'error',
            code: 'read_failed',
            message: 'Failed to search sessions.',
          }
        }
        const parsed = JSON.parse(res.stdout) as SessionSearchResult
        if (parsed.status === 'ok') {
          return scrubSessionInspectPayload(parsed)
        }
        return parsed
      } catch {
        return {
          status: 'error',
          code: 'read_failed',
          message: 'Failed to search sessions.',
        }
      }
    },
  }
}

function buildValidatedInspectOp(
  host: string,
  nativeId: string,
  opts: InspectSessionOptions,
): Exclude<SessionInspectOpV1, { readonly kind: 'search' }> | string {
  const modeCount =
    (opts.turns !== undefined ? 1 : 0) +
    (opts.before !== undefined ? 1 : 0) +
    (opts.handle !== undefined ? 1 : 0)
  if (modeCount > 1) {
    return 'Specify at most one of "turns", "before", or "handle".'
  }
  if (opts.offsetChars !== undefined && opts.handle === undefined) {
    return '"offsetChars" is only valid when reading a "handle".'
  }
  if (
    opts.limit !== undefined &&
    (opts.turns !== undefined || opts.handle !== undefined)
  ) {
    return '"limit" cannot be combined with "turns" or "handle".'
  }
  const rawOp =
    opts.handle !== undefined
      ? {
          kind: 'handle',
          host,
          nativeId,
          handle: opts.handle,
          offsetChars: opts.offsetChars,
          maxChars: opts.maxChars,
        }
      : opts.turns !== undefined
        ? {
            kind: 'turns',
            host,
            nativeId,
            turns: opts.turns,
            includeActivity: opts.includeActivity,
            maxChars: opts.maxChars,
          }
        : opts.before !== undefined
          ? {
              kind: 'page',
              host,
              nativeId,
              before: opts.before,
              limit: opts.limit,
              includeActivity: opts.includeActivity,
              maxChars: opts.maxChars,
            }
          : {
              kind: 'orient',
              host,
              nativeId,
              limit: opts.limit,
              includeActivity: opts.includeActivity,
              maxChars: opts.maxChars,
            }
  const validated = validateSessionInspectOp(rawOp)
  if (typeof validated === 'string' || validated.kind === 'search') {
    return typeof validated === 'string'
      ? validated
      : 'Invalid inspection operation.'
  }
  return validated
}

function buildValidatedSearchOp(
  opts: SearchSessionsOptions,
): Extract<SessionInspectOpV1, { readonly kind: 'search' }> | string {
  const host = opts.host?.trim() || undefined
  const nativeId = opts.nativeId?.trim() || undefined
  if (nativeId !== undefined) {
    const idRe =
      host === undefined || host === 'codex'
        ? SAFE_CODEX_NATIVE_ID_RE
        : SAFE_NATIVE_ID_RE
    if (!idRe.test(nativeId)) {
      return 'Invalid nativeId.'
    }
  }
  const validated = validateSessionInspectOp({
    kind: 'search',
    query: opts.query,
    ...(opts.regex === true ? { regex: true } : {}),
    ...(host ? { host } : {}),
    ...(nativeId ? { nativeId } : {}),
    ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts.maxAgeHours !== undefined
      ? { maxAgeHours: opts.maxAgeHours }
      : {}),
    ...(opts.maxChars !== undefined ? { maxChars: opts.maxChars } : {}),
  })
  if (typeof validated === 'string' || validated.kind !== 'search') {
    return typeof validated === 'string' ? validated : 'Invalid search options.'
  }
  return validated
}

async function synthesizeInspectFromProvider(
  machineId: string,
  provider: SessionProvider,
  ref: SessionRef,
  op: Exclude<SessionInspectOpV1, { readonly kind: 'search' }>,
): Promise<SessionInspectResult> {
  const res = await provider.readTranscript(ref.nativeId, {
    limit: 100,
    includeActivity: true,
  })
  if (res.status === 'not_found')
    return { status: 'not_found', code: 'not_found' }
  if (res.status === 'refused') {
    return { status: 'refused', code: 'refused', message: res.reason }
  }
  if (res.status !== 'ok') {
    return { status: 'error', code: 'read_failed', message: res.reason }
  }

  const includeActivity: InspectIncludeActivity =
    op.kind === 'handle' ? 'summary' : (op.includeActivity ?? 'summary')
  const convTurns: InspectTurn[] = []
  let toolCalls = 0
  let userPrompts = 0
  let pendingToolCount = 0
  for (const t of res.page.turns) {
    if (t.role === 'work' || t.role === 'activity') {
      const steps = t.work?.steps.length ?? 1
      toolCalls += steps
      pendingToolCount += steps
      continue
    }
    const turnNumber = convTurns.length + 1
    if (t.role === 'user') userPrompts += 1
    const summary =
      includeActivity === 'summary' && pendingToolCount > 0
        ? `[tools: ${pendingToolCount}]`
        : undefined
    pendingToolCount = 0
    const rawText = scrubSecretsFromText(t.text)
    const clipped =
      rawText.length > 4_000
        ? `${rawText.slice(0, 3_987)}… [truncated]`
        : rawText
    convTurns.push({
      turnNumber,
      role: t.role,
      author: t.author,
      at: t.at,
      text: clipped,
      ...(summary ? { activitySummary: summary } : {}),
      ...(rawText.length > 4_000 ? { handles: [`h:turn:${turnNumber}`] } : {}),
    })
  }

  if (op.kind === 'handle') {
    const m = op.handle.match(/^h:turn:(\d+)$/)
    if (!m) return { status: 'not_found', code: 'not_found' }
    const idx = Number(m[1]) - 1
    const rawConv = res.page.turns.filter(
      (t) => t.role !== 'work' && t.role !== 'activity',
    )
    const target = rawConv[idx]
    if (!target) return { status: 'not_found', code: 'not_found' }
    const scrubbed = scrubSecretsFromText(target.text)
    const chars = Array.from(scrubbed)
    const offset = op.offsetChars ?? 0
    const maxBudget = Math.max(
      256,
      (op.maxChars ?? DEFAULT_SESSION_INSPECT_MAX_CHARS) - 512,
    )
    const slice = chars.slice(offset, offset + maxBudget)
    const nextOffset = offset + slice.length
    const hasMore = nextOffset < chars.length
    return {
      status: 'ok',
      untrusted: true,
      source: { machineId, host: ref.host, nativeId: ref.nativeId },
      mode: 'handle',
      truncated: false,
      updatedAt: res.page.updatedAt,
      handle: op.handle,
      kind: 'turn',
      totalChars: chars.length,
      offsetChars: offset,
      hasMore,
      ...(hasMore ? { nextOffsetChars: nextOffset } : {}),
      content: slice.join(''),
    }
  }

  const totalTurns = convTurns.length
  const source: SessionRef = {
    machineId,
    host: ref.host,
    nativeId: ref.nativeId,
  }
  if (op.kind === 'orient') {
    const tailLimit = Math.min(op.limit ?? 4, totalTurns)
    const tail = convTurns.slice(Math.max(0, totalTurns - tailLimit))
    const firstTailTurn = tail[0]?.turnNumber ?? 1
    const hasMore = firstTailTurn > 1
    return {
      status: 'ok',
      untrusted: true,
      source,
      mode: 'orient',
      truncated: false,
      updatedAt: res.page.updatedAt,
      includeActivity,
      stats: {
        totalTurns,
        userPrompts,
        toolCalls,
        errorCount: 0,
        checkpointCount: 0,
        binaryAssetCount: 0,
        sourceBytes: 0,
      },
      outline: {
        prompts: convTurns
          .filter((t) => t.role === 'user')
          .slice(0, 8)
          .map((t) => ({
            turn: t.turnNumber,
            at: t.at,
            preview: t.text.slice(0, 160),
          })),
        editedFiles: [],
        errors: [],
        checkpoints: [],
        refs: [],
        sidecars: [],
        assets: { count: 0, totalBytes: 0 },
      },
      tail,
      hasMore,
      ...(hasMore ? { nextCursor: `turn:${firstTailTurn}` } : {}),
    }
  }

  let sliceTurns: InspectTurn[]
  if (op.kind === 'turns') {
    const range = parseSessionTurnRange(op.turns)
    if (!range) {
      return {
        status: 'refused',
        code: 'invalid_arguments',
        message: 'Invalid turns range.',
      }
    }
    sliceTurns = convTurns.filter(
      (t) => t.turnNumber >= range.start && t.turnNumber <= range.end,
    )
  } else {
    const limit = op.limit ?? 20
    let endIdx = totalTurns
    if (op.before.startsWith('turn:')) {
      endIdx = Math.min(totalTurns, Math.max(0, Number(op.before.slice(5)) - 1))
    } else if (op.before.startsWith('idx:')) {
      endIdx = Math.min(totalTurns, Math.max(0, Number(op.before.slice(4))))
    }
    sliceTurns = convTurns.slice(Math.max(0, endIdx - limit), endIdx)
  }
  const firstTurn = sliceTurns[0]?.turnNumber ?? 1
  const hasMore = sliceTurns.length > 0 && firstTurn > 1
  return {
    status: 'ok',
    untrusted: true,
    source,
    mode: op.kind,
    truncated: false,
    updatedAt: res.page.updatedAt,
    includeActivity,
    totalTurns,
    turns: sliceTurns,
    hasMore,
    ...(hasMore ? { nextCursor: `turn:${firstTurn}` } : {}),
  }
}

async function synthesizeSearchFromProviders(
  machineId: string,
  byHost: ReadonlyMap<string, SessionProvider>,
  op: Extract<SessionInspectOpV1, { readonly kind: 'search' }>,
): Promise<SessionSearchResult> {
  let re: RegExp | null = null
  if (op.regex) {
    try {
      re = new RegExp(op.query, 'i')
    } catch {
      return {
        status: 'refused',
        code: 'invalid_arguments',
        message: 'Invalid regex pattern.',
      }
    }
  }
  const needle = op.query.toLowerCase()
  const limit = op.limit ?? DEFAULT_SESSION_SEARCH_LIMIT
  const hits: SessionSearchHit[] = []
  let truncated = false
  const providers = op.host
    ? [byHost.get(op.host)].filter((p): p is SessionProvider => Boolean(p))
    : [...byHost.values()]

  for (const provider of providers) {
    const listed = await provider.listSessions({
      maxAgeMs:
        (op.maxAgeHours ?? DEFAULT_SESSION_SEARCH_MAX_AGE_HOURS) * 3_600_000,
    })
    for (const s of listed) {
      if (op.nativeId && s.nativeId !== op.nativeId) continue
      const res = await provider.readTranscript(s.nativeId, {
        limit: 100,
        includeActivity: true,
      })
      if (res.status !== 'ok') continue
      let turnNum = 0
      for (const t of res.page.turns) {
        if (t.role !== 'work' && t.role !== 'activity') turnNum += 1
        const scrubbed = scrubSecretsFromText(t.text)
        const matched = re
          ? re.test(scrubbed)
          : scrubbed.toLowerCase().includes(needle)
        if (!matched) continue
        if (hits.length >= limit) {
          truncated = true
          break
        }
        hits.push({
          source: { machineId, host: provider.host, nativeId: s.nativeId },
          ...(turnNum > 0 ? { turn: turnNum } : {}),
          field: t.role === 'work' || t.role === 'activity' ? 'tools' : 'prose',
          excerpt: scrubbed.slice(0, 240),
          ...(turnNum > 0 ? { handle: `h:turn:${turnNum}` } : {}),
        })
      }
      if (truncated) break
    }
    if (truncated) break
  }
  return { status: 'ok', untrusted: true, truncated, hits }
}

// ---------------------------------------------------------------------------
// Board-mediated remoting over isolated `sessions/*` channels (RFC 0006)
// ---------------------------------------------------------------------------

function extractValidatedBlockData<T>(
  msg: {
    readonly blocks?:
      | readonly {
          readonly schema?: string | undefined
          readonly version?: number | undefined
          readonly data?: unknown
        }[]
      | undefined
  },
  schemaPrefix: string,
  schema: ProtocolSchema<T>,
  version = 1,
): T | null {
  const blocks = Array.isArray(msg.blocks) ? msg.blocks : []
  for (const b of blocks) {
    if (b.schema !== schemaPrefix) continue
    if (b.version !== version) continue
    const result = schema['~standard'].validate(b.data)
    if (result instanceof Promise) continue
    if (!('issues' in result) || !result.issues) {
      return result.value
    }
  }
  return null
}

function parseServerTimestampMs(
  createdAt: string | undefined,
  nowMs: number,
): number | null {
  if (!createdAt) return null
  const ms = Date.parse(createdAt)
  if (!Number.isFinite(ms)) return null
  if (ms > nowMs + MAX_FUTURE_CLOCK_SKEW_MS) return null
  return ms
}

function sessionRefEquals(a: SessionRef, b: SessionRef): boolean {
  return (
    a.machineId === b.machineId &&
    a.host === b.host &&
    a.nativeId === b.nativeId
  )
}

function toSafeRpcErrorCode(reason: string): string {
  const lower = reason.toLowerCase()
  if (lower.includes('too_large')) return 'too_large'
  if (lower.includes('invalid_cursor') || lower.includes('cursor')) {
    return 'invalid_cursor'
  }
  if (lower.includes('not_found')) return 'not_found'
  return 'read_failed'
}

function toSafeInspectRefusalCode(code: string | undefined): string {
  if (
    code === 'agent_reads_disabled' ||
    code === 'rate_limited' ||
    code === 'invalid_arguments'
  ) {
    return code
  }
  return 'refused'
}

async function downloadAndDecodeJsonAttachment(
  raw: VercelBoard,
  attachment: GladeSessionTranscriptAttachment,
  label: string,
): Promise<
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly reason: string }
> {
  const downloaded = await downloadTranscriptAttachment(
    raw,
    attachment.id,
    MAX_COMPRESSED_ATTACHMENT_BYTES,
  )
  if (!downloaded) {
    return {
      ok: false,
      reason: `Board client cannot download ${label} attachment.`,
    }
  }
  if (downloaded.byteLength !== attachment.compressedBytes) {
    return {
      ok: false,
      reason: `${label} attachment compressed size mismatch.`,
    }
  }
  const buf = Buffer.from(downloaded)
  const actualHash = createHash('sha256').update(buf).digest('hex')
  if (actualHash !== attachment.sha256) {
    return {
      ok: false,
      reason: `${label} attachment checksum mismatch.`,
    }
  }
  let decompressed: Buffer
  try {
    decompressed = gunzipSync(buf, {
      maxOutputLength: Math.min(
        attachment.uncompressedBytes,
        MAX_UNCOMPRESSED_ATTACHMENT_BYTES,
      ),
    })
  } catch {
    return {
      ok: false,
      reason: `${label} attachment decompression failed or exceeded size limit.`,
    }
  }
  if (decompressed.byteLength !== attachment.uncompressedBytes) {
    return {
      ok: false,
      reason: `${label} attachment uncompressed size mismatch.`,
    }
  }
  try {
    return { ok: true, data: JSON.parse(decompressed.toString('utf8')) }
  } catch {
    return {
      ok: false,
      reason: `${label} attachment contains malformed JSON.`,
    }
  }
}

async function ensureSessionBoardSchema(
  raw: VercelBoard,
  schemaName: string,
): Promise<void> {
  const def = SESSION_BOARD_SCHEMAS.find((s) => s.schema === schemaName)
  if (!def || typeof raw.createSchema !== 'function') return
  const idx = def.schema.lastIndexOf('@')
  try {
    await raw.createSchema({
      name: def.schema.slice(0, idx),
      version: Number(def.schema.slice(idx + 1)),
      description: def.description,
      schema: def.jsonSchema as Record<string, unknown>,
    })
  } catch (regErr) {
    const msg = regErr instanceof Error ? regErr.message : String(regErr)
    if (!msg.includes('already registered')) throw regErr
  }
}

function trimInspectPayloadToInlineBudget(
  payload: SessionInspectWirePayload,
  maxBytes: number,
): SessionInspectWirePayload | null {
  const fits = (candidate: SessionInspectWirePayload) =>
    Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes

  if (fits(payload)) return payload

  if (!('mode' in payload)) {
    const hits = [...payload.hits]
    while (hits.length > 0) {
      const candidate: SessionInspectWirePayload = {
        ...payload,
        truncated: true,
        hits,
      }
      if (fits(candidate)) return candidate
      if (hits.length === 1) {
        const only = hits[0]!
        let keep = Math.min(only.excerpt.length, 512)
        while (keep >= 16) {
          const shrunk: SessionInspectWirePayload = {
            ...payload,
            truncated: true,
            hits: [{ ...only, excerpt: `${only.excerpt.slice(0, keep)}…` }],
          }
          if (fits(shrunk)) return shrunk
          keep = Math.floor(keep / 2)
        }
      }
      hits.pop()
    }
    const empty: SessionInspectWirePayload = {
      ...payload,
      truncated: true,
      hits: [],
    }
    return fits(empty) ? empty : null
  }

  if (payload.mode === 'handle') {
    const chars = Array.from(payload.content)
    let keep = Math.floor(chars.length / 2)
    while (keep > 0) {
      const nextOffset = payload.offsetChars + keep
      const candidate: SessionInspectWirePayload = {
        ...payload,
        truncated: true,
        hasMore: true,
        nextOffsetChars: nextOffset,
        content: chars.slice(0, keep).join(''),
      }
      if (fits(candidate)) return candidate
      keep = Math.floor(keep / 2)
    }
    return null
  }

  if (payload.mode === 'turns' || payload.mode === 'page') {
    const turns = [...payload.turns]
    let droppedOlder = false
    while (turns.length > 1) {
      turns.shift()
      droppedOlder = true
      const candidate: SessionInspectWirePayload = {
        ...payload,
        truncated: true,
        turns,
        hasMore: payload.hasMore || droppedOlder,
        ...(turns[0] ? { nextCursor: `turn:${turns[0].turnNumber}` } : {}),
      }
      if (fits(candidate)) return candidate
    }
    if (turns.length === 1) {
      const only = turns[0]!
      const stripped: InspectTurn = {
        turnNumber: only.turnNumber,
        role: only.role,
        author: only.author,
        at: only.at,
        text: only.text,
        ...(only.handles && only.handles.length > 0
          ? { handles: only.handles }
          : {}),
      }
      let keep = Math.min(stripped.text.length, 2048)
      while (keep >= 32) {
        const candidate: SessionInspectWirePayload = {
          ...payload,
          truncated: true,
          turns: [{ ...stripped, text: `${stripped.text.slice(0, keep)}…` }],
          hasMore: payload.hasMore || droppedOlder,
          ...(droppedOlder
            ? { nextCursor: `turn:${stripped.turnNumber}` }
            : payload.nextCursor
              ? { nextCursor: payload.nextCursor }
              : {}),
        }
        if (fits(candidate)) return candidate
        keep = Math.floor(keep / 2)
      }
    }
    return null
  }

  // Orient mode: shed tail turns first, then outline items with omission counts.
  if (payload.mode !== 'orient') return null
  const tail = [...payload.tail]
  let outline = {
    ...payload.outline,
    prompts: [...payload.outline.prompts],
    editedFiles: [...payload.outline.editedFiles],
    errors: [...payload.outline.errors],
    checkpoints: [...payload.outline.checkpoints],
    refs: [...payload.outline.refs],
    sidecars: [...payload.outline.sidecars],
    assets: {
      ...payload.outline.assets,
      ...(payload.outline.assets.recent
        ? { recent: [...payload.outline.assets.recent] }
        : {}),
    },
  }
  const makeOrient = (): SessionInspectWirePayload => ({
    ...payload,
    truncated: true,
    outline,
    tail,
    hasMore:
      payload.hasMore ||
      tail.length < payload.tail.length ||
      payload.stats.totalTurns > tail.length,
    ...(tail[0]
      ? { nextCursor: `turn:${tail[0].turnNumber}` }
      : payload.stats.totalTurns > 0
        ? { nextCursor: `turn:${payload.stats.totalTurns + 1}` }
        : {}),
  })

  while (tail.length > 0 && !fits(makeOrient())) {
    tail.shift()
  }
  if (fits(makeOrient())) return makeOrient()

  while (outline.refs.length > 0 && !fits(makeOrient())) {
    outline.refs.pop()
    outline = { ...outline, omittedRefs: (outline.omittedRefs ?? 0) + 1 }
  }
  while (outline.checkpoints.length > 0 && !fits(makeOrient())) {
    outline.checkpoints.pop()
    outline = {
      ...outline,
      omittedCheckpoints: (outline.omittedCheckpoints ?? 0) + 1,
    }
  }
  while (outline.errors.length > 0 && !fits(makeOrient())) {
    outline.errors.pop()
    outline = { ...outline, omittedErrors: (outline.omittedErrors ?? 0) + 1 }
  }
  while (outline.editedFiles.length > 0 && !fits(makeOrient())) {
    outline.editedFiles.pop()
    outline = {
      ...outline,
      omittedEditedFiles: (outline.omittedEditedFiles ?? 0) + 1,
    }
  }
  while (outline.prompts.length > 0 && !fits(makeOrient())) {
    outline.prompts.pop()
    outline = { ...outline, omittedPrompts: (outline.omittedPrompts ?? 0) + 1 }
  }
  while (outline.sidecars.length > 0 && !fits(makeOrient())) {
    outline.sidecars.pop()
  }
  if (
    outline.assets.recent &&
    outline.assets.recent.length > 0 &&
    !fits(makeOrient())
  ) {
    outline = {
      ...outline,
      assets: {
        count: outline.assets.count,
        totalBytes: outline.assets.totalBytes,
      },
    }
  }
  const minimal = makeOrient()
  return fits(minimal) ? minimal : null
}

function pruneAndGetAnsweredMap(
  answeredRequestIds: Set<string>,
  nowMs: number,
): Map<string, number> {
  let map = answeredRequestTimestamps.get(answeredRequestIds)
  if (!map) {
    map = new Map<string, number>()
    for (const id of answeredRequestIds) {
      map.set(id, nowMs)
    }
    answeredRequestTimestamps.set(answeredRequestIds, map)
  }
  for (const [id, recordedAt] of map) {
    if (nowMs - recordedAt > MAX_RPC_REQUEST_AGE_MS) {
      map.delete(id)
      answeredRequestIds.delete(id)
    }
  }
  return map
}

function trimSingleTurnToFit(
  page: TranscriptPage,
  turn: TranscriptTurn,
  maxBytes: number,
): TranscriptTurn {
  const fits = (candidate: TranscriptTurn) =>
    Buffer.byteLength(
      JSON.stringify({ ...page, turns: [candidate] }),
      'utf8',
    ) <= maxBytes

  let candidate: TranscriptTurn = { ...turn }
  if (fits(candidate)) return candidate

  // Trim work steps / checklist first while keeping headline.
  if (candidate.work) {
    const baseWork = candidate.work
    const steps = [...baseWork.steps]
    while (steps.length > 0 && !fits(candidate)) {
      steps.shift()
      candidate = {
        ...candidate,
        work: {
          ...baseWork,
          steps,
          checklist: undefined,
        },
      }
    }
    if (!fits(candidate)) {
      candidate = { ...candidate, work: undefined }
    }
  }
  if (fits(candidate)) return candidate

  // Drop bulky nested segments/question/meta if still oversized.
  if (candidate.segments || candidate.question || candidate.meta) {
    candidate = {
      ...candidate,
      segments: undefined,
      question: undefined,
      meta: undefined,
    }
  }
  if (fits(candidate)) return candidate

  // Truncate turn.text to fit cleanly within maxBytes.
  let maxText = Math.min(candidate.text.length, 4096)
  while (maxText > 64) {
    const clipped: TranscriptTurn = {
      ...candidate,
      text: `${candidate.text.slice(0, maxText)}… [truncated]`,
    }
    if (fits(clipped)) return clipped
    maxText = Math.floor(maxText / 2)
  }
  return { ...candidate, text: '[truncated]' }
}

async function postSessionPresence(
  raw: VercelBoard,
  text: string,
): Promise<void> {
  const post = () => raw.post(SESSIONS_PRESENCE_CHANNEL, { text, noSync: true })
  try {
    await post()
  } catch (err) {
    const code =
      err && typeof err === 'object' && 'code' in err ? err.code : undefined
    if (code !== 'schema_not_found') throw err
    await ensureSessionBoardSchema(raw, GLADE_SESSIONS_V2_SCHEMA)
    await post()
  }
}

export async function publishSessionPresenceTombstone(
  raw: VercelBoard,
  opts: {
    readonly machineId: string
    readonly nowMs?: number | undefined
  },
): Promise<void> {
  const nowMs = opts.nowMs ?? Date.now()
  const payload: GladeSessionsV2 = {
    machineId: opts.machineId,
    publishedAt: new Date(nowMs).toISOString(),
    ttlMs: TOMBSTONE_PRESENCE_TTL_MS,
    sessions: [],
  }
  await postSessionPresence(
    raw,
    formatBoardBlock(GLADE_SESSIONS_V2_SCHEMA, payload),
  )
}

export async function publishMachineSessionPresence(
  raw: VercelBoard,
  opts: {
    readonly machineId: string
    readonly sessions: readonly SessionSummary[]
    readonly share?: 'summaries' | 'transcripts' | undefined
    readonly agentReads?: SessionShareMode | undefined
    readonly ttlMs?: number | undefined
    readonly lastDigest?: string | undefined
    readonly lastPublishedAtMs?: number | undefined
    readonly minPublishIntervalMs?: number | undefined
    readonly nowMs?: number | undefined
  },
): Promise<{
  readonly published: boolean
  readonly digest: string
  readonly publishedAtMs: number
  readonly deferredMs?: number | undefined
}> {
  const nowMs = opts.nowMs ?? Date.now()
  const ttlMs = opts.ttlMs ?? DEFAULT_SESSION_PRESENCE_TTL_MS
  const tier = opts.share ?? 'transcripts'
  const effectiveAgentReads = minSessionShareMode(
    tier,
    opts.agentReads ?? 'off',
  )
  const sorted = [...opts.sessions].sort((a, b) =>
    b.updatedAt.localeCompare(a.updatedAt),
  )
  const wireSessions: WireSessionSummary[] = sorted
    .slice(0, 40)
    .map((s) => scrubWireSessionSummary(s, tier))

  const payload: GladeSessionsV2 = {
    machineId: opts.machineId,
    publishedAt: new Date(nowMs).toISOString(),
    ttlMs,
    agentReads: effectiveAgentReads,
    sessions: wireSessions,
  }
  let block = formatBoardBlock(GLADE_SESSIONS_V2_SCHEMA, payload)
  while (wireSessions.length > 0 && block.length > MAX_BOARD_MESSAGE_CHARS) {
    wireSessions.pop()
    block = formatBoardBlock(GLADE_SESSIONS_V2_SCHEMA, payload)
  }

  const digest = createHash('sha256')
    .update(JSON.stringify({ agentReads: effectiveAgentReads, wireSessions }))
    .digest('hex')

  const ttlNearExpiry =
    opts.lastPublishedAtMs === undefined ||
    nowMs - opts.lastPublishedAtMs >= Math.floor(ttlMs * 0.75)

  if (opts.lastDigest === digest && !ttlNearExpiry) {
    return {
      published: false,
      digest,
      publishedAtMs: opts.lastPublishedAtMs ?? nowMs,
    }
  }

  const minIntervalMs = opts.minPublishIntervalMs ?? 0
  if (
    minIntervalMs > 0 &&
    !ttlNearExpiry &&
    opts.lastPublishedAtMs !== undefined &&
    nowMs - opts.lastPublishedAtMs < minIntervalMs
  ) {
    return {
      published: false,
      digest: opts.lastDigest ?? digest,
      publishedAtMs: opts.lastPublishedAtMs,
      deferredMs: minIntervalMs - (nowMs - opts.lastPublishedAtMs),
    }
  }

  await postSessionPresence(raw, block)
  return { published: true, digest, publishedAtMs: nowMs }
}

export interface BoardSessionBridgeOptions {
  readonly rpcTimeoutMs?: number | undefined
  readonly searchRpcTimeoutMs?: number | undefined
  readonly pollIntervalMs?: number | undefined
  /**
   * When set (e.g. `'session-reader'` for `glade-board mcp`), posts RPC
   * requests via `raw.as(requestProfile)` and hides remote peers whose
   * `agentReads` presence tag is `'off'` or absent.
   */
  readonly requestProfile?: string | undefined
  /** Self-asserted, audit-only metadata stamped onto agent RPC requests. */
  readonly requestedBy?: SessionTranscriptRequesterV1 | undefined
}

export function createBoardSessionBridge(
  raw: VercelBoard,
  options: BoardSessionBridgeOptions = {},
): RemoteSessionBridge {
  const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_SESSION_RPC_TIMEOUT_MS
  const searchRpcTimeoutMs =
    options.searchRpcTimeoutMs ??
    options.rpcTimeoutMs ??
    DEFAULT_SESSION_SEARCH_RPC_TIMEOUT_MS
  const pollIntervalMs = options.pollIntervalMs ?? 350
  const requestProfile = options.requestProfile
  const isAgentReader = Boolean(requestProfile)
  const requestedBy = options.requestedBy

  async function checkRemotePeerOnline(
    targetMachineId: string,
  ): Promise<
    | { readonly online: true; readonly ageMs: number }
    | { readonly online: false }
  > {
    try {
      const nowMs = Date.now()
      const messages = await readOwnerChannelRecords(
        raw,
        SESSIONS_PRESENCE_CHANNEL,
        { limit: SESSION_PRESENCE_READ_LIMIT },
      )
      let newest: {
        readonly createdMs: number
        readonly ttlMs: number
      } | null = null
      for (const msg of messages) {
        const createdMs = parseServerTimestampMs(msg.createdAt, nowMs)
        if (createdMs === null) continue
        const data =
          extractValidatedBlockData(
            msg,
            'glade.sessions',
            gladeSessionsV2FrameSchema,
            2,
          ) ??
          extractValidatedBlockData(
            msg,
            'glade.sessions',
            gladeSessionsFrameSchema,
          )
        if (!data || data.machineId !== targetMachineId) continue
        if (!newest || createdMs > newest.createdMs) {
          newest = { createdMs, ttlMs: data.ttlMs }
        }
      }
      if (newest && nowMs - newest.createdMs <= newest.ttlMs) {
        return { online: true, ageMs: Math.max(0, nowMs - newest.createdMs) }
      }
    } catch {
      // Best-effort presence check; fall back to offline classification.
    }
    return { online: false }
  }

  async function sendRemoteInspectRpc(
    targetMachineId: string,
    op: SessionInspectOpV1,
  ): Promise<
    | SessionInspectWirePayload
    | {
        readonly status: 'not_found' | 'refused' | 'offline' | 'error'
        readonly code: string
        readonly message?: string | undefined
      }
  > {
    const effectiveTimeoutMs =
      op.kind === 'search' ? searchRpcTimeoutMs : rpcTimeoutMs
    const requestId = `ireq-${randomUUID().slice(0, 12)}`
    const reqPayload: GladeSessionInspectRequestV1 = {
      requestId,
      targetMachineId,
      op,
      ...(requestedBy ? { requestedBy } : {}),
      requestedAt: new Date().toISOString(),
    }
    if (requestProfile && typeof raw.as !== 'function') {
      return {
        status: 'error',
        code: 'read_failed',
        message: 'Board client does not support scoped profile requests.',
      }
    }
    const postClient = requestProfile ? raw.as!(requestProfile) : raw
    const postReq = () =>
      postClient.post(SESSIONS_RPC_CHANNEL, {
        text: formatBoardBlock(
          GLADE_SESSION_INSPECT_REQUEST_SCHEMA,
          reqPayload,
        ),
        noSync: true,
      })
    let posted: unknown
    try {
      posted = await postReq()
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined
      if (code !== 'schema_not_found') {
        return {
          status: 'error',
          code: 'read_failed',
          message: 'Failed to post remote session inspection request.',
        }
      }
      await ensureSessionBoardSchema(raw, GLADE_SESSION_INSPECT_REQUEST_SCHEMA)
      await ensureSessionBoardSchema(raw, GLADE_SESSION_INSPECT_RESPONSE_SCHEMA)
      posted = await postReq()
    }
    const threadId =
      (posted as { id?: string; message?: { id?: string } }).id ??
      (posted as { message?: { id?: string } }).message?.id
    if (!threadId) {
      return {
        status: 'error',
        code: 'read_failed',
        message: 'Board did not return a request thread ID.',
      }
    }

    const deadline = Date.now() + effectiveTimeoutMs
    while (Date.now() < deadline) {
      const replies = await readOwnerThreadReplies(raw, threadId, {
        limit: 20,
      })
      for (const reply of replies) {
        const data = extractValidatedBlockData(
          reply,
          'glade.session-inspect-response',
          gladeSessionInspectResponseSchema,
        )
        if (
          !data ||
          data.requestId !== requestId ||
          data.machineId !== targetMachineId
        ) {
          continue
        }
        if (data.status === 'not_found') {
          return { status: 'not_found', code: 'not_found' }
        }
        if (data.status === 'refused') {
          const code = toSafeInspectRefusalCode(data.error)
          return {
            status: 'refused',
            code,
            message:
              code === 'agent_reads_disabled'
                ? 'Remote agent reads are disabled on the target machine (set [sessions].agent_reads = "transcripts" in targets.toml to opt in).'
                : code === 'rate_limited'
                  ? 'Target machine rate-limited agent session requests; retry shortly.'
                  : code === 'invalid_arguments'
                    ? 'Target machine rejected invalid inspection arguments.'
                    : (data.error ?? 'Remote machine refused request.'),
          }
        }
        if (data.status === 'error') {
          return {
            status: 'error',
            code: 'read_failed',
            message: 'Remote machine failed to inspect session.',
          }
        }
        if (data.result) {
          const validated = validateSessionInspectPayload(data.result, op.kind)
          if (!validated) {
            return {
              status: 'error',
              code: 'read_failed',
              message: 'Remote session inspect payload failed validation.',
            }
          }
          const scrubbed = scrubSessionInspectPayload(validated)
          return data.truncated ? { ...scrubbed, truncated: true } : scrubbed
        }
        if (data.attachment) {
          const decoded = await downloadAndDecodeJsonAttachment(
            raw,
            data.attachment,
            'Inspection',
          )
          if (!decoded.ok) {
            return {
              status: 'error',
              code: 'read_failed',
              message: decoded.reason,
            }
          }
          const validated = validateSessionInspectPayload(decoded.data, op.kind)
          if (!validated) {
            return {
              status: 'error',
              code: 'read_failed',
              message: 'Inspection attachment failed schema validation.',
            }
          }
          const scrubbed = scrubSessionInspectPayload(validated)
          return data.truncated ? { ...scrubbed, truncated: true } : scrubbed
        }
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs))
    }

    const presence = await checkRemotePeerOnline(targetMachineId)
    const timeoutSec = Math.max(1, Math.round(effectiveTimeoutMs / 1000))
    if (presence.online) {
      const ageSec = Math.round(presence.ageMs / 1000)
      return {
        status: 'error',
        code: 'timeout',
        message: `Remote machine ${targetMachineId} is online (last presence ${String(ageSec)}s ago) but did not reply to session ${op.kind} within ${String(timeoutSec)}s (possible slow scan or Board rate limit).`,
      }
    }
    return {
      status: 'offline',
      code: 'offline',
      message: `Remote machine ${targetMachineId} appears offline (no active session presence) and did not respond within ${String(timeoutSec)}s.`,
    }
  }

  return {
    async listRemoteSessions(listOpts) {
      const localMachineId = listOpts?.localMachineId ?? ''
      const nowMs = listOpts?.nowMs ?? Date.now()
      const diagnostics: ProviderDiagnostic[] = []
      const messages = await readOwnerChannelRecords(
        raw,
        SESSIONS_PRESENCE_CHANNEL,
        { limit: SESSION_PRESENCE_READ_LIMIT },
      )
      const newestByMachine = new Map<
        string,
        {
          readonly createdMs: number
          readonly data: GladeSessionsV1 | GladeSessionsV2
        }
      >()
      for (const msg of messages) {
        const createdMs = parseServerTimestampMs(msg.createdAt, nowMs)
        if (createdMs === null) continue
        const data =
          extractValidatedBlockData(
            msg,
            'glade.sessions',
            gladeSessionsV2FrameSchema,
            2,
          ) ??
          extractValidatedBlockData(
            msg,
            'glade.sessions',
            gladeSessionsFrameSchema,
          )
        if (!data || data.machineId === localMachineId) {
          continue
        }
        const existing = newestByMachine.get(data.machineId)
        if (!existing || createdMs > existing.createdMs) {
          newestByMachine.set(data.machineId, { createdMs, data })
        }
      }

      const sessions: SessionSummary[] = []
      for (const { createdMs, data } of newestByMachine.values()) {
        if (nowMs - createdMs > data.ttlMs) continue
        if (isAgentReader) {
          const peerAgentReads = data.agentReads ?? 'off'
          if (peerAgentReads === 'off') continue
          for (const s of data.sessions) {
            sessions.push(scrubWireSessionSummary(s, peerAgentReads))
          }
          continue
        }
        for (const s of data.sessions) {
          sessions.push(scrubWireSessionSummary(s))
        }
      }
      return { sessions, diagnostics }
    },

    async readRemoteTranscript(
      ref: SessionRef,
      readOpts?: ReadTranscriptOptions,
    ): Promise<TranscriptResult> {
      const requestId = `sreq-${randomUUID().slice(0, 12)}`
      const reqPayload: GladeSessionTranscriptRequestV1 = {
        requestId,
        targetMachineId: ref.machineId,
        host: ref.host,
        nativeId: ref.nativeId,
        limit: Math.max(1, Math.min(100, Math.floor(readOpts?.limit ?? 40))),
        ...(readOpts?.before ? { before: readOpts.before } : {}),
        ...(readOpts?.after ? { after: readOpts.after } : {}),
        ...(readOpts?.includeActivity !== undefined
          ? { includeActivity: readOpts.includeActivity }
          : {}),
        ...(requestedBy ? { requestedBy } : {}),
        requestedAt: new Date().toISOString(),
      }
      if (requestProfile && typeof raw.as !== 'function') {
        return {
          status: 'error',
          reason: 'Board client does not support scoped profile requests.',
        }
      }
      const postClient = requestProfile ? raw.as!(requestProfile) : raw
      const posted = await postClient.post(SESSIONS_RPC_CHANNEL, {
        text: formatBoardBlock(
          GLADE_SESSION_TRANSCRIPT_REQUEST_SCHEMA,
          reqPayload,
        ),
        noSync: true,
      })
      const threadId =
        (posted as { id?: string; message?: { id?: string } }).id ??
        (posted as { message?: { id?: string } }).message?.id
      if (!threadId) {
        return {
          status: 'error',
          reason: 'Board did not return a request thread ID.',
        }
      }

      const deadline = Date.now() + rpcTimeoutMs
      while (Date.now() < deadline) {
        const replies = await readOwnerThreadReplies(raw, threadId, {
          limit: 20,
        })
        for (const reply of replies) {
          const data = extractValidatedBlockData(
            reply,
            'glade.session-transcript-page',
            gladeSessionTranscriptPageSchema,
          )
          if (
            !data ||
            data.requestId !== requestId ||
            data.machineId !== ref.machineId
          ) {
            continue
          }
          if (data.status === 'not_found') return { status: 'not_found' }
          if (data.status === 'refused') {
            return {
              status: 'refused',
              reason:
                data.error ?? 'Remote machine refused transcript request.',
            }
          }
          if (data.status === 'error') {
            return {
              status: 'error',
              reason: data.error ?? 'Remote machine returned an error.',
            }
          }
          if (data.page) {
            if (!sessionRefEquals(data.page.ref, ref)) {
              return {
                status: 'error',
                reason: 'Remote transcript page ref mismatch.',
              }
            }
            const scrubbed = scrubTranscriptPage(data.page)
            return {
              status: 'ok',
              page: data.truncated
                ? { ...scrubbed, truncated: true }
                : scrubbed,
            }
          }
          if (data.attachment) {
            const decoded = await downloadAndDecodeJsonAttachment(
              raw,
              data.attachment,
              'Transcript',
            )
            if (!decoded.ok) {
              return { status: 'error', reason: decoded.reason }
            }
            const validatedPage = validateTranscriptPage(decoded.data)
            if (!validatedPage || !sessionRefEquals(validatedPage.ref, ref)) {
              return {
                status: 'error',
                reason: 'Transcript attachment failed page schema validation.',
              }
            }
            const scrubbed = scrubTranscriptPage(validatedPage)
            return {
              status: 'ok',
              page: data.truncated
                ? { ...scrubbed, truncated: true }
                : scrubbed,
            }
          }
        }
        await new Promise((r) => setTimeout(r, pollIntervalMs))
      }

      const presence = await checkRemotePeerOnline(ref.machineId)
      const timeoutSec = Math.max(1, Math.round(rpcTimeoutMs / 1000))
      if (presence.online) {
        const ageSec = Math.round(presence.ageMs / 1000)
        return {
          status: 'error',
          reason: `timeout: Remote machine ${ref.machineId} is online (last presence ${String(ageSec)}s ago) but did not reply within ${String(timeoutSec)}s.`,
        }
      }
      return {
        status: 'offline',
        reason: `Remote machine ${ref.machineId} did not respond within ${String(timeoutSec)}s.`,
      }
    },

    async inspectRemoteSession(
      ref: SessionRef,
      inspectOpts?: InspectSessionOptions,
    ): Promise<SessionInspectResult> {
      const op = buildValidatedInspectOp(
        ref.host,
        ref.nativeId,
        inspectOpts ?? {},
      )
      if (typeof op === 'string') {
        return {
          status: 'refused',
          code: 'invalid_arguments',
          message: op,
        }
      }
      const res = await sendRemoteInspectRpc(ref.machineId, op)
      if (res.status !== 'ok') return res
      if (
        !('mode' in res) ||
        res.mode !== op.kind ||
        !sessionRefEquals(res.source, ref)
      ) {
        return {
          status: 'error',
          code: 'read_failed',
          message: 'Remote session inspect payload source or mode mismatch.',
        }
      }
      return res
    },

    async searchRemoteSessions(
      searchOpts: SearchSessionsOptions,
    ): Promise<SessionSearchResult> {
      const targetMachineId = searchOpts.machineId?.trim()
      if (!targetMachineId) {
        return {
          status: 'refused',
          code: 'invalid_arguments',
          message:
            'Remote session search requires an explicit target machineId.',
        }
      }
      const op = buildValidatedSearchOp(searchOpts)
      if (typeof op === 'string') {
        return {
          status: 'refused',
          code: 'invalid_arguments',
          message: op,
        }
      }
      const res = await sendRemoteInspectRpc(targetMachineId, op)
      if (res.status !== 'ok') return res
      if ('mode' in res) {
        return {
          status: 'error',
          code: 'read_failed',
          message: 'Remote session search payload kind mismatch.',
        }
      }
      for (const hit of res.hits) {
        if (
          hit.source.machineId !== targetMachineId ||
          (op.host !== undefined && hit.source.host !== op.host) ||
          (op.nativeId !== undefined && hit.source.nativeId !== op.nativeId)
        ) {
          return {
            status: 'error',
            code: 'read_failed',
            message: 'Remote search hit violated target source constraints.',
          }
        }
      }
      return res
    },

    async readTriageMap(opts?: { readonly limit?: number | undefined }) {
      const nowMs = Date.now()
      const messages = await readOwnerChannelRecords(
        raw,
        SESSIONS_TRIAGE_CHANNEL,
        { limit: opts?.limit ?? 100 },
      )
      const byKey = new Map<
        string,
        { readonly createdMs: number; readonly data: GladeSessionTriageV1 }
      >()
      for (const msg of messages) {
        const createdMs = parseServerTimestampMs(msg.createdAt, nowMs)
        if (createdMs === null) continue
        const data = extractValidatedBlockData(
          msg,
          'glade.session-triage',
          gladeSessionTriageSchema,
        )
        if (!data) continue
        const key = `${data.ref.machineId}:${data.ref.host}:${data.ref.nativeId}`
        const prev = byKey.get(key)
        if (!prev || createdMs > prev.createdMs) {
          byKey.set(key, { createdMs, data })
        }
      }
      const out = new Map<string, GladeSessionTriageV1>()
      for (const [key, entry] of byKey) {
        out.set(key, entry.data)
      }
      return out
    },

    async publishTriage(entry: GladeSessionTriageV1) {
      await raw.post(SESSIONS_TRIAGE_CHANNEL, {
        text: formatBoardBlock(GLADE_SESSION_TRIAGE_SCHEMA, entry),
        noSync: true,
      })
    },

    async readFocusDeck(opts?: { readonly limit?: number | undefined }) {
      const nowMs = Date.now()
      const messages = await readOwnerChannelRecords(
        raw,
        SESSIONS_FOCUS_DECK_CHANNEL,
        { limit: opts?.limit ?? 30 },
      )
      let latest: {
        readonly createdMs: number
        readonly data: GladeFocusDeckV1
      } | null = null
      for (const msg of messages) {
        const createdMs = parseServerTimestampMs(msg.createdAt, nowMs)
        if (createdMs === null) continue
        const data = extractValidatedBlockData(
          msg,
          'glade.focus-deck',
          gladeFocusDeckSchema,
        )
        if (!data) continue
        if (
          !latest ||
          data.revision > latest.data.revision ||
          (data.revision === latest.data.revision &&
            createdMs > latest.createdMs)
        ) {
          latest = { createdMs, data }
        }
      }
      return latest?.data ?? null
    },

    async publishFocusDeck(deck: GladeFocusDeckV1) {
      const validated = gladeFocusDeckSchema['~standard'].validate(deck)
      if (validated instanceof Promise) {
        throw new Error('Unexpected async focus-deck schema validation.')
      }
      if ('issues' in validated && validated.issues) {
        throw new Error(
          `Invalid glade.focus-deck@1 payload: ${validated.issues.map((i) => i.message).join('; ')}`,
        )
      }
      const postDeck = () =>
        raw.post(SESSIONS_FOCUS_DECK_CHANNEL, {
          text: formatBoardBlock(GLADE_FOCUS_DECK_SCHEMA, validated.value),
          noSync: true,
        })
      try {
        await postDeck()
      } catch (err) {
        const code =
          err && typeof err === 'object' && 'code' in err
            ? (err as { code?: unknown }).code
            : undefined
        if (code !== 'schema_not_found') throw err
        const def = SESSION_BOARD_SCHEMAS.find(
          (s) => s.schema === GLADE_FOCUS_DECK_SCHEMA,
        )
        if (!def) throw err
        const idx = def.schema.lastIndexOf('@')
        try {
          await raw.createSchema({
            name: def.schema.slice(0, idx),
            version: Number(def.schema.slice(idx + 1)),
            description: def.description,
            schema: def.jsonSchema as Record<string, unknown>,
          })
        } catch (regErr) {
          const msg = regErr instanceof Error ? regErr.message : String(regErr)
          if (!msg.includes('already registered')) throw regErr
        }
        await postDeck()
      }
    },
  }
}

export interface SessionRpcLogEvent {
  readonly requestId: string
  readonly op: 'transcript' | SessionInspectOpV1['kind']
  readonly caller: 'owner' | 'agent'
  readonly host?: string | undefined
  readonly status: 'ok' | 'not_found' | 'refused' | 'error' | 'skipped_stale'
  readonly errorCode?: string | undefined
  readonly delivery: 'inline' | 'attachment' | 'none'
  readonly truncated?: boolean | undefined
  readonly durationMs: number
}

export interface ServeSessionRpcOptions {
  readonly machineId: string
  readonly share: SessionShareMode
  /** Remote MCP agent read policy (`'off'` by default; capped at `min(share, agentReads)`). */
  readonly agentReads?: SessionShareMode | undefined
  /** Max `session-reader` requests per window (default 20). */
  readonly agentReadRateLimit?: number | undefined
  /** Sliding window duration in ms for `session-reader` rate limiting (default 60s). */
  readonly agentReadRateWindowMs?: number | undefined
  /** Responder-side deadline for remote `search` ops so partial hits return before caller timeout. */
  readonly searchDeadlineMs?: number | undefined
  /** Structured responder RPC log sink (receives safe metadata only; never query text or prose). */
  readonly onRpcEvent?: ((event: SessionRpcLogEvent) => void) | undefined
  readonly registry: SessionRegistry
  readonly answeredRequestIds: Set<string>
  readonly nowMs?: number | undefined
}

function consumeAgentReadRateSlot(
  answeredRequestIds: Set<string>,
  nowMs: number,
  limit: number,
  windowMs: number,
): boolean {
  let slots = agentReadRateTimestamps.get(answeredRequestIds)
  if (!slots) {
    slots = []
    agentReadRateTimestamps.set(answeredRequestIds, slots)
  }
  const cutoff = nowMs - windowMs
  while (slots.length > 0 && slots[0]! <= cutoff) {
    slots.shift()
  }
  if (slots.length >= limit) {
    return false
  }
  slots.push(nowMs)
  return true
}

/**
 * Poll `sessions/rpc` once and answer any fresh, owner-authenticated transcript
 * requests targeting `opts.machineId`, enforcing the RFC 0006 & RFC 0010
 * invariants:
 *   1. `msg.by.principal === ownerPrincipal` with authenticated `person` principal
 *   2. Either `msg.by.profile === null` (human owner UI) or
 *      `msg.by.profile === 'session-reader'` (MCP agent reader gated by
 *      `min(share, agentReads) === 'transcripts'` and sliding-window rate limit)
 *   3. `msg.from === null` (reject externally synced messages)
 *   4. `msg.editedAt === null` and fresh (`<= 2 min`, server `createdAt` only)
 */
export async function handlePendingSessionRpcRequests(
  raw: VercelBoard,
  opts: ServeSessionRpcOptions,
): Promise<number> {
  if (opts.share === 'off') return 0
  const nowMs = opts.nowMs ?? Date.now()
  const effectiveAgentReads = minSessionShareMode(
    opts.share,
    opts.agentReads ?? 'off',
  )
  const agentRateLimit =
    opts.agentReadRateLimit ?? DEFAULT_AGENT_READ_RATE_LIMIT
  const agentRateWindowMs =
    opts.agentReadRateWindowMs ?? DEFAULT_AGENT_READ_RATE_WINDOW_MS
  const answeredMap = pruneAndGetAnsweredMap(opts.answeredRequestIds, nowMs)
  const records = await readOwnerAndProfileChannelRecords(
    raw,
    SESSIONS_RPC_CHANNEL,
    SESSION_READER_PROFILE,
    {
      limit: 30,
      requirePerson: true,
    },
  )
  let handled = 0
  for (const { msg, kind } of records) {
    const req = extractValidatedBlockData(
      msg,
      'glade.session-transcript-request',
      gladeSessionTranscriptRequestSchema,
    )
    if (req) {
      if (req.targetMachineId !== opts.machineId) continue
      if (opts.answeredRequestIds.has(req.requestId)) continue

      const caller = kind === 'profile' ? 'agent' : 'owner'
      const createdMs = parseServerTimestampMs(msg.createdAt, nowMs)
      if (createdMs === null || nowMs - createdMs > MAX_RPC_REQUEST_AGE_MS) {
        opts.onRpcEvent?.({
          requestId: req.requestId,
          op: 'transcript',
          caller,
          host: req.host,
          status: 'skipped_stale',
          delivery: 'none',
          durationMs: 0,
        })
        continue
      }
      const startedAtMs = Date.now()

      // Board-backed idempotency: skip if this machine already replied on the thread
      // (protects against duplicate uploads after a supervisor restart).
      const existingReplies = await readOwnerThreadReplies(raw, msg.id, {
        limit: 10,
      })
      const alreadyAnsweredOnBoard = existingReplies.some((reply) => {
        const pageFrame = extractValidatedBlockData(
          reply,
          'glade.session-transcript-page',
          gladeSessionTranscriptPageSchema,
        )
        return (
          pageFrame !== null &&
          pageFrame.requestId === req.requestId &&
          pageFrame.machineId === opts.machineId
        )
      })
      if (alreadyAnsweredOnBoard) {
        opts.answeredRequestIds.add(req.requestId)
        answeredMap.set(req.requestId, nowMs)
        continue
      }

      let replyPayload: GladeSessionTranscriptPageV1
      let replyAttachments: readonly UploadedAttachmentRef[] | undefined
      if (kind === 'profile' && effectiveAgentReads !== 'transcripts') {
        replyPayload = {
          requestId: req.requestId,
          machineId: opts.machineId,
          status: 'refused',
          error: 'agent_reads_disabled',
          respondedAt: new Date(nowMs).toISOString(),
        }
      } else if (
        kind === 'profile' &&
        !consumeAgentReadRateSlot(
          opts.answeredRequestIds,
          nowMs,
          agentRateLimit,
          agentRateWindowMs,
        )
      ) {
        replyPayload = {
          requestId: req.requestId,
          machineId: opts.machineId,
          status: 'refused',
          error: 'rate_limited',
          respondedAt: new Date(nowMs).toISOString(),
        }
      } else if (opts.share !== 'transcripts') {
        replyPayload = {
          requestId: req.requestId,
          machineId: opts.machineId,
          status: 'refused',
          error: 'Remote transcript sharing is disabled on this machine.',
          respondedAt: new Date(nowMs).toISOString(),
        }
      } else {
        const res = await opts.registry.readTranscript(
          { machineId: opts.machineId, host: req.host, nativeId: req.nativeId },
          {
            limit: req.limit,
            before: req.before,
            after: req.after,
            ...(req.includeActivity !== undefined
              ? { includeActivity: req.includeActivity }
              : {}),
          },
        )
        if (res.status === 'not_found') {
          replyPayload = {
            requestId: req.requestId,
            machineId: opts.machineId,
            status: 'not_found',
            respondedAt: new Date(nowMs).toISOString(),
          }
        } else if (res.status !== 'ok') {
          replyPayload = {
            requestId: req.requestId,
            machineId: opts.machineId,
            status: res.status === 'refused' ? 'refused' : 'error',
            error:
              res.status === 'refused'
                ? 'refused'
                : toSafeRpcErrorCode(res.reason),
            respondedAt: new Date(nowMs).toISOString(),
          }
        } else {
          const scrubbed = scrubTranscriptPage(res.page)
          const serialized = JSON.stringify(scrubbed)
          if (Buffer.byteLength(serialized, 'utf8') <= MAX_INLINE_PAGE_BYTES) {
            replyPayload = {
              requestId: req.requestId,
              machineId: opts.machineId,
              status: 'ok',
              page: scrubbed,
              respondedAt: new Date(nowMs).toISOString(),
            }
          } else {
            const compressed = gzipSync(Buffer.from(serialized, 'utf8'))
            const uploaded =
              compressed.byteLength <= MAX_COMPRESSED_ATTACHMENT_BYTES &&
              Buffer.byteLength(serialized, 'utf8') <=
                MAX_UNCOMPRESSED_ATTACHMENT_BYTES
                ? await uploadTranscriptAttachment(
                    raw,
                    `${req.requestId}.json.gz`,
                    compressed,
                  )
                : null
            if (uploaded) {
              const sha256 = createHash('sha256')
                .update(compressed)
                .digest('hex')
              replyAttachments = [uploaded]
              replyPayload = {
                requestId: req.requestId,
                machineId: opts.machineId,
                status: 'ok',
                attachment: {
                  id: uploaded.id,
                  encoding: 'gzip+json',
                  sha256,
                  compressedBytes: compressed.byteLength,
                  uncompressedBytes: Buffer.byteLength(serialized, 'utf8'),
                },
                respondedAt: new Date(nowMs).toISOString(),
              }
            } else {
              // Trim to newest turns fitting inline if attachments are unavailable or over 2MB.
              const trimmedTurns = [...scrubbed.turns]
              while (
                trimmedTurns.length > 1 &&
                Buffer.byteLength(
                  JSON.stringify({ ...scrubbed, turns: trimmedTurns }),
                  'utf8',
                ) > MAX_INLINE_PAGE_BYTES
              ) {
                trimmedTurns.shift()
              }
              if (
                trimmedTurns.length === 1 &&
                Buffer.byteLength(
                  JSON.stringify({ ...scrubbed, turns: trimmedTurns }),
                  'utf8',
                ) > MAX_INLINE_PAGE_BYTES
              ) {
                trimmedTurns[0] = trimSingleTurnToFit(
                  scrubbed,
                  trimmedTurns[0]!,
                  MAX_INLINE_PAGE_BYTES,
                )
              }
              replyPayload = {
                requestId: req.requestId,
                machineId: opts.machineId,
                status: 'ok',
                page: { ...scrubbed, turns: trimmedTurns },
                truncated: true,
                respondedAt: new Date(nowMs).toISOString(),
              }
            }
          }
        }
      }

      await raw.reply(msg.id, {
        text: formatBoardBlock(
          GLADE_SESSION_TRANSCRIPT_PAGE_SCHEMA,
          replyPayload,
        ),
        noSync: true,
        ...(replyAttachments ? { attachments: [...replyAttachments] } : {}),
      })
      opts.onRpcEvent?.({
        requestId: req.requestId,
        op: 'transcript',
        caller,
        host: req.host,
        status: replyPayload.status,
        ...(replyPayload.error ? { errorCode: replyPayload.error } : {}),
        delivery: replyPayload.attachment
          ? 'attachment'
          : replyPayload.page
            ? 'inline'
            : 'none',
        ...(replyPayload.truncated ? { truncated: true } : {}),
        durationMs: Math.max(0, Date.now() - startedAtMs),
      })
      opts.answeredRequestIds.add(req.requestId)
      answeredMap.set(req.requestId, nowMs)
      handled += 1
      continue
    }

    const inspectReq = extractValidatedBlockData(
      msg,
      'glade.session-inspect-request',
      gladeSessionInspectRequestSchema,
    )
    if (!inspectReq || inspectReq.targetMachineId !== opts.machineId) continue
    if (opts.answeredRequestIds.has(inspectReq.requestId)) continue

    const inspectCaller = kind === 'profile' ? 'agent' : 'owner'
    const inspectHost = 'host' in inspectReq.op ? inspectReq.op.host : undefined
    const createdMs = parseServerTimestampMs(msg.createdAt, nowMs)
    if (createdMs === null || nowMs - createdMs > MAX_RPC_REQUEST_AGE_MS) {
      opts.onRpcEvent?.({
        requestId: inspectReq.requestId,
        op: inspectReq.op.kind,
        caller: inspectCaller,
        ...(inspectHost ? { host: inspectHost } : {}),
        status: 'skipped_stale',
        delivery: 'none',
        durationMs: 0,
      })
      continue
    }
    const inspectStartedAtMs = Date.now()

    const existingReplies = await readOwnerThreadReplies(raw, msg.id, {
      limit: 10,
    })
    const alreadyAnsweredOnBoard = existingReplies.some((reply) => {
      const respFrame = extractValidatedBlockData(
        reply,
        'glade.session-inspect-response',
        gladeSessionInspectResponseSchema,
      )
      return (
        respFrame !== null &&
        respFrame.requestId === inspectReq.requestId &&
        respFrame.machineId === opts.machineId
      )
    })
    if (alreadyAnsweredOnBoard) {
      opts.answeredRequestIds.add(inspectReq.requestId)
      answeredMap.set(inspectReq.requestId, nowMs)
      continue
    }

    let replyPayload: GladeSessionInspectResponseV1
    let replyAttachments: readonly UploadedAttachmentRef[] | undefined
    if (kind === 'profile' && effectiveAgentReads !== 'transcripts') {
      replyPayload = {
        requestId: inspectReq.requestId,
        machineId: opts.machineId,
        status: 'refused',
        error: 'agent_reads_disabled',
        respondedAt: new Date(nowMs).toISOString(),
      }
    } else if (
      kind === 'profile' &&
      !consumeAgentReadRateSlot(
        opts.answeredRequestIds,
        nowMs,
        agentRateLimit,
        agentRateWindowMs,
      )
    ) {
      replyPayload = {
        requestId: inspectReq.requestId,
        machineId: opts.machineId,
        status: 'refused',
        error: 'rate_limited',
        respondedAt: new Date(nowMs).toISOString(),
      }
    } else if (opts.share !== 'transcripts') {
      replyPayload = {
        requestId: inspectReq.requestId,
        machineId: opts.machineId,
        status: 'refused',
        error: 'agent_reads_disabled',
        respondedAt: new Date(nowMs).toISOString(),
      }
    } else {
      const op = inspectReq.op
      let execRes: SessionInspectResult | SessionSearchResult
      if (op.kind === 'search') {
        if (!opts.registry.searchSessions) {
          execRes = {
            status: 'error',
            code: 'read_failed',
            message: 'Session search is not supported by this registry.',
          }
        } else {
          execRes = await opts.registry.searchSessions({
            query: op.query,
            regex: op.regex,
            machineId: opts.machineId,
            host: op.host,
            nativeId: op.nativeId,
            scope: op.scope,
            limit: op.limit,
            maxAgeHours: op.maxAgeHours,
            maxChars: op.maxChars,
            deadlineMs:
              opts.searchDeadlineMs ?? DEFAULT_REMOTE_SEARCH_DEADLINE_MS,
          })
        }
      } else if (!opts.registry.inspectSession) {
        execRes = {
          status: 'error',
          code: 'read_failed',
          message: 'Session inspection is not supported by this registry.',
        }
      } else {
        execRes = await opts.registry.inspectSession(
          { machineId: opts.machineId, host: op.host, nativeId: op.nativeId },
          op.kind === 'orient'
            ? {
                limit: op.limit,
                includeActivity: op.includeActivity,
                maxChars: op.maxChars,
              }
            : op.kind === 'turns'
              ? {
                  turns: op.turns,
                  includeActivity: op.includeActivity,
                  maxChars: op.maxChars,
                }
              : op.kind === 'page'
                ? {
                    before: op.before,
                    limit: op.limit,
                    includeActivity: op.includeActivity,
                    maxChars: op.maxChars,
                  }
                : {
                    handle: op.handle,
                    offsetChars: op.offsetChars,
                    maxChars: op.maxChars,
                  },
        )
      }

      if (execRes.status === 'not_found') {
        replyPayload = {
          requestId: inspectReq.requestId,
          machineId: opts.machineId,
          status: 'not_found',
          respondedAt: new Date(nowMs).toISOString(),
        }
      } else if (execRes.status === 'refused') {
        replyPayload = {
          requestId: inspectReq.requestId,
          machineId: opts.machineId,
          status: 'refused',
          error: toSafeInspectRefusalCode(execRes.code),
          respondedAt: new Date(nowMs).toISOString(),
        }
      } else if (execRes.status !== 'ok') {
        replyPayload = {
          requestId: inspectReq.requestId,
          machineId: opts.machineId,
          status: 'error',
          error: 'read_failed',
          respondedAt: new Date(nowMs).toISOString(),
        }
      } else {
        const scrubbed = scrubSessionInspectPayload(execRes)
        const serialized = JSON.stringify(scrubbed)
        if (Buffer.byteLength(serialized, 'utf8') <= MAX_INLINE_PAGE_BYTES) {
          replyPayload = {
            requestId: inspectReq.requestId,
            machineId: opts.machineId,
            status: 'ok',
            result: scrubbed,
            respondedAt: new Date(nowMs).toISOString(),
          }
        } else {
          const compressed = gzipSync(Buffer.from(serialized, 'utf8'))
          const uploaded =
            compressed.byteLength <= MAX_COMPRESSED_ATTACHMENT_BYTES &&
            Buffer.byteLength(serialized, 'utf8') <=
              MAX_UNCOMPRESSED_ATTACHMENT_BYTES
              ? await uploadTranscriptAttachment(
                  raw,
                  `${inspectReq.requestId}.json.gz`,
                  compressed,
                )
              : null
          if (uploaded) {
            const sha256 = createHash('sha256').update(compressed).digest('hex')
            replyAttachments = [uploaded]
            replyPayload = {
              requestId: inspectReq.requestId,
              machineId: opts.machineId,
              status: 'ok',
              attachment: {
                id: uploaded.id,
                encoding: 'gzip+json',
                sha256,
                compressedBytes: compressed.byteLength,
                uncompressedBytes: Buffer.byteLength(serialized, 'utf8'),
              },
              respondedAt: new Date(nowMs).toISOString(),
            }
          } else {
            const trimmed = trimInspectPayloadToInlineBudget(
              scrubbed,
              MAX_INLINE_PAGE_BYTES,
            )
            if (trimmed) {
              replyPayload = {
                requestId: inspectReq.requestId,
                machineId: opts.machineId,
                status: 'ok',
                result: trimmed,
                truncated: true,
                respondedAt: new Date(nowMs).toISOString(),
              }
            } else {
              replyPayload = {
                requestId: inspectReq.requestId,
                machineId: opts.machineId,
                status: 'error',
                error: 'read_failed',
                respondedAt: new Date(nowMs).toISOString(),
              }
            }
          }
        }
      }
    }

    const postReply = () =>
      raw.reply(msg.id, {
        text: formatBoardBlock(
          GLADE_SESSION_INSPECT_RESPONSE_SCHEMA,
          replyPayload,
        ),
        noSync: true,
        ...(replyAttachments ? { attachments: [...replyAttachments] } : {}),
      })
    try {
      await postReply()
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err
          ? (err as { code?: unknown }).code
          : undefined
      if (code !== 'schema_not_found') throw err
      await ensureSessionBoardSchema(raw, GLADE_SESSION_INSPECT_RESPONSE_SCHEMA)
      await postReply()
    }
    opts.onRpcEvent?.({
      requestId: inspectReq.requestId,
      op: inspectReq.op.kind,
      caller: inspectCaller,
      ...(inspectHost ? { host: inspectHost } : {}),
      status: replyPayload.status,
      ...(replyPayload.error ? { errorCode: replyPayload.error } : {}),
      delivery: replyPayload.attachment
        ? 'attachment'
        : replyPayload.result
          ? 'inline'
          : 'none',
      ...(replyPayload.truncated ? { truncated: true } : {}),
      durationMs: Math.max(0, Date.now() - inspectStartedAtMs),
    })
    opts.answeredRequestIds.add(inspectReq.requestId)
    answeredMap.set(inspectReq.requestId, nowMs)
    handled += 1
  }
  return handled
}
