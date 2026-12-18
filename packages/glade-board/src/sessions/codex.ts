import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  ListSessionsOptions,
  LocalSessionSummary,
  LocalTranscriptPage,
  ReadTranscriptOptions,
  SessionProvider,
  TranscriptResult,
  TranscriptTurn,
  WorkStepSummary,
} from '@gladeai/glade-board-protocol/sessions'
import {
  IncrementalJsonlStore,
  type IncrementalParser,
  type IndexedTurn,
} from './jsonl-tail.ts'
import {
  isInsideRoot,
  parseGitHubSlugFromOriginUrl,
  resolveGitRepoSlugFromDir,
} from './paths.ts'

const DEFAULT_MAX_AGE_MS = 3 * 86_400_000
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

function findNewestCodexStateDb(codexDir: string): string | null {
  if (!existsSync(codexDir)) return null
  try {
    const candidates = readdirSync(codexDir)
      .filter((name) => /^state_\d+\.sqlite$/.test(name))
      .sort((a, b) => {
        const na = Number(a.match(/\d+/)?.[0] ?? 0)
        const nb = Number(b.match(/\d+/)?.[0] ?? 0)
        return nb - na
      })
    return candidates[0] ? join(codexDir, candidates[0]) : null
  } catch {
    return null
  }
}

function isNoiseCodexRow(
  row: { id: string; source: string; cwd?: string | undefined },
  excludeIds: ReadonlySet<string>,
): boolean {
  if (excludeIds.has(row.id)) return true
  if (row.source === 'exec' || row.source.includes('subagent')) return true
  const cwd = (row.cwd ?? '').toLowerCase()
  if (
    cwd.includes('/glade-board/runs/') ||
    cwd.includes('\\glade-board\\runs\\') ||
    cwd.includes('/wb-smoke-repo-') ||
    cwd.includes('/var/folders/')
  ) {
    return true
  }
  return false
}

function isCodexInjectedPreamble(text: string): boolean {
  const trimmed = text.trim()
  return (
    trimmed.startsWith('# AGENTS.md instructions') ||
    trimmed.startsWith('<environment_context>') ||
    trimmed.startsWith('<permissions instructions>') ||
    trimmed.startsWith('<INSTRUCTIONS>')
  )
}

interface PendingCodexWork {
  readonly byteOffset: number
  readonly id: string
  readonly startedAt: string
  lastAt: string
  readonly steps: WorkStepSummary[]
}

interface CodexParserState {
  readonly turns: IndexedTurn[]
  pending: PendingCodexWork | null
}

