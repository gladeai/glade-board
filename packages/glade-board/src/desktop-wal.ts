import { chmod, mkdir, open, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Board as VercelBoard } from '@vercel/board'
import type { BoardHandle } from '@gladeai/glade-board-protocol/board'
import {
  DESKTOP_CONTROL_CHANNEL,
  DESKTOP_DECISION_FRESHNESS_MS,
  GLADE_DESKTOP_DECISION_SCHEMA,
  desktopDecisionIdempotencyKey,
  desktopGrantEndIdempotencyKey,
  desktopGrantStartIdempotencyKey,
  formatDesktopDecisionBlock,
  formatDesktopGrantBlock,
  formatDesktopGrantEndBlock,
  gladeDesktopDecisionSchema,
  type GladeDesktopDecisionV1,
  type GladeDesktopGrantEndV1,
  type GladeDesktopGrantV1,
} from '@gladeai/glade-board-protocol/desktop'
import { resolveLocalBoardPaths } from './local.ts'
import { readOwnerChannelRecords } from './records.ts'

export type DesktopWalEntry =
  | {
      readonly kind: 'decision'
      readonly idempotencyKey: string
      readonly brokerNonce: string
      readonly frame: GladeDesktopDecisionV1
      readonly recordedAt: string
    }
  | {
      readonly kind: 'grant_start'
      readonly idempotencyKey: string
      readonly frame: GladeDesktopGrantV1
      readonly recordedAt: string
    }
  | {
      readonly kind: 'grant_end'
      readonly idempotencyKey: string
      readonly frame: GladeDesktopGrantEndV1
      readonly recordedAt: string
    }

interface DesktopWalAckLine {
  readonly kind: 'ack'
  readonly idempotencyKey: string
  readonly messageId: string
  readonly flushedAt: string
}

type DesktopWalLine = DesktopWalEntry | DesktopWalAckLine

export interface DesktopWalFlushResult {
  readonly flushed: number
  readonly remaining: number
  readonly lastError?: string | undefined
}

export interface DesktopWalBoardPoster {
  postControlFrame(input: {
    readonly channel: typeof DESKTOP_CONTROL_CHANNEL
    readonly text: string
    readonly idempotencyKey: string
    readonly noSync: true
  }): Promise<{ readonly id: string }>
}

export function createBoardHandleControlPoster(
  handle: Pick<BoardHandle, 'post'>,
): DesktopWalBoardPoster {
  return {
    async postControlFrame(input) {
      const msg = await handle.post(input.channel, {
        text: input.text,
        idempotencyKey: input.idempotencyKey,
        noSync: input.noSync,
      })
      return { id: msg.id }
    },
  }
}

export function resolveDesktopAuditWalPath(rootDir?: string): string {
  const { rootDir: base } = resolveLocalBoardPaths(rootDir)
  return join(base, 'desktop', 'audit-wal.jsonl')
}

function formatWalEntryText(entry: DesktopWalEntry): string {
  switch (entry.kind) {
    case 'decision':
      return formatDesktopDecisionBlock(entry.frame)
    case 'grant_start':
      return formatDesktopGrantBlock(entry.frame)
    case 'grant_end':
      return formatDesktopGrantEndBlock(entry.frame)
  }
}

/**
 * Mode-0600, fsync-backed local write-ahead audit log and durable Board
 * control-channel outbox for desktop decisions, grant starts, and grant ends.
 *
 * Every decision is fsynced to disk before unfreezing or expanding a grant so
 * that a transient `@vercel/board` post blip never loses an audit record.
 */
export class DesktopAuditWal {
  readonly walPath: string
  private writeChain: Promise<void> = Promise.resolve()

  constructor(walPath: string) {
    this.walPath = walPath
  }

