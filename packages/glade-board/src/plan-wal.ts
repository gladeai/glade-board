import { chmod, mkdir, open, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Board as VercelBoard } from '@vercel/board'
import type { BoardHandle } from '@gladeai/glade-board-protocol/board'
import {
  AUTOMATIONS_REGISTRY_CHANNEL,
  GLADE_PLAN_DECISION_SCHEMA,
  PLANS_CONTROL_CHANNEL,
  formatPlanDecisionBlock,
  formatPlanExecutionBlock,
  formatPlanTemplateBlock,
  gladePlanDecisionSchema,
  planDecisionIdempotencyKey,
  planExecutionIdempotencyKey,
  planTemplateIdempotencyKey,
  type GladePlanDecisionV1,
  type GladePlanExecutionV1,
  type GladePlanTemplateV1,
} from '@gladeai/glade-board-protocol/plan'
import { resolveLocalBoardPaths } from './local.ts'
import { readOwnerChannelRecords } from './records.ts'

export type PlanWalEntry =
  | {
      readonly kind: 'decision'
      readonly walKey: string
      readonly channel: typeof PLANS_CONTROL_CHANNEL
      readonly idempotencyKey: string
      readonly brokerNonce: string
      readonly frame: GladePlanDecisionV1
      readonly recordedAt: string
    }
  | {
      readonly kind: 'template'
      readonly walKey: string
      readonly channel: typeof AUTOMATIONS_REGISTRY_CHANNEL
      readonly idempotencyKey: string
      readonly frame: GladePlanTemplateV1
      readonly recordedAt: string
    }
  | {
      readonly kind: 'execution'
      readonly walKey: string
      readonly channel?: string | undefined
      readonly threadId?: string | undefined
      readonly idempotencyKey: string
      readonly frame: GladePlanExecutionV1
      readonly recordedAt: string
    }

interface PlanWalAckLine {
  readonly kind: 'ack'
  readonly walKey: string
  readonly idempotencyKey: string
  readonly messageId: string
  readonly flushedAt: string
}

type PlanWalLine = PlanWalEntry | PlanWalAckLine

export interface PlanWalFlushResult {
  readonly flushed: number
  readonly remaining: number
  readonly lastError?: string | undefined
}

export interface PlanWalBoardPoster {
  postPlanFrame(input: {
    readonly channel: string
    readonly text: string
    readonly idempotencyKey: string
    readonly noSync: true
  }): Promise<{ readonly id: string }>
  replyPlanFrame?(input: {
    readonly threadId: string
    readonly text: string
    readonly idempotencyKey: string
    readonly noSync: true
  }): Promise<{ readonly id: string }>
}

export function createBoardHandlePlanPoster(
  handle: Pick<BoardHandle, 'post' | 'reply'>,
): PlanWalBoardPoster {
  return {
    async postPlanFrame(input) {
      const msg = await handle.post(input.channel, {
        text: input.text,
        idempotencyKey: input.idempotencyKey,
        noSync: input.noSync,
      })
      return { id: msg.id }
    },
    async replyPlanFrame(input) {
      const msg = await handle.reply(input.threadId, {
        text: input.text,
        idempotencyKey: input.idempotencyKey,
        noSync: input.noSync,
      })
      return { id: msg.id }
    },
  }
}

export function createVercelBoardPlanPoster(
  board: Pick<VercelBoard, 'post' | 'reply'>,
): PlanWalBoardPoster {
  return {
    async postPlanFrame(input) {
      const msg = await board.post(input.channel, {
        text: input.text,
        id: input.idempotencyKey,
        noSync: input.noSync,
      })
      return { id: msg.id }
    },
    async replyPlanFrame(input) {
      const msg = await board.reply(input.threadId, {
        text: input.text,
        id: input.idempotencyKey,
        noSync: input.noSync,
      })
      return { id: msg.id }
    },
  }
}

export function resolvePlanAuditWalPath(rootDir?: string): string {
  const { rootDir: base } = resolveLocalBoardPaths(rootDir)
  return join(base, 'plans', 'audit-wal.jsonl')
}

