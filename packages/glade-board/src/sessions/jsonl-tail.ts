import { closeSync, openSync, readSync, statSync } from 'node:fs'
import type {
  LocalTranscriptPage,
  ReadTranscriptOptions,
  TranscriptResult,
  TranscriptTurn,
} from '@gladeai/glade-board-protocol/sessions'

export interface IndexedTurn {
  readonly byteOffset: number
  readonly turn: TranscriptTurn
}

export interface IncrementalParser<TState> {
  createState(): TState
  /**
   * Feed one complete JSONL line (at `byteOffset` in the file) into `state`.
   * Implementations must only push committed turns via `state` and keep any
   * in-flight tail state (like an open work block) separate from committed turns.
   */
  feedLine(state: TState, line: string, byteOffset: number): void
  /**
   * Return all turns in chronological order, including any in-flight tail state
   * materialized for `isRunning` without mutating `state`.
   */
  snapshot(state: TState, opts: { isRunning: boolean }): readonly IndexedTurn[]
}

interface CacheEntry<TState> {
  readonly ino: number
  readonly windowStartByte: number
  endByte: number
  readonly state: TState
  lastAccessedAt: number
}

const DEFAULT_INITIAL_TAIL_BYTES = 1024 * 1024 // 1 MiB
const FULL_READ_THRESHOLD_BYTES = 1536 * 1024 // <= 1.5 MiB: read from byte 0
const MAX_CACHE_ENTRIES = 24

function readByteRange(path: string, start: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0)
  const buf = Buffer.allocUnsafe(length)
  const fd = openSync(path, 'r')
  try {
    let total = 0
    while (total < length) {
      const n = readSync(fd, buf, total, length - total, start + total)
      if (n <= 0) break
      total += n
    }
    return total === length ? buf : buf.subarray(0, total)
  } finally {
    closeSync(fd)
  }
}

function feedCompleteLines<TState>(
  buf: Buffer,
  baseByteOffset: number,
  parser: IncrementalParser<TState>,
  state: TState,
  skipFirstPartialLine: boolean,
): number {
  let pos = 0
  if (skipFirstPartialLine) {
    const firstNl = buf.indexOf(0x0a)
    if (firstNl === -1) return baseByteOffset
    pos = firstNl + 1
  }

  let consumedUpTo = baseByteOffset + pos
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos)
    if (nl === -1) break
    const line = buf.subarray(pos, nl).toString('utf8').trim()
    if (line) {
      parser.feedLine(state, line, baseByteOffset + pos)
    }
    pos = nl + 1
    consumedUpTo = baseByteOffset + pos
  }
  return consumedUpTo
}

function parseCursor(
  cursor: string,
): { kind: 'byte' | 'idx'; value: number } | null {
  const bm = cursor.match(/^byte:(\d+)$/)
  if (bm) {
    const n = Number(bm[1])
    return Number.isSafeInteger(n) && n >= 0 ? { kind: 'byte', value: n } : null
  }
  const im = cursor.match(/^idx:(\d+)$/)
  if (im) {
    const n = Number(im[1])
    return Number.isSafeInteger(n) && n >= 0 ? { kind: 'idx', value: n } : null
  }
  return null
}

export class IncrementalJsonlStore<TState> {
  private readonly cache = new Map<string, CacheEntry<TState>>()
  private readonly parser: IncrementalParser<TState>
  private readonly initialTailBytes: number

  constructor(
    parser: IncrementalParser<TState>,
    opts?: { initialTailBytes?: number },
  ) {
    this.parser = parser
    this.initialTailBytes = opts?.initialTailBytes ?? DEFAULT_INITIAL_TAIL_BYTES
  }

  private evictIfNeeded(): void {
    if (this.cache.size < MAX_CACHE_ENTRIES) return
    let oldestKey: string | null = null
    let oldestAt = Infinity
    for (const [k, v] of this.cache) {
      if (v.lastAccessedAt < oldestAt) {
        oldestAt = v.lastAccessedAt
        oldestKey = k
      }
    }
    if (oldestKey) this.cache.delete(oldestKey)
  }

  private loadWindow(
    path: string,
    ino: number,
    fileSize: number,
    startByte: number,
  ): CacheEntry<TState> {
    const clampedStart = Math.max(0, startByte)
    const skipFirst = clampedStart > 0
    const buf = readByteRange(path, clampedStart, fileSize - clampedStart)
    const state = this.parser.createState()
    const firstNl = skipFirst ? buf.indexOf(0x0a) : -1
    const windowStartByte = skipFirst
      ? firstNl === -1
        ? fileSize
        : clampedStart + firstNl + 1
      : 0
    const endByte = feedCompleteLines(
      buf,
      clampedStart,
      this.parser,
      state,
      skipFirst,
    )

    this.evictIfNeeded()
    const entry: CacheEntry<TState> = {
      ino,
      windowStartByte,
      endByte,
      state,
      lastAccessedAt: Date.now(),
    }
    this.cache.set(path, entry)
    return entry
  }

