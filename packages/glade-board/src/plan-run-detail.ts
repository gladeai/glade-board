import { constants as fsConstants } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import type { PlanInputCoverageSummary } from '@gladeai/glade-board-protocol/plan'
import type {
  PlanRecentRunRecord,
  PlanRecentRunStepRecord,
} from './plan-runner.ts'

export const PLAN_RUN_ID_RE = /^run_[0-9a-f]{16}$/
export const PLAN_RUN_FINAL_MAX_BYTES = 256 * 1024
export const PLAN_RUN_EVENTS_TAIL_BYTES = 128 * 1024
export const PLAN_RUN_ACTIVITY_MAX_ENTRIES = 40
export const PLAN_RUN_ACTIVITY_MAX_TEXT = 1024
export const PLAN_RUN_PRE_STEPS_MAX = 64

const UTC_ISO_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/

export type PlanRunDetailStage =
  | 'starting'
  | 'pre-step'
  | 'agent'
  | 'post-step'
  | 'finished'

export type PlanRunBackend = 'claude' | 'codex' | 'google'

export interface PlanRunDetailActivity {
  readonly kind: 'text' | 'tool' | 'result' | 'error'
  readonly text: string
  readonly at?: string | undefined
}

export interface PlanActiveRunWireSnapshot {
  readonly runId: string
  readonly slug: string
  readonly title: string
  readonly project: string
  readonly triggerKind: 'cron' | 'manual' | 'board'
  readonly interactive: boolean
  readonly startedAt: string
}

export interface PlanTerminalRunWireSnapshot {
  readonly runId: string
  readonly slug: string
  readonly triggerKind: 'cron' | 'manual' | 'board'
  readonly status: PlanRecentRunRecord['status']
  readonly startedAt: string
  readonly finishedAt: string
  readonly durationMs: number
  readonly skippedAgent: boolean
  readonly summary?: string | undefined
  readonly error?: string | undefined
}

export interface PlanRunDetailSnapshot {
  readonly run: PlanActiveRunWireSnapshot | PlanTerminalRunWireSnapshot
  readonly stage: PlanRunDetailStage
  readonly preSteps: readonly PlanRecentRunStepRecord[]
  readonly postSteps?: readonly PlanRecentRunStepRecord[] | undefined
  readonly inputCoverage?: PlanInputCoverageSummary | undefined
  readonly activity: readonly PlanRunDetailActivity[]
  readonly activityTruncated: boolean
  readonly finalText?: string | undefined
  readonly finalTruncated: boolean
  readonly backend?: PlanRunBackend | undefined
  readonly model?: string | undefined
  readonly costUsd?: number | undefined
}

export function isValidPlanRunId(runId: string): boolean {
  return PLAN_RUN_ID_RE.test(runId)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseUtcTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (
    trimmed.length <= 24 &&
    UTC_ISO_RE.test(trimmed) &&
    Number.isFinite(Date.parse(trimmed))
  ) {
    return trimmed
  }
  return undefined
}

function clipUtf16(
  raw: string,
  maxCodeUnits: number,
): { readonly text: string; readonly clipped: boolean } {
  if (raw.length <= maxCodeUnits) {
    return { text: raw, clipped: false }
  }
  let end = maxCodeUnits
  // Avoid splitting a UTF-16 surrogate pair at the clip boundary.
  if (end > 0) {
    const code = raw.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1
    }
  }
  return { text: raw.slice(0, end), clipped: true }
}

/**
 * Slice a UTF-8 buffer to the longest complete UTF-8 byte prefix `<= maxBytes`.
 */
function sliceCompleteUtf8Prefix(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) return buf
  let end = maxBytes
  // Walk back past trailing UTF-8 continuation bytes (10xxxxxx).
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1
  }
  if (end === 0) return buf.subarray(0, 0)
  // Now buf[end] is the lead byte of the character that crossed `maxBytes`
  // (or an ASCII byte starting at `maxBytes`), so `buf.subarray(0, end)` ends
  // cleanly on a UTF-8 code point boundary.
  return buf.subarray(0, end)
}

