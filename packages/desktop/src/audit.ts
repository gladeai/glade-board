import { createHash } from 'node:crypto'
import {
  canonicalizeJsonJcs,
  extractCanonicalOriginFromUrl,
  type DesktopGrantAuditSummary,
} from '@gladeai/glade-board-protocol/desktop'

export type RedactedAuditOutcome =
  | 'allowed'
  | 'denied'
  | 'blocked'
  | 'error'
  | 'lifecycle'

export interface RedactedAuditEntry {
  readonly seq: number
  readonly at: string
  readonly event: string
  readonly outcome: RedactedAuditOutcome
  readonly tool?: string | undefined
  readonly origin?: string | undefined
  readonly code?: string | undefined
}

/**
 * Redacted in-memory action counter and canonical SHA-256 digest accumulator
 * for a single desktop grant. Never records screenshots, DOM snapshots,
 * typed text, URL paths/queries, or cookies.
 */
export class GrantAuditLog {
  private readonly grantId: string
  private readonly counts = new Map<string, number>()
  private readonly entries: RedactedAuditEntry[] = []

  constructor(grantId: string) {
    this.grantId = grantId
  }

  record(input: {
    readonly event: string
    readonly outcome: RedactedAuditOutcome
    readonly tool?: string | undefined
    readonly urlOrOrigin?: string | undefined
    readonly code?: string | undefined
    readonly countKey?: string | undefined
  }): void {
    const key = input.countKey ?? input.tool ?? input.event
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1)

    const canonicalOrigin =
      input.urlOrOrigin !== undefined
        ? (extractCanonicalOriginFromUrl(input.urlOrOrigin) ?? undefined)
        : undefined

    const entry: RedactedAuditEntry = {
      seq: this.entries.length + 1,
      at: new Date().toISOString(),
      event: input.event,
      outcome: input.outcome,
      ...(input.tool !== undefined ? { tool: input.tool } : {}),
      ...(canonicalOrigin !== undefined ? { origin: canonicalOrigin } : {}),
      ...(input.code !== undefined ? { code: input.code } : {}),
    }
    this.entries.push(entry)
  }

  snapshotEntries(): readonly RedactedAuditEntry[] {
    return this.entries.slice()
  }

  summary(): DesktopGrantAuditSummary {
    const actionCounts: Record<string, number> = {}
    const sortedKeys = Array.from(this.counts.keys()).sort()
    for (const key of sortedKeys) {
      actionCounts[key] = this.counts.get(key) ?? 0
    }
    const canonical = canonicalizeJsonJcs({
      grantId: this.grantId,
      entries: this.entries,
    })
    const auditDigest = createHash('sha256').update(canonical).digest('hex')
    return { actionCounts, auditDigest }
  }
}