  private async appendLineFsync(line: DesktopWalLine): Promise<void> {
    const serialized = `${JSON.stringify(line)}\n`
    const run = async (): Promise<void> => {
      await mkdir(dirname(this.walPath), { recursive: true, mode: 0o700 })
      const fh = await open(this.walPath, 'a+', 0o600)
      try {
        if (process.platform !== 'win32') {
          await chmod(this.walPath, 0o600).catch(() => {})
        }
        let prefix = ''
        const st = await fh.stat()
        if (st.size > 0) {
          const lastByte = Buffer.alloc(1)
          const { bytesRead } = await fh.read(lastByte, 0, 1, st.size - 1)
          if (bytesRead === 1 && lastByte[0] !== 0x0a) {
            prefix = '\n'
          }
        }
        const payload = Buffer.from(`${prefix}${serialized}`, 'utf8')
        let offset = 0
        while (offset < payload.length) {
          const { bytesWritten } = await fh.write(
            payload,
            offset,
            payload.length - offset,
            null,
          )
          offset += bytesWritten
        }
        await fh.sync()
      } finally {
        await fh.close()
      }
    }
    const next = this.writeChain.then(run, run)
    this.writeChain = next.catch(() => {})
    await next
  }

  async appendDecision(input: {
    readonly brokerNonce: string
    readonly frame: GladeDesktopDecisionV1
    readonly recordedAt?: string | undefined
  }): Promise<Extract<DesktopWalEntry, { readonly kind: 'decision' }>> {
    const entry: Extract<DesktopWalEntry, { readonly kind: 'decision' }> = {
      kind: 'decision',
      idempotencyKey: desktopDecisionIdempotencyKey({
        requestMessageId: input.frame.requestMessageId,
        brokerNonce: input.brokerNonce,
      }),
      brokerNonce: input.brokerNonce,
      frame: input.frame,
      recordedAt: input.recordedAt ?? new Date().toISOString(),
    }
    await this.appendLineFsync(entry)
    return entry
  }

  async appendGrantStart(
    frame: GladeDesktopGrantV1,
    recordedAt?: string,
  ): Promise<Extract<DesktopWalEntry, { readonly kind: 'grant_start' }>> {
    const entry: Extract<DesktopWalEntry, { readonly kind: 'grant_start' }> = {
      kind: 'grant_start',
      idempotencyKey: desktopGrantStartIdempotencyKey(frame.grantId),
      frame,
      recordedAt: recordedAt ?? new Date().toISOString(),
    }
    await this.appendLineFsync(entry)
    return entry
  }

  async appendGrantEnd(
    frame: GladeDesktopGrantEndV1,
    recordedAt?: string,
  ): Promise<Extract<DesktopWalEntry, { readonly kind: 'grant_end' }>> {
    const entry: Extract<DesktopWalEntry, { readonly kind: 'grant_end' }> = {
      kind: 'grant_end',
      idempotencyKey: desktopGrantEndIdempotencyKey(frame.grantId),
      frame,
      recordedAt: recordedAt ?? new Date().toISOString(),
    }
    await this.appendLineFsync(entry)
    return entry
  }

  async markFlushed(idempotencyKey: string, messageId: string): Promise<void> {
    await this.appendLineFsync({
      kind: 'ack',
      idempotencyKey,
      messageId,
      flushedAt: new Date().toISOString(),
    })
  }

  async readAllLines(): Promise<{
    readonly entries: readonly DesktopWalEntry[]
    readonly ackedKeys: ReadonlyMap<string, string>
  }> {
    let raw: string
    try {
      raw = await readFile(this.walPath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { entries: [], ackedKeys: new Map() }
      }
      throw err
    }

    const entries: DesktopWalEntry[] = []
    const seenKeys = new Set<string>()
    const ackedKeys = new Map<string, string>()

    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      let parsed: Partial<DesktopWalLine>
      try {
        parsed = JSON.parse(trimmed) as Partial<DesktopWalLine>
      } catch {
        // Ignore a torn trailing line from a forced crash mid-append.
        continue
      }
      if (
        parsed.kind === 'ack' &&
        typeof parsed.idempotencyKey === 'string' &&
        typeof parsed.messageId === 'string'
      ) {
        ackedKeys.set(parsed.idempotencyKey, parsed.messageId)
        continue
      }
      if (
        (parsed.kind === 'decision' ||
          parsed.kind === 'grant_start' ||
          parsed.kind === 'grant_end') &&
        typeof parsed.idempotencyKey === 'string' &&
        parsed.frame !== undefined
      ) {
        if (!seenKeys.has(parsed.idempotencyKey)) {
          seenKeys.add(parsed.idempotencyKey)
          entries.push(parsed as DesktopWalEntry)
        }
      }
    }