/**
 * Open a fixed runner artifact under `<rootDir>/runs/<runId>/runner/<fileName>`
 * without traversing symlinks on any directory component or on the file itself.
 * Returns `null` when missing or unsafe (never leaks paths or host errors).
 */
async function openSafeRunnerFile(
  rootDir: string,
  runId: string,
  fileName: 'events.jsonl' | 'final.txt',
): Promise<FileHandle | null> {
  if (!isValidPlanRunId(runId)) return null
  const runsDir = join(rootDir, 'runs')
  const runDir = join(runsDir, runId)
  const runnerDir = join(runDir, 'runner')
  for (const dirPath of [runsDir, runDir, runnerDir]) {
    let st
    try {
      st = await lstat(dirPath)
    } catch {
      return null
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return null
    }
  }
  const filePath = join(runnerDir, fileName)
  const noFollow = fsConstants.O_NOFOLLOW ?? 0
  const flags = fsConstants.O_RDONLY | noFollow
  let fh: FileHandle
  try {
    fh = await open(filePath, flags)
  } catch {
    return null
  }
  try {
    const st = await fh.stat()
    if (!st.isFile()) {
      await fh.close().catch(() => undefined)
      return null
    }
    return fh
  } catch {
    await fh.close().catch(() => undefined)
    return null
  }
}