function materializeCodexWork(
  pending: PendingCodexWork,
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
      author: 'Codex',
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

function flushCodexWork(
  state: CodexParserState,
  finalStatus: 'running' | 'completed',
  endedAt?: string,
): void {
  if (!state.pending || state.pending.steps.length === 0) {
    state.pending = null
    return
  }
  state.turns.push(materializeCodexWork(state.pending, finalStatus, endedAt))
  state.pending = null
}

const codexIncrementalParser: IncrementalParser<CodexParserState> = {
  createState(): CodexParserState {
    return { turns: [], pending: null }
  },

  feedLine(state: CodexParserState, line: string, byteOffset: number): void {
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
    const payload =
      entry.payload && typeof entry.payload === 'object'
        ? (entry.payload as Record<string, unknown>)
        : null
    if (!payload) return

    if (type === 'response_item' && payload.type === 'message') {
      const role = typeof payload.role === 'string' ? payload.role : ''
      if (role !== 'user' && role !== 'assistant') return
      const parts = Array.isArray(payload.content) ? payload.content : []
      const chunks: string[] = []
      for (const p of parts) {
        if (!p || typeof p !== 'object') continue
        const rec = p as Record<string, unknown>
        if (typeof rec.text === 'string' && rec.text.trim()) {
          chunks.push(rec.text.trim())
        }
      }
      const body = chunks.join('\n\n').trim()
      if (!body) return
      if (role === 'user' && isCodexInjectedPreamble(body)) return

      flushCodexWork(state, 'completed', at)
      const id =
        typeof payload.id === 'string' && payload.id
          ? payload.id
          : `codex-b-${byteOffset}`
      state.turns.push({
        byteOffset,
        turn: {
          id,
          role,
          author: role === 'user' ? 'You' : 'Codex',
          at,
          text: body,
        },
      })
    } else if (
      type === 'response_item' &&
      (payload.type === 'custom_tool_call' || payload.type === 'function_call')
    ) {
      const name = typeof payload.name === 'string' ? payload.name : 'tool'
      const rawInput =
        typeof payload.input === 'string'
          ? payload.input
          : typeof payload.arguments === 'string'
            ? payload.arguments
            : ''
      const cmdMatch = rawInput.match(/cmd:\s*"([^"]{1,90})"/)
      const label = cmdMatch?.[1] ? `$ ${cmdMatch[1]}` : `Called ${name}`
      if (!state.pending) {
        state.pending = {
          byteOffset,
          id: `codex-work-b-${byteOffset}`,
          startedAt: at,
          lastAt: at,
          steps: [],
        }
      }
      state.pending.lastAt = at
      state.pending.steps.push({
        id: `tool-b-${byteOffset}`,
        kind: name === 'exec' ? 'command' : 'tool',
        label,
        at,
      })
    } else if (type === 'event_msg' && payload.type === 'turn_aborted') {
      flushCodexWork(state, 'completed', at)
      const reason =
        typeof payload.reason === 'string' && payload.reason.trim()
          ? payload.reason.trim()
          : 'Turn interrupted'
      state.turns.push({
        byteOffset,
        turn: {
          id: `aborted-b-${byteOffset}`,
          role: 'system',
          author: 'Codex',
          at,
          text: reason,
          status: 'failed',
        },
      })
    }
  },

  snapshot(
    state: CodexParserState,
    opts: { isRunning: boolean },
  ): readonly IndexedTurn[] {
    const out = [...state.turns]
    if (state.pending && state.pending.steps.length > 0) {
      out.push(
        materializeCodexWork(
          state.pending,
          opts.isRunning ? 'running' : 'completed',
        ),
      )
    }
    return out
  },
}

const codexTranscriptStore = new IncrementalJsonlStore(codexIncrementalParser)

export function parseCodexRolloutJsonl(
  text: string,
  _options?: { includeActivity?: boolean },
): TranscriptTurn[] {
  const state = codexIncrementalParser.createState()
  let offset = 0
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed) codexIncrementalParser.feedLine(state, trimmed, offset)
    offset += Buffer.byteLength(rawLine, 'utf8') + 1
  }
  return codexIncrementalParser
    .snapshot(state, { isRunning: false })
    .map((item) => item.turn)
}

export interface CodexProviderOptions {
  readonly codexDir?: string | undefined
  readonly excludeThreadIds?: ReadonlySet<string> | undefined
  readonly gitRepoResolver?: ((dir: string) => string | undefined) | undefined
}

