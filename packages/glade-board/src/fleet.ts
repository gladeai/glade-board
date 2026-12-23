import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Board as VercelBoard } from '@vercel/board'
import { formatBoardBlock } from '@gladeai/glade-board-protocol/board'
import {
  compareVersions,
  extractBaseSemver,
  isStrictSemver,
  MANAGED_BOARD_PACKAGE,
  PackageManagerManagedError,
  readManagedInstallState,
  resolveManagedInstallPaths,
  resolveTargetVersion,
  upgradeManagedBoard,
  type InstallOrigin,
} from './install.ts'
import { resolveLocalBoardPaths } from './local.ts'
import { readWorkerPresence } from './presence.ts'
import {
  readOwnerChannelRecords,
  readOwnerThreadReplies,
  type RawBoardRecordMessage,
} from './records.ts'
import { syncBoardServiceRegistration } from './service.ts'

export const FLEET_CONTROL_CHANNEL = 'delegation/control'
export const GLADE_FLEET_UPDATE_SCHEMA = 'glade.fleet-update@1' as const
export const GLADE_FLEET_STATUS_SCHEMA = 'glade.fleet-update-status@1' as const

/**
 * Maximum age of a fleet-update control message that a worker will honor.
 *
 * Prevents an old control message sitting in `delegation/control` from
 * unexpectedly triggering an update on a machine that connects days later or
 * loses its local applied-state ledger.
 */
export const DEFAULT_FLEET_UPDATE_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** Maximum number of applied updateIds retained in the local ledger. */
const MAX_APPLIED_LEDGER_ENTRIES = 100

/**
 * Process exit code used when a supervised worker exits after installing an
 * update so `launchd` (`KeepAlive: { SuccessfulExit: false }`) or the Windows
 * `supervisor.vbs` wrapper (`Loop While exitCode = 75`) relaunches the service
 * onto the newly activated launcher immediately.
 */
export const FLEET_UPDATE_RESTART_EXIT_CODE = 75

export interface GladeFleetUpdateV1 {
  readonly updateId: string
  readonly targetVersion: string
  readonly targetMachines?: readonly string[] | undefined
  readonly requestedAt: string
}

export type FleetUpdateMachinePhase =
  | 'seen'
  | 'draining'
  | 'updating'
  | 'restarting'
  | 'up_to_date'
  | 'skipped'
  | 'failed'

export interface GladeFleetUpdateStatusV1 {
  readonly updateId: string
  readonly machineId: string
  readonly machineName?: string | undefined
  readonly platform: string
  readonly phase: FleetUpdateMachinePhase
  readonly fromVersion?: string | undefined
  readonly targetVersion: string
  readonly detail?: string | undefined
  readonly at: string
}

export interface FleetUpdateDirective {
  readonly messageId: string
  readonly threadId: string
  readonly createdAt: string
  readonly editedAt: string | null
  readonly authorPrincipal: string
  readonly authorProfile: string | null
  readonly authorKind?: string | undefined
  readonly fromSync: string | null
  readonly deleted: boolean
  readonly data: GladeFleetUpdateV1
}

export interface FleetUpdateAuthorizationInput {
  readonly directive: FleetUpdateDirective
  /** Server-verified principal of this machine (`await board.me()`). */
  readonly localPrincipal: string
  /** Server-verified principal kind of this machine (`await board.me()`). */
  readonly localKind: string
  readonly machineId: string
  readonly machineName?: string | undefined
  readonly currentVersion?: string | undefined
  readonly installOrigin?: InstallOrigin | undefined
  readonly installedAt?: string | undefined
  readonly appliedUpdateIds: ReadonlySet<string>
  readonly nowMs?: number | undefined
  readonly maxAgeMs?: number | undefined
}

export type FleetUpdateAuthorizationResult =
  | { readonly allow: true }
  | {
      readonly allow: false
      readonly reason:
        | 'deleted'
        | 'edited_directive_disallowed'
        | 'external_sync_origin'
        | 'untrusted_local_principal'
        | 'principal_mismatch'
        | 'profile_impersonation_disallowed'
        | 'invalid_semver'
        | 'invalid_update_id'
        | 'expired'
        | 'already_applied'
        | 'not_targeted'
        | 'downgrade_refused'
        | 'already_up_to_date'
        | 'local_dev_override'
      readonly detail: string
    }