export async function readBoundedRunnerFinalText(
  rootDir: string,
  runId: string,
): Promise<{
  readonly finalText?: string | undefined
  readonly finalTruncated: boolean
}> {
  const fh = await openSafeRunnerFile(rootDir, runId, 'final.txt')
  if (!fh) return { finalTruncated: false }
  try {
    const buf = Buffer.allocUnsafe(PLAN_RUN_FINAL_MAX_BYTES + 1)
    let total = 0
    while (total < buf.length) {
      const { bytesRead } = await fh.read(buf, total, buf.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    if (total === 0) {
      return { finalText: '', finalTruncated: false }
    }
    const truncated = total > PLAN_RUN_FINAL_MAX_BYTES
    const slice = truncated
      ? sliceCompleteUtf8Prefix(
          buf.subarray(0, total),
          PLAN_RUN_FINAL_MAX_BYTES,
        )
      : buf.subarray(0, total)
    const decoded = slice.toString('utf8')
    return { finalText: decoded, finalTruncated: truncated }
  } catch {
    return { finalTruncated: false }
  } finally {
    await fh.close().catch(() => undefined)
  }
}

const GOOGLE_TOOL_LABELS: Readonly<Record<string, string>> = {
  run_command: 'Command',
  command_status: 'Command status',
  read_file: 'Read',
  view_file: 'Read',
  view_file_outline: 'Read outline',
  view_code_item: 'Read symbol',
  write_to_file: 'Write',
  replace_file_content: 'Edit',
  multi_replace_file_content: 'Edit',
  grep_search: 'Search',
  find_by_name: 'Find files',
  list_dir: 'List directory',
  mcp_tool: 'MCP tool',
  browser_subagent: 'Browser',
}

function normalizeGoogleStepLabel(stepType: string): string | null {
  const cleaned = stepType
    .trim()
    .toLowerCase()
    .replace(/^cortex_step_type_/, '')
  if (!cleaned || cleaned === 'user_input' || cleaned === 'planner_response') {
    return null
  }
  if (Object.hasOwn(GOOGLE_TOOL_LABELS, cleaned)) {
    return GOOGLE_TOOL_LABELS[cleaned]!
  }
  if (/^[a-z0-9_]{1,48}$/.test(cleaned)) {
    return cleaned.replaceAll('_', ' ')
  }
  return null
}

function normalizeEventRecord(
  ev: Record<string, unknown>,
  backendHint?: PlanRunBackend | undefined,
): readonly PlanRunDetailActivity[] {
  const at =
    parseUtcTimestamp(ev.timestamp) ??
    parseUtcTimestamp(ev.at) ??
    parseUtcTimestamp(ev.created_at)

  // 1. Google / Antigravity (`event` envelope)
  if (
    typeof ev.event === 'string' &&
    (backendHint === undefined || backendHint === 'google')
  ) {
    if (ev.event === 'step_update' && isRecord(ev.step_update)) {
      const su = ev.step_update
      const stepType = typeof su.step_type === 'string' ? su.step_type : ''
      const state = typeof su.state === 'string' ? su.state.toUpperCase() : ''
      const toolInfo = isRecord(su.tool_info) ? su.tool_info : null
      const hasToolError =
        toolInfo !== null &&
        toolInfo.error !== undefined &&
        toolInfo.error !== null &&
        toolInfo.error !== ''
      if (stepType.toLowerCase().includes('user_input')) return []
      const label = normalizeGoogleStepLabel(stepType)
      if (
        hasToolError ||
        state === 'FAILED' ||
        state === 'ERROR' ||
        state === 'CANCELED' ||
        state === 'CANCELLED'
      ) {
        return [
          {
            kind: 'error',
            text: label ? `${label} step error` : 'Step error',
            ...(at ? { at } : {}),
          },
        ]
      }
      if (label && (state === 'ACTIVE' || state === 'DONE' || state === '')) {
        return [{ kind: 'tool', text: label, ...(at ? { at } : {}) }]
      }
      return []
    }
    if (ev.event === 'result' && isRecord(ev.result)) {
      const status =
        typeof ev.result.status === 'string'
          ? ev.result.status.toUpperCase()
          : ''
      return status === 'SUCCESS'
        ? [
            {
              kind: 'result',
              text: 'Agent turn completed',
              ...(at ? { at } : {}),
            },
          ]
        : [{ kind: 'error', text: 'Agent turn failed', ...(at ? { at } : {}) }]
    }
    return []
  }

  const evType = typeof ev.type === 'string' ? ev.type : ''
  if (!evType) return []

  // 2. Claude (`claude.rs` stream-json)
  if (backendHint === undefined || backendHint === 'claude') {
    if (evType === 'assistant' && isRecord(ev.message)) {
      const content = Array.isArray(ev.message.content)
        ? ev.message.content
        : []
      const out: PlanRunDetailActivity[] = []
      for (const block of content) {
        if (!isRecord(block)) continue
        if (block.type === 'text' && typeof block.text === 'string') {
          const trimmed = block.text.trim()
          if (trimmed) {
            out.push({ kind: 'text', text: trimmed, ...(at ? { at } : {}) })
          }
        } else if (
          block.type === 'tool_use' &&
          typeof block.name === 'string'
        ) {
          const name = block.name.trim()
          if (name) {
            out.push({ kind: 'tool', text: name, ...(at ? { at } : {}) })
          }
        }
      }
      return out
    }
    if (evType === 'result') {
      const ok = ev.subtype === 'success' && ev.is_error === false
      return ok
        ? [
            {
              kind: 'result',
              text: 'Agent turn completed',
              ...(at ? { at } : {}),
            },
          ]
        : [{ kind: 'error', text: 'Agent turn failed', ...(at ? { at } : {}) }]
    }
  }

  // 3. Codex (`codex.rs` JSONL)
  if (backendHint === undefined || backendHint === 'codex') {
    if (
      (evType === 'item.started' || evType === 'item.completed') &&
      isRecord(ev.item)
    ) {
      const item = ev.item
      const itemType = typeof item.type === 'string' ? item.type : ''
      const itemStatus =
        typeof item.status === 'string' ? item.status.toLowerCase() : ''
      const failed =
        evType === 'item.completed' &&
        (itemStatus === 'failed' || itemStatus === 'declined')

      if (
        itemType === 'agent_message' &&
        evType === 'item.completed' &&
        typeof item.text === 'string'
      ) {
        const trimmed = item.text.trim()
        return trimmed
          ? [{ kind: 'text', text: trimmed, ...(at ? { at } : {}) }]
          : []
      }
      if (itemType === 'command_execution') {
        return [
          {
            kind: failed ? 'error' : 'tool',
            text: failed ? 'Command failed' : 'Command',
            ...(at ? { at } : {}),
          },
        ]
      }
      if (itemType === 'mcp_tool_call') {
        const toolName =
          typeof item.tool === 'string' && item.tool.trim()
            ? item.tool.trim()
            : typeof item.name === 'string' && item.name.trim()
              ? item.name.trim()
              : 'MCP tool'
        return [
          {
            kind: failed ? 'error' : 'tool',
            text: failed ? `${toolName} failed` : toolName,
            ...(at ? { at } : {}),
          },
        ]
      }
      return []
    }
    if (evType === 'turn.completed') {
      return [
        { kind: 'result', text: 'Agent turn completed', ...(at ? { at } : {}) },
      ]
    }
    if (evType === 'turn.failed' || evType === 'error') {
      return [
        { kind: 'error', text: 'Agent turn failed', ...(at ? { at } : {}) },
      ]
    }
  }

  return []
}

export function normalizeRunnerEventsTail(
  rawText: string,
  options: {
    readonly droppedLeadingBytes: boolean
    readonly precedingByteWasNewline: boolean
    readonly finished: boolean
    readonly backend?: PlanRunBackend | undefined
    readonly omitFinalText?: string | undefined
    readonly omitFinalTextTruncated?: boolean | undefined
  },
): {
  readonly activity: readonly PlanRunDetailActivity[]
  readonly activityTruncated: boolean
} {
  let truncated = options.droppedLeadingBytes
  const endsWithNewline = rawText.endsWith('\n')
  const lines = rawText.split(/\r?\n/)

  // Drop the first line if the byte window started mid-record.
  if (options.droppedLeadingBytes && !options.precedingByteWasNewline) {
    lines.shift()
    truncated = true
  }

  // While active, ignore an unterminated trailing line; once finished, allow it.
  if (!endsWithNewline) {
    if (!options.finished) {
      lines.pop()
    }
  } else {
    // Trailing empty element after final '\n'
    lines.pop()
  }

  const rawEntries: PlanRunDetailActivity[] = []
  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!isRecord(parsed)) continue
    for (const entry of normalizeEventRecord(parsed, options.backend)) {
      if (entry.text.trim()) {
        rawEntries.push(entry)
      }
    }
  }

  // When a finished run already exposes its full report in finalText, do not
  // duplicate that exact final assistant message inside the activity timeline
  // (where clipping to 1024 chars would dump raw truncated Markdown above the report).
  const trimmedFinal = options.finished
    ? options.omitFinalText?.trim()
    : undefined
  if (trimmedFinal) {
    for (let i = rawEntries.length - 1; i >= 0; i--) {
      const candidate = rawEntries[i]!
      if (candidate.kind === 'result') continue
      if (candidate.kind === 'text') {
        const candidateText = candidate.text.trim()
        const matches = options.omitFinalTextTruncated
          ? candidateText.startsWith(trimmedFinal)
          : candidateText === trimmedFinal
        if (matches) {
          rawEntries.splice(i, 1)
        }
      }
      break
    }
  }

  const normalized: PlanRunDetailActivity[] = []
  for (const entry of rawEntries) {
    const clipped = clipUtf16(entry.text, PLAN_RUN_ACTIVITY_MAX_TEXT)
    if (clipped.clipped) truncated = true
    const text = clipped.text.trim()
    if (!text) continue
    const next: PlanRunDetailActivity = {
      kind: entry.kind,
      text,
      ...(entry.at ? { at: entry.at } : {}),
    }
    // Collapse consecutive identical tool/error updates (especially Google step_update polls).
    const prev = normalized.at(-1)
    if (
      prev &&
      prev.kind === next.kind &&
      prev.text === next.text &&
      (next.kind === 'tool' || next.kind === 'error')
    ) {
      continue
    }
    normalized.push(next)
  }

  if (normalized.length > PLAN_RUN_ACTIVITY_MAX_ENTRIES) {
    truncated = true
    return {
      activity: normalized.slice(-PLAN_RUN_ACTIVITY_MAX_ENTRIES),
      activityTruncated: truncated,
    }
  }

  return { activity: normalized, activityTruncated: truncated }
}

