import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  ListSessionsOptions,
  LocalSessionSummary,
  LocalTranscriptPage,
  ReadTranscriptOptions,
  SessionProvider,
  SessionStatus,
  TranscriptResult,
  TranscriptTurn,
  WorkStepSummary,
} from '@gladeai/glade-board-protocol/sessions'
import {
  IncrementalJsonlStore,
  type IncrementalParser,
  type IndexedTurn,
} from './jsonl-tail.ts'
import { isInsideRoot, resolveGitRepoSlugFromDir } from './paths.ts'

const DEFAULT_MAX_AGE_MS = 3 * 86_400_000
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

interface PendingCopilotWork {
  readonly byteOffset: number
  readonly id: string
  readonly startedAt: string
  lastAt: string
  readonly steps: WorkStepSummary[]
  activeTools: number
}

interface CopilotParserState {
  readonly turns: IndexedTurn[]
  pending: PendingCopilotWork | null
  inTurn: boolean
}

function summarizeCopilotTool(
  data: Record<string, unknown>,
  byteOffset: number,
  at: string,
): WorkStepSummary {
  const toolName = typeof data.toolName === 'string' ? data.toolName : 'tool'
  const args =
    data.arguments && typeof data.arguments === 'object'
      ? (data.arguments as Record<string, unknown>)
      : {}
  const id =
    typeof data.toolCallId === 'string' && data.toolCallId
      ? data.toolCallId
      : `cp-tool-${byteOffset}`

  if (toolName === 'bash' || toolName === 'shell') {
    const desc =
      typeof args.description === 'string' ? args.description.trim() : ''
    const cmd = typeof args.command === 'string' ? args.command.trim() : ''
    const label =
      desc ||
      (cmd
        ? `$ ${cmd.slice(0, 72)}${cmd.length > 72 ? '…' : ''}`
        : 'Ran command')
    return {
      id,
      kind: 'command',
      label,
      ...(cmd ? { detail: cmd.slice(0, 140) } : {}),
      at,
    }
  }
  if (toolName === 'edit' || toolName === 'create' || toolName === 'write') {
    const pathStr = typeof args.path === 'string' ? args.path : ''
    return {
      id,
      kind: 'edit',
      label: `${toolName === 'create' || toolName === 'write' ? 'Wrote' : 'Edited'} ${pathStr ? basename(pathStr) : 'file'}`,
      ...(pathStr ? { detail: pathStr } : {}),
      at,
    }
  }
  if (toolName === 'view' || toolName === 'read') {
    const pathStr = typeof args.path === 'string' ? args.path : ''
    return {
      id,
      kind: 'read',
      label: `Read ${pathStr ? basename(pathStr) : 'file'}`,
      ...(pathStr ? { detail: pathStr } : {}),
      at,
    }
  }
  return {
    id,
    kind: 'tool',
    label: `Called ${toolName}`,
    at,
  }
}

function materializeCopilotWork(
  pending: PendingCopilotWork,
  finalStatus: 'running' | 'completed',
  endedAt?: string,
): IndexedTurn {
  const n = pending.steps.length
  const headline = `Ran ${n} tool step${n === 1 ? '' : 's'}`
  const end =
    finalStatus === 'running' ? undefined : (endedAt ?? pending.lastAt)
  return {
    byteOffset: pending.byteOffset,
    turn: {
      id: `work-${pending.id}`,
      role: 'work',
      author: 'Copilot',
      at: pending.startedAt,
      text: headline,
      status: finalStatus,
      work: {
        headline,
        startedAt: pending.startedAt,
        ...(end ? { endedAt: end } : {}),
        stepCount: n,
        steps: pending.steps.slice(-24),
      },
    },
  }
}

function flushCopilotWork(
  state: CopilotParserState,
  finalStatus: 'running' | 'completed',
  endedAt?: string,
): void {
  if (!state.pending || state.pending.steps.length === 0) {
    state.pending = null
    return
  }
  state.turns.push(materializeCopilotWork(state.pending, finalStatus, endedAt))
  state.pending = null
}