export const FLEET_BOARD_SCHEMAS = [
  {
    name: 'glade.fleet-update',
    version: 1,
    description:
      'Owner-authenticated fleet self-update directive for glade-board workers.',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['updateId', 'targetVersion', 'requestedAt'],
      properties: {
        updateId: { type: 'string', minLength: 8, maxLength: 128 },
        targetVersion: {
          type: 'string',
          minLength: 5,
          maxLength: 32,
        },
        targetMachines: {
          type: 'array',
          items: { type: 'string', minLength: 1, maxLength: 128 },
          maxItems: 64,
        },
        requestedAt: { type: 'string', minLength: 10, maxLength: 64 },
      },
    },
  },
  {
    name: 'glade.fleet-update-status',
    version: 1,
    description:
      'Per-machine rollout status reply for a glade.fleet-update@1 thread.',
    schema: {
      type: 'object',
      additionalProperties: false,
      required: [
        'updateId',
        'machineId',
        'platform',
        'phase',
        'targetVersion',
        'at',
      ],
      properties: {
        updateId: { type: 'string', minLength: 8, maxLength: 128 },
        machineId: { type: 'string', minLength: 1, maxLength: 128 },
        machineName: { type: 'string', minLength: 1, maxLength: 128 },
        platform: { type: 'string', minLength: 1, maxLength: 32 },
        phase: {
          type: 'string',
          enum: [
            'seen',
            'draining',
            'updating',
            'restarting',
            'up_to_date',
            'skipped',
            'failed',
          ],
        },
        fromVersion: { type: 'string', minLength: 1, maxLength: 32 },
        targetVersion: { type: 'string', minLength: 1, maxLength: 32 },
        detail: { type: 'string', maxLength: 500 },
        at: { type: 'string', minLength: 10, maxLength: 64 },
      },
    },
  },
] as const

export async function ensureFleetSchemas(board: VercelBoard): Promise<void> {
  let existingKeys = new Set<string>()
  try {
    const existing = await board.schemas()
    existingKeys = new Set(
      existing.map((s) => `${s.name}@${String(s.version)}`),
    )
  } catch {
    // Fall through to direct registration attempts.
  }

  for (const def of FLEET_BOARD_SCHEMAS) {
    const id = `${def.name}@${String(def.version)}`
    if (existingKeys.has(id)) continue
    try {
      await board.createSchema({
        name: def.name,
        version: def.version,
        description: def.description,
        schema: def.schema as Record<string, unknown>,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!msg.includes('already registered')) {
        throw err
      }
    }
  }
}

function isValidUpdateId(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9._-]{8,128}$/.test(id)
}

function parseFleetUpdatePayload(raw: unknown): GladeFleetUpdateV1 | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  if (!isValidUpdateId(r.updateId)) return null
  if (typeof r.targetVersion !== 'string' || !isStrictSemver(r.targetVersion)) {
    return null
  }
  if (
    typeof r.requestedAt !== 'string' ||
    !Number.isFinite(Date.parse(r.requestedAt))
  ) {
    return null
  }
  let targetMachines: readonly string[] | undefined
  if (r.targetMachines !== undefined) {
    if (
      !Array.isArray(r.targetMachines) ||
      r.targetMachines.length > 64 ||
      !r.targetMachines.every(
        (m) => typeof m === 'string' && m.trim().length > 0 && m.length <= 128,
      )
    ) {
      return null
    }
    targetMachines = r.targetMachines.map((m) => m.trim())
  }
  return {
    updateId: r.updateId,
    targetVersion: r.targetVersion,
    ...(targetMachines && targetMachines.length > 0 ? { targetMachines } : {}),
    requestedAt: r.requestedAt,
  }
}

function parseFleetStatusPayload(
  raw: unknown,
): GladeFleetUpdateStatusV1 | null {
  if (typeof raw !== 'object' || raw === null) return null
  const r = raw as Record<string, unknown>
  const validPhases = new Set<FleetUpdateMachinePhase>([
    'seen',
    'draining',
    'updating',
    'restarting',
    'up_to_date',
    'skipped',
    'failed',
  ])
  if (
    !isValidUpdateId(r.updateId) ||
    typeof r.machineId !== 'string' ||
    typeof r.platform !== 'string' ||
    typeof r.phase !== 'string' ||
    !validPhases.has(r.phase as FleetUpdateMachinePhase) ||
    typeof r.targetVersion !== 'string' ||
    typeof r.at !== 'string'
  ) {
    return null
  }
  return {
    updateId: r.updateId,
    machineId: r.machineId,
    ...(typeof r.machineName === 'string'
      ? { machineName: r.machineName }
      : {}),
    platform: r.platform,
    phase: r.phase as FleetUpdateMachinePhase,
    ...(typeof r.fromVersion === 'string'
      ? { fromVersion: r.fromVersion }
      : {}),
    targetVersion: r.targetVersion,
    ...(typeof r.detail === 'string' ? { detail: r.detail } : {}),
    at: r.at,
  }
}