export async function readBoundedRunnerActivity(
  rootDir: string,
  runId: string,
  options: {
    readonly finished: boolean
    readonly backend?: PlanRunBackend | undefined
    readonly omitFinalText?: string | undefined
    readonly omitFinalTextTruncated?: boolean | undefined
  },
): Promise<{
  readonly activity: readonly PlanRunDetailActivity[]
  readonly activityTruncated: boolean
}> {
  const fh = await openSafeRunnerFile(rootDir, runId, 'events.jsonl')
  if (!fh) return { activity: [], activityTruncated: false }
  try {
    const st = await fh.stat()
    if (st.size === 0) {
      return { activity: [], activityTruncated: false }
    }
    const droppedLeadingBytes = st.size > PLAN_RUN_EVENTS_TAIL_BYTES
    const startOffset = droppedLeadingBytes
      ? st.size - PLAN_RUN_EVENTS_TAIL_BYTES - 1
      : 0
    const bytesToRead = st.size - startOffset
    const buf = Buffer.allocUnsafe(bytesToRead)
    let total = 0
    while (total < bytesToRead) {
      const { bytesRead } = await fh.read(
        buf,
        total,
        bytesToRead - total,
        startOffset + total,
      )
      if (bytesRead === 0) break
      total += bytesRead
    }
    if (total === 0) {
      return { activity: [], activityTruncated: false }
    }
    let precedingByteWasNewline = true
    let tailBuf = buf.subarray(0, total)
    if (droppedLeadingBytes) {
      precedingByteWasNewline = tailBuf[0] === 0x0a
      tailBuf = tailBuf.subarray(1)
    }
    const rawText = tailBuf.toString('utf8')
    return normalizeRunnerEventsTail(rawText, {
      droppedLeadingBytes,
      precedingByteWasNewline,
      finished: options.finished,
      backend: options.backend,
      omitFinalText: options.omitFinalText,
      omitFinalTextTruncated: options.omitFinalTextTruncated,
    })
  } catch {
    return { activity: [], activityTruncated: false }
  } finally {
    await fh.close().catch(() => undefined)
  }
}