const copilotIncrementalParser: IncrementalParser<CopilotParserState> = {
  createState(): CopilotParserState {
    return { turns: [], pending: null, inTurn: false }
  },

  feedLine(state: CopilotParserState, line: string, byteOffset: number): void {
    if (!line.startsWith('{')) return
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }

    const type = typeof entry.type === 'string' ? entry.type : ''
    const at =
      typeof entry.timestamp === 'string' && entry.timestamp.trim()
        ? entry.timestamp.trim()
        : new Date(0).toISOString()
    const data =
      entry.data && typeof entry.data === 'object'
        ? (entry.data as Record<string, unknown>)
        : {}

    if (type === 'user.message') {
      flushCopilotWork(state, 'completed', at)
      const content =
        typeof data.content === 'string' ? data.content.trim() : ''
      if (!content) return
      state.turns.push({
        byteOffset,
        turn: {
          id:
            typeof entry.id === 'string' && entry.id
              ? entry.id
              : `cp-u-${byteOffset}`,
          role: 'user',
          author: 'You',
          at,
          text: content,
        },
      })
    } else if (type === 'assistant.turn_start') {
      state.inTurn = true
    } else if (type === 'assistant.turn_end') {
      state.inTurn = false
    } else if (type === 'tool.execution_start') {
      if (!state.pending) {
        state.pending = {
          byteOffset,
          id: `cp-work-${byteOffset}`,
          startedAt: at,
          lastAt: at,
          steps: [],
          activeTools: 0,
        }
      }
      state.pending.lastAt = at
      state.pending.activeTools += 1
      state.pending.steps.push(summarizeCopilotTool(data, byteOffset, at))
    } else if (type === 'tool.execution_complete') {
      if (state.pending) {
        state.pending.lastAt = at
        state.pending.activeTools = Math.max(0, state.pending.activeTools - 1)
      }
    } else if (type === 'assistant.message') {
      const content =
        typeof data.content === 'string' ? data.content.trim() : ''
      if (!content) return
      flushCopilotWork(state, 'completed', at)
      state.turns.push({
        byteOffset,
        turn: {
          id:
            typeof data.messageId === 'string' && data.messageId
              ? data.messageId
              : `cp-a-${byteOffset}`,
          role: 'assistant',
          author: 'Copilot',
          at,
          text: content,
        },
      })
    } else if (type === 'session.error') {
      flushCopilotWork(state, 'completed', at)
      const message =
        typeof data.message === 'string' && data.message.trim()
          ? data.message.trim()
          : 'Session error'
      state.turns.push({
        byteOffset,
        turn: {
          id: `cp-err-${byteOffset}`,
          role: 'system',
          author: 'Error',
          at,
          text: message,
          status: 'failed',
        },
      })
    }
  },

  snapshot(
    state: CopilotParserState,
    opts: { isRunning: boolean },
  ): readonly IndexedTurn[] {
    const out = [...state.turns]
    if (state.pending && state.pending.steps.length > 0) {
      out.push(
        materializeCopilotWork(
          state.pending,
          opts.isRunning || state.pending.activeTools > 0
            ? 'running'
            : 'completed',
        ),
      )
    }
    return out
  },
}

const copilotTranscriptStore = new IncrementalJsonlStore(
  copilotIncrementalParser,
)

export function parseCopilotEventsJsonl(
  text: string,
  options?: { isRunning?: boolean },
): TranscriptTurn[] {
  const state = copilotIncrementalParser.createState()
  let offset = 0
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed) copilotIncrementalParser.feedLine(state, trimmed, offset)
    offset += Buffer.byteLength(rawLine, 'utf8') + 1
  }
  return copilotIncrementalParser
    .snapshot(state, { isRunning: Boolean(options?.isRunning) })
    .map((item) => item.turn)
}

/**
 * Inspect the tail of a Copilot `events.jsonl` to determine whether the session
 * is waiting on a human permission prompt (`awaiting_input`), actively running,
 * or idle/shut down.
 */