function extractVerifiedBlock(
  msg: RawBoardRecordMessage,
  schema: `${string}@${number}`,
): unknown | undefined {
  // Trust ONLY server-validated structured `msg.blocks` (never regex-scrape
  // freeform `msg.text`, and never accept synced external platform messages).
  if (msg.from !== null && msg.from !== undefined) return undefined
  if (!Array.isArray(msg.blocks)) return undefined
  const idx = schema.lastIndexOf('@')
  const expectedName = schema.slice(0, idx)
  const expectedVersion = Number(schema.slice(idx + 1))
  for (const block of msg.blocks) {
    if (block.schema === expectedName && block.version === expectedVersion) {
      return block.data
    }
  }
  return undefined
}

/**
 * Pure fail-closed authorization check for a `glade.fleet-update@1` control
 * message.
 *
 * Security invariants enforced before any machine executes a remote update:
 * 1. Message must not be deleted and must not originate from an external sync
 *    bridge (`msg.from === null`).
 * 2. Local Board identity must be an authenticated `person` principal (never an
 *    unauthenticated in-process `board:client` deployment stub).
 * 3. Server-verified `msg.by.principal` must strictly equal `localPrincipal`.
 * 4. Control message must be posted directly by the owner (`by.profile === null`),
 *    not by an agent profile acting via `board.as(profile)`. This prevents a
 *    prompt-injected delegated worker running under the owner's credentials from
 *    triggering fleet-wide updates on sibling machines!
 * 5. `targetVersion` must be a strict `major.minor.patch` semver, and must be
 *    strictly newer than `currentVersion` (fleet updates NEVER downgrade).
 * 6. Message must be within the freshness window (`createdAt` verified by the
 *    Board server, not merely payload `requestedAt`) and not already in the
 *    machine's persisted `appliedUpdateIds` ledger.
 */
