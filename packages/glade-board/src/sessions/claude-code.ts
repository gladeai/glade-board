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
import type {
  ListSessionsOptions,
  LocalSessionSummary,
  LocalTranscriptPage,
  QuestionPromptItem,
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
const HEAD_WINDOW_BYTES = 131_072
const TAIL_WINDOW_BYTES = 65_536
const RUNNING_FRESHNESS_MS = 5 * 60_000

const COMPACTION_PREFIX =
  'This session is being continued from a previous conversation'

/**
 * Fast line pre-filter so multi-megabyte Claude Code telemetry lines
 * (`api-request-blob`, `attachment`, `file-history-snapshot`, `progress`, etc.)
 * are skipped without invoking `JSON.parse`.
 */
function mightBeRelevantClaudeLine(
  line: string,
  includeLastPrompt: boolean,
): boolean {
  if (!line.startsWith('{')) return false
  // Fast rejection of known large telemetry/blob record types.
  if (
    line.includes('"type":"api-request') ||
    line.includes('"type":"attachment"') ||
    line.includes('"type":"file-history-snapshot"') ||
    line.includes('"type":"progress"') ||
    line.includes('"type":"cost-state"') ||
    line.includes('"type":"tools-used"') ||
    line.includes('"type":"atis-latch"')
  ) {
    return false
  }
  if (
    line.includes('"type":"user"') ||
    line.includes('"type":"assistant"') ||
    line.includes('"type":"system"') ||
    line.includes('"type": "user"') ||
    line.includes('"type": "assistant"') ||
    line.includes('"type": "system"')
  ) {
    return true
  }
  if (
    includeLastPrompt &&
    (line.includes('"type":"last-prompt"') ||
      line.includes('"type": "last-prompt"'))
  ) {
    return true
  }
  return false
}

function cleanClaudeUserText(raw: string): string {
  let text = raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, '')
    .replace(/<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi, '')
    .replace(/<command-name>\s*([^<]+?)\s*<\/command-name>/gi, '$1')
    .replace(/<command-message>[\s\S]*?<\/command-message>/gi, '')
    .replace(/<command-args>\s*([^<]*?)\s*<\/command-args>/gi, ' $1')
    .trim()
  if (text.startsWith(COMPACTION_PREFIX)) return ''
  return text
}

function extractUserTextFromMessage(message: Record<string, unknown>): string {
  const content = message.content
  if (typeof content === 'string') {
    return cleanClaudeUserText(content)
  }
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (rec.type === 'text' && typeof rec.text === 'string') {
      const cleaned = cleanClaudeUserText(rec.text)
      if (cleaned) parts.push(cleaned)
    }
  }
  return parts.join('\n\n').trim()
}

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (
      rec.type === 'text' &&
      typeof rec.text === 'string' &&
      rec.text.trim()
    ) {
      parts.push(rec.text.trim())
    }
  }
  return parts.join('\n').trim()
}

function parseClaudeAskUserQuestionItems(
  input: Record<string, unknown>,
): QuestionPromptItem[] | null {
  const rawQuestions = input.questions
  if (!Array.isArray(rawQuestions)) return null
  const items: QuestionPromptItem[] = []
  for (const q of rawQuestions) {
    if (!q || typeof q !== 'object') continue
    const rec = q as Record<string, unknown>
    const question = typeof rec.question === 'string' ? rec.question.trim() : ''
    if (!question) continue
    const rawOptions = Array.isArray(rec.options) ? rec.options : []
    const options: string[] = []
    for (const opt of rawOptions) {
      if (typeof opt === 'string' && opt.trim()) {
        options.push(opt.trim())
      } else if (opt && typeof opt === 'object') {
        const optRec = opt as Record<string, unknown>
        const label =
          typeof optRec.label === 'string' ? optRec.label.trim() : ''
        if (label) options.push(label)
      }
    }
    items.push({
      question,
      options,
      ...(rec.multiSelect === true ? { multiSelect: true } : {}),
    })
  }
  return items.length > 0 ? items : null
}

