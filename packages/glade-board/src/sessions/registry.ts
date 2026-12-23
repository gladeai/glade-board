import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { gunzipSync, gzipSync } from 'node:zlib'
import type { Board as VercelBoard } from '@vercel/board'
import { formatBoardBlock } from '@gladeai/glade-board-protocol/board'
import {
  GLADE_SESSION_TRANSCRIPT_PAGE_SCHEMA,
  GLADE_SESSION_TRANSCRIPT_REQUEST_SCHEMA,
  GLADE_SESSION_TRIAGE_SCHEMA,
  GLADE_SESSIONS_SCHEMA,
  redactSessionSummaryForWire,
  SESSIONS_PRESENCE_CHANNEL,
  SESSIONS_RPC_CHANNEL,
  SESSIONS_TRIAGE_CHANNEL,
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
  type SessionSummary,
  type TranscriptPage,
  type TranscriptResult,
  type TranscriptTurn,
  type WireSessionSummary,
} from '@gladeai/glade-board-protocol/sessions'
import { defaultMachineId } from '../presence.ts'
import { readOwnerChannelRecords, readOwnerThreadReplies } from '../records.ts'
import { runSubprocess } from '../subprocess.ts'
import { resolveGladeWorkerBinary } from '../worker-bin.ts'

export const DEFAULT_SESSION_PRESENCE_TTL_MS = 5 * 60_000
export const DEFAULT_SESSION_PRESENCE_MIN_PUBLISH_INTERVAL_MS = 15_000
export const SESSION_PRESENCE_READ_LIMIT = 200
export const DEFAULT_SESSION_RPC_TIMEOUT_MS = 10_000
const MAX_INLINE_PAGE_BYTES = 6 * 1024
const MAX_BOARD_MESSAGE_CHARS = 9_200
const MAX_COMPRESSED_ATTACHMENT_BYTES = 2 * 1024 * 1024
const MAX_RPC_REQUEST_AGE_MS = 2 * 60_000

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
  let abortedOrClosedByCaller = false
  try {
    for await (const rawLine of rl) {
      const trimmed = rawLine.trim()
      if (!trimmed) continue
      yield JSON.parse(trimmed) as SessionWatchEvent
      if (options.signal?.aborted) break
    }
  } finally {
    abortedOrClosedByCaller = true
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
    !abortedOrClosedByCaller &&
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
): Promise<Uint8Array | null> {
  if (typeof raw.download === 'function') {
    const res = await raw.download(id)
    if (!res.ok) {
      throw new Error(
        `Failed to download transcript attachment "${id}" (HTTP ${String(res.status)}).`,
      )
    }
    return new Uint8Array(await res.arrayBuffer())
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
    return data instanceof Uint8Array ? data : new Uint8Array(data)
  }
  return null
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+ PRIVATE KEY-----/g,
  /\b(Authorization:\s*Bearer\s+)[^\s"'`]+/gi,
  /\b(sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,})\b/g,
  /\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g,
  /\b(vck_[A-Za-z0-9_-]{16,})\b/g,
  /\b(xox[baprs]-[A-Za-z0-9-]{16,})\b/g,
]

export function scrubSecretsFromText(text: string): string {
  let out = text
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match, prefix?: string) => {
      if (
        typeof prefix === 'string' &&
        prefix.toLowerCase().startsWith('authorization:')
      ) {
        return `${prefix}[REDACTED]`
      }
      return '[REDACTED]'
    })
  }
  return out
}

