import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type {
  ChecklistStep,
  ListSessionsOptions,
  LocalSessionSummary,
  LocalTranscriptPage,
  QuestionPromptItem,
  ReadTranscriptOptions,
  SessionProvider,
  TranscriptResult,
  TranscriptTurn,
  UserQuoteSegment,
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

export function parseAntigravityWorkspaceUris(raw: string): string[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  let entries: unknown[] = []
  try {
    const parsed = JSON.parse(trimmed)
    if (Array.isArray(parsed)) entries = parsed
  } catch {
    return []
  }
  const paths: string[] = []
  for (const item of entries) {
    if (typeof item !== 'string' || !item.trim()) continue
    let pathStr: string
    if (item.startsWith('file://')) {
      try {
        pathStr = fileURLToPath(item)
      } catch {
        continue
      }
    } else {
      pathStr = item.trim()
    }
    if (pathStr && !paths.includes(pathStr)) paths.push(pathStr)
  }
  return paths
}

function deriveWorkspaceLabel(paths: readonly string[]): string {
  const first = paths[0]
  if (!first) return 'Antigravity'
  const parts = first.split(/[\\/]/).filter(Boolean)
  const leaf = parts.at(-1) ?? basename(first)
  const parent = parts.at(-2)
  if (parent && parent.endsWith('.worktrees')) {
    return parent.slice(0, -'.worktrees'.length)
  }
  if (
    paths.length > 1 &&
    parent &&
    paths.every((p) => p.includes(`/${parent}/`) || p.endsWith(`/${parent}`))
  ) {
    return parent
  }
  return leaf || 'Antigravity'
}

function parseSqliteIso(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return new Date(0).toISOString()
  const normalized = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T')
  const ms = Date.parse(normalized)
  return Number.isFinite(ms)
    ? new Date(ms).toISOString()
    : new Date(0).toISOString()
}

export function parseAntigravityUserInput(raw: string): {
  text: string
  segments?: UserQuoteSegment[]
} {
  const reqMatch = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)
  let body = (reqMatch?.[1] ?? raw).trim()
  if (!body) {
    const imgMatch = raw.match(/The user has uploaded (\d+) image\(s\)/i)
    if (imgMatch) {
      return {
        text: `*[Uploaded ${imgMatch[1]} image${imgMatch[1] === '1' ? '' : 's'}]*`,
      }
    }
  }
  body = body
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .trim()
  body = body
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .trim()

  if (!body.includes('@[Quote]')) {
    return { text: body }
  }

  const quotes: string[] = []
  const metaMatch = raw.match(
    /<ADDITIONAL_METADATA>([\s\S]*?)(?:<\/ADDITIONAL_METADATA>|$)/i,
  )
  if (metaMatch?.[1]) {
    const quoteHeaderRe = /@\[Quote\] is a \[Text Block\]:\s*\n/g
    const starts: number[] = []
    let m: RegExpExecArray | null
    while ((m = quoteHeaderRe.exec(metaMatch[1])) !== null) {
      starts.push(m.index + m[0].length)
    }
    for (let i = 0; i < starts.length; i++) {
      const start = starts[i]!
      const nextMarker = metaMatch[1].indexOf('@[', start)
      const end = nextMarker === -1 ? metaMatch[1].length : nextMarker
      const snippet = metaMatch[1].slice(start, end).trim()
      quotes.push(snippet)
    }
  }

  const parts = body.split(/@\[Quote\]\s*/g)
  const segments: UserQuoteSegment[] = []
  const leading = parts[0]?.trim()
  if (leading) {
    segments.push({ text: leading })
  }
  for (let i = 1; i < parts.length; i++) {
    const reply = parts[i]?.trim() ?? ''
    const quote = quotes[i - 1]
    if (quote || reply) {
      segments.push({ ...(quote ? { quote } : {}), text: reply })
    }
  }

  const cleanText = segments
    .map((s) =>
      s.quote ? `> ${s.quote.replace(/\n/g, '\n> ')}\n\n${s.text}` : s.text,
    )
    .join('\n\n')
    .trim()

  return {
    text: cleanText || body.replace(/@\[Quote\]\s*/g, '').trim(),
    ...(segments.length > 0 ? { segments } : {}),
  }
}

export function cleanAntigravityUserInput(raw: string): string {
  return parseAntigravityUserInput(raw).text
}

