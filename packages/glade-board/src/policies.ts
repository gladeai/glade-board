import type { Board as VercelBoard } from '@vercel/board'
import { readOwnerChannelRecords } from './records.ts'
import type { BillingDomain, ProjectPolicy } from './targets.ts'

export const PROJECT_POLICY_CHANNEL = 'delegation/policies'
export const PROJECT_POLICY_PREFIX = 'GLADE_PROJECT_POLICY_V1 '

export interface BoardProjectPolicyRecord {
  readonly schemaVersion: 1
  readonly pattern: string
  readonly allowedDomains: readonly BillingDomain[]
  readonly preferDomain: BillingDomain
  readonly updatedAt: string
}

function isValidBillingDomain(v: unknown): v is BillingDomain {
  return v === 'work' || v === 'personal'
}

/**
 * Publish an account-wide org/project billing policy (`allowedDomains` and
 * `preferDomain`) onto `delegation/policies` so every machine connected to the
 * same Board shares one authorization table. Machine-local `workspace` paths
 * are intentionally excluded and never written to the Board.
 */
export async function publishBoardProjectPolicy(
  board: VercelBoard,
  policy: {
    readonly pattern: string
    readonly allowedDomains: readonly BillingDomain[]
    readonly preferDomain: BillingDomain
  },
): Promise<void> {
  if (
    policy.allowedDomains.length === 0 ||
    !policy.allowedDomains.every(isValidBillingDomain)
  ) {
    throw new Error(
      `Invalid Board policy for "${policy.pattern}": allowedDomains must be a non-empty list of "work" and/or "personal".`,
    )
  }
  if (!policy.allowedDomains.includes(policy.preferDomain)) {
    throw new Error(
      `Invalid Board policy for "${policy.pattern}": preferDomain "${policy.preferDomain}" must be in allowedDomains.`,
    )
  }

  const record: BoardProjectPolicyRecord = {
    schemaVersion: 1,
    pattern: policy.pattern,
    allowedDomains: [...policy.allowedDomains],
    preferDomain: policy.preferDomain,
    updatedAt: new Date().toISOString(),
  }
  const summary = `Project policy [${record.pattern}]: allowed=[${record.allowedDomains.join(', ')}] prefer=${record.preferDomain}`
  await board.post(PROJECT_POLICY_CHANNEL, {
    text: `${summary}\n${PROJECT_POLICY_PREFIX}${JSON.stringify(record)}`,
    noSync: true,
    labels: {
      'glade.policy': '1',
      'glade.pattern': record.pattern,
    },
  })
}

/**
 * Read the latest shared org/project billing policy per pattern from
 * `delegation/policies`. Returns an empty array if the channel does not exist
 * yet or is unreachable.
 */
export async function readBoardProjectPolicies(
  board: VercelBoard,
): Promise<readonly ProjectPolicy[]> {
  try {
    const messages = await readOwnerChannelRecords(
      board,
      PROJECT_POLICY_CHANNEL,
      { limit: 100 },
    )
    const latestByPattern = new Map<string, BoardProjectPolicyRecord>()
    for (const msg of messages) {
      const text = typeof msg.text === 'string' ? msg.text : ''
      const idx = text.indexOf(PROJECT_POLICY_PREFIX)
      if (idx === -1) continue
      const jsonStr = text.slice(idx + PROJECT_POLICY_PREFIX.length).trim()
      try {
        const parsed = JSON.parse(jsonStr) as Partial<BoardProjectPolicyRecord>
        if (
          parsed.schemaVersion === 1 &&
          typeof parsed.pattern === 'string' &&
          parsed.pattern.length > 0 &&
          Array.isArray(parsed.allowedDomains) &&
          parsed.allowedDomains.length > 0 &&
          parsed.allowedDomains.every(isValidBillingDomain) &&
          isValidBillingDomain(parsed.preferDomain) &&
          parsed.allowedDomains.includes(parsed.preferDomain) &&
          typeof parsed.updatedAt === 'string'
        ) {
          const valid = parsed as BoardProjectPolicyRecord
          const prev = latestByPattern.get(valid.pattern)
          if (!prev || valid.updatedAt >= prev.updatedAt) {
            latestByPattern.set(valid.pattern, valid)
          }
        }
      } catch {
        // ignore malformed policy record
      }
    }
    return [...latestByPattern.values()]
      .sort((a, b) => a.pattern.localeCompare(b.pattern))
      .map((r) => ({
        pattern: r.pattern,
        allowedDomains: r.allowedDomains,
        preferDomain: r.preferDomain,
      }))
  } catch {
    return []
  }
}

/**
 * Merge Board-synced org/project billing policies with machine-local
 * `targets.toml` `[projects.*]` entries.
 *
 * - Board policies provide the shared `{ pattern, allowedDomains, preferDomain }`
 *   table across all connected machines.
 * - Machine-local entries override matching exact patterns (and always own
 *   machine-local `workspace` paths).
 */
export function mergeProjectPolicies(
  localPolicies: readonly ProjectPolicy[],
  boardPolicies: readonly ProjectPolicy[],
): readonly ProjectPolicy[] {
  const byPattern = new Map<string, ProjectPolicy>()
  for (const p of boardPolicies) {
    byPattern.set(p.pattern, {
      pattern: p.pattern,
      allowedDomains: p.allowedDomains,
      preferDomain: p.preferDomain,
    })
  }
  for (const p of localPolicies) {
    byPattern.set(p.pattern, p)
  }
  return [...byPattern.values()]
}