export function inspectCopilotTailStatus(eventsPath: string): {
  readonly status: SessionStatus
  readonly statusDetail?: string
} {
  try {
    const st = statSync(eventsPath)
    if (!st.isFile() || st.size === 0) return { status: 'idle' }
    const chunkLen = Math.min(st.size, 32_768)
    const buf = Buffer.allocUnsafe(chunkLen)
    const fd = openSync(eventsPath, 'r')
    try {
      readSync(fd, buf, 0, chunkLen, st.size - chunkLen)
    } finally {
      closeSync(fd)
    }
    const lines = buf.toString('utf8').split('\n')
    const startIdx = st.size > chunkLen ? 1 : 0
    const pendingPermissions = new Map<string, string>()
    let inTurn = false
    let shutDown = false
    let lastError = false

    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i]?.trim()
      if (!line || !line.startsWith('{')) continue
      let ev: Record<string, unknown>
      try {
        ev = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      const type = typeof ev.type === 'string' ? ev.type : ''
      const data =
        ev.data && typeof ev.data === 'object'
          ? (ev.data as Record<string, unknown>)
          : {}
      if (type === 'permission.requested') {
        const reqId = typeof data.requestId === 'string' ? data.requestId : ''
        const req =
          data.permissionRequest && typeof data.permissionRequest === 'object'
            ? (data.permissionRequest as Record<string, unknown>)
            : {}
        const toolName =
          typeof req.toolName === 'string' ? req.toolName : 'tool approval'
        if (reqId) pendingPermissions.set(reqId, toolName)
      } else if (type === 'permission.completed') {
        const reqId = typeof data.requestId === 'string' ? data.requestId : ''
        if (reqId) pendingPermissions.delete(reqId)
      } else if (type === 'assistant.turn_start') {
        inTurn = true
        shutDown = false
        lastError = false
      } else if (type === 'assistant.turn_end') {
        inTurn = false
      } else if (type === 'session.shutdown') {
        shutDown = true
        inTurn = false
        pendingPermissions.clear()
      } else if (type === 'session.error') {
        lastError = true
      }
    }

    if (pendingPermissions.size > 0) {
      const firstTool = [...pendingPermissions.values()][0]
      return {
        status: 'awaiting_input',
        statusDetail: firstTool
          ? `Waiting to approve ${firstTool}`
          : 'Waiting for approval',
      }
    }
    if (lastError && !inTurn) return { status: 'failed' }
    // Only report running if the file was modified recently (within 5 min) so crashed runs don't stick forever.
    if (inTurn && !shutDown && Date.now() - st.mtimeMs < 5 * 60_000) {
      return { status: 'running' }
    }
    return { status: 'idle' }
  } catch {
    return { status: 'idle' }
  }
}

const ahpRecordPrefixCache = new Map<
  string,
  { readonly mtimeMs: number; readonly prefixes: readonly string[] }
>()
let ahpDirScanCache: {
  readonly at: number
  readonly runsRoot: string
  readonly prefixes: ReadonlySet<string>
} | null = null
const AHP_SCAN_TTL_MS = 60_000
const AHP_HEADER_READ_BYTES = 4096