function unwrapTranscriptArg(val: unknown): string {
  if (typeof val !== 'string') return ''
  const trimmed = val.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed.trim()
    } catch {
      return trimmed
        .slice(1, -1)
        .replace(/\\"/g, '"')
        .replace(/\\n/g, ' ')
        .trim()
    }
  }
  return trimmed
    .replace(/^"/, '')
    .replace(/\\"/g, '"')
    .replace(/\\n/g, ' ')
    .trim()
}

function parseChecklistSteps(raw: unknown): ChecklistStep[] | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return undefined
    const validStatuses = new Set([
      'pending',
      'in_progress',
      'done',
      'skipped',
      'failed',
    ])
    const steps: ChecklistStep[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const title = typeof rec.title === 'string' ? rec.title.trim() : ''
      const status =
        typeof rec.status === 'string' && validStatuses.has(rec.status)
          ? (rec.status as ChecklistStep['status'])
          : 'pending'
      if (title) steps.push({ title, status })
    }
    return steps.length > 0 ? steps : undefined
  } catch {
    return undefined
  }
}

function summarizeAntigravityToolCall(
  tc: Record<string, unknown>,
  stepId: string,
  idx: number,
  at: string,
): {
  step: WorkStepSummary | null
  focus?: string
  checklist?: ChecklistStep[]
} {
  const name = typeof tc.name === 'string' ? tc.name : ''
  const args =
    tc.args && typeof tc.args === 'object'
      ? (tc.args as Record<string, unknown>)
      : {}
  const id = `${stepId}-${idx}`

  if (name === 'update_focus') {
    const focus = unwrapTranscriptArg(args.focus)
    if (!focus) return { step: null }
    return {
      focus,
      step: { id, kind: 'focus', label: focus, at },
    }
  }

  if (name === 'update_steps') {
    const checklist = parseChecklistSteps(args.steps)
    return { step: null, ...(checklist ? { checklist } : {}) }
  }

  if (name === 'edit_file' || name === 'write_file') {
    const pathStr = unwrapTranscriptArg(args.Path)
    const short = pathStr ? basename(pathStr) : 'file'
    return {
      step: {
        id,
        kind: 'edit',
        label: `${name === 'write_file' ? 'Wrote' : 'Edited'} ${short}`,
        ...(pathStr ? { detail: pathStr } : {}),
        at,
      },
    }
  }

  if (name === 'read_file') {
    const pathStr = unwrapTranscriptArg(args.Path)
    const short = pathStr ? basename(pathStr) : 'file'
    return {
      step: {
        id,
        kind: 'read',
        label: `Read ${short}`,
        ...(pathStr ? { detail: pathStr } : {}),
        at,
      },
    }
  }

  if (name === 'run_command') {
    const summary = unwrapTranscriptArg(args.toolSummary)
    const cmd = unwrapTranscriptArg(args.CommandLine)
    const label =
      summary ||
      (cmd
        ? `$ ${cmd.slice(0, 72)}${cmd.length > 72 ? '…' : ''}`
        : 'Ran command')
    return {
      step: {
        id,
        kind: 'command',
        label,
        ...(cmd ? { detail: cmd.slice(0, 140) } : {}),
        at,
      },
    }
  }

  if (name === 'invoke_subagent') {
    const role =
      unwrapTranscriptArg(args.Role) ||
      unwrapTranscriptArg(args.TypeName) ||
      'subagent'
    return {
      step: {
        id,
        kind: 'subagent',
        label: `Delegated to ${role}`,
        at,
      },
    }
  }

  if (!name) return { step: null }
  return {
    step: {
      id,
      kind: 'tool',
      label: name.replace(/^mcp_/, '').replace(/_/g, ' '),
      at,
    },
  }
}

function buildWorkHeadline(
  focus: string | undefined,
  steps: readonly WorkStepSummary[],
): string {
  if (focus) return focus
  let edits = 0
  let reads = 0
  let cmds = 0
  let subagents = 0
  for (const s of steps) {
    if (s.kind === 'edit') edits++
    else if (s.kind === 'read') reads++
    else if (s.kind === 'command') cmds++
    else if (s.kind === 'subagent') subagents++
  }
  const parts: string[] = []
  if (edits) parts.push(`edited ${edits} file${edits === 1 ? '' : 's'}`)
  if (cmds) parts.push(`ran ${cmds} command${cmds === 1 ? '' : 's'}`)
  if (reads && parts.length < 2)
    parts.push(`read ${reads} file${reads === 1 ? '' : 's'}`)
  if (subagents && parts.length < 2)
    parts.push(`launched ${subagents} subagent${subagents === 1 ? '' : 's'}`)
  if (parts.length > 0) {
    const joined = parts.join(', ')
    return joined.charAt(0).toUpperCase() + joined.slice(1)
  }
  return steps.at(-1)?.label ?? 'Working'
}