    return { entries, ackedKeys }
  }

  async pendingEntries(): Promise<readonly DesktopWalEntry[]> {
    const { entries, ackedKeys } = await this.readAllLines()
    return entries.filter((entry) => !ackedKeys.has(entry.idempotencyKey))
  }

  async flushEntry(
    poster: DesktopWalBoardPoster,
    entry: DesktopWalEntry,
  ): Promise<string> {
    const res = await poster.postControlFrame({
      channel: DESKTOP_CONTROL_CHANNEL,
      text: formatWalEntryText(entry),
      idempotencyKey: entry.idempotencyKey,
      noSync: true,
    })
    await this.markFlushed(entry.idempotencyKey, res.id)
    return res.id
  }

  async flushPending(
    poster: DesktopWalBoardPoster,
  ): Promise<DesktopWalFlushResult> {
    const pending = await this.pendingEntries()
    let flushed = 0
    for (const entry of pending) {
      try {
        await this.flushEntry(poster, entry)
        flushed += 1
      } catch (err) {
        return {
          flushed,
          remaining: pending.length - flushed,
          lastError: err instanceof Error ? err.message : String(err),
        }
      }
    }
    return { flushed, remaining: 0 }
  }
}

export interface VerifiedDesktopDecisionRecord {
  readonly messageId: string
  readonly serverCreatedAt: string
  readonly data: GladeDesktopDecisionV1
}

/**
 * Read owner-verified `glade-desktop.decision@1` audit records from
 * `desktop/control` using `records.ts` (`requirePerson: true`,
 * `rootOnly: true`, `allowEdited: false`).
 */
export async function readVerifiedDesktopDecisions(
  board: VercelBoard,
  opts: { readonly limit?: number | undefined } = {},
): Promise<readonly VerifiedDesktopDecisionRecord[]> {
  const messages = await readOwnerChannelRecords(
    board,
    DESKTOP_CONTROL_CHANNEL,
    {
      requirePerson: true,
      rootOnly: true,
      allowEdited: false,
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    },
  )

  const out: VerifiedDesktopDecisionRecord[] = []
  for (const msg of messages) {
    if (!msg.createdAt || !Array.isArray(msg.blocks)) continue
    for (const block of msg.blocks) {
      const id =
        typeof block.schema === 'string' && typeof block.version === 'number'
          ? `${block.schema}@${String(block.version)}`
          : ''
      if (id !== GLADE_DESKTOP_DECISION_SCHEMA) continue
      const validated = gladeDesktopDecisionSchema['~standard'].validate(
        block.data,
      )
      if ('then' in validated || validated.issues !== undefined) continue
      out.push({
        messageId: msg.id,
        serverCreatedAt: msg.createdAt,
        data: validated.value,
      })
    }
  }
  return out
}

/**
 * Evaluate decision freshness strictly via server-to-server timestamps
 * (`decision.serverCreatedAt - request.serverCreatedAt`), never trusting
 * client-supplied `decidedAt`.
 */
export function isDesktopDecisionFreshByServerClock(input: {
  readonly requestServerCreatedAt: string
  readonly decisionServerCreatedAt: string
  readonly maxAgeMs?: number | undefined
  readonly maxClockSkewMs?: number | undefined
}): boolean {
  const reqMs = Date.parse(input.requestServerCreatedAt)
  const decMs = Date.parse(input.decisionServerCreatedAt)
  if (!Number.isFinite(reqMs) || !Number.isFinite(decMs)) return false
  const maxAgeMs = input.maxAgeMs ?? DESKTOP_DECISION_FRESHNESS_MS
  const maxSkewMs = input.maxClockSkewMs ?? 5_000
  const delta = decMs - reqMs
  return delta >= -maxSkewMs && delta <= maxAgeMs
}