export function sanitizePreStepsForWire(
  steps: readonly PlanRecentRunStepRecord[],
): readonly PlanRecentRunStepRecord[] {
  return steps.slice(0, PLAN_RUN_PRE_STEPS_MAX).map((step) => ({
    stepId: clipUtf16(step.stepId.trim() || 'step', 128).text,
    exitCode: Number.isFinite(step.exitCode) ? Math.trunc(step.exitCode) : 1,
    durationMs:
      Number.isFinite(step.durationMs) && step.durationMs >= 0
        ? Math.round(step.durationMs)
        : 0,
    ...(step.skippedAgent !== undefined
      ? { skippedAgent: Boolean(step.skippedAgent) }
      : {}),
    summary: clipUtf16(step.summary ?? '', 512).text,
  }))
}

export function sanitizeTerminalRunForWire(
  record: PlanRecentRunRecord,
): PlanTerminalRunWireSnapshot {
  const summary =
    record.summary !== undefined
      ? clipUtf16(record.summary, 2048).text
      : undefined
  const error =
    record.error !== undefined ? clipUtf16(record.error, 1024).text : undefined
  return {
    runId: record.runId,
    slug: record.slug,
    triggerKind: record.triggerKind,
    status: record.status,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
    durationMs: Math.max(0, Math.round(record.durationMs)),
    skippedAgent: record.skippedAgent,
    ...(summary !== undefined ? { summary } : {}),
    ...(error !== undefined ? { error } : {}),
  }
}