function parseAskQuestionItems(raw: unknown): QuestionPromptItem[] | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    const items: QuestionPromptItem[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const question =
        typeof rec.question === 'string' ? rec.question.trim() : ''
      const options = Array.isArray(rec.options)
        ? rec.options.filter(
            (o): o is string => typeof o === 'string' && o.trim().length > 0,
          )
        : []
      if (question) {
        items.push({
          question,
          options,
          ...(rec.is_multi_select === true ? { multiSelect: true } : {}),
        })
      }
    }
    return items.length > 0 ? items : null
  } catch {
    return null
  }
}

function parseAskQuestionAnswers(content: string): Map<number, string> {
  const map = new Map<number, string>()
  const matches = [...content.matchAll(/^A(\d+):\s*/gm)]
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]!
    const num = Number(m[1])
    const start = m.index! + m[0].length
    const end = i + 1 < matches.length ? matches[i + 1]!.index! : content.length
    const val = content.slice(start, end).trim()
    if (Number.isFinite(num) && val) map.set(num, val)
  }
  return map
}

export function hasPendingAskQuestionInTail(transcriptPath: string): boolean {
  try {
    const st = statSync(transcriptPath)
    if (!st.isFile() || st.size === 0) return false
    const chunkLen = Math.min(st.size, 32_768)
    const buf = Buffer.allocUnsafe(chunkLen)
    const fd = openSync(transcriptPath, 'r')
    try {
      readSync(fd, buf, 0, chunkLen, st.size - chunkLen)
    } finally {
      closeSync(fd)
    }
    const text = buf.toString('utf8')
    const lines = text.split('\n')
    const startIdx = st.size > chunkLen ? 1 : 0
    let pendingAsk = false
    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i]?.trim()
      if (!line || !line.startsWith('{')) continue
      let entry: Record<string, unknown>
      try {
        entry = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      const type = typeof entry.type === 'string' ? entry.type : ''
      const status = typeof entry.status === 'string' ? entry.status : ''
      if (type === 'PLANNER_RESPONSE') {
        const toolCalls = Array.isArray(entry.tool_calls)
          ? entry.tool_calls
          : []
        const hasAsk = toolCalls.some(
          (tc) =>
            tc &&
            typeof tc === 'object' &&
            (tc as Record<string, unknown>).name === 'ask_question',
        )
        pendingAsk = hasAsk
      } else if (type === 'GENERIC') {
        if (pendingAsk && status === 'DONE') {
          pendingAsk = false
        }
      } else if (type === 'USER_INPUT' || type === 'ERROR_MESSAGE') {
        pendingAsk = false
      }
    }
    return pendingAsk
  } catch {
    return false
  }
}

interface PendingAntigravityWork {
  readonly byteOffset: number
  readonly id: string
  readonly startedAt: string
  lastAt: string
  focus?: string
  checklist?: ChecklistStep[]
  readonly steps: WorkStepSummary[]
  hasRunningTool: boolean
}

interface AntigravityParserState {
  readonly turns: IndexedTurn[]
  pending: PendingAntigravityWork | null
  openQuestionIdx: number | null
}

function materializePendingWork(
  pending: PendingAntigravityWork,
  finalStatus: 'running' | 'completed',
  endedAt?: string,
): IndexedTurn {
  const headline =
    pending.focus ??
    pending.checklist?.find((c) => c.status === 'in_progress')?.title ??
    buildWorkHeadline(undefined, pending.steps)
  const stepCount = pending.steps.length
  const end =
    finalStatus === 'running' ? undefined : (endedAt ?? pending.lastAt)
  return {
    byteOffset: pending.byteOffset,
    turn: {
      id: `work-${pending.id}`,
      role: 'work',
      author: 'Antigravity',
      at: pending.startedAt,
      text: headline,
      status: finalStatus,
      work: {
        headline,
        startedAt: pending.startedAt,
        ...(end ? { endedAt: end } : {}),
        stepCount,
        steps: pending.steps.slice(-24),
        ...(pending.checklist ? { checklist: pending.checklist } : {}),
      },
    },
  }
}

function flushAntigravityWork(
  state: AntigravityParserState,
  finalStatus: 'running' | 'completed',
  endedAt?: string,
): void {
  if (!state.pending) return
  state.turns.push(materializePendingWork(state.pending, finalStatus, endedAt))
  state.pending = null
}