function formatPlanWalEntryText(entry: PlanWalEntry): string {
  switch (entry.kind) {
    case 'decision':
      return formatPlanDecisionBlock(entry.frame)
    case 'template':
      return formatPlanTemplateBlock(entry.frame)
    case 'execution':
      return formatPlanExecutionBlock(entry.frame)
  }
}

/**
 * Mode-0600, fsync-backed local write-ahead audit log and durable Board
 * outbox for RFC 0011 Plan decisions (`plans/control`), template transitions
 * (`automations/registry`), and proposal executions (`automations/<slug>` +
 * delegation threads).
 *
 * Every decision is fsynced to disk before mutating `plan-approvals.json` or
 * starting proposal preflight/execution so transient `@vercel/board` outages
 * never lose audit records or block offline local operation.
 */
export class PlanAuditWal {
  readonly walPath: string
  private writeChain: Promise<void> = Promise.resolve()

  constructor(walPath: string) {
    this.walPath = walPath
  }

  private async appendLineFsync(line: PlanWalLine): Promise<void> {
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
    readonly frame: GladePlanDecisionV1
    readonly recordedAt?: string | undefined
  }): Promise<Extract<PlanWalEntry, { readonly kind: 'decision' }>> {
    const idempotencyKey = planDecisionIdempotencyKey({
      targetId: input.frame.targetId,
      brokerNonce: input.brokerNonce,
    })
    const entry: Extract<PlanWalEntry, { readonly kind: 'decision' }> = {
      kind: 'decision',
      walKey: `${PLANS_CONTROL_CHANNEL}:${idempotencyKey}`,
      channel: PLANS_CONTROL_CHANNEL,
      idempotencyKey,
      brokerNonce: input.brokerNonce,
      frame: input.frame,
      recordedAt: input.recordedAt ?? new Date().toISOString(),
    }
    await this.appendLineFsync(entry)
    return entry
  }

  async appendTemplate(
    frame: GladePlanTemplateV1,
    recordedAt?: string,
  ): Promise<Extract<PlanWalEntry, { readonly kind: 'template' }>> {
    const idempotencyKey = planTemplateIdempotencyKey({
      machineId: frame.machineId,
      slug: frame.slug,
      definitionDigest: frame.definitionDigest,
      state: frame.state,
      stateSeq: frame.stateSeq,
    })
    const entry: Extract<PlanWalEntry, { readonly kind: 'template' }> = {
      kind: 'template',
      walKey: `${AUTOMATIONS_REGISTRY_CHANNEL}:${idempotencyKey}`,
      channel: AUTOMATIONS_REGISTRY_CHANNEL,
      idempotencyKey,
      frame,
      recordedAt: recordedAt ?? new Date().toISOString(),
    }
    await this.appendLineFsync(entry)
    return entry
  }

  async appendExecution(
    input: (
      | { readonly channel: string; readonly threadId?: undefined }
      | { readonly threadId: string; readonly channel?: undefined }
    ) & {
      readonly frame: GladePlanExecutionV1
      readonly idempotencySuffix?: string | undefined
      readonly recordedAt?: string | undefined
    },
  ): Promise<Extract<PlanWalEntry, { readonly kind: 'execution' }>> {
    const baseKey = planExecutionIdempotencyKey({
      proposalId: input.frame.proposalId,
      phase: input.frame.phase,
    })
    const idempotencyKey = input.idempotencySuffix
      ? `${baseKey}:${input.idempotencySuffix}`
      : baseKey
    const targetKey = input.threadId
      ? `thread:${input.threadId}`
      : `channel:${input.channel}`
    const entry: Extract<PlanWalEntry, { readonly kind: 'execution' }> = {
      kind: 'execution',
      walKey: `${targetKey}:${idempotencyKey}`,
      ...(input.channel !== undefined ? { channel: input.channel } : {}),
      ...(input.threadId !== undefined ? { threadId: input.threadId } : {}),
      idempotencyKey,
      frame: input.frame,
      recordedAt: input.recordedAt ?? new Date().toISOString(),
    }
    await this.appendLineFsync(entry)
    return entry
  }

  async markFlushed(
    walKey: string,
    idempotencyKey: string,
    messageId: string,
  ): Promise<void> {
    await this.appendLineFsync({
      kind: 'ack',
      walKey,
      idempotencyKey,
      messageId,
      flushedAt: new Date().toISOString(),
    })
  }

  async readAllLines(): Promise<{
    readonly entries: readonly PlanWalEntry[]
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

    const entries: PlanWalEntry[] = []
    const seenKeys = new Set<string>()
    const ackedKeys = new Map<string, string>()

    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      let parsed: Partial<PlanWalLine>
      try {
        parsed = JSON.parse(trimmed) as Partial<PlanWalLine>
      } catch {
        // Ignore a torn trailing line from a forced crash mid-append.
        continue
      }
      if (
        parsed.kind === 'ack' &&
        typeof parsed.walKey === 'string' &&
        typeof parsed.messageId === 'string'
      ) {
        ackedKeys.set(parsed.walKey, parsed.messageId)
        continue
      }
      if (
        (parsed.kind === 'decision' ||
          parsed.kind === 'template' ||
          parsed.kind === 'execution') &&
        typeof parsed.walKey === 'string' &&
        (typeof parsed.channel === 'string' ||
          (parsed.kind === 'execution' &&
            typeof parsed.threadId === 'string')) &&
        typeof parsed.idempotencyKey === 'string' &&
        parsed.frame !== undefined
      ) {
        if (!seenKeys.has(parsed.walKey)) {
          seenKeys.add(parsed.walKey)
          entries.push(parsed as PlanWalEntry)
        }
      }
    }

    return { entries, ackedKeys }
  }

  async pendingEntries(): Promise<readonly PlanWalEntry[]> {
    const { entries, ackedKeys } = await this.readAllLines()
    return entries.filter((entry) => !ackedKeys.has(entry.walKey))
  }

  async flushEntry(
    poster: PlanWalBoardPoster,
    entry: PlanWalEntry,
  ): Promise<string> {
    if (entry.kind === 'execution' && entry.threadId !== undefined) {
      if (!poster.replyPlanFrame) {
        throw new Error(
          'PlanWalBoardPoster does not support replyPlanFrame for thread execution entries.',
        )
      }
      const res = await poster.replyPlanFrame({
        threadId: entry.threadId,
        text: formatPlanWalEntryText(entry),
        idempotencyKey: entry.idempotencyKey,
        noSync: true,
      })
      await this.markFlushed(entry.walKey, entry.idempotencyKey, res.id)
      return res.id
    }
    const channel = entry.channel
    if (!channel) {
      throw new Error(`WAL entry "${entry.walKey}" is missing target channel.`)
    }
    const res = await poster.postPlanFrame({
      channel,
      text: formatPlanWalEntryText(entry),
      idempotencyKey: entry.idempotencyKey,
      noSync: true,
    })
    await this.markFlushed(entry.walKey, entry.idempotencyKey, res.id)
    return res.id
  }

  async flushPending(poster: PlanWalBoardPoster): Promise<PlanWalFlushResult> {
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

export interface VerifiedPlanDecisionRecord {
  readonly messageId: string
  readonly serverCreatedAt: string
  readonly data: GladePlanDecisionV1
}

/**
 * Read owner-verified `glade-plan.decision@1` audit records from
 * `plans/control` using `records.ts` (`requirePerson: true`,
 * `rootOnly: true`, `allowEdited: false`).
 */
export async function readVerifiedPlanDecisions(
  board: VercelBoard,
  opts: { readonly limit?: number | undefined } = {},
): Promise<readonly VerifiedPlanDecisionRecord[]> {
  const messages = await readOwnerChannelRecords(board, PLANS_CONTROL_CHANNEL, {
    requirePerson: true,
    rootOnly: true,
    allowEdited: false,
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
  })

  const out: VerifiedPlanDecisionRecord[] = []
  for (const msg of messages) {
    if (!msg.createdAt || !Array.isArray(msg.blocks)) continue
    for (const block of msg.blocks) {
      const id =
        typeof block.schema === 'string' && typeof block.version === 'number'
          ? `${block.schema}@${String(block.version)}`
          : ''
      if (id !== GLADE_PLAN_DECISION_SCHEMA) continue
      const validated = gladePlanDecisionSchema['~standard'].validate(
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