export function authorizeFleetUpdate(
  input: FleetUpdateAuthorizationInput,
): FleetUpdateAuthorizationResult {
  const { directive } = input
  if (directive.deleted) {
    return { allow: false, reason: 'deleted', detail: 'message was deleted' }
  }
  if (directive.editedAt !== null) {
    return {
      allow: false,
      reason: 'edited_directive_disallowed',
      detail:
        'control frame was edited after posting; post a fresh fleet update instead',
    }
  }
  if (directive.fromSync !== null) {
    return {
      allow: false,
      reason: 'external_sync_origin',
      detail: `refusing synced message from "${directive.fromSync}"`,
    }
  }
  if (
    input.localKind !== 'person' ||
    !input.localPrincipal ||
    input.localPrincipal === 'board:client' ||
    input.localPrincipal === 'unknown'
  ) {
    return {
      allow: false,
      reason: 'untrusted_local_principal',
      detail: `fleet update requires an authenticated person principal (got kind="${input.localKind}", principal="${input.localPrincipal}")`,
    }
  }
  if (directive.authorPrincipal !== input.localPrincipal) {
    return {
      allow: false,
      reason: 'principal_mismatch',
      detail: `control frame authored by "${directive.authorPrincipal}", expected machine owner "${input.localPrincipal}"`,
    }
  }
  if (directive.authorProfile !== null) {
    return {
      allow: false,
      reason: 'profile_impersonation_disallowed',
      detail: `control frame posted via agent profile "${directive.authorProfile}"; fleet updates must be posted directly by the owner without a profile`,
    }
  }
  if (!isValidUpdateId(directive.data.updateId)) {
    return {
      allow: false,
      reason: 'invalid_update_id',
      detail: 'invalid updateId format',
    }
  }
  if (!isStrictSemver(directive.data.targetVersion)) {
    return {
      allow: false,
      reason: 'invalid_semver',
      detail: `targetVersion "${directive.data.targetVersion}" is not strict major.minor.patch`,
    }
  }
  if (input.appliedUpdateIds.has(directive.data.updateId)) {
    return {
      allow: false,
      reason: 'already_applied',
      detail: `updateId "${directive.data.updateId}" already processed on this machine`,
    }
  }
  const nowMs = input.nowMs ?? Date.now()
  const maxAgeMs = input.maxAgeMs ?? DEFAULT_FLEET_UPDATE_MAX_AGE_MS
  const createdMs = Date.parse(directive.createdAt)
  if (!Number.isFinite(createdMs) || nowMs - createdMs > maxAgeMs) {
    return {
      allow: false,
      reason: 'expired',
      detail: `control frame createdAt "${directive.createdAt}" is outside the ${String(Math.round(maxAgeMs / 60_000))}m freshness window`,
    }
  }
  const targets = directive.data.targetMachines
  if (targets && targets.length > 0) {
    const matches = targets.some(
      (t) =>
        t === input.machineId ||
        (input.machineName !== undefined &&
          t.toLowerCase() === input.machineName.toLowerCase()),
    )
    if (!matches) {
      return {
        allow: false,
        reason: 'not_targeted',
        detail: `machine "${input.machineId}" not in targetMachines [${targets.join(', ')}]`,
      }
    }
  }
  if (input.installOrigin === 'local-dev') {
    const baseSemver = extractBaseSemver(input.currentVersion)
    if (
      baseSemver &&
      compareVersions(directive.data.targetVersion, baseSemver) <= 0
    ) {
      return {
        allow: false,
        reason: 'local_dev_override',
        detail: `machine is running temporary local-dev ${input.currentVersion ?? '(unknown)'} (target ${directive.data.targetVersion} is not newer than base ${baseSemver}; run \`glade-board update\` to return to release channel)`,
      }
    }
    const installedMs = input.installedAt
      ? Date.parse(input.installedAt)
      : Number.NaN
    if (Number.isFinite(installedMs) && createdMs <= installedMs) {
      return {
        allow: false,
        reason: 'local_dev_override',
        detail: `directive predates temporary local-dev install ${input.currentVersion ?? '(unknown)'} (run \`glade-board update\` to return to release channel)`,
      }
    }
    // Newer release intentionally posted after this temporary local-dev install:
    // allow convergence back onto the managed release channel.
    return { allow: true }
  }
  if (input.currentVersion && isStrictSemver(input.currentVersion)) {
    const cmp = compareVersions(
      directive.data.targetVersion,
      input.currentVersion,
    )
    if (cmp < 0) {
      return {
        allow: false,
        reason: 'downgrade_refused',
        detail: `refusing fleet downgrade from ${input.currentVersion} to ${directive.data.targetVersion}`,
      }
    }
    if (cmp === 0) {
      return {
        allow: false,
        reason: 'already_up_to_date',
        detail: `already running ${input.currentVersion}`,
      }
    }
  }
  return { allow: true }
}

/** Persistent ledger of processed fleet updateIds under `<rootDir>/fleet-updates.json`. */
export function fleetLedgerPath(rootDir?: string): string {
  return join(resolveLocalBoardPaths(rootDir).rootDir, 'fleet-updates.json')
}

export async function readAppliedFleetUpdates(
  rootDir?: string,
): Promise<ReadonlySet<string>> {
  try {
    const raw = await readFile(fleetLedgerPath(rootDir), 'utf8')
    const parsed = JSON.parse(raw) as { readonly applied?: unknown }
    if (!Array.isArray(parsed.applied)) return new Set()
    return new Set(
      parsed.applied.filter((id): id is string => typeof id === 'string'),
    )
  } catch {
    return new Set()
  }
}