function closeOpenQuestionInState(
  state: AntigravityParserState,
  answerText?: string,
): void {
  if (state.openQuestionIdx === null) return
  const prev = state.turns[state.openQuestionIdx]
  if (prev?.turn.role === 'question' && prev.turn.question) {
    const answers = answerText
      ? parseAskQuestionAnswers(answerText)
      : new Map<number, string>()
    const updatedItems = prev.turn.question.items.map((item, idx) => {
      const ans = answers.get(idx + 1)
      return ans ? { ...item, answer: ans } : item
    })
    state.turns[state.openQuestionIdx] = {
      byteOffset: prev.byteOffset,
      turn: {
        ...prev.turn,
        status: 'completed',
        question: {
          pending: false,
          items: updatedItems,
        },
      },
    }
  }
  state.openQuestionIdx = null
}

const antigravityIncrementalParser: IncrementalParser<AntigravityParserState> =
  {
    createState(): AntigravityParserState {
      return { turns: [], pending: null, openQuestionIdx: null }
    },

    feedLine(
      state: AntigravityParserState,
      line: string,
      byteOffset: number,
    ): void {
      if (!line.startsWith('{')) return
      let entry: Record<string, unknown>
      try {
        entry = JSON.parse(line) as Record<string, unknown>
      } catch {
        return
      }

      const type = typeof entry.type === 'string' ? entry.type : ''
      const stepId = `b-${byteOffset}`
      const at =
        typeof entry.created_at === 'string' && entry.created_at.trim()
          ? entry.created_at.trim()
          : new Date(0).toISOString()
      const entryStatus = typeof entry.status === 'string' ? entry.status : ''

      if (type === 'USER_INPUT') {
        closeOpenQuestionInState(state)
        flushAntigravityWork(state, 'completed', at)
        const content = typeof entry.content === 'string' ? entry.content : ''
        const parsedUser = parseAntigravityUserInput(content)
        if (!parsedUser.text) return
        state.turns.push({
          byteOffset,
          turn: {
            id: stepId,
            role: 'user',
            author: 'You',
            at,
            text: parsedUser.text,
            ...(parsedUser.segments ? { segments: parsedUser.segments } : {}),
          },
        })
      } else if (type === 'PLANNER_RESPONSE') {
        closeOpenQuestionInState(state)
        const content =
          typeof entry.content === 'string' ? entry.content.trim() : ''
        const toolCalls = Array.isArray(entry.tool_calls)
          ? entry.tool_calls
          : []

        const askCalls: QuestionPromptItem[] = []
        const otherCalls: Record<string, unknown>[] = []
        for (const tc of toolCalls) {
          if (!tc || typeof tc !== 'object') continue
          const rec = tc as Record<string, unknown>
          if (rec.name === 'ask_question') {
            const args =
              rec.args && typeof rec.args === 'object'
                ? (rec.args as Record<string, unknown>)
                : {}
            const parsedItems = parseAskQuestionItems(args.questions)
            if (parsedItems) askCalls.push(...parsedItems)
          } else {
            otherCalls.push(rec)
          }
        }

        if (otherCalls.length > 0) {
          if (!state.pending) {
            state.pending = {
              byteOffset,
              id: stepId,
              startedAt: at,
              lastAt: at,
              steps: [],
              hasRunningTool: false,
            }
          }
          state.pending.lastAt = at
          for (let j = 0; j < otherCalls.length; j++) {
            const { step, focus, checklist } = summarizeAntigravityToolCall(
              otherCalls[j]!,
              stepId,
              j,
              at,
            )
            if (focus) state.pending.focus = focus
            if (checklist) state.pending.checklist = checklist
            if (step) state.pending.steps.push(step)
          }
        }

        if (content) {
          flushAntigravityWork(state, 'completed', at)
          state.turns.push({
            byteOffset,
            turn: {
              id: stepId,
              role: 'assistant',
              author: 'Antigravity',
              at,
              text: content,
            },
          })
        }

        if (askCalls.length > 0) {
          flushAntigravityWork(state, 'completed', at)
          state.openQuestionIdx = state.turns.length
          state.turns.push({
            byteOffset,
            turn: {
              id: `question-${stepId}`,
              role: 'question',
              author: 'Antigravity',
              at,
              text: askCalls.map((q) => q.question).join('\n\n'),
              status: 'running',
              question: {
                pending: true,
                items: askCalls,
              },
            },
          })
        }
      } else if (type === 'GENERIC') {
        const content = typeof entry.content === 'string' ? entry.content : ''
        if (state.openQuestionIdx !== null) {
          if (entryStatus === 'DONE' || /^A\d+:/m.test(content)) {
            closeOpenQuestionInState(state, content)
          }
        } else if (state.pending) {
          state.pending.lastAt = at
          if (entryStatus && entryStatus !== 'DONE') {
            state.pending.hasRunningTool = true
          }
        }
      } else if (type === 'ERROR_MESSAGE') {
        const err =
          (typeof entry.error === 'string' && entry.error.trim()) ||
          (typeof entry.content === 'string' && entry.content.trim()) ||
          ''
        if (!err) return
        closeOpenQuestionInState(state)
        flushAntigravityWork(state, 'completed', at)
        state.turns.push({
          byteOffset,
          turn: {
            id: stepId,
            role: 'system',
            author: 'Error',
            at,
            text: err,
            status: 'failed',
          },
        })
      }
    },

    snapshot(
      state: AntigravityParserState,
      opts: { isRunning: boolean },
    ): readonly IndexedTurn[] {
      const out = [...state.turns]

      if (state.openQuestionIdx !== null && !opts.isRunning) {
        const prev = out[state.openQuestionIdx]
        if (prev?.turn.role === 'question' && prev.turn.question) {
          out[state.openQuestionIdx] = {
            byteOffset: prev.byteOffset,
            turn: {
              ...prev.turn,
              status: 'completed',
              question: { ...prev.turn.question, pending: false },
            },
          }
        }
      }

      if (state.pending) {
        out.push(
          materializePendingWork(
            state.pending,
            opts.isRunning || state.pending.hasRunningTool
              ? 'running'
              : 'completed',
          ),
        )
      } else if (
        opts.isRunning &&
        state.openQuestionIdx === null &&
        out.at(-1)?.turn.role === 'user'
      ) {
        const lastUser = out.at(-1)!
        out.push({
          byteOffset: lastUser.byteOffset + 1,
          turn: {
            id: `work-thinking-${lastUser.turn.id}`,
            role: 'work',
            author: 'Antigravity',
            at: lastUser.turn.at,
            text: 'Thinking…',
            status: 'running',
            work: {
              headline: 'Thinking…',
              startedAt: lastUser.turn.at,
              stepCount: 0,
              steps: [],
            },
          },
        })
      }

      return out
    },
  }