  private refreshIncremental(
    entry: CacheEntry<TState>,
    path: string,
    fileSize: number,
  ): void {
    if (fileSize <= entry.endByte) return
    const delta = readByteRange(path, entry.endByte, fileSize - entry.endByte)
    entry.endByte = feedCompleteLines(
      delta,
      entry.endByte,
      this.parser,
      entry.state,
      false,
    )
    entry.lastAccessedAt = Date.now()
  }

  readPage(
    path: string,
    host: string,
    nativeId: string,
    isRunning: boolean,
    options?: ReadTranscriptOptions,
  ): TranscriptResult<LocalTranscriptPage> {
    const limit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 40)))

    const beforeCursor =
      options?.before !== undefined ? parseCursor(options.before) : null
    if (options?.before !== undefined && !beforeCursor) {
      return { status: 'error', reason: 'Invalid "before" cursor.' }
    }
    const afterCursor =
      options?.after !== undefined ? parseCursor(options.after) : null
    if (options?.after !== undefined && !afterCursor) {
      return { status: 'error', reason: 'Invalid "after" cursor.' }
    }

    let st
    try {
      st = statSync(path)
      if (!st.isFile()) return { status: 'not_found' }
    } catch {
      return { status: 'not_found' }
    }

    let entry = this.cache.get(path)
    if (!entry || entry.ino !== st.ino || st.size < entry.endByte) {
      const startByte =
        st.size <= FULL_READ_THRESHOLD_BYTES
          ? 0
          : Math.max(0, st.size - this.initialTailBytes)
      entry = this.loadWindow(path, st.ino, st.size, startByte)
    } else {
      this.refreshIncremental(entry, path, st.size)
    }

    let indexed = this.parser.snapshot(entry.state, { isRunning })

    const needsFullForBefore =
      beforeCursor &&
      entry.windowStartByte > 0 &&
      (beforeCursor.kind === 'idx' ||
        indexed.filter((t) => t.byteOffset < beforeCursor.value).length < limit)

    const needsMoreForInitial =
      !beforeCursor &&
      !afterCursor &&
      entry.windowStartByte > 0 &&
      indexed.length < limit

    if (needsFullForBefore || needsMoreForInitial) {
      const nextStart =
        needsFullForBefore || entry.windowStartByte <= this.initialTailBytes * 4
          ? 0
          : Math.max(0, st.size - this.initialTailBytes * 4)
      entry = this.loadWindow(path, st.ino, st.size, nextStart)
      indexed = this.parser.snapshot(entry.state, { isRunning })

      if (
        !beforeCursor &&
        !afterCursor &&
        entry.windowStartByte > 0 &&
        indexed.length < limit
      ) {
        entry = this.loadWindow(path, st.ino, st.size, 0)
        indexed = this.parser.snapshot(entry.state, { isRunning })
      }
    }

    const updatedAt = indexed.at(-1)?.turn.at ?? st.mtime.toISOString()
    const totalTurns = entry.windowStartByte === 0 ? indexed.length : undefined

    if (afterCursor) {
      let startIdx = 0
      if (afterCursor.kind === 'byte') {
        startIdx = indexed.findIndex((t) => t.byteOffset > afterCursor.value)
        if (startIdx === -1) startIdx = indexed.length
      } else {
        startIdx = Math.min(afterCursor.value, indexed.length)
      }
      const slice = indexed.slice(startIdx, startIdx + limit)
      const lastReturned = slice.at(-1)
      const tailCursor = lastReturned
        ? `byte:${lastReturned.byteOffset}`
        : `byte:${afterCursor.kind === 'byte' ? afterCursor.value : entry.endByte}`
      return {
        status: 'ok',
        page: {
          host,
          nativeId,
          turns: slice.map((s) => s.turn),
          ...(totalTurns !== undefined ? { totalTurns } : {}),
          hasMore: entry.windowStartByte > 0 || startIdx > 0,
          ...(slice[0] && (entry.windowStartByte > 0 || startIdx > 0)
            ? { nextCursor: `byte:${slice[0].byteOffset}` }
            : {}),
          tailCursor,
          updatedAt,
        },
      }
    }

    let endIdx = indexed.length
    if (beforeCursor) {
      if (beforeCursor.kind === 'byte') {
        const firstAtOrAfter = indexed.findIndex(
          (t) => t.byteOffset >= beforeCursor.value,
        )
        endIdx = firstAtOrAfter === -1 ? indexed.length : firstAtOrAfter
      } else {
        endIdx = Math.min(beforeCursor.value, indexed.length)
      }
    }

    const startIdx = Math.max(0, endIdx - limit)
    const slice = indexed.slice(startIdx, endIdx)
    const hasMore = startIdx > 0 || entry.windowStartByte > 0
    const nextCursor = hasMore
      ? slice[0]
        ? `byte:${slice[0].byteOffset}`
        : `byte:${entry.windowStartByte}`
      : undefined
    const tailTurn = slice.at(-1)
    const tailCursor = tailTurn
      ? `byte:${tailTurn.byteOffset}`
      : `byte:${entry.endByte}`

    return {
      status: 'ok',
      page: {
        host,
        nativeId,
        turns: slice.map((s) => s.turn),
        ...(totalTurns !== undefined ? { totalTurns } : {}),
        hasMore,
        ...(nextCursor ? { nextCursor } : {}),
        tailCursor,
        updatedAt,
      },
    }
  }
}