export function createCodexProvider(
  options: CodexProviderOptions = {},
): SessionProvider {
  const codexDir =
    options.codexDir ??
    process.env.CODEX_HOME?.trim() ??
    join(homedir(), '.codex')
  const sessionsDir = join(codexDir, 'sessions')
  const excludeIds = options.excludeThreadIds ?? new Set<string>()
  const gitRepoResolver = options.gitRepoResolver ?? resolveGitRepoSlugFromDir

  const capabilities = {
    transcript: true,
    stream: false,
    reply: false,
    approvals: false,
    archive: false,
  } as const

  return {
    host: 'codex',
    hostLabel: 'Codex',
    capabilities,

    async listSessions(
      opts?: ListSessionsOptions,
    ): Promise<readonly LocalSessionSummary[]> {
      const dbPath = findNewestCodexStateDb(codexDir)
      if (!dbPath) return []

      const nowMs = opts?.nowMs ?? Date.now()
      const cutoffSec = Math.floor(
        (nowMs - (opts?.maxAgeMs ?? DEFAULT_MAX_AGE_MS)) / 1000,
      )
      const limit = opts?.limit ?? 60

      let db: DatabaseSync | null = null
      try {
        db = new DatabaseSync(dbPath, { readOnly: true })
        db.exec('PRAGMA busy_timeout = 1000')
        const stmt = db.prepare(`
          SELECT id, title, name, preview, source, cwd, git_origin_url, updated_at, created_at
          FROM threads
          WHERE archived = 0 AND updated_at >= ?
          ORDER BY updated_at DESC
          LIMIT ?
        `)

        const rows = stmt.all(cutoffSec, limit) as {
          id?: unknown
          title?: unknown
          name?: unknown
          preview?: unknown
          source?: unknown
          cwd?: unknown
          git_origin_url?: unknown
          updated_at?: unknown
          created_at?: unknown
        }[]

        const out: LocalSessionSummary[] = []
        for (const row of rows) {
          const nativeId = typeof row.id === 'string' ? row.id.trim() : ''
          if (!nativeId || !SAFE_ID_RE.test(nativeId)) continue
          const source = typeof row.source === 'string' ? row.source : ''
          const cwd =
            typeof row.cwd === 'string' && row.cwd.trim()
              ? row.cwd.trim()
              : undefined
          if (isNoiseCodexRow({ id: nativeId, source, cwd }, excludeIds))
            continue

          const updatedSec =
            typeof row.updated_at === 'number' ? row.updated_at : 0
          const createdSec =
            typeof row.created_at === 'number' ? row.created_at : 0
          const updatedAt = new Date(updatedSec * 1000).toISOString()
          const createdAt =
            createdSec > 0
              ? new Date(createdSec * 1000).toISOString()
              : undefined

          const gitOrigin =
            typeof row.git_origin_url === 'string'
              ? row.git_origin_url
              : undefined
          const project =
            parseGitHubSlugFromOriginUrl(gitOrigin) ??
            (cwd ? gitRepoResolver(cwd) : undefined) ??
            (cwd ? basename(cwd) : 'Codex')

          const rawTitle =
            (typeof row.name === 'string' && row.name.trim()) ||
            (typeof row.title === 'string' && row.title.trim()) ||
            (typeof row.preview === 'string' && row.preview.trim()) ||
            nativeId
          const cleanTitle = rawTitle.replace(/\s+/g, ' ').trim()
          const title =
            cleanTitle.length > 82
              ? `${cleanTitle.slice(0, 81).trimEnd()}…`
              : cleanTitle

          out.push({
            host: 'codex',
            nativeId,
            hostLabel: 'Codex',
            title,
            project,
            status: 'idle',
            updatedAt,
            ...(createdAt ? { createdAt } : {}),
            capabilities,
            local: {
              ...(cwd ? { cwd, workspacePaths: [cwd] } : {}),
              nativeHref: `codex://threads/${encodeURIComponent(nativeId)}`,
            },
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
      const dbPath = findNewestCodexStateDb(codexDir)
      if (!dbPath) return { status: 'not_found' }

      let rolloutPath: string | null = null
      let db: DatabaseSync | null = null
      try {
        db = new DatabaseSync(dbPath, { readOnly: true })
        db.exec('PRAGMA busy_timeout = 1000')
        const row = db
          .prepare('SELECT rollout_path FROM threads WHERE id = ? LIMIT 1')
          .get(nativeId) as { rollout_path?: unknown } | undefined
        if (typeof row?.rollout_path === 'string' && row.rollout_path.trim()) {
          rolloutPath = row.rollout_path.trim()
        }
      } catch (err) {
        return {
          status: 'error',
          reason: err instanceof Error ? err.message : String(err),
        }
      } finally {
        try {
          db?.close()
        } catch {
          // ignore
        }
      }

      if (!rolloutPath) return { status: 'not_found' }
      const authorized = isInsideRoot(sessionsDir, rolloutPath)
      if (!authorized || !existsSync(authorized)) return { status: 'not_found' }

      try {
        return codexTranscriptStore.readPage(
          authorized,
          'codex',
          nativeId,
          false,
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
