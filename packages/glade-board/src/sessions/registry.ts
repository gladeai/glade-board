import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { gunzipSync, gzipSync } from 'node:zlib'
import type { Board as VercelBoard } from '@vercel/board'
import { formatBoardBlock } from '@gladeai/glade-board-protocol/board'
import {
  GLADE_FOCUS_DECK_SCHEMA,
  GLADE_SESSION_TRANSCRIPT_PAGE_SCHEMA,
  GLADE_SESSION_TRANSCRIPT_REQUEST_SCHEMA,
  GLADE_SESSION_TRIAGE_SCHEMA,
  GLADE_SESSIONS_SCHEMA,
  gladeFocusDeckSchema,
  gladeSessionsFrameSchema,
  gladeSessionTranscriptPageSchema,
  gladeSessionTranscriptRequestSchema,
  gladeSessionTriageSchema,
  MAX_SESSION_ATTACHMENT_COMPRESSED_BYTES,
  MAX_SESSION_ATTACHMENT_UNCOMPRESSED_BYTES,
  minSessionShareMode,
  redactSessionSummaryForWire,
  SESSION_BOARD_SCHEMAS,
  SESSION_READER_PROFILE,
  SESSIONS_FOCUS_DECK_CHANNEL,
  SESSIONS_PRESENCE_CHANNEL,
  SESSIONS_RPC_CHANNEL,
  SESSIONS_TRIAGE_CHANNEL,
  validateTranscriptPage,
  type GladeFocusDeckV1,
  type GladeSessionsV1,
  type GladeSessionTranscriptPageV1,
  type GladeSessionTranscriptRequestV1,
  type GladeSessionTriageV1,
  type ListSessionsOptions,
  type ProviderDiagnostic,
  type ReadTranscriptOptions,
  type SessionProvider,
  type SessionRef,
  type SessionRegistry,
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
export const DEFAULT_AGENT_READ_RATE_LIMIT = 20
export const DEFAULT_AGENT_READ_RATE_WINDOW_MS = 60_000
const MAX_INLINE_PAGE_BYTES = 6 * 1024
const MAX_BOARD_MESSAGE_CHARS = 9_200
const MAX_COMPRESSED_ATTACHMENT_BYTES = MAX_SESSION_ATTACHMENT_COMPRESSED_BYTES
const MAX_UNCOMPRESSED_ATTACHMENT_BYTES =
  MAX_SESSION_ATTACHMENT_UNCOMPRESSED_BYTES
const MAX_RPC_REQUEST_AGE_MS = 2 * 60_000
const MAX_FUTURE_CLOCK_SKEW_MS = 60_000
const MAX_SCRUB_INPUT_BYTES = 256 * 1024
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

const PEM_PRIVATE_KEY_RE =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]{0,16384}?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g

const PREFIX_KEEP_SECRET_PATTERNS: readonly RegExp[] = [
  /\b(authorization["']?\s*[:=]\s*["']?(?:bearer|basic|token)\s+)[^\s"'`]+/gi,
  /\b(Bearer\s+)[A-Za-z0-9._+/=-]{16,}/gi,
  /\b(aws_secret_access_key["']?\s*[:=]\s*["']?)[A-Za-z0-9/+=]{40,}/gi,
  /\b(AccountKey=)[A-Za-z0-9+/=]{40,}/gi,
  /([?&]sig=)[A-Za-z0-9%+/=_-]{20,}/gi,
  /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@"'`]+:)[^\s@/"'`]+(?=@)/gi,
]

const WHOLE_MATCH_SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bya29\.[0-9A-Za-z._-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bhf_[A-Za-z0-9]{30,}/g,
  /\bvck_[A-Za-z0-9_-]{20,}/g,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}/g,
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bxapp-[A-Za-z0-9-]{10,}/g,
  /hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{16,}/gi,
]