const antigravityTranscriptStore = new IncrementalJsonlStore(
  antigravityIncrementalParser,
)

export function parseAntigravityTranscriptJsonl(
  text: string,
  options?: { includeActivity?: boolean; isRunning?: boolean },
): TranscriptTurn[] {
  const state = antigravityIncrementalParser.createState()
  let offset = 0
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed) antigravityIncrementalParser.feedLine(state, trimmed, offset)
    offset += Buffer.byteLength(rawLine, 'utf8') + 1
  }
  return antigravityIncrementalParser
    .snapshot(state, { isRunning: Boolean(options?.isRunning) })
    .map((item) => item.turn)
}

export interface AntigravityProviderOptions {
  readonly dbPath?: string | undefined
  readonly brainDir?: string | undefined
  readonly gitRepoResolver?: ((dir: string) => string | undefined) | undefined
}

export function createAntigravityProvider(
  options: AntigravityProviderOptions = {},
): SessionProvider {
  const appDataDir =
    process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() ||
    join(homedir(), '.gemini', 'antigravity')
  const dbPath =
    options.dbPath ??
    process.env.WORKBENCH_ANTIGRAVITY_DB?.trim() ??
    join(appDataDir, 'conversation_summaries.db')
  const brainDir = options.brainDir ?? join(appDataDir, 'brain')
  const gitRepoResolver = options.gitRepoResolver ?? resolveGitRepoSlugFromDir

  const capabilities = {
    transcript: true,
    stream: false,
    reply: false,
    approvals: false,
    archive: false,
  } as const

  function lookupRunningState(nativeId: string): boolean {
    if (!existsSync(dbPath)) return false
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 1000')
      const row = db
        .prepare(
          'SELECT status FROM conversation_summaries WHERE conversation_id = ? LIMIT 1',
        )
        .get(nativeId) as { status?: unknown } | undefined
      return row?.status === 'CASCADE_RUN_STATUS_RUNNING'
    } catch {
      return false
    } finally {
      try {
        db?.close()
      } catch {
        // ignore
      }
    }
  }

  return {
    host: 'antigravity',
    hostLabel: 'Antigravity',
    capabilities,

    async listSessions(
      opts?: ListSessionsOptions,
    ): Promise<readonly LocalSessionSummary[]> {
      if (!existsSync(dbPath)) return []
      const nowMs = opts?.nowMs ?? Date.now()
      const cutoffMs = nowMs - (opts?.maxAgeMs ?? DEFAULT_MAX_AGE_MS)
      const limit = opts?.limit ?? 60

      let db: DatabaseSync | null = null
      try {
        db = new DatabaseSync(dbPath, { readOnly: true })
        db.exec('PRAGMA busy_timeout = 1000')
        const archivedIds = new Set<string>()
        try {
          const archRows = db
            .prepare(
              'SELECT c0 FROM conversations_fts_content WHERE c1 = -1 AND c7 = 1',
            )
            .all() as { c0?: unknown }[]
          for (const r of archRows) {
            if (typeof r.c0 === 'string') archivedIds.add(r.c0)
          }
        } catch {
          // Fallback silently if FTS schema differs
        }

        const stmt = db.prepare(`
          SELECT
            conversation_id,
            title,
            preview,
            status,
            workspace_uris,
            last_modified_time
          FROM conversation_summaries
          WHERE parent_conversation_id = ''
            AND agent_name = ''
            AND nesting_depth = 0
            AND killed = 0
            AND source != 'CORTEX_TRAJECTORY_SOURCE_CLI'
          ORDER BY last_modified_time DESC
          LIMIT ?
        `)

        const rows = stmt.all(limit + archivedIds.size) as {
          conversation_id?: unknown
          title?: unknown
          preview?: unknown
          status?: unknown
          workspace_uris?: unknown
          last_modified_time?: unknown
        }[]

        const out: LocalSessionSummary[] = []
        for (const row of rows) {
          if (out.length >= limit) break
          const nativeId =
            typeof row.conversation_id === 'string'
              ? row.conversation_id.trim()
              : ''
          if (
            !nativeId ||
            !SAFE_ID_RE.test(nativeId) ||
            archivedIds.has(nativeId)
          )
            continue

          const updatedAt = parseSqliteIso(
            typeof row.last_modified_time === 'string'
              ? row.last_modified_time
              : '',
          )
          const isRunning = row.status === 'CASCADE_RUN_STATUS_RUNNING'
          if (!isRunning && Date.parse(updatedAt) < cutoffMs) continue

          const workspacePaths = parseAntigravityWorkspaceUris(
            typeof row.workspace_uris === 'string' ? row.workspace_uris : '',
          )
          const cwd = workspacePaths[0]
          const gitRepo = cwd ? gitRepoResolver(cwd) : undefined
          const project = gitRepo ?? deriveWorkspaceLabel(workspacePaths)

          const rawTitle =
            (typeof row.title === 'string' && row.title.trim()) ||
            (typeof row.preview === 'string' && row.preview.trim()) ||
            nativeId
          const title =
            rawTitle.length > 82
              ? `${rawTitle.slice(0, 81).trimEnd()}…`
              : rawTitle

          const transcriptPath = join(
            brainDir,
            nativeId,
            '.system_generated',
            'logs',
            'transcript.jsonl',
          )
          const awaitingInput =
            isRunning && hasPendingAskQuestionInTail(transcriptPath)

          out.push({
            host: 'antigravity',
            nativeId,
            hostLabel: 'Antigravity',
            title,
            project,
            status: awaitingInput
              ? 'awaiting_input'
              : isRunning
                ? 'running'
                : 'idle',
            ...(awaitingInput
              ? { statusDetail: 'Waiting for your answer' }
              : {}),
            updatedAt,
            capabilities,
            local: {
              ...(cwd ? { cwd } : {}),
              ...(workspacePaths.length > 0 ? { workspacePaths } : {}),
              nativeHref: `conversation://${nativeId}`,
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
      const transcriptPath = join(
        brainDir,
        nativeId,
        '.system_generated',
        'logs',
        'transcript.jsonl',
      )
      const authorized = isInsideRoot(brainDir, transcriptPath)
      if (!authorized || !existsSync(authorized)) return { status: 'not_found' }

      try {
        const isRunning = lookupRunningState(nativeId)
        return antigravityTranscriptStore.readPage(
          authorized,
          'antigravity',
          nativeId,
          isRunning,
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