function extractRecordedInputPrefixesFromHeader(header: string): string[] {
  const marker = '"recordedInput":'
  const idx = header.indexOf(marker)
  if (idx === -1) return []
  const slice = header.slice(idx + marker.length)
  const out: string[] = []
  // Match `"<key>":"<value>"` strings inside `recordedInput` without parsing the
  // multi-megabyte action transcript stored later in `record.json`.
  const re = /"[^"\\]{1,80}"\s*:\s*"((?:[^"\\]|\\.){24,500})/g
  let m: RegExpExecArray | null
  while ((m = re.exec(slice)) !== null) {
    try {
      const raw = m[1]!.replace(/\\$/, '')
      const decoded = JSON.parse(`"${raw}"`) as string
      const norm = decoded.replace(/\s+/g, ' ').trim().slice(0, 60)
      if (norm.length >= 24) out.push(norm)
    } catch {
      // Fallback: decode basic escapes when truncated mid-escape
      const fallback = m[1]!
        .replace(/\\n/g, ' ')
        .replace(/\\t/g, ' ')
        .replace(/\\"/g, '"')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60)
      if (fallback.length >= 24) out.push(fallback)
    }
  }
  return out
}

function loadAhpWorkerPromptPrefixes(runsRoot: string): ReadonlySet<string> {
  const now = Date.now()
  if (
    ahpDirScanCache &&
    ahpDirScanCache.runsRoot === runsRoot &&
    now - ahpDirScanCache.at < AHP_SCAN_TTL_MS
  ) {
    return ahpDirScanCache.prefixes
  }

  const out = new Set<string>()
  const threadsDir = join(runsRoot, 'threads')
  if (!existsSync(threadsDir)) {
    ahpDirScanCache = { at: now, runsRoot, prefixes: out }
    return out
  }

  const headerBuf = Buffer.allocUnsafe(AHP_HEADER_READ_BYTES)
  try {
    for (const threadEntry of readdirSync(threadsDir)) {
      const storeDir = join(threadsDir, threadEntry, 'ahp-action-store')
      if (!existsSync(storeDir)) continue
      for (const opDir of readdirSync(storeDir)) {
        const recordPath = join(storeDir, opDir, 'record.json')
        let mtimeMs: number
        try {
          const st = statSync(recordPath)
          if (!st.isFile()) continue
          mtimeMs = st.mtimeMs
        } catch {
          continue
        }
        const cached = ahpRecordPrefixCache.get(recordPath)
        if (cached && cached.mtimeMs === mtimeMs) {
          for (const p of cached.prefixes) out.add(p)
          continue
        }
        let fd: number | null = null
        try {
          fd = openSync(recordPath, 'r')
          const bytesRead = readSync(fd, headerBuf, 0, AHP_HEADER_READ_BYTES, 0)
          const header = headerBuf.subarray(0, bytesRead).toString('utf8')
          const prefixes = extractRecordedInputPrefixesFromHeader(header)
          ahpRecordPrefixCache.set(recordPath, { mtimeMs, prefixes })
          for (const p of prefixes) out.add(p)
        } catch {
          // ignore unreadable record
        } finally {
          if (fd !== null) {
            try {
              closeSync(fd)
            } catch {
              // ignore
            }
          }
        }
      }
    }
  } catch {
    // ignore unreadable runs dir
  }
  ahpDirScanCache = { at: now, runsRoot, prefixes: out }
  return out
}

function isNoiseCopilotRow(
  row: { id: string; cwd?: string | undefined; summary?: string | undefined },
  excludeIds: ReadonlySet<string>,
  ahpPromptPrefixes: ReadonlySet<string>,
): boolean {
  if (excludeIds.has(row.id)) return true
  const cwd = (row.cwd ?? '').toLowerCase()
  if (
    cwd.includes('/glade-board/runs/') ||
    cwd.includes('\\glade-board\\runs\\') ||
    cwd.includes('/.local/demo-rehearsal/') ||
    cwd.includes('/wb-smoke-repo-') ||
    cwd.includes('/var/folders/')
  ) {
    return true
  }
  if (row.summary && ahpPromptPrefixes.size > 0) {
    const norm = row.summary.replace(/\s+/g, ' ').trim().slice(0, 60)
    if (norm.length >= 24 && ahpPromptPrefixes.has(norm)) return true
  }
  return false
}

export interface CopilotProviderOptions {
  readonly copilotDir?: string | undefined
  readonly gladeBoardRunsDir?: string | undefined
  readonly excludeSessionIds?: ReadonlySet<string> | undefined
  readonly gitRepoResolver?: ((dir: string) => string | undefined) | undefined
}

export function createCopilotProvider(
  options: CopilotProviderOptions = {},
): SessionProvider {
  const copilotDir =
    options.copilotDir ??
    process.env.COPILOT_HOME?.trim() ??
    join(homedir(), '.copilot')
  const runsDir =
    options.gladeBoardRunsDir ??
    join(homedir(), '.local', 'share', 'glade-board', 'runs')
  const dbPath = join(copilotDir, 'session-store.db')
  const stateDir = join(copilotDir, 'session-state')
  const excludeIds = options.excludeSessionIds ?? new Set<string>()
  const gitRepoResolver = options.gitRepoResolver ?? resolveGitRepoSlugFromDir

  const capabilities = {
    transcript: true,
    stream: false,
    reply: false,
    approvals: false,
    archive: false,
  } as const

  return {
    host: 'copilot',
    hostLabel: 'Copilot',
    capabilities,

    async listSessions(
      opts?: ListSessionsOptions,
    ): Promise<readonly LocalSessionSummary[]> {
      if (!existsSync(dbPath)) return []
      const nowMs = opts?.nowMs ?? Date.now()
      const cutoffIso = new Date(
        nowMs - (opts?.maxAgeMs ?? DEFAULT_MAX_AGE_MS),
      ).toISOString()
      const limit = opts?.limit ?? 60
      const ahpPromptPrefixes = loadAhpWorkerPromptPrefixes(runsDir)

      let db: DatabaseSync | null = null
      try {
        db = new DatabaseSync(dbPath, { readOnly: true })
        db.exec('PRAGMA busy_timeout = 1000')
        const stmt = db.prepare(`
          SELECT id, cwd, repository, branch, summary, created_at, updated_at
          FROM sessions
          WHERE updated_at >= ?
          ORDER BY updated_at DESC
          LIMIT ?
        `)
        const rows = stmt.all(cutoffIso, limit * 2) as {
          id?: unknown
          cwd?: unknown
          repository?: unknown
          branch?: unknown
          summary?: unknown
          created_at?: unknown
          updated_at?: unknown
        }[]

        const out: LocalSessionSummary[] = []
        for (const row of rows) {
          if (out.length >= limit) break
          const nativeId = typeof row.id === 'string' ? row.id.trim() : ''
          if (!nativeId || !SAFE_ID_RE.test(nativeId)) continue
          const cwd =
            typeof row.cwd === 'string' && row.cwd.trim()
              ? row.cwd.trim()
              : undefined
          const rawSummary =
            typeof row.summary === 'string' && row.summary.trim()
              ? row.summary.trim()
              : undefined
          if (
            isNoiseCopilotRow(
              { id: nativeId, cwd, summary: rawSummary },
              excludeIds,
              ahpPromptPrefixes,
            )
          ) {
            continue
          }

          const updatedAt =
            typeof row.updated_at === 'string' && row.updated_at.trim()
              ? row.updated_at.trim()
              : new Date(0).toISOString()
          const createdAt =
            typeof row.created_at === 'string' && row.created_at.trim()
              ? row.created_at.trim()
              : undefined
          const repo =
            typeof row.repository === 'string' && row.repository.includes('/')
              ? row.repository.trim()
              : undefined
          const project =
            repo ??
            (cwd ? gitRepoResolver(cwd) : undefined) ??
            (cwd ? basename(cwd) : 'Copilot')

          const cleanTitle = (rawSummary ?? nativeId)
            .replace(/\s+/g, ' ')
            .trim()
          const title =
            cleanTitle.length > 82
              ? `${cleanTitle.slice(0, 81).trimEnd()}…`
              : cleanTitle

          const eventsPath = join(stateDir, nativeId, 'events.jsonl')
          const tail = inspectCopilotTailStatus(eventsPath)

          out.push({
            host: 'copilot',
            nativeId,
            hostLabel: 'Copilot',
            title,
            project,
            status: tail.status,
            ...(tail.statusDetail ? { statusDetail: tail.statusDetail } : {}),
            updatedAt,
            ...(createdAt ? { createdAt } : {}),
            capabilities,
            ...(cwd ? { local: { cwd, workspacePaths: [cwd] } } : {}),
          })
        }
        return out
      } finally {
        try {
          db?.close()
        } catch {
          // ignore
        }
      }
    },

    async readTranscript(
      nativeId: string,
      opts?: ReadTranscriptOptions,
    ): Promise<TranscriptResult<LocalTranscriptPage>> {
      if (!SAFE_ID_RE.test(nativeId)) return { status: 'not_found' }
      const eventsPath = join(stateDir, nativeId, 'events.jsonl')
      const authorized = isInsideRoot(stateDir, eventsPath)
      if (!authorized || !existsSync(authorized)) return { status: 'not_found' }

      try {
        const tail = inspectCopilotTailStatus(authorized)
        return copilotTranscriptStore.readPage(
          authorized,
          'copilot',
          nativeId,
          tail.status === 'running',
          opts,
        )
      } catch (err) {
        return {
          status: 'error',
          reason: err instanceof Error ? err.message : String(err),
        }
      }
    },
  }
}