export function scrubTranscriptPage(page: TranscriptPage): TranscriptPage {
  const turns: TranscriptTurn[] = page.turns.map((turn) => ({
    ...turn,
    text: scrubSecretsFromText(turn.text),
    ...(turn.segments
      ? {
          segments: turn.segments.map((s) => ({
            ...(s.quote ? { quote: scrubSecretsFromText(s.quote) } : {}),
            text: scrubSecretsFromText(s.text),
          })),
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
            const { host, nativeId, ...rest } = item
            sessions.push({
              ...rest,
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

      try {
        const bin = await resolveGladeWorkerBinary({
          explicitPath: options.workerBinaryPath,
        })
        const args = [
          'sessions',
          'read',
          '--json',
          ref.host,
          ref.nativeId,
          ...buildWorkerCommonSessionArgs(machineId, options),
        ]
        if (opts?.limit !== undefined) {
          args.push('--limit', String(opts.limit))
        }
        if (opts?.before) {
          args.push('--before', opts.before)
        }
        if (opts?.after) {
          args.push('--after', opts.after)
        }
        if (opts?.includeActivity) {
          args.push('--include-activity')
        }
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

function extractBlockData<T>(
  msg: {
    readonly blocks?:
      | readonly {
          readonly schema?: string | undefined
          readonly data?: unknown
        }[]
      | undefined
  },
  schemaPrefix: string,
): T | null {
  const blocks = Array.isArray(msg.blocks) ? msg.blocks : []
  for (const b of blocks) {
    if (b.schema === schemaPrefix && b.data && typeof b.data === 'object') {
      return b.data as T
    }
  }
  return null
}

function isFreshPresence(record: GladeSessionsV1, nowMs: number): boolean {
  const publishedMs = Date.parse(record.publishedAt)
  if (!Number.isFinite(publishedMs)) return false
  return nowMs - publishedMs <= record.ttlMs
}

export async function publishMachineSessionPresence(
  raw: VercelBoard,
  opts: {
    readonly machineId: string
    readonly sessions: readonly SessionSummary[]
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
  const wireSessions: WireSessionSummary[] = opts.sessions
    .slice(0, 40)
    .map(redactSessionSummaryForWire)

  const publishedAtIso = new Date(nowMs).toISOString()
  let payload: GladeSessionsV1 = {
    machineId: opts.machineId,
    publishedAt: publishedAtIso,
    ttlMs,
    sessions: wireSessions,
  }
  let block = formatBoardBlock(GLADE_SESSIONS_SCHEMA, payload)
  while (wireSessions.length > 0 && block.length > MAX_BOARD_MESSAGE_CHARS) {
    wireSessions.pop()
    payload = {
      machineId: opts.machineId,
      publishedAt: publishedAtIso,
      ttlMs,
      sessions: wireSessions,
    }
    block = formatBoardBlock(GLADE_SESSIONS_SCHEMA, payload)
  }

  const digest = createHash('sha256')
    .update(JSON.stringify(wireSessions))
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
}

export function createBoardSessionBridge(
  raw: VercelBoard,
  options: BoardSessionBridgeOptions = {},
): RemoteSessionBridge {
  const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_SESSION_RPC_TIMEOUT_MS
  const pollIntervalMs = options.pollIntervalMs ?? 350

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
      const newestByMachine = new Map<string, GladeSessionsV1>()
      for (const msg of messages) {
        const data = extractBlockData<GladeSessionsV1>(msg, 'glade.sessions')
        if (!data || !data.machineId || data.machineId === localMachineId) {
          continue
        }
        const existing = newestByMachine.get(data.machineId)
        if (!existing || data.publishedAt > existing.publishedAt) {
          newestByMachine.set(data.machineId, data)
        }
      }

      const sessions: SessionSummary[] = []
      for (const record of newestByMachine.values()) {
        if (!isFreshPresence(record, nowMs)) continue
        for (const s of record.sessions) {
          sessions.push(s)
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
        requestedAt: new Date().toISOString(),
      }
      const posted = await raw.post(SESSIONS_RPC_CHANNEL, {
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
          const data = extractBlockData<GladeSessionTranscriptPageV1>(
            reply,
            'glade.session-transcript-page',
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
            return { status: 'ok', page: data.page }
          }
          if (data.attachment) {
            const downloaded = await downloadTranscriptAttachment(
              raw,
              data.attachment.id,
            )
            if (!downloaded) {
              return {
                status: 'error',
                reason: 'Board client cannot download transcript attachment.',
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
            const jsonText = gunzipSync(buf).toString('utf8')
            const parsed = JSON.parse(jsonText) as TranscriptPage
            return { status: 'ok', page: parsed }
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
      const messages = await readOwnerChannelRecords(
        raw,
        SESSIONS_TRIAGE_CHANNEL,
        { limit: opts?.limit ?? 100 },
      )
      const byKey = new Map<string, GladeSessionTriageV1>()
      for (const msg of messages) {
        const data = extractBlockData<GladeSessionTriageV1>(
          msg,
          'glade.session-triage',
        )
        if (!data?.ref?.host || !data.ref.nativeId) continue
        const key = `${data.ref.host}:${data.ref.nativeId}`
        const prev = byKey.get(key)
        if (!prev || data.recordedAt > prev.recordedAt) {
          byKey.set(key, data)
        }
      }
      return byKey
    },

    async publishTriage(entry: GladeSessionTriageV1) {
      await raw.post(SESSIONS_TRIAGE_CHANNEL, {
        text: formatBoardBlock(GLADE_SESSION_TRIAGE_SCHEMA, entry),
        noSync: true,
      })
    },
  }
}

export interface ServeSessionRpcOptions {
  readonly machineId: string
  readonly share: 'off' | 'summaries' | 'transcripts'
  readonly registry: SessionRegistry
  readonly answeredRequestIds: Set<string>
  readonly nowMs?: number | undefined
}

/**
 * Poll `sessions/rpc` once and answer any fresh, owner-authenticated transcript
 * requests targeting `opts.machineId`, enforcing the four RFC 0006 / fleet-update
 * invariants:
 *   1. `msg.by.principal === ownerPrincipal` with authenticated `person` principal
 *   2. `msg.by.profile === null` (reject agent profiles)
 *   3. `msg.from === null` (reject externally synced messages)
 *   4. `msg.editedAt === null` and fresh (`<= 2 min`)
 */
export async function handlePendingSessionRpcRequests(
  raw: VercelBoard,
  opts: ServeSessionRpcOptions,
): Promise<number> {
  if (opts.share === 'off') return 0
  const nowMs = opts.nowMs ?? Date.now()
  const messages = await readOwnerChannelRecords(raw, SESSIONS_RPC_CHANNEL, {
    limit: 30,
    requirePerson: true,
  })
  let handled = 0
  for (const msg of messages) {
    const req = extractBlockData<GladeSessionTranscriptRequestV1>(
      msg,
      'glade.session-transcript-request',
    )
    if (!req || req.targetMachineId !== opts.machineId) continue
    if (opts.answeredRequestIds.has(req.requestId)) continue

    const createdMs = Date.parse(msg.createdAt ?? req.requestedAt)
    if (
      !Number.isFinite(createdMs) ||
      nowMs - createdMs > MAX_RPC_REQUEST_AGE_MS
    ) {
      continue
    }

    opts.answeredRequestIds.add(req.requestId)
    handled += 1

    let replyPayload: GladeSessionTranscriptPageV1
    let replyAttachments: readonly UploadedAttachmentRef[] | undefined
    if (opts.share !== 'transcripts') {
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
          includeActivity: req.includeActivity ?? false,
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
          error: res.reason,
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
            compressed.byteLength <= MAX_COMPRESSED_ATTACHMENT_BYTES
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
              const only = trimmedTurns[0]!
              trimmedTurns[0] = {
                ...only,
                text: `${only.text.slice(0, 4096)}… [truncated]`,
              }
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
  }
  return handled
}