export async function recordAppliedFleetUpdate(
  updateId: string,
  rootDir?: string,
): Promise<void> {
  const path = fleetLedgerPath(rootDir)
  const existing = [...(await readAppliedFleetUpdates(rootDir))]
  if (existing.includes(updateId)) return
  const next = [...existing, updateId].slice(-MAX_APPLIED_LEDGER_ENTRIES)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp-${String(process.pid)}-${randomUUID()}`
  await writeFile(
    tmp,
    `${JSON.stringify({ schemaVersion: 1, applied: next }, null, 2)}\n`,
    { mode: 0o600 },
  )
  await rename(tmp, path)
}

/**
 * Post an owner-authenticated `glade.fleet-update@1` control thread on
 * `delegation/control`.
 */
export async function postFleetUpdate(
  board: VercelBoard,
  opts: {
    readonly requestedVersion?: string | undefined
    readonly targetMachines?: readonly string[] | undefined
    readonly latest?: (() => Promise<string | undefined>) | undefined
  } = {},
): Promise<{
  readonly threadId: string
  readonly updateId: string
  readonly targetVersion: string
  readonly principal: string
}> {
  const me = await board.me()
  if (me.kind !== 'person' || me.profile !== null) {
    throw new Error(
      `glade-board fleet update must be invoked directly by an authenticated user principal (got kind="${me.kind}", profile="${String(me.profile)}").`,
    )
  }
  await ensureFleetSchemas(board)
  const targetVersion = await resolveTargetVersion({
    requested: opts.requestedVersion,
    ...(opts.latest !== undefined ? { latest: opts.latest } : {}),
  })
  const updateId = `fleet-${randomUUID()}`
  const payload: GladeFleetUpdateV1 = {
    updateId,
    targetVersion,
    ...(opts.targetMachines && opts.targetMachines.length > 0
      ? { targetMachines: [...opts.targetMachines] }
      : {}),
    requestedAt: new Date().toISOString(),
  }
  const targetDesc = payload.targetMachines
    ? `targets: ${payload.targetMachines.join(', ')}`
    : 'targets: all connected machines'
  const text = [
    `Fleet update requested: ${MANAGED_BOARD_PACKAGE}@${targetVersion} (${targetDesc})`,
    '',
    formatBoardBlock(GLADE_FLEET_UPDATE_SCHEMA, payload),
  ].join('\n')

  const posted = await board.post(FLEET_CONTROL_CHANNEL, {
    text,
    id: updateId,
    noSync: true,
    labels: {
      'glade.fleet-update': targetVersion,
    },
  })
  return {
    // Always address the root message by `posted.id` (`msg_...`), never
    // `posted.thread` (`thr_...`): hosted Vercel Board's `board.thread(ref)`
    // and `board.reply(ref)` require a message ref, not a `thr_` key.
    threadId: posted.id,
    updateId,
    targetVersion,
    principal: me.principal,
  }
}

/**
 * Post a transparent per-machine `noSync` status reply on a fleet-update thread.
 */
export async function postFleetUpdateStatus(
  board: VercelBoard,
  threadId: string,
  status: Omit<GladeFleetUpdateStatusV1, 'at'>,
): Promise<void> {
  const full: GladeFleetUpdateStatusV1 = {
    ...status,
    at: new Date().toISOString(),
  }
  const label = status.machineName
    ? `${status.machineName} (${status.machineId})`
    : status.machineId
  const headline = `${label}: ${status.phase} (${status.fromVersion ?? 'unknown'} → ${status.targetVersion})${status.detail ? ` — ${status.detail}` : ''}`
  const text = [
    headline,
    '',
    formatBoardBlock(GLADE_FLEET_STATUS_SCHEMA, full),
  ].join('\n')
  await board.reply(threadId, {
    text,
    id: `${status.updateId}:${status.machineId}:${status.phase}`,
    noSync: true,
  })
}

/** Read recent owner-verified root `glade.fleet-update@1` directives from `delegation/control`. */
export async function readRecentFleetUpdates(
  board: VercelBoard,
  opts: { readonly limit?: number | undefined } = {},
): Promise<readonly FleetUpdateDirective[]> {
  try {
    const messages = await readOwnerChannelRecords(
      board,
      FLEET_CONTROL_CHANNEL,
      {
        limit: opts.limit ?? 20,
        requirePerson: true,
      },
    )
    const out: FleetUpdateDirective[] = []
    for (const raw of messages) {
      const value = extractVerifiedBlock(raw, GLADE_FLEET_UPDATE_SCHEMA)
      if (!value) continue
      const parsed = parseFleetUpdatePayload(value)
      if (!parsed) continue
      out.push({
        messageId: raw.id,
        // Use the root message ID (`msg_...`) for `board.reply`/`board.thread`
        // so replies work identically on local SQLite and hosted Vercel Board.
        threadId: raw.id,
        createdAt: raw.createdAt ?? '',
        editedAt: raw.editedAt ?? null,
        authorPrincipal: raw.by?.principal ?? '',
        authorProfile: raw.by?.profile ?? null,
        authorKind: raw.author?.kind,
        fromSync: raw.from ?? null,
        deleted: Boolean(raw.deleted),
        data: parsed,
      })
    }
    return out
  } catch {
    return []
  }
}

/** Read owner-verified per-machine latest status replies from a fleet-update thread. */
export async function readFleetUpdateStatuses(
  board: VercelBoard,
  threadId: string,
): Promise<readonly GladeFleetUpdateStatusV1[]> {
  try {
    const latestByMachine = new Map<string, GladeFleetUpdateStatusV1>()
    const replies = await readOwnerThreadReplies(board, threadId, {
      requirePerson: true,
    })
    for (const raw of replies) {
      const value = extractVerifiedBlock(raw, GLADE_FLEET_STATUS_SCHEMA)
      if (!value) continue
      const parsed = parseFleetStatusPayload(value)
      if (!parsed) continue
      const prev = latestByMachine.get(parsed.machineId)
      if (!prev || parsed.at >= prev.at) {
        latestByMachine.set(parsed.machineId, parsed)
      }
    }
    return [...latestByMachine.values()].sort((a, b) =>
      a.machineId.localeCompare(b.machineId),
    )
  } catch {
    return []
  }
}

/**
 * Find the newest authorized pending fleet-update directive for this machine.
 *
 * Also replies `up_to_date` (once per updateId) when the owner posted an
 * authorized update targeting a version this machine is already running, so the
 * owner sees every connected machine accounted for in the thread.
 */
export async function findPendingFleetUpdate(opts: {
  readonly board: VercelBoard
  readonly rootDir?: string | undefined
  readonly machineId: string
  readonly machineName?: string | undefined
  readonly currentVersion?: string | undefined
  readonly installOrigin?: InstallOrigin | undefined
  readonly installedAt?: string | undefined
  readonly nowMs?: number | undefined
  readonly maxAgeMs?: number | undefined
}): Promise<FleetUpdateDirective | null> {
  let me: { readonly principal: string; readonly kind: string }
  try {
    me = await opts.board.me()
  } catch {
    return null
  }
  const directives = await readRecentFleetUpdates(opts.board)
  if (directives.length === 0) return null
  const applied = await readAppliedFleetUpdates(opts.rootDir)
  let installOrigin = opts.installOrigin
  let installedAt = opts.installedAt
  let effectiveVersion = opts.currentVersion
  if (installOrigin === undefined || installedAt === undefined) {
    const state = await readManagedInstallState(
      resolveManagedInstallPaths(opts.rootDir),
    ).catch(() => null)
    if (state) {
      installOrigin ??= state.origin
      installedAt ??= state.installedAt
      if (state.origin === 'local-dev') {
        effectiveVersion = state.version
      }
    }
  }

  // Evaluate newest-first so if multiple updates were posted, the machine jumps
  // straight to the newest authorized version.
  const ordered = [...directives].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt),
  )

  for (const directive of ordered) {
    const auth = authorizeFleetUpdate({
      directive,
      localPrincipal: me.principal,
      localKind: me.kind,
      machineId: opts.machineId,
      machineName: opts.machineName,
      currentVersion: effectiveVersion,
      installOrigin,
      installedAt,
      appliedUpdateIds: applied,
      nowMs: opts.nowMs,
      maxAgeMs: opts.maxAgeMs,
    })
    if (auth.allow) return directive

    if (auth.reason === 'already_up_to_date') {
      await recordAppliedFleetUpdate(directive.data.updateId, opts.rootDir)
      await postFleetUpdateStatus(opts.board, directive.threadId, {
        updateId: directive.data.updateId,
        machineId: opts.machineId,
        machineName: opts.machineName,
        platform: process.platform,
        phase: 'up_to_date',
        fromVersion: effectiveVersion,
        targetVersion: directive.data.targetVersion,
        detail: auth.detail,
      }).catch(() => undefined)
    } else if (auth.reason === 'local_dev_override') {
      await recordAppliedFleetUpdate(directive.data.updateId, opts.rootDir)
      await postFleetUpdateStatus(opts.board, directive.threadId, {
        updateId: directive.data.updateId,
        machineId: opts.machineId,
        machineName: opts.machineName,
        platform: process.platform,
        phase: 'skipped',
        fromVersion: effectiveVersion,
        targetVersion: directive.data.targetVersion,
        detail: auth.detail,
      }).catch(() => undefined)
    } else if (
      auth.reason === 'principal_mismatch' ||
      auth.reason === 'profile_impersonation_disallowed' ||
      auth.reason === 'external_sync_origin' ||
      auth.reason === 'edited_directive_disallowed'
    ) {
      console.warn(
        `[glade-board] ignored unauthorized fleet-update ${directive.messageId} (${auth.reason}): ${auth.detail}`,
      )
    }
  }
  return null
}

/**
 * Execute an authorized fleet update locally (after workers have drained):
 * 1. Persist `updateId` to the local ledger before installing so a crash or
 *    restart cannot cause an update loop.
 * 2. Run `upgradeManagedBoard` (strict semver, GitHub Releases archive +
 *    SHA256SUMS verification, atomic versioned unpack, no downgrades). When
 *    this machine is managed by an external package manager (`origin:
 *    'package-manager'`), refuses mutation and reports `phase: 'skipped'` with
 *    the upgrade hint.
 * 3. Post transparent `updating` -> `restarting` (or `skipped` / `failed`)
 *    status replies.
 */
export async function executeFleetUpdate(opts: {
  readonly board: VercelBoard
  readonly directive: FleetUpdateDirective
  readonly rootDir?: string | undefined
  readonly launcherDir?: string | undefined
  readonly machineId: string
  readonly machineName?: string | undefined
  readonly currentVersion?: string | undefined
  readonly releaseBaseUrl?: string | undefined
  readonly platform?: string | undefined
  readonly origin?: InstallOrigin | undefined
  readonly packageManager?: string | undefined
  readonly upgradeHint?: string | undefined
  readonly workerBin?: string | undefined
}): Promise<{
  readonly ok: boolean
  readonly version?: string
  readonly error?: string
}> {
  const { directive } = opts
  const { updateId, targetVersion } = directive.data
  await recordAppliedFleetUpdate(updateId, opts.rootDir)

  await postFleetUpdateStatus(opts.board, directive.threadId, {
    updateId,
    machineId: opts.machineId,
    machineName: opts.machineName,
    platform: process.platform,
    phase: 'updating',
    fromVersion: opts.currentVersion,
    targetVersion,
  }).catch(() => undefined)

  try {
    const outcome = await upgradeManagedBoard({
      rootDir: opts.rootDir,
      launcherDir: opts.launcherDir,
      requestedVersion: targetVersion,
      allowDowngrade: false,
      ...(opts.releaseBaseUrl !== undefined
        ? { releaseBaseUrl: opts.releaseBaseUrl }
        : {}),
      ...(opts.platform !== undefined ? { platform: opts.platform } : {}),
      ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
      ...(opts.packageManager !== undefined
        ? { packageManager: opts.packageManager }
        : {}),
      ...(opts.upgradeHint !== undefined
        ? { upgradeHint: opts.upgradeHint }
        : {}),
      ...(opts.workerBin !== undefined ? { workerBin: opts.workerBin } : {}),
    })

    if (
      process.platform === 'win32' &&
      (opts.platform === undefined || opts.platform.startsWith('win32'))
    ) {
      await syncBoardServiceRegistration({
        rootDir: opts.rootDir,
        launcherPath: outcome.launcherPath,
      }).catch(() => undefined)
    }

    await postFleetUpdateStatus(opts.board, directive.threadId, {
      updateId,
      machineId: opts.machineId,
      machineName: opts.machineName,
      platform: process.platform,
      phase: 'restarting',
      fromVersion: opts.currentVersion,
      targetVersion: outcome.version,
      detail: 'managed install activated; restarting login service',
    }).catch(() => undefined)

    return { ok: true, version: outcome.version }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    const phase =
      err instanceof PackageManagerManagedError ? 'skipped' : 'failed'
    await postFleetUpdateStatus(opts.board, directive.threadId, {
      updateId,
      machineId: opts.machineId,
      machineName: opts.machineName,
      platform: process.platform,
      phase,
      fromVersion: opts.currentVersion,
      targetVersion,
      detail: detail.slice(0, 450),
    }).catch(() => undefined)
    return { ok: false, error: detail }
  }
}

export type FleetRolloutEvent =
  | { readonly type: 'phase'; readonly status: GladeFleetUpdateStatusV1 }
  | {
      readonly type: 'restarted'
      readonly machineId: string
      readonly machineName?: string | undefined
      readonly version: string
    }

export interface FleetRolloutResult {
  readonly completed: boolean
  readonly timedOut: boolean
  readonly statuses: readonly GladeFleetUpdateStatusV1[]
  readonly restartedMachines: readonly string[]
  readonly unverifiedRestartMachines: readonly string[]
  readonly failedMachines: readonly string[]
  readonly skippedMachines: readonly string[]
  readonly pendingMachines: readonly string[]
}

function matchesExpectedMachine(
  expected: string,
  machineId: string,
  machineName?: string,
): boolean {
  return (
    machineId === expected ||
    (machineName !== undefined &&
      machineName.toLowerCase() === expected.toLowerCase())
  )
}

/**
 * Watch a fleet-update thread until every expected machine finishes AND every
 * machine reporting `restarting` publishes a fresh presence heartbeat on
 * `targetVersion`.
 */
export async function waitForFleetUpdateRollout(opts: {
  readonly board: VercelBoard
  readonly threadId: string
  readonly targetVersion: string
  readonly expectedMachines?: readonly string[] | undefined
  readonly timeoutMs?: number | undefined
  readonly pollIntervalMs?: number | undefined
  readonly onEvent?: ((event: FleetRolloutEvent) => void) | undefined
}): Promise<FleetRolloutResult> {
  const expected = [...new Set(opts.expectedMachines ?? [])]
  const timeoutMs = opts.timeoutMs ?? 120_000
  const pollIntervalMs = opts.pollIntervalMs ?? 2_000
  const deadline = Date.now() + timeoutMs
  const seenPhase = new Map<string, FleetUpdateMachinePhase>()
  const confirmedRestarted = new Set<string>()
  const settledWithoutRestart = new Set<FleetUpdateMachinePhase>([
    'up_to_date',
    'skipped',
    'failed',
  ])

  let latestStatuses: readonly GladeFleetUpdateStatusV1[] = []
  let timedOut = false

  while (true) {
    latestStatuses = await readFleetUpdateStatuses(opts.board, opts.threadId)
    for (const s of latestStatuses) {
      if (seenPhase.get(s.machineId) !== s.phase) {
        seenPhase.set(s.machineId, s.phase)
        opts.onEvent?.({ type: 'phase', status: s })
      }
    }

    const restartingStatuses = latestStatuses.filter(
      (s) => s.phase === 'restarting' && !confirmedRestarted.has(s.machineId),
    )
    if (restartingStatuses.length > 0) {
      const presence = await readWorkerPresence(opts.board).catch(() => [])
      for (const s of restartingStatuses) {
        const live = presence.find(
          (w) =>
            w.machineId === s.machineId &&
            w.boardVersion === opts.targetVersion,
        )
        if (live) {
          confirmedRestarted.add(s.machineId)
          opts.onEvent?.({
            type: 'restarted',
            machineId: s.machineId,
            machineName: live.machineName ?? s.machineName,
            version: opts.targetVersion,
          })
        }
      }
    }

    const isStatusDone = (s: GladeFleetUpdateStatusV1): boolean => {
      if (settledWithoutRestart.has(s.phase)) return true
      if (s.phase === 'restarting') return confirmedRestarted.has(s.machineId)
      return false
    }

    const allExpectedDone =
      expected.length > 0
        ? expected.every((m) => {
            const match = latestStatuses.find((s) =>
              matchesExpectedMachine(m, s.machineId, s.machineName),
            )
            return match !== undefined && isStatusDone(match)
          })
        : latestStatuses.length > 0 && latestStatuses.every(isStatusDone)

    if (allExpectedDone) {
      break
    }
    if (Date.now() >= deadline) {
      timedOut = true
      break
    }
    await new Promise((r) =>
      setTimeout(
        r,
        Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())),
      ),
    )
  }

  const restartedMachines = [...confirmedRestarted].sort()
  const unverifiedRestartMachines = latestStatuses
    .filter(
      (s) => s.phase === 'restarting' && !confirmedRestarted.has(s.machineId),
    )
    .map((s) => s.machineId)
    .sort()
  const failedMachines = latestStatuses
    .filter((s) => s.phase === 'failed')
    .map((s) => s.machineId)
    .sort()
  const skippedMachines = latestStatuses
    .filter((s) => s.phase === 'skipped')
    .map((s) => s.machineId)
    .sort()
  const pendingMachines = expected
    .filter((m) => {
      const match = latestStatuses.find((s) =>
        matchesExpectedMachine(m, s.machineId, s.machineName),
      )
      return (
        match === undefined ||
        (!settledWithoutRestart.has(match.phase) &&
          match.phase !== 'restarting')
      )
    })
    .sort()

  const completed =
    !timedOut &&
    failedMachines.length === 0 &&
    unverifiedRestartMachines.length === 0 &&
    pendingMachines.length === 0

  return {
    completed,
    timedOut,
    statuses: latestStatuses,
    restartedMachines,
    unverifiedRestartMachines,
    failedMachines,
    skippedMachines,
    pendingMachines,
  }
}
