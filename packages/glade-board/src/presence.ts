import { hostname } from 'node:os'
import type { Board as VercelBoard } from '@vercel/board'
import type { VerifiedBackendAttestation } from '@gladeai/glade-board-protocol/desktop'
import type { DoctorDesktopHealth, DoctorTargetHealth } from './executor.ts'
import { readOwnerChannelRecords } from './records.ts'

export const WORKER_PRESENCE_CHANNEL = 'delegation/workers'
export const WORKER_PRESENCE_PREFIX = 'GLADE_WORKER_PRESENCE_V1 '
/** Default freshness window for machine presence heartbeats (5 minutes). */
export const DEFAULT_PRESENCE_TTL_MS = 5 * 60_000

/**
 * Redacted machine-level desktop capability advertisement published in
 * `delegation/workers` presence records. Deliberately omits local filesystem
 * paths, profile roots, and remediation diagnostics.
 */
export interface WorkerDesktopPresence {
  readonly mode: DoctorDesktopHealth['mode']
  readonly ready: boolean
  readonly status: DoctorDesktopHealth['status']
  readonly backend?: VerifiedBackendAttestation | undefined
  readonly verifiedFeatures: readonly string[]
  readonly reason?: string | undefined
}

export function toWorkerDesktopPresence(
  health: DoctorDesktopHealth,
): WorkerDesktopPresence {
  return {
    mode: health.mode,
    ready: health.ready,
    status: health.status,
    ...(health.backend ? { backend: health.backend } : {}),
    verifiedFeatures: [...health.verifiedFeatures],
    ...(health.reason ? { reason: health.reason } : {}),
  }
}

export interface WorkerPresenceRecord {
  readonly schemaVersion: 1
  readonly machineId: string
  readonly machineName?: string | undefined
  readonly platform: string
  readonly updatedAt: string
  readonly ttlMs?: number | undefined
  readonly status?: 'draining' | undefined
  readonly drainReason?: 'fleet_update' | undefined
  readonly updateId?: string | undefined
  readonly boardVersion?: string | undefined
  readonly targetVersion?: string | undefined
  readonly activeTasks?:
    | readonly { readonly threadId: string; readonly target: string }[]
    | undefined
  readonly delegationVersion?: string | undefined
  readonly projects?: readonly string[] | undefined
  readonly targets: readonly DoctorTargetHealth[]
  readonly desktop?: WorkerDesktopPresence | undefined
}

export interface ReadWorkerPresenceOptions {
  readonly includeStale?: boolean | undefined
  readonly ttlMs?: number | undefined
  readonly nowMs?: number | undefined
}

export function isWorkerPresenceFresh(
  record: WorkerPresenceRecord,
  opts: {
    readonly ttlMs?: number | undefined
    readonly nowMs?: number | undefined
  } = {},
): boolean {
  const updatedMs = Date.parse(record.updatedAt)
  if (!Number.isFinite(updatedMs)) return false
  const nowMs = opts.nowMs ?? Date.now()
  const ttlMs = opts.ttlMs ?? record.ttlMs ?? DEFAULT_PRESENCE_TTL_MS
  return nowMs - updatedMs <= ttlMs
}

export function defaultMachineId(): string {
  if (process.env.GLADE_MACHINE_ID?.trim()) {
    return process.env.GLADE_MACHINE_ID.trim()
  }
  const host = hostname().replace(/\.local$/i, '')
  const osPrefix =
    process.platform === 'darwin'
      ? 'mac'
      : process.platform === 'win32'
        ? 'win'
        : process.platform
  return `${osPrefix}:${host}`
}

/**
 * Publish this machine's live worker readiness snapshot onto
 * `delegation/workers` so remote callers (e.g. Windows <-> Mac over Tailscale)
 * discover all healthy targets and remediation steps without mirroring
 * `targets.toml`.
 */
export async function publishWorkerPresence(
  board: VercelBoard,
  record: WorkerPresenceRecord,
): Promise<void> {
  const readyNames = record.targets
    .filter((t) => t.ready)
    .map((t) => t.name)
    .join(', ')
  const degradedNames = record.targets
    .filter((t) => !t.ready)
    .map((t) => `${t.name} (${t.reason ?? 'degraded'})`)
    .join(', ')
  const summary = `Worker presence [${record.machineId}]: ready=[${readyNames || 'none'}] degraded=[${degradedNames || 'none'}]`
  const payload = `${summary}\n${WORKER_PRESENCE_PREFIX}${JSON.stringify(record)}`
  await board.post(WORKER_PRESENCE_CHANNEL, {
    text: payload,
    noSync: true,
    labels: {
      'glade.presence': '1',
      'glade.machine': record.machineId,
    },
  })
}

/**
 * Read the latest worker presence record per machine from `delegation/workers`.
 * By default filters out stale machines whose heartbeat is older than their TTL
 * so sleeping/offline machines are not advertised as live workers.
 */
export async function readWorkerPresence(
  board: VercelBoard,
  opts: ReadWorkerPresenceOptions = {},
): Promise<readonly WorkerPresenceRecord[]> {
  try {
    const messages = await readOwnerChannelRecords(
      board,
      WORKER_PRESENCE_CHANNEL,
      { limit: 50 },
    )
    const latestByMachine = new Map<string, WorkerPresenceRecord>()
    for (const msg of messages) {
      const text = typeof msg.text === 'string' ? msg.text : ''
      const idx = text.indexOf(WORKER_PRESENCE_PREFIX)
      if (idx === -1) continue
      const jsonStr = text.slice(idx + WORKER_PRESENCE_PREFIX.length).trim()
      try {
        const parsed = JSON.parse(jsonStr) as WorkerPresenceRecord
        if (
          parsed.schemaVersion === 1 &&
          typeof parsed.machineId === 'string'
        ) {
          const prev = latestByMachine.get(parsed.machineId)
          if (!prev || parsed.updatedAt >= prev.updatedAt) {
            latestByMachine.set(parsed.machineId, parsed)
          }
        }
      } catch {
        // ignore malformed presence line
      }
    }
    const records = [...latestByMachine.values()]
    if (opts.includeStale) return records
    return records.filter((r) =>
      isWorkerPresenceFresh(r, { ttlMs: opts.ttlMs, nowMs: opts.nowMs }),
    )
  } catch {
    return []
  }
}