function attachClaudeQuestionAnswers(
  items: readonly QuestionPromptItem[],
  answerText: string,
): QuestionPromptItem[] {
  const trimmed = answerText.trim()
  if (!trimmed) return [...items]
  // Claude Code often returns JSON `{ answers: { "<question>": "<answer>" } }`
  // or `"<question>"="<answer>"` pairs or plain text for single questions.
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed && typeof parsed === 'object') {
      const rec = parsed as Record<string, unknown>
      const mapObj =
        rec.answers && typeof rec.answers === 'object'
          ? (rec.answers as Record<string, unknown>)
          : rec
      const mapped = items.map((item) => {
        const ans = mapObj[item.question]
        return typeof ans === 'string' && ans.trim()
          ? { ...item, answer: ans.trim() }
          : item
      })
      if (mapped.some((m) => m.answer)) return mapped
    }
  } catch {
    // Fall through to text parsing
  }

  const pairRe = /"([^"]+)"\s*=\s*"([^"]+)"/g
  const byQuestion = new Map<string, string>()
  let match: RegExpExecArray | null
  while ((match = pairRe.exec(trimmed)) !== null) {
    if (match[1] && match[2]) byQuestion.set(match[1], match[2])
  }
  if (byQuestion.size > 0) {
    return items.map((item) => {
      const ans = byQuestion.get(item.question)
      return ans ? { ...item, answer: ans } : item
    })
  }

  if (items.length === 1) {
    return [{ ...items[0]!, answer: trimmed }]
  }
  return [...items]
}

function summarizeClaudeToolUse(
  block: Record<string, unknown>,
  byteOffset: number,
  idx: number,
  at: string,
): WorkStepSummary {
  const name = typeof block.name === 'string' ? block.name : 'tool'
  const input =
    block.input && typeof block.input === 'object'
      ? (block.input as Record<string, unknown>)
      : {}
  const id =
    typeof block.id === 'string' && block.id
      ? block.id
      : `cc-tool-${byteOffset}-${idx}`

  if (name === 'Bash') {
    const desc =
      typeof input.description === 'string' ? input.description.trim() : ''
    const cmd = typeof input.command === 'string' ? input.command.trim() : ''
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

  if (
    name === 'Edit' ||
    name === 'MultiEdit' ||
    name === 'Write' ||
    name === 'NotebookEdit'
  ) {
    const pathStr =
      typeof input.file_path === 'string'
        ? input.file_path
        : typeof input.notebook_path === 'string'
          ? input.notebook_path
          : ''
    const verb = name === 'Write' ? 'Wrote' : 'Edited'
    return {
      id,
      kind: 'edit',
      label: `${verb} ${pathStr ? basename(pathStr) : 'file'}`,
      ...(pathStr ? { detail: pathStr } : {}),
      at,
    }
  }

  if (name === 'Read') {
    const pathStr = typeof input.file_path === 'string' ? input.file_path : ''
    return {
      id,
      kind: 'read',
      label: `Read ${pathStr ? basename(pathStr) : 'file'}`,
      ...(pathStr ? { detail: pathStr } : {}),
      at,
    }
  }

  if (name === 'Grep' || name === 'Glob') {
    const pattern =
      typeof input.pattern === 'string' ? input.pattern.trim() : ''
    return {
      id,
      kind: 'read',
      label: pattern
        ? `Searched ${pattern.slice(0, 64)}${pattern.length > 64 ? '…' : ''}`
        : `Ran ${name}`,
      ...(pattern ? { detail: pattern.slice(0, 140) } : {}),
      at,
    }
  }

  if (name === 'Agent' || name === 'Task') {
    const desc =
      typeof input.description === 'string'
        ? input.description.trim()
        : typeof input.subagent_type === 'string'
          ? input.subagent_type.trim()
          : 'subagent'
    return {
      id,
      kind: 'subagent',
      label: `Delegated to ${desc}`,
      at,
    }
  }

  const cleanName = name.replace(/^mcp__/, '').replace(/__/g, ': ')
  return {
    id,
    kind: 'tool',
    label: `Called ${cleanName}`,
    at,
  }
}

interface PendingClaudeWork {
  readonly byteOffset: number
  readonly id: string
  readonly startedAt: string
  lastAt: string
  readonly steps: WorkStepSummary[]
  readonly activeToolIds: Set<string>
}

interface ClaudeParserState {
  readonly turns: IndexedTurn[]
  pending: PendingClaudeWork | null
  readonly openQuestions: Map<string, number>
}

function buildClaudeWorkHeadline(steps: readonly WorkStepSummary[]): string {
  let edits = 0
  let cmds = 0
  let reads = 0
  let subagents = 0
  for (const s of steps) {
    if (s.kind === 'edit') edits++
    else if (s.kind === 'command') cmds++
    else if (s.kind === 'read') reads++
    else if (s.kind === 'subagent') subagents++
  }
  const parts: string[] = []
  if (edits) parts.push(`edited ${edits} file${edits === 1 ? '' : 's'}`)
  if (cmds) parts.push(`ran ${cmds} command${cmds === 1 ? '' : 's'}`)
  if (reads && parts.length < 2)
    parts.push(`read ${reads} item${reads === 1 ? '' : 's'}`)
  if (subagents && parts.length < 2)
    parts.push(`launched ${subagents} subagent${subagents === 1 ? '' : 's'}`)
  if (parts.length > 0) {
    const joined = parts.join(', ')
    return joined.charAt(0).toUpperCase() + joined.slice(1)
  }
  const n = steps.length
  return `Ran ${n} tool step${n === 1 ? '' : 's'}`
}

function materializeClaudeWork(
  pending: PendingClaudeWork,
  finalStatus: 'running' | 'completed',
  endedAt?: string,
): IndexedTurn {
  const n = pending.steps.length
  const headline = buildClaudeWorkHeadline(pending.steps)
  const end =
    finalStatus === 'running' ? undefined : (endedAt ?? pending.lastAt)
  return {
    byteOffset: pending.byteOffset,
    turn: {
      id: `work-${pending.id}`,
      role: 'work',
      author: 'Claude Code',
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

function flushClaudeWork(
  state: ClaudeParserState,
  finalStatus: 'running' | 'completed',
  endedAt?: string,
): void {
  if (!state.pending || state.pending.steps.length === 0) {
    state.pending = null
    return
  }
  state.turns.push(materializeClaudeWork(state.pending, finalStatus, endedAt))
  state.pending = null
}

function resolveOpenQuestion(
  state: ClaudeParserState,
  toolUseId: string,
  answerText?: string,
): void {
  const idx = state.openQuestions.get(toolUseId)
  if (idx === undefined) return
  state.openQuestions.delete(toolUseId)
  const prev = state.turns[idx]
  if (!prev?.turn.question) return
  const updatedItems = answerText
    ? attachClaudeQuestionAnswers(prev.turn.question.items, answerText)
    : prev.turn.question.items
  state.turns[idx] = {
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

function closeAllOpenQuestions(state: ClaudeParserState): void {
  for (const id of state.openQuestions.keys()) {
    resolveOpenQuestion(state, id)
  }
}

const claudeCodeIncrementalParser: IncrementalParser<ClaudeParserState> = {
  createState(): ClaudeParserState {
    return { turns: [], pending: null, openQuestions: new Map() }
  },

  feedLine(state: ClaudeParserState, line: string, byteOffset: number): void {
    if (!mightBeRelevantClaudeLine(line, false)) return
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    if (entry.isSidechain === true) return

    const type = typeof entry.type === 'string' ? entry.type : ''
    const at =
      typeof entry.timestamp === 'string' && entry.timestamp.trim()
        ? entry.timestamp.trim()
        : new Date(0).toISOString()
    const entryId =
      typeof entry.uuid === 'string' && entry.uuid
        ? entry.uuid
        : `cc-b-${byteOffset}`

    if (type === 'user') {
      if (entry.isMeta === true) return
      const message =
        entry.message && typeof entry.message === 'object'
          ? (entry.message as Record<string, unknown>)
          : null
      if (!message) return

      if (Array.isArray(message.content)) {
        for (const item of message.content) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Record<string, unknown>
          if (rec.type !== 'tool_result') continue
          const toolUseId =
            typeof rec.tool_use_id === 'string' ? rec.tool_use_id : ''
          if (toolUseId) {
            if (state.openQuestions.has(toolUseId)) {
              resolveOpenQuestion(
                state,
                toolUseId,
                extractToolResultText(rec.content),
              )
            }
            if (state.pending) {
              state.pending.activeToolIds.delete(toolUseId)
              state.pending.lastAt = at
            }
          }
        }
      }

      const text = extractUserTextFromMessage(message)
      if (!text) return
      closeAllOpenQuestions(state)
      flushClaudeWork(state, 'completed', at)
      state.turns.push({
        byteOffset,
        turn: {
          id: entryId,
          role: 'user',
          author: 'You',
          at,
          text,
        },
      })
      return
    }

    if (type === 'assistant') {
      const message =
        entry.message && typeof entry.message === 'object'
          ? (entry.message as Record<string, unknown>)
          : null
      if (!message) return

      const rawContent = message.content
      const textChunks: string[] = []
      const toolBlocks: Record<string, unknown>[] = []
      const askBlocks: { id: string; items: QuestionPromptItem[] }[] = []

      if (typeof rawContent === 'string' && rawContent.trim()) {
        textChunks.push(rawContent.trim())
      } else if (Array.isArray(rawContent)) {
        for (const item of rawContent) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Record<string, unknown>
          if (rec.type === 'text' && typeof rec.text === 'string') {
            const trimmed = rec.text.trim()
            if (trimmed) textChunks.push(trimmed)
          } else if (rec.type === 'tool_use') {
            if (rec.name === 'AskUserQuestion') {
              const input =
                rec.input && typeof rec.input === 'object'
                  ? (rec.input as Record<string, unknown>)
                  : {}
              const items = parseClaudeAskUserQuestionItems(input)
              const toolId =
                typeof rec.id === 'string' && rec.id
                  ? rec.id
                  : `cc-ask-${byteOffset}`
              if (items) askBlocks.push({ id: toolId, items })
            } else {
              toolBlocks.push(rec)
            }
          }
        }
      }

      const body = textChunks.join('\n\n').trim()
      if (entry.isApiErrorMessage === true) {
        flushClaudeWork(state, 'completed', at)
        const errText =
          body ||
          (typeof entry.error === 'string' && entry.error.trim()
            ? entry.error.trim()
            : 'Claude Code API error')
        state.turns.push({
          byteOffset,
          turn: {
            id: `cc-err-${entryId}`,
            role: 'system',
            author: 'Claude Code',
            at,
            text: errText,
            status: 'failed',
          },
        })
        return
      }

      if (body) {
        flushClaudeWork(state, 'completed', at)
        state.turns.push({
          byteOffset,
          turn: {
            id: entryId,
            role: 'assistant',
            author: 'Claude Code',
            at,
            text: body,
          },
        })
      }

      if (toolBlocks.length > 0) {
        if (!state.pending) {
          state.pending = {
            byteOffset,
            id: `cc-work-${byteOffset}`,
            startedAt: at,
            lastAt: at,
            steps: [],
            activeToolIds: new Set(),
          }
        }
        state.pending.lastAt = at
        for (let idx = 0; idx < toolBlocks.length; idx++) {
          const blk = toolBlocks[idx]!
          const step = summarizeClaudeToolUse(blk, byteOffset, idx, at)
          state.pending.steps.push(step)
          if (typeof blk.id === 'string' && blk.id) {
            state.pending.activeToolIds.add(blk.id)
          }
        }
      }

      for (const ask of askBlocks) {
        flushClaudeWork(state, 'completed', at)
        const summaryText = ask.items.map((q) => q.question).join('\n')
        const turnIdx = state.turns.length
        state.turns.push({
          byteOffset,
          turn: {
            id: `cc-q-${ask.id}`,
            role: 'question',
            author: 'Claude Code',
            at,
            text: summaryText,
            status: 'running',
            question: {
              pending: true,
              items: ask.items,
            },
          },
        })
        state.openQuestions.set(ask.id, turnIdx)
      }
      return
    }

    if (type === 'system') {
      const subtype = typeof entry.subtype === 'string' ? entry.subtype : ''
      if (subtype === 'api_error') {
        flushClaudeWork(state, 'completed', at)
        const errMsg =
          typeof entry.error === 'string' && entry.error.trim()
            ? entry.error.trim()
            : 'Claude Code API error'
        state.turns.push({
          byteOffset,
          turn: {
            id: `cc-sys-err-${byteOffset}`,
            role: 'system',
            author: 'Claude Code',
            at,
            text: errMsg,
            status: 'failed',
          },
        })
      } else if (
        subtype === 'stop_hook_summary' ||
        subtype === 'turn_duration'
      ) {
        flushClaudeWork(state, 'completed', at)
      }
    }
  },

  snapshot(
    state: ClaudeParserState,
    opts: { isRunning: boolean },
  ): readonly IndexedTurn[] {
    const out = [...state.turns]
    if (state.pending && state.pending.steps.length > 0) {
      out.push(
        materializeClaudeWork(
          state.pending,
          opts.isRunning || state.pending.activeToolIds.size > 0
            ? 'running'
            : 'completed',
        ),
      )
    }
    return out
  },
}

const claudeCodeTranscriptStore = new IncrementalJsonlStore(
  claudeCodeIncrementalParser,
)

export function parseClaudeCodeJsonl(
  text: string,
  options?: { isRunning?: boolean },
): TranscriptTurn[] {
  const state = claudeCodeIncrementalParser.createState()
  let offset = 0
  for (const rawLine of text.split('\n')) {
    const trimmed = rawLine.trim()
    if (trimmed) claudeCodeIncrementalParser.feedLine(state, trimmed, offset)
    offset += Buffer.byteLength(rawLine, 'utf8') + 1
  }
  return claudeCodeIncrementalParser
    .snapshot(state, { isRunning: Boolean(options?.isRunning) })
    .map((item) => item.turn)
}

interface TailStatusResult {
  readonly status: SessionStatus
  readonly statusDetail?: string
  readonly model?: string
  readonly cwd?: string
  readonly lastPrompt?: string
  readonly hasConversation: boolean
}

function inspectClaudeCodeTailChunk(
  chunkText: string,
  skipFirstLine: boolean,
  mtimeMs: number,
  nowMs: number,
): TailStatusResult {
  const lines = chunkText.split('\n')
  const startIdx = skipFirstLine ? 1 : 0
  const pendingQuestions = new Map<string, string>()
  const openTools = new Set<string>()
  let inTurn = false
  let lastError = false
  let model: string | undefined
  let cwd: string | undefined
  let lastPrompt: string | undefined
  let hasConversation = false

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]?.trim()
    if (!line || !mightBeRelevantClaudeLine(line, true)) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    if (entry.isSidechain === true) continue

    if (typeof entry.cwd === 'string' && entry.cwd.trim()) {
      cwd = entry.cwd.trim()
    }
    const type = typeof entry.type === 'string' ? entry.type : ''

    if (type === 'last-prompt') {
      if (typeof entry.lastPrompt === 'string' && entry.lastPrompt.trim()) {
        lastPrompt = entry.lastPrompt.trim()
      }
      continue
    }

    if (type === 'user') {
      if (entry.isMeta === true) continue
      hasConversation = true
      const message =
        entry.message && typeof entry.message === 'object'
          ? (entry.message as Record<string, unknown>)
          : null
      let hadToolResult = false
      if (message && Array.isArray(message.content)) {
        for (const item of message.content) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Record<string, unknown>
          if (
            rec.type === 'tool_result' &&
            typeof rec.tool_use_id === 'string'
          ) {
            hadToolResult = true
            pendingQuestions.delete(rec.tool_use_id)
            openTools.delete(rec.tool_use_id)
          }
        }
      }
      const humanText = message ? extractUserTextFromMessage(message) : ''
      if (humanText) {
        pendingQuestions.clear()
        openTools.clear()
        inTurn = true
        lastError = false
      } else if (hadToolResult) {
        inTurn = true
        lastError = false
      }
      continue
    }

    if (type === 'assistant') {
      hasConversation = true
      const message =
        entry.message && typeof entry.message === 'object'
          ? (entry.message as Record<string, unknown>)
          : null
      const msgModel =
        message && typeof message.model === 'string' ? message.model.trim() : ''
      if (msgModel && msgModel !== '<synthetic>') {
        model = msgModel
      }
      if (entry.isApiErrorMessage === true) {
        lastError = true
        inTurn = false
        continue
      }
      const content = message?.content
      let hasToolUse = false
      let hasText = false
      if (typeof content === 'string' && content.trim()) {
        hasText = true
      } else if (Array.isArray(content)) {
        for (const item of content) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Record<string, unknown>
          if (
            rec.type === 'text' &&
            typeof rec.text === 'string' &&
            rec.text.trim()
          ) {
            hasText = true
          } else if (rec.type === 'tool_use') {
            hasToolUse = true
            const id = typeof rec.id === 'string' ? rec.id : `anon-${i}`
            if (rec.name === 'AskUserQuestion') {
              const input =
                rec.input && typeof rec.input === 'object'
                  ? (rec.input as Record<string, unknown>)
                  : {}
              const items = parseClaudeAskUserQuestionItems(input)
              pendingQuestions.set(
                id,
                items?.[0]?.question ?? 'Waiting for input',
              )
            } else {
              openTools.add(id)
            }
          }
        }
      }
      if (hasToolUse) {
        inTurn = true
        lastError = false
      } else if (hasText) {
        inTurn = false
        lastError = false
      }
      continue
    }

    if (type === 'system') {
      const subtype = typeof entry.subtype === 'string' ? entry.subtype : ''
      if (subtype === 'stop_hook_summary' || subtype === 'turn_duration') {
        inTurn = false
        openTools.clear()
      } else if (subtype === 'api_error') {
        lastError = true
        inTurn = false
      }
    }
  }

  let status: SessionStatus = 'idle'
  let statusDetail: string | undefined
  if (pendingQuestions.size > 0) {
    status = 'awaiting_input'
    const firstQ = [...pendingQuestions.values()][0]
    statusDetail = firstQ
      ? firstQ.length > 80
        ? `${firstQ.slice(0, 79).trimEnd()}…`
        : firstQ
      : 'Waiting for input'
  } else if (lastError && !inTurn) {
    status = 'failed'
  } else if (
    (inTurn || openTools.size > 0) &&
    nowMs - mtimeMs < RUNNING_FRESHNESS_MS
  ) {
    status = 'running'
  }

  return {
    status,
    ...(statusDetail ? { statusDetail } : {}),
    ...(model ? { model } : {}),
    ...(cwd ? { cwd } : {}),
    ...(lastPrompt ? { lastPrompt } : {}),
    hasConversation,
  }
}

/**
 * Inspect the tail of a Claude Code session JSONL file to determine whether the
 * session is waiting on an `AskUserQuestion` prompt (`awaiting_input`), actively
 * running, failed on a trailing API error, or idle.
 */
export function inspectClaudeCodeTailStatus(
  jsonlPath: string,
  nowMs: number = Date.now(),
): {
  readonly status: SessionStatus
  readonly statusDetail?: string
} {
  try {
    const st = statSync(jsonlPath)
    if (!st.isFile() || st.size === 0) return { status: 'idle' }
    const chunkLen = Math.min(st.size, TAIL_WINDOW_BYTES)
    const buf = Buffer.allocUnsafe(chunkLen)
    const fd = openSync(jsonlPath, 'r')
    try {
      readSync(fd, buf, 0, chunkLen, st.size - chunkLen)
    } finally {
      closeSync(fd)
    }
    const res = inspectClaudeCodeTailChunk(
      buf.toString('utf8'),
      st.size > chunkLen,
      st.mtimeMs,
      nowMs,
    )
    return {
      status: res.status,
      ...(res.statusDetail ? { statusDetail: res.statusDetail } : {}),
    }
  } catch {
    return { status: 'idle' }
  }
}

interface CachedClaudeMeta {
  readonly mtimeMs: number
  readonly size: number
  readonly cwd?: string
  readonly createdAt?: string
  readonly title?: string
  readonly summary?: string
  readonly model?: string
  readonly isSidechainOnly: boolean
  readonly hasConversation: boolean
  readonly tailStatus: SessionStatus
  readonly tailStatusDetail?: string
}

function readClaudeSessionMeta(
  filePath: string,
  st: { mtimeMs: number; size: number },
  nowMs: number,
): CachedClaudeMeta {
  const fd = openSync(filePath, 'r')
  let headText = ''
  let tailText = ''
  let tailSkippedFirst = false
  try {
    const headLen = Math.min(st.size, HEAD_WINDOW_BYTES)
    const headBuf = Buffer.allocUnsafe(headLen)
    const headRead = readSync(fd, headBuf, 0, headLen, 0)
    headText = headBuf.subarray(0, headRead).toString('utf8')

    if (st.size <= HEAD_WINDOW_BYTES) {
      tailText = headText
      tailSkippedFirst = false
    } else {
      const tailLen = Math.min(st.size, TAIL_WINDOW_BYTES)
      const tailBuf = Buffer.allocUnsafe(tailLen)
      const tailRead = readSync(fd, tailBuf, 0, tailLen, st.size - tailLen)
      tailText = tailBuf.subarray(0, tailRead).toString('utf8')
      tailSkippedFirst = true
    }
  } finally {
    closeSync(fd)
  }

  let cwd: string | undefined
  let createdAt: string | undefined
  let title: string | undefined
  let model: string | undefined
  let sawNonSidechain = false
  let sawSidechain = false
  let hasConversation = false

  const headLines = headText.split('\n')
  const headLimit =
    st.size > HEAD_WINDOW_BYTES
      ? Math.max(0, headLines.length - 1)
      : headLines.length
  for (let i = 0; i < headLimit; i++) {
    const line = headLines[i]?.trim()
    if (!line || !mightBeRelevantClaudeLine(line, true)) continue
    let entry: Record<string, unknown>
    try {
      entry = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    if (entry.isSidechain === true) {
      sawSidechain = true
      continue
    }
    sawNonSidechain = true

    if (!cwd && typeof entry.cwd === 'string' && entry.cwd.trim()) {
      cwd = entry.cwd.trim()
    }
    if (
      !createdAt &&
      typeof entry.timestamp === 'string' &&
      entry.timestamp.trim()
    ) {
      createdAt = entry.timestamp.trim()
    }

    const type = typeof entry.type === 'string' ? entry.type : ''
    if (type === 'user' && entry.isMeta !== true) {
      hasConversation = true
      if (!title && entry.message && typeof entry.message === 'object') {
        const text = extractUserTextFromMessage(
          entry.message as Record<string, unknown>,
        )
        if (text) title = text
      }
    } else if (type === 'assistant') {
      hasConversation = true
      const msg =
        entry.message && typeof entry.message === 'object'
          ? (entry.message as Record<string, unknown>)
          : null
      const msgModel =
        msg && typeof msg.model === 'string' ? msg.model.trim() : ''
      if (!model && msgModel && msgModel !== '<synthetic>') {
        model = msgModel
      }
    }
  }

  const tail = inspectClaudeCodeTailChunk(
    tailText,
    tailSkippedFirst,
    st.mtimeMs,
    nowMs,
  )

  const resolvedCwd = cwd ?? tail.cwd
  const resolvedTitle = title ?? tail.lastPrompt
  const resolvedModel = tail.model ?? model
  const resolvedSummary =
    tail.lastPrompt && tail.lastPrompt !== title ? tail.lastPrompt : undefined

  return {
    mtimeMs: st.mtimeMs,
    size: st.size,
    ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(resolvedTitle ? { title: resolvedTitle } : {}),
    ...(resolvedSummary ? { summary: resolvedSummary } : {}),
    ...(resolvedModel ? { model: resolvedModel } : {}),
    isSidechainOnly: sawSidechain && !sawNonSidechain,
    hasConversation: hasConversation || tail.hasConversation,
    tailStatus: tail.status,
    ...(tail.statusDetail ? { tailStatusDetail: tail.statusDetail } : {}),
  }
}

function isNoiseClaudeSession(
  id: string,
  cwd: string | undefined,
  excludeIds: ReadonlySet<string>,
): boolean {
  if (excludeIds.has(id)) return true
  const norm = (cwd ?? '').toLowerCase()
  if (
    norm.includes('/glade-board/runs/') ||
    norm.includes('\\glade-board\\runs\\') ||
    norm.includes('/.local/demo-rehearsal/') ||
    norm.includes('/wb-smoke-repo-') ||
    norm.includes('/var/folders/')
  ) {
    return true
  }
  return false
}

function deriveProjectFallback(cwd: string | undefined): string {
  if (!cwd) return 'Claude Code'
  const parts = cwd.split(/[\\/]/).filter(Boolean)
  const leaf = parts.at(-1) ?? basename(cwd)
  const parent = parts.at(-2)
  if (parent && parent.endsWith('.worktrees')) {
    return parent.slice(0, -'.worktrees'.length)
  }
  return leaf || 'Claude Code'
}

export interface ClaudeCodeProviderOptions {
  /** Override `~/.claude` root (also honors `CLAUDE_CONFIG_DIR`). */
  readonly claudeDir?: string | undefined
  readonly excludeSessionIds?: ReadonlySet<string> | undefined
  readonly gitRepoResolver?: ((dir: string) => string | undefined) | undefined
}

export function createClaudeCodeProvider(
  options: ClaudeCodeProviderOptions = {},
): SessionProvider {
  const claudeDir =
    options.claudeDir ??
    process.env.CLAUDE_CONFIG_DIR?.trim() ??
    join(homedir(), '.claude')
  const projectsDir = join(claudeDir, 'projects')
  const excludeIds = options.excludeSessionIds ?? new Set<string>()
  const gitRepoResolver = options.gitRepoResolver ?? resolveGitRepoSlugFromDir

  const metaCache = new Map<string, CachedClaudeMeta>()
  const sessionPathIndex = new Map<string, string>()

  const capabilities = {
    transcript: true,
    stream: false,
    reply: false,
    approvals: false,
    archive: false,
  } as const

  function locateSessionFile(nativeId: string): string | null {
    const cached = sessionPathIndex.get(nativeId)
    if (cached) {
      const authorized = isInsideRoot(projectsDir, cached)
      if (authorized && existsSync(authorized)) return authorized
      sessionPathIndex.delete(nativeId)
    }
    if (!existsSync(projectsDir)) return null
    try {
      for (const projEntry of readdirSync(projectsDir, {
        withFileTypes: true,
      })) {
        if (!projEntry.isDirectory()) continue
        const candidate = join(projectsDir, projEntry.name, `${nativeId}.jsonl`)
        if (!existsSync(candidate)) continue
        const authorized = isInsideRoot(projectsDir, candidate)
        if (authorized) {
          sessionPathIndex.set(nativeId, authorized)
          return authorized
        }
      }
    } catch {
      return null
    }
    return null
  }

  return {
    host: 'claude-code',
    hostLabel: 'Claude Code',
    capabilities,

    async listSessions(
      opts?: ListSessionsOptions,
    ): Promise<readonly LocalSessionSummary[]> {
      if (!existsSync(projectsDir)) return []
      const nowMs = opts?.nowMs ?? Date.now()
      const cutoffMs = nowMs - (opts?.maxAgeMs ?? DEFAULT_MAX_AGE_MS)
      const limit = opts?.limit ?? 60

      const candidates: {
        readonly nativeId: string
        readonly filePath: string
        readonly mtimeMs: number
        readonly size: number
      }[] = []

      try {
        for (const projEntry of readdirSync(projectsDir, {
          withFileTypes: true,
        })) {
          if (!projEntry.isDirectory()) continue
          const projPath = join(projectsDir, projEntry.name)
          let files: string[]
          try {
            files = readdirSync(projPath)
          } catch {
            continue
          }
          for (const fileName of files) {
            if (!fileName.endsWith('.jsonl')) continue
            const nativeId = fileName.slice(0, -'.jsonl'.length)
            if (!SAFE_ID_RE.test(nativeId)) continue
            const fullPath = join(projPath, fileName)
            let st: ReturnType<typeof statSync>
            try {
              st = statSync(fullPath)
            } catch {
              continue
            }
            if (!st.isFile() || st.size === 0) continue
            if (st.mtimeMs < cutoffMs) continue
            const authorized = isInsideRoot(projectsDir, fullPath)
            if (!authorized) continue
            sessionPathIndex.set(nativeId, authorized)
            candidates.push({
              nativeId,
              filePath: authorized,
              mtimeMs: st.mtimeMs,
              size: st.size,
            })
          }
        }
      } catch {
        return []
      }

      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)

      const out: LocalSessionSummary[] = []
      for (const item of candidates) {
        if (out.length >= limit) break
        let meta = metaCache.get(item.filePath)
        if (!meta || meta.mtimeMs !== item.mtimeMs || meta.size !== item.size) {
          try {
            meta = readClaudeSessionMeta(item.filePath, item, nowMs)
            metaCache.set(item.filePath, meta)
          } catch {
            continue
          }
        }
        if (meta.isSidechainOnly || !meta.hasConversation) continue
        if (isNoiseClaudeSession(item.nativeId, meta.cwd, excludeIds)) continue

        // Re-check staleness of cached 'running' status against current nowMs.
        const status: SessionStatus =
          meta.tailStatus === 'running' &&
          nowMs - item.mtimeMs >= RUNNING_FRESHNESS_MS
            ? 'idle'
            : meta.tailStatus

        const project =
          (meta.cwd ? gitRepoResolver(meta.cwd) : undefined) ??
          deriveProjectFallback(meta.cwd)
        const rawTitle = (meta.title ?? item.nativeId.slice(0, 8))
          .replace(/\s+/g, ' ')
          .trim()
        const title =
          rawTitle.length > 82
            ? `${rawTitle.slice(0, 81).trimEnd()}…`
            : rawTitle

        const cleanSummary = meta.summary
          ? meta.summary.replace(/\s+/g, ' ').trim().slice(0, 160)
          : undefined

        out.push({
          host: 'claude-code',
          nativeId: item.nativeId,
          hostLabel: 'Claude Code',
          title,
          project,
          status,
          ...(meta.tailStatusDetail && status === meta.tailStatus
            ? { statusDetail: meta.tailStatusDetail }
            : {}),
          updatedAt: new Date(item.mtimeMs).toISOString(),
          ...(meta.createdAt ? { createdAt: meta.createdAt } : {}),
          ...(meta.model ? { model: meta.model } : {}),
          ...(cleanSummary ? { summary: cleanSummary } : {}),
          capabilities,
          ...(meta.cwd
            ? { local: { cwd: meta.cwd, workspacePaths: [meta.cwd] } }
            : {}),
        })
      }

      return out
    },

    async readTranscript(
      nativeId: string,
      opts?: ReadTranscriptOptions,
    ): Promise<TranscriptResult<LocalTranscriptPage>> {
      if (!SAFE_ID_RE.test(nativeId)) return { status: 'not_found' }
      const authorized = locateSessionFile(nativeId)
      if (!authorized) return { status: 'not_found' }

      try {
        const tail = inspectClaudeCodeTailStatus(authorized)
        return claudeCodeTranscriptStore.readPage(
          authorized,
          'claude-code',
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