const LABELED_GENERIC_SECRET_RE =
  /\b((?:api[_-]?key|secret|token|passw(?:or)?d)["']?\s*[:=]\s*["']?)([^\s"'`,;})]{12,})/gi

export function scrubSecretsFromText(text: string): string {
  if (!text) return text
  let truncated = false
  let out = text
  if (Buffer.byteLength(out, 'utf8') > MAX_SCRUB_INPUT_BYTES) {
    // Cap before regex scanning so worst-case cost stays linear.
    out = Buffer.from(out, 'utf8')
      .subarray(0, MAX_SCRUB_INPUT_BYTES)
      .toString('utf8')
    truncated = true
  }

  out = out.replace(PEM_PRIVATE_KEY_RE, '[REDACTED_PRIVATE_KEY]')

  for (const re of PREFIX_KEEP_SECRET_PATTERNS) {
    out = out.replace(re, (match, prefix: string) => {
      if (match.slice(prefix.length) === '[REDACTED]') return match
      return `${prefix}[REDACTED]`
    })
  }

  for (const re of WHOLE_MATCH_SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED]')
  }

  out = out.replace(
    LABELED_GENERIC_SECRET_RE,
    (match, prefix: string, value: string) => {
      if (
        value === '[REDACTED]' ||
        value === '[REDACTED_PRIVATE_KEY]' ||
        value.includes('(') ||
        value.includes(')')
      ) {
        return match
      }
      return `${prefix}[REDACTED]`
    },
  )

  return truncated ? `${out} [TRUNCATED]` : out
}

export function scrubWireSessionSummary(
  summary: WireSessionSummary,
): WireSessionSummary {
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
  }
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
): T | null {
  const blocks = Array.isArray(msg.blocks) ? msg.blocks : []
  for (const b of blocks) {
    if (b.schema !== schemaPrefix) continue
    if (b.version !== 1) continue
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

export async function publishSessionPresenceTombstone(
  raw: VercelBoard,
  opts: {
    readonly machineId: string
    readonly nowMs?: number | undefined
  },
): Promise<void> {
  const nowMs = opts.nowMs ?? Date.now()
  const payload: GladeSessionsV1 = {
    machineId: opts.machineId,
    publishedAt: new Date(nowMs).toISOString(),
    ttlMs: TOMBSTONE_PRESENCE_TTL_MS,
    sessions: [],
  }
  await raw.post(SESSIONS_PRESENCE_CHANNEL, {
    text: formatBoardBlock(GLADE_SESSIONS_SCHEMA, payload),
    noSync: true,
  })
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
    .map((s) =>
      scrubWireSessionSummary(redactSessionSummaryForWire(s, { tier })),
    )

  const publishedAtIso = new Date(nowMs).toISOString()
  let payload: GladeSessionsV1 = {
    machineId: opts.machineId,
    publishedAt: publishedAtIso,
    ttlMs,
    agentReads: effectiveAgentReads,
    sessions: wireSessions,
  }
  let block = formatBoardBlock(GLADE_SESSIONS_SCHEMA, payload)
  while (wireSessions.length > 0 && block.length > MAX_BOARD_MESSAGE_CHARS) {
    wireSessions.pop()
    payload = {
      machineId: opts.machineId,
      publishedAt: publishedAtIso,
      ttlMs,
      agentReads: effectiveAgentReads,
      sessions: wireSessions,
    }
    block = formatBoardBlock(GLADE_SESSIONS_SCHEMA, payload)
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

  await raw.post(SESSIONS_PRESENCE_CHANNEL, { text: block, noSync: true })
  return { published: true, digest, publishedAtMs: nowMs }
}

export interface BoardSessionBridgeOptions {
  readonly rpcTimeoutMs?: number | undefined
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
  const pollIntervalMs = options.pollIntervalMs ?? 350
  const requestProfile = options.requestProfile
  const isAgentReader = Boolean(requestProfile)
  const requestedBy = options.requestedBy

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
        { readonly createdMs: number; readonly data: GladeSessionsV1 }
      >()
      for (const msg of messages) {
        const createdMs = parseServerTimestampMs(msg.createdAt, nowMs)
        if (createdMs === null) continue
        const data = extractValidatedBlockData(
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
            const tiered =
              peerAgentReads === 'summaries'
                ? redactSessionSummaryForWire(s, { tier: 'summaries' })
                : s
            sessions.push(scrubWireSessionSummary(tiered))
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
            const downloaded = await downloadTranscriptAttachment(
              raw,
              data.attachment.id,
              MAX_COMPRESSED_ATTACHMENT_BYTES,
            )
            if (!downloaded) {
              return {
                status: 'error',
                reason: 'Board client cannot download transcript attachment.',
              }
            }
            if (downloaded.byteLength !== data.attachment.compressedBytes) {
              return {
                status: 'error',
                reason: 'Transcript attachment compressed size mismatch.',
              }
            }
            const buf = Buffer.from(downloaded)
            const actualHash = createHash('sha256').update(buf).digest('hex')
            if (actualHash !== data.attachment.sha256) {
              return {
                status: 'error',
                reason: 'Transcript attachment checksum mismatch.',
              }
            }
            let decompressed: Buffer
            try {
              decompressed = gunzipSync(buf, {
                maxOutputLength: Math.min(
                  data.attachment.uncompressedBytes,
                  MAX_UNCOMPRESSED_ATTACHMENT_BYTES,
                ),
              })
            } catch {
              return {
                status: 'error',
                reason:
                  'Transcript attachment decompression failed or exceeded size limit.',
              }
            }
            if (decompressed.byteLength !== data.attachment.uncompressedBytes) {
              return {
                status: 'error',
                reason: 'Transcript attachment uncompressed size mismatch.',
              }
            }
            let rawParsed: unknown
            try {
              rawParsed = JSON.parse(decompressed.toString('utf8'))
            } catch {
              return {
                status: 'error',
                reason: 'Transcript attachment contains malformed JSON.',
              }
            }
            const validatedPage = validateTranscriptPage(rawParsed)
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

      return {
        status: 'offline',
        reason: `Remote machine ${ref.machineId} did not respond within ${Math.round(rpcTimeoutMs / 1000)}s.`,
      }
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

export interface ServeSessionRpcOptions {
  readonly machineId: string
  readonly share: SessionShareMode
  /** Remote MCP agent read policy (`'off'` by default; capped at `min(share, agentReads)`). */
  readonly agentReads?: SessionShareMode | undefined
  /** Max `session-reader` requests per window (default 20). */
  readonly agentReadRateLimit?: number | undefined
  /** Sliding window duration in ms for `session-reader` rate limiting (default 60s). */
  readonly agentReadRateWindowMs?: number | undefined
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
    if (!req || req.targetMachineId !== opts.machineId) continue
    if (opts.answeredRequestIds.has(req.requestId)) continue

    const createdMs = parseServerTimestampMs(msg.createdAt, nowMs)
    if (createdMs === null || nowMs - createdMs > MAX_RPC_REQUEST_AGE_MS) {
      continue
    }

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
            const sha256 = createHash('sha256').update(compressed).digest('hex')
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
    opts.answeredRequestIds.add(req.requestId)
    answeredMap.set(req.requestId, nowMs)
    handled += 1
  }
  return handled
}
