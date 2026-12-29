import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  appendFile,
  copyFile,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  truncate,
  writeFile,
} from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  PROVIDER_ADAPTERS,
  type AdapterDisposeOptions,
  type AdapterLivenessOptions,
  type DisposeSessionResult,
  type LivenessState,
  type LocalResourceHandle,
} from './backend-adapters.ts'
import type { ActionRef } from './gc.ts'
import { runSubprocess } from './subprocess.ts'
import type { DelegationTarget } from './targets.ts'
import type { BoardThreadDisposition, BoardThreadSummary } from './threads.ts'
import { resolveCacheClonePath, unpinCheckpointRef } from './worktree.ts'

export const DEFAULT_CONSUMPTION_GRACE_MS = 60 * 60 * 1000
export const DEFAULT_IDLE_TTL_MS = 24 * 60 * 60 * 1000
export const DEFAULT_TRANSFER_PENDING_TTL_MS = 24 * 60 * 60 * 1000
export const DEFAULT_REAP_INTERVAL_MS = 5 * 60 * 1000
export const DEFAULT_RUNS_RETENTION_MS = 30 * 24 * 60 * 60 * 1000
export const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024
export const DEFAULT_LOG_ROTATIONS = 3
export const MAX_REAP_RETRY_ATTEMPTS = 5

const SETTLED_DISPOSITIONS: ReadonlySet<BoardThreadDisposition> = new Set([
  'accepted',
  'rejected',
  'canceled_by_coordinator',
  'canceled_externally',
])

export type ResourceLeaseState =
  | 'active'
  | 'retained'
  | 'transfer_pending'
  | 'reaping'

export interface LocalResourceManifest {
  readonly version: 1
  readonly resourceId: string
  readonly backend: DelegationTarget['backend']
  readonly targetKind: 'colleague' | 'saved_assignment'
  readonly targetName: string
  readonly projectName: string
  readonly workspaceMode: 'worktree' | 'required' | 'none'
  /** Retained checkout or scratch path owned by glade-board (omitted for 'required'). */
  readonly ownedPath?: string | undefined
  /** Additional prior-scratch paths owned by glade-board (e.g., codex scratch(prior)). */
  readonly auxiliaryPaths?: readonly string[] | undefined
  /** All runs/ directories referenced by this lineage (protects active lineage from runs/ GC). */
  readonly referencedRunDirs: readonly string[]
  /** Pinned bare-repo ref (refs/glade/checkpoints/<id>) and last verified tree/base OIDs. */
  readonly pinnedCheckpointRef?: string | undefined
  readonly lastBaseOid?: string | undefined
  readonly lastTreeOid?: string | undefined
  /** Unexported tree observed locally, separate from the pinned checkpoint. */
  readonly failedExportTreeOid?: string | undefined
  readonly hostHandle: {
    readonly nativeSessionId?: string | undefined
    readonly actionStore?: string | undefined
    readonly actionRef?: ActionRef | undefined
    readonly runDir: string
    readonly codexHome?: string | undefined
    readonly claudeDir?: string | undefined
  }
  readonly owner: {
    readonly threadId: string
    readonly assignmentId: string
    readonly attemptId: string
    readonly generation: number
    readonly leaseState: ResourceLeaseState
    readonly retainedAt?: string | undefined
    readonly consumedAt?: string | undefined
    readonly pendingSuccessorAssignmentId?: string | undefined
    readonly pendingProposalId?: string | undefined
    readonly transferPendingSince?: string | undefined
  }
  readonly reapRetry?:
    | {
        readonly attempts: number
        readonly nextRetryAt: string
        readonly lastError: string
      }
    | undefined
}

export interface ResourceTombstoneRecord {
  readonly version: 1
  readonly backend: DelegationTarget['backend']
  readonly nativeSessionId?: string | undefined
  readonly resourceId: string
  readonly threadId: string
  readonly disposedAt: string
  readonly hostDisposed: boolean
}

export function resourcesDir(rootDir: string): string {
  return join(rootDir, 'resources')
}

export function tombstonesDir(rootDir: string): string {
  return join(rootDir, 'tombstones')
}

export function tombstonesIndexPath(rootDir: string): string {
  return join(tombstonesDir(rootDir), 'index.jsonl')
}

function manifestPath(rootDir: string, resourceId: string): string {
  const safe = resourceId.replace(/[^a-zA-Z0-9_-]/g, '_')
  return join(resourcesDir(rootDir), `${safe}.json`)
}

function gcLockPath(rootDir: string): string {
  return join(resourcesDir(rootDir), '.gc.lock')
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as { readonly code?: unknown }).code === 'EPERM'
  }
}

/**
 * Shared advisory lock (`resources/.gc.lock`) serializing supervisor
 * `reapResources()` and manual `glade-board gc --apply`. Automatically
 * reclaims locks held by dead PIDs.
 */
export async function withResourceGcLock<T>(
  rootDir: string,
  fn: () => Promise<T>,
): Promise<
  { readonly acquired: true; readonly value: T } | { readonly acquired: false }
> {
  const dir = resourcesDir(rootDir)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const lockFile = gcLockPath(rootDir)

  const tryAcquire = async (): Promise<boolean> => {
    try {
      const fh = await open(lockFile, 'wx', 0o600)
      try {
        await fh.writeFile(
          JSON.stringify({
            pid: process.pid,
            acquiredAt: new Date().toISOString(),
          }),
          'utf8',
        )
      } finally {
        await fh.close()
      }
      return true
    } catch (err) {
      if ((err as { readonly code?: unknown }).code !== 'EEXIST') {
        throw err
      }
      try {
        const raw = await readFile(lockFile, 'utf8')
        const parsed = JSON.parse(raw) as { readonly pid?: unknown }
        if (typeof parsed.pid === 'number' && !isPidAlive(parsed.pid)) {
          await rm(lockFile, { force: true }).catch(() => undefined)
          return tryAcquire()
        }
      } catch {
        // Corrupt or disappearing lock file — leave to next tick.
      }
      return false
    }
  }

  if (!(await tryAcquire())) {
    return { acquired: false }
  }
  try {
    const value = await fn()
    return { acquired: true, value }
  } finally {
    await rm(lockFile, { force: true }).catch(() => undefined)
  }
}

async function writeManifestAtomic(
  rootDir: string,
  manifest: LocalResourceManifest,
): Promise<void> {
  const dir = resourcesDir(rootDir)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const target = manifestPath(rootDir, manifest.resourceId)
  const tmp = `${target}.${String(process.pid)}.${randomUUID().slice(0, 8)}.tmp`
  await writeFile(tmp, JSON.stringify(manifest, null, 2) + '\n', {
    mode: 0o600,
  })
  await rename(tmp, target)
}

export async function loadResourceManifest(
  rootDir: string,
  resourceId: string,
): Promise<LocalResourceManifest | null> {
  try {
    const raw = await readFile(manifestPath(rootDir, resourceId), 'utf8')
    const parsed = JSON.parse(raw) as Partial<LocalResourceManifest>
    if (
      parsed.version !== 1 ||
      typeof parsed.resourceId !== 'string' ||
      typeof parsed.backend !== 'string' ||
      !parsed.owner ||
      !parsed.hostHandle
    ) {
      return null
    }
    return parsed as LocalResourceManifest
  } catch {
    return null
  }
}

export async function listResourceManifests(
  rootDir: string,
): Promise<readonly LocalResourceManifest[]> {
  const dir = resourcesDir(rootDir)
  let entries: readonly string[]
  try {
    entries = (await readdir(dir)).sort()
  } catch {
    return []
  }
  const out: LocalResourceManifest[] = []
  for (const name of entries) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue
    const id = name.slice(0, -'.json'.length)
    const manifest = await loadResourceManifest(rootDir, id)
    if (manifest) out.push(manifest)
  }
  return out
}

export async function findResourceManifestBySession(
  rootDir: string,
  backend: DelegationTarget['backend'],
  nativeSessionId: string,
): Promise<LocalResourceManifest | null> {
  const manifests = await listResourceManifests(rootDir)
  return (
    manifests.find(
      (m) =>
        m.backend === backend &&
        m.hostHandle.nativeSessionId === nativeSessionId,
    ) ?? null
  )
}

export async function findResourceManifestByRunDir(
  rootDir: string,
  runDir: string,
): Promise<LocalResourceManifest | null> {
  const target = resolve(runDir)
  const manifests = await listResourceManifests(rootDir)
  return (
    manifests.find(
      (m) =>
        resolve(m.hostHandle.runDir) === target ||
        m.referencedRunDirs.some((d) => resolve(d) === target),
    ) ?? null
  )
}

export async function findResourceManifestForPredecessor(
  rootDir: string,
  lookup: {
    readonly priorRunDir?: string | undefined
    readonly actionStore?: string | undefined
    readonly ownedPath?: string | undefined
    readonly targetName?: string | undefined
  },
): Promise<LocalResourceManifest | null> {
  if (lookup.priorRunDir) {
    const byRun = await findResourceManifestByRunDir(
      rootDir,
      lookup.priorRunDir,
    )
    if (byRun) return byRun
  }
  const manifests = await listResourceManifests(rootDir)
  if (lookup.actionStore) {
    const targetStore = resolve(lookup.actionStore)
    const byStore = manifests.find(
      (m) =>
        m.hostHandle.actionStore &&
        resolve(m.hostHandle.actionStore) === targetStore &&
        (!lookup.targetName || m.targetName === lookup.targetName),
    )
    if (byStore) return byStore
  }
  if (lookup.ownedPath) {
    const targetOwned = resolve(lookup.ownedPath)
    const byOwned = manifests.find(
      (m) => m.ownedPath && resolve(m.ownedPath) === targetOwned,
    )
    if (byOwned) return byOwned
  }
  return null
}

export async function registerProvisionalResource(
  rootDir: string,
  input: {
    readonly resourceId?: string | undefined
    readonly backend: DelegationTarget['backend']
    readonly targetKind: 'colleague' | 'saved_assignment'
    readonly targetName: string
    readonly projectName: string
    readonly workspaceMode: 'worktree' | 'required' | 'none'
    readonly ownedPath?: string | undefined
    readonly auxiliaryPaths?: readonly string[] | undefined
    readonly referencedRunDirs: readonly string[]
    readonly pinnedCheckpointRef?: string | undefined
    readonly lastBaseOid?: string | undefined
    readonly lastTreeOid?: string | undefined
    readonly hostHandle: LocalResourceManifest['hostHandle']
    readonly threadId: string
    readonly assignmentId: string
    readonly attemptId: string
  },
): Promise<LocalResourceManifest> {
  const manifest: LocalResourceManifest = {
    version: 1,
    resourceId: input.resourceId ?? `res-${randomUUID()}`,
    backend: input.backend,
    targetKind: input.targetKind,
    targetName: input.targetName,
    projectName: input.projectName,
    workspaceMode: input.workspaceMode,
    ...(input.ownedPath ? { ownedPath: input.ownedPath } : {}),
    ...(input.auxiliaryPaths?.length
      ? { auxiliaryPaths: [...input.auxiliaryPaths] }
      : {}),
    referencedRunDirs: [...new Set(input.referencedRunDirs)],
    ...(input.pinnedCheckpointRef
      ? { pinnedCheckpointRef: input.pinnedCheckpointRef }
      : {}),
    ...(input.lastBaseOid ? { lastBaseOid: input.lastBaseOid } : {}),
    ...(input.lastTreeOid ? { lastTreeOid: input.lastTreeOid } : {}),
    hostHandle: input.hostHandle,
    owner: {
      threadId: input.threadId,
      assignmentId: input.assignmentId,
      attemptId: input.attemptId,
      generation: 1,
      leaseState: 'active',
    },
  }
  await writeManifestAtomic(rootDir, manifest)
  return manifest
}

/**
 * Generation-checked atomic update on a resource manifest. Returns `null` if
 * the manifest was already reaped or its generation changed concurrently.
 */
export async function updateResourceManifest(
  rootDir: string,
  resourceId: string,
  expectedGeneration: number,
  updater: (current: LocalResourceManifest) => LocalResourceManifest,
): Promise<LocalResourceManifest | null> {
  const current = await loadResourceManifest(rootDir, resourceId)
  if (!current || current.owner.generation !== expectedGeneration) {
    return null
  }
  const next = updater(current)
  await writeManifestAtomic(rootDir, next)
  return next
}

/**
 * Atomically transfer an existing warm resource from `retained | transfer_pending`
 * to an active successor attempt (`generation -> generation + 1`).
 */
export async function transferResourceToSuccessor(
  rootDir: string,
  resourceId: string,
  expectedGeneration: number,
  successor: {
    readonly threadId: string
    readonly assignmentId: string
    readonly attemptId: string
    readonly runDir: string
    readonly auxiliaryPaths?: readonly string[] | undefined
  },
): Promise<LocalResourceManifest | null> {
  return updateResourceManifest(
    rootDir,
    resourceId,
    expectedGeneration,
    (m) => {
      if (m.owner.leaseState === 'reaping') {
        return m
      }
      const referencedRunDirs = [
        ...new Set([...m.referencedRunDirs, successor.runDir]),
      ]
      const auxiliaryPaths = [
        ...new Set([
          ...(m.auxiliaryPaths ?? []),
          ...(successor.auxiliaryPaths ?? []),
        ]),
      ]
      return {
        ...m,
        ...(auxiliaryPaths.length > 0 ? { auxiliaryPaths } : {}),
        referencedRunDirs,
        hostHandle: {
          ...m.hostHandle,
          runDir: successor.runDir,
        },
        owner: {
          threadId: successor.threadId,
          assignmentId: successor.assignmentId,
          attemptId: successor.attemptId,
          generation: m.owner.generation + 1,
          leaseState: 'active',
        },
        reapRetry: undefined,
      }
    },
  )
}

/**
 * Remove a newly registered provisional manifest when an attempt settles as
 * `not_sent` before launching any host session, preventing handle-less
 * manifests from lingering in `resources/`.
 */
export async function discardProvisionalResource(
  rootDir: string,
  resourceId: string,
  expectedGeneration: number,
): Promise<boolean> {
  const current = await loadResourceManifest(rootDir, resourceId)
  if (!current || current.owner.generation !== expectedGeneration) {
    return false
  }
  await rm(manifestPath(rootDir, resourceId), { force: true }).catch(
    () => undefined,
  )
  return true
}

export type ResourceTransferPendingOwner =
  | string
  | { readonly successorAssignmentId: string }
  | { readonly pendingProposalId: string }

export async function markResourceTransferPending(
  rootDir: string,
  resourceId: string,
  expectedGeneration: number,
  target: ResourceTransferPendingOwner,
  nowIso: string,
): Promise<LocalResourceManifest | null> {
  const ownerPatch =
    typeof target === 'string'
      ? {
          pendingSuccessorAssignmentId: target,
          pendingProposalId: undefined,
        }
      : 'successorAssignmentId' in target
        ? {
            pendingSuccessorAssignmentId: target.successorAssignmentId,
            pendingProposalId: undefined,
          }
        : {
            pendingSuccessorAssignmentId: undefined,
            pendingProposalId: target.pendingProposalId,
          }
  return updateResourceManifest(
    rootDir,
    resourceId,
    expectedGeneration,
    (m) => ({
      ...m,
      owner: {
        ...m.owner,
        generation: m.owner.generation + 1,
        leaseState: 'transfer_pending',
        ...ownerPatch,
        transferPendingSince: nowIso,
      },
    }),
  )
}

export async function markResourceRetained(
  rootDir: string,
  resourceId: string,
  expectedGeneration: number,
  patch: {
    readonly retainedAt?: string | undefined
    readonly ownedPath?: string | undefined
    readonly pinnedCheckpointRef?: string | undefined
    readonly lastBaseOid?: string | undefined
    readonly lastTreeOid?: string | undefined
    readonly hostHandle?:
      | Partial<LocalResourceManifest['hostHandle']>
      | undefined
  } = {},
): Promise<LocalResourceManifest | null> {
  const retainedAt = patch.retainedAt ?? new Date().toISOString()
  return updateResourceManifest(
    rootDir,
    resourceId,
    expectedGeneration,
    (m) => ({
      ...m,
      ...(patch.ownedPath ? { ownedPath: patch.ownedPath } : {}),
      ...(patch.pinnedCheckpointRef
        ? { pinnedCheckpointRef: patch.pinnedCheckpointRef }
        : {}),
      ...(patch.lastBaseOid ? { lastBaseOid: patch.lastBaseOid } : {}),
      ...(patch.lastTreeOid ? { lastTreeOid: patch.lastTreeOid } : {}),
      hostHandle: {
        ...m.hostHandle,
        ...patch.hostHandle,
      },
      owner: {
        ...m.owner,
        leaseState: 'retained',
        retainedAt,
      },
    }),
  )
}

export async function appendResourceTombstone(
  rootDir: string,
  record: ResourceTombstoneRecord,
): Promise<void> {
  const dir = tombstonesDir(rootDir)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await appendFile(
    tombstonesIndexPath(rootDir),
    `${JSON.stringify(record)}\n`,
    {
      mode: 0o600,
    },
  )
}

export async function readResourceTombstones(
  rootDir: string,
): Promise<readonly ResourceTombstoneRecord[]> {
  try {
    const raw = await readFile(tombstonesIndexPath(rootDir), 'utf8')
    const out: ResourceTombstoneRecord[] = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        const parsed = JSON.parse(trimmed) as Partial<ResourceTombstoneRecord>
        if (
          parsed.version === 1 &&
          typeof parsed.backend === 'string' &&
          typeof parsed.resourceId === 'string'
        ) {
          out.push(parsed as ResourceTombstoneRecord)
        }
      } catch {
        // ignore corrupt line
      }
    }
    return out
  } catch {
    return []
  }
}

export interface ReapThreadInfo {
  readonly summary: BoardThreadSummary
  readonly consumedAt?: string | undefined
  /**
   * Bound warm `needs_followup` successor assignment ID on this thread (when
   * present and NOT a cold-start or cross-machine successor).
   */
  readonly pendingWarmSuccessorAssignmentId?: string | undefined
}

export interface ReapResourcesOptions {
  readonly rootDir: string
  readonly nowMs?: number | undefined
  readonly consumptionGraceMs?: number | undefined
  readonly idleTtlMs?: number | undefined
  readonly transferPendingTtlMs?: number | undefined
  readonly binaryPath?: string | undefined
  readonly startupRecovery?: boolean | undefined
  readonly loadBoardThreads: () => Promise<readonly ReapThreadInfo[] | null>
  readonly checkLiveness?:
    | ((
        handle: LocalResourceHandle,
        opts?: AdapterLivenessOptions,
      ) => Promise<LivenessState>)
    | undefined
  readonly disposeHostSession?:
    | ((
        handle: LocalResourceHandle,
        opts: AdapterDisposeOptions,
      ) => Promise<DisposeSessionResult>)
    | undefined
}

export interface ReapResourcesReport {
  readonly skippedLocked: boolean
  readonly boardConnected: boolean
  readonly scanned: number
  readonly reaped: number
  readonly transitionedTransferPending: number
  readonly retriedPartialFailure: number
  readonly skipped: number
}

function toResourceHandle(
  manifest: LocalResourceManifest,
): LocalResourceHandle {
  return {
    backend: manifest.backend,
    targetKind: manifest.targetKind,
    nativeSessionId: manifest.hostHandle.nativeSessionId,
    actionStore: manifest.hostHandle.actionStore,
    actionRef: manifest.hostHandle.actionRef,
    runDir: manifest.hostHandle.runDir,
    codexHome: manifest.hostHandle.codexHome,
    claudeDir: manifest.hostHandle.claudeDir,
  }
}

function isProtectedParentArchiveDir(
  candidatePath: string,
  referencedRunDirs: readonly string[],
): boolean {
  const resolvedCandidate = resolve(candidatePath)
  for (const runDir of referencedRunDirs) {
    const resolvedRun = resolve(runDir)
    const archiveParent = dirname(resolvedRun)
    if (
      resolvedCandidate === resolvedRun ||
      resolvedCandidate === archiveParent
    ) {
      return true
    }
  }
  return false
}

/**
 * Automated supervisor resource reaper enforcing RFC 0009's three lifecycle
 * windows, generation-checked atomic transitions, and strict teardown order:
 * Step A (liveness === 'stopped') -> Step B (host session first) ->
 * Step C (owned paths + pinned ref) -> Step D (independent tombstone).
 */
export async function reapResources(
  opts: ReapResourcesOptions,
): Promise<ReapResourcesReport> {
  const nowMs = opts.nowMs ?? Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const consumptionGraceMs =
    opts.consumptionGraceMs ?? DEFAULT_CONSUMPTION_GRACE_MS
  const idleTtlMs = opts.idleTtlMs ?? DEFAULT_IDLE_TTL_MS
  const transferPendingTtlMs =
    opts.transferPendingTtlMs ?? DEFAULT_TRANSFER_PENDING_TTL_MS

  const locked = await withResourceGcLock(opts.rootDir, async () => {
    const manifests = await listResourceManifests(opts.rootDir)
    const boardInfos = await opts.loadBoardThreads()
    const boardConnected = boardInfos !== null

    const byThreadId = new Map<string, ReapThreadInfo>()
    const childrenByParent = new Map<string, ReapThreadInfo[]>()
    if (boardInfos) {
      for (const info of boardInfos) {
        byThreadId.set(info.summary.threadId, info)
        const pred = info.summary.predecessorThreadId
        if (pred) {
          const list = childrenByParent.get(pred)
          if (list) list.push(info)
          else childrenByParent.set(pred, [info])
        }
      }
    }

    let reaped = 0
    let transitionedTransferPending = 0
    let retriedPartialFailure = 0
    let skipped = 0

    const runTeardown = async (
      manifest: LocalResourceManifest,
      expectedGeneration: number,
    ): Promise<void> => {
      const handle = toResourceHandle(manifest)
      const checkLivenessFn =
        opts.checkLiveness ?? PROVIDER_ADAPTERS[manifest.backend].checkLiveness
      const disposeFn =
        opts.disposeHostSession ??
        PROVIDER_ADAPTERS[manifest.backend].disposeHostSession

      // Step A: mandatory tri-state liveness gate ('stopped' only).
      if (manifest.owner.leaseState !== 'reaping') {
        const live = await checkLivenessFn(handle, {
          binaryPath: opts.binaryPath,
        })
        if (live !== 'stopped') {
          skipped += 1
          return
        }
        const entered = await updateResourceManifest(
          opts.rootDir,
          manifest.resourceId,
          expectedGeneration,
          (m) => ({
            ...m,
            owner: {
              ...m.owner,
              leaseState: 'reaping',
            },
          }),
        )
        if (!entered) {
          skipped += 1
          return
        }
      }

      // Step B: dispose host session FIRST before deleting workspace/scratch dirs.
      const disposed = await disposeFn(handle, {
        dryRun: false,
        allowRestartedProfile: true,
        binaryPath: opts.binaryPath,
      })

      const restoreLeaseState =
        manifest.owner.leaseState === 'transfer_pending'
          ? 'transfer_pending'
          : 'retained'
      if (disposed.outcome === 'partial_failure') {
        const attempts = (manifest.reapRetry?.attempts ?? 0) + 1
        const backoffMs = Math.min(
          60_000 * 2 ** Math.min(attempts, 6),
          60 * 60 * 1000,
        )
        await updateResourceManifest(
          opts.rootDir,
          manifest.resourceId,
          expectedGeneration,
          (m) => ({
            ...m,
            owner: {
              ...m.owner,
              leaseState: restoreLeaseState,
              ...(restoreLeaseState === 'retained' && !m.owner.retainedAt
                ? { retainedAt: nowIso }
                : {}),
            },
            reapRetry: {
              attempts,
              nextRetryAt: new Date(nowMs + backoffMs).toISOString(),
              lastError: disposed.detail ?? disposed.code ?? 'partial_failure',
            },
          }),
        )
        retriedPartialFailure += 1
        return
      }

      if (
        disposed.outcome === 'still_active' ||
        disposed.outcome === 'unverified' ||
        disposed.outcome === 'eligible'
      ) {
        await updateResourceManifest(
          opts.rootDir,
          manifest.resourceId,
          expectedGeneration,
          (m) => ({
            ...m,
            owner: {
              ...m.owner,
              leaseState: restoreLeaseState,
              ...(restoreLeaseState === 'retained' && !m.owner.retainedAt
                ? { retainedAt: nowIso }
                : {}),
            },
          }),
        )
        skipped += 1
        return
      }

      // Step C: remove glade-board-owned workspace/scratch paths and pinned ref.
      if (manifest.workspaceMode !== 'required' && manifest.ownedPath) {
        if (
          !isProtectedParentArchiveDir(
            manifest.ownedPath,
            manifest.referencedRunDirs,
          )
        ) {
          await rm(manifest.ownedPath, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 100,
          }).catch(() => undefined)
        }
      }
      for (const aux of manifest.auxiliaryPaths ?? []) {
        if (!isProtectedParentArchiveDir(aux, manifest.referencedRunDirs)) {
          await rm(aux, {
            recursive: true,
            force: true,
            maxRetries: 5,
            retryDelay: 100,
          }).catch(() => undefined)
        }
      }
      if (manifest.pinnedCheckpointRef) {
        const bareDir = resolveCacheClonePath(
          opts.rootDir,
          manifest.projectName,
        )
        if (existsSync(bareDir)) {
          await unpinCheckpointRef({
            bareDir,
            refName: manifest.pinnedCheckpointRef,
            binaryPath: opts.binaryPath,
          }).catch(() => undefined)
        }
      }

      // Step D: write independent tombstone and delete live manifest.
      await appendResourceTombstone(opts.rootDir, {
        version: 1,
        backend: manifest.backend,
        ...(manifest.hostHandle.nativeSessionId
          ? { nativeSessionId: manifest.hostHandle.nativeSessionId }
          : {}),
        resourceId: manifest.resourceId,
        threadId: manifest.owner.threadId,
        disposedAt: nowIso,
        hostDisposed:
          disposed.outcome === 'disposed' || disposed.outcome === 'not_found',
      })
      await rm(manifestPath(opts.rootDir, manifest.resourceId), {
        force: true,
      }).catch(() => undefined)
      reaped += 1
    }

    for (const manifest of manifests) {
      if (manifest.targetKind === 'saved_assignment') {
        skipped += 1
        continue
      }
      if (manifest.reapRetry) {
        if (manifest.reapRetry.attempts >= MAX_REAP_RETRY_ATTEMPTS) {
          skipped += 1
          continue
        }
        const nextAt = Date.parse(manifest.reapRetry.nextRetryAt)
        if (Number.isFinite(nextAt) && nowMs < nextAt) {
          skipped += 1
          continue
        }
      }

      const expectedGeneration = manifest.owner.generation

      // Idempotent crash recovery: finish any manifest interrupted mid-reap.
      if (manifest.owner.leaseState === 'reaping') {
        await runTeardown(manifest, expectedGeneration)
        continue
      }

      // Startup recovery: transition crashed 'active' manifests whose backend
      // is confirmed stopped into 'retained' so normal TTL/settlement rules apply.
      if (manifest.owner.leaseState === 'active') {
        if (opts.startupRecovery) {
          const checkLivenessFn =
            opts.checkLiveness ??
            PROVIDER_ADAPTERS[manifest.backend].checkLiveness
          const live = await checkLivenessFn(toResourceHandle(manifest), {
            binaryPath: opts.binaryPath,
          })
          if (live === 'stopped') {
            await markResourceRetained(
              opts.rootDir,
              manifest.resourceId,
              expectedGeneration,
              { retainedAt: nowIso },
            )
          }
        }
        skipped += 1
        continue
      }

      // Fail closed when Board state is unreachable.
      if (!boardConnected) {
        skipped += 1
        continue
      }

      if (manifest.owner.leaseState === 'transfer_pending') {
        const sinceMs = manifest.owner.transferPendingSince
          ? Date.parse(manifest.owner.transferPendingSince)
          : NaN
        if (
          Number.isFinite(sinceMs) &&
          nowMs - sinceMs >= transferPendingTtlMs
        ) {
          await runTeardown(manifest, expectedGeneration)
        } else {
          skipped += 1
        }
        continue
      }

      const info = byThreadId.get(manifest.owner.threadId)
      if (!info) {
        // Thread missing from Board: reap only if retainedAt exceeds idleTtlMs.
        const retainedMs = manifest.owner.retainedAt
          ? Date.parse(manifest.owner.retainedAt)
          : NaN
        if (Number.isFinite(retainedMs) && nowMs - retainedMs >= idleTtlMs) {
          await runTeardown(manifest, expectedGeneration)
        } else {
          skipped += 1
        }
        continue
      }

      // Check for bound warm needs_followup successor review -> transfer_pending!
      if (info.pendingWarmSuccessorAssignmentId) {
        await markResourceTransferPending(
          opts.rootDir,
          manifest.resourceId,
          expectedGeneration,
          info.pendingWarmSuccessorAssignmentId,
          nowIso,
        )
        transitionedTransferPending += 1
        continue
      }

      // Check transitive linked children: any unsettled child blocks reaping.
      const descendants: ReapThreadInfo[] = []
      const visited = new Set<string>([manifest.owner.threadId])
      const queue = [manifest.owner.threadId]
      while (queue.length > 0) {
        const cur = queue.shift()!
        for (const child of childrenByParent.get(cur) ?? []) {
          if (!visited.has(child.summary.threadId)) {
            visited.add(child.summary.threadId)
            descendants.push(child)
            queue.push(child.summary.threadId)
          }
        }
      }
      const hasActiveDescendant = descendants.some(
        (d) => !SETTLED_DISPOSITIONS.has(d.summary.disposition),
      )
      if (hasActiveDescendant) {
        skipped += 1
        continue
      }

      const disp = info.summary.disposition
      if (
        disp === 'cancellation_pending' ||
        info.summary.state === 'ready' ||
        info.summary.state === 'claimed'
      ) {
        skipped += 1
        continue
      }

      let eligible = false
      if (
        SETTLED_DISPOSITIONS.has(disp) ||
        (disp === 'worker_failed' && info.summary.state === 'failed')
      ) {
        eligible = true
      } else if (disp === 'consumed') {
        const consumedMs = Date.parse(
          info.consumedAt ??
            manifest.owner.consumedAt ??
            info.summary.updatedAt,
        )
        if (
          Number.isFinite(consumedMs) &&
          nowMs - consumedMs >= consumptionGraceMs
        ) {
          eligible = true
        }
      } else {
        const retainedMs = Date.parse(
          manifest.owner.retainedAt ?? info.summary.updatedAt,
        )
        if (Number.isFinite(retainedMs) && nowMs - retainedMs >= idleTtlMs) {
          eligible = true
        }
      }

      if (!eligible) {
        skipped += 1
        continue
      }

      await runTeardown(manifest, expectedGeneration)
    }

    return {
      skippedLocked: false,
      boardConnected,
      scanned: manifests.length,
      reaped,
      transitionedTransferPending,
      retriedPartialFailure,
      skipped,
    }
  })

  if (!locked.acquired) {
    return {
      skippedLocked: true,
      boardConnected: false,
      scanned: 0,
      reaped: 0,
      transitionedTransferPending: 0,
      retriedPartialFailure: 0,
      skipped: 0,
    }
  }
  return locked.value
}

// --- Bounded local disk GC (runs/, git-cache/, and FD-safe log rotation) ---

async function dirSizeBytes(dirPath: string): Promise<number> {
  let total = 0
  let entries: readonly string[]
  try {
    entries = await readdir(dirPath)
  } catch {
    return 0
  }
  for (const name of entries) {
    const full = join(dirPath, name)
    try {
      const st = await stat(full)
      if (st.isDirectory()) total += await dirSizeBytes(full)
      else total += st.size
    } catch {
      // ignore vanishing files
    }
  }
  return total
}

/**
 * FD-safe copytruncate log rotation so files redirected by launchd
 * (`supervisor.stdout.log` / `supervisor.stderr.log`) or `local.ts`
 * (`board.log`) release disk space without breaking open file descriptors.
 */
export async function rotateLogFileIfOversized(
  logPath: string,
  maxBytes = DEFAULT_MAX_LOG_BYTES,
  keep = DEFAULT_LOG_ROTATIONS,
): Promise<boolean> {
  let size: number
  try {
    size = (await stat(logPath)).size
  } catch {
    return false
  }
  if (size <= maxBytes) return false

  for (let i = keep; i >= 1; i -= 1) {
    const dst = `${logPath}.${String(i)}`
    const src = i === 1 ? logPath : `${logPath}.${String(i - 1)}`
    if (!existsSync(src)) continue
    if (i === 1) {
      await copyFile(src, dst)
      await truncate(src, 0)
    } else {
      await rename(src, dst).catch(() => undefined)
    }
  }
  return true
}

export interface PruneLocalStorageOptions {
  readonly rootDir: string
  readonly nowMs?: number | undefined
  readonly runsRetentionMs?: number | undefined
  readonly maxRunsBytes?: number | undefined
  readonly maxGitCacheBytes?: number | undefined
  readonly maxLogBytes?: number | undefined
}

export interface PruneLocalStorageReport {
  readonly prunedRuns: number
  readonly prunedGitCaches: number
  readonly rotatedLogs: number
}

export async function pruneLocalStorage(
  opts: PruneLocalStorageOptions,
): Promise<PruneLocalStorageReport> {
  const nowMs = opts.nowMs ?? Date.now()
  const runsRetentionMs = opts.runsRetentionMs ?? DEFAULT_RUNS_RETENTION_MS
  const maxRunsBytes = opts.maxRunsBytes ?? 1024 * 1024 * 1024
  const maxGitCacheBytes = opts.maxGitCacheBytes ?? 2 * 1024 * 1024 * 1024
  const maxLogBytes = opts.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES

  const manifests = await listResourceManifests(opts.rootDir)
  const protectedRunRoots = new Set<string>()
  const activeProjects = new Set<string>()
  for (const m of manifests) {
    activeProjects.add(m.projectName.toLowerCase().replace(/[^a-z0-9_-]/g, '-'))
    for (const refDir of m.referencedRunDirs) {
      const abs = resolve(refDir)
      protectedRunRoots.add(abs)
      protectedRunRoots.add(dirname(abs))
      protectedRunRoots.add(dirname(dirname(abs)))
    }
    if (m.hostHandle.actionStore) {
      const absStore = resolve(m.hostHandle.actionStore)
      protectedRunRoots.add(absStore)
      protectedRunRoots.add(dirname(absStore))
    }
  }

  // 1. Prune aged or oversized settled `runs/` directories without touching
  //    any directory referenced by a live manifest.
  let prunedRuns = 0
  const runsRoot = join(opts.rootDir, 'runs')
  interface RunCandidate {
    readonly path: string
    readonly mtimeMs: number
    readonly bytes: number
  }
  const runCandidates: RunCandidate[] = []
  try {
    const entries = await readdir(runsRoot)
    for (const name of entries) {
      if (name === 'threads') continue
      const full = resolve(join(runsRoot, name))
      if (protectedRunRoots.has(full)) continue
      try {
        const st = await stat(full)
        if (!st.isDirectory()) continue
        runCandidates.push({
          path: full,
          mtimeMs: st.mtimeMs,
          bytes: await dirSizeBytes(full),
        })
      } catch {
        // skip
      }
    }
    const threadsDir = join(runsRoot, 'threads')
    if (existsSync(threadsDir)) {
      for (const name of await readdir(threadsDir)) {
        const full = resolve(join(threadsDir, name))
        if (protectedRunRoots.has(full)) continue
        try {
          const st = await stat(full)
          if (!st.isDirectory()) continue
          runCandidates.push({
            path: full,
            mtimeMs: st.mtimeMs,
            bytes: await dirSizeBytes(full),
          })
        } catch {
          // skip
        }
      }
    }
  } catch {
    // runs/ absent
  }

  runCandidates.sort((a, b) => a.mtimeMs - b.mtimeMs)
  let totalRunBytes = runCandidates.reduce((sum, c) => sum + c.bytes, 0)
  for (const cand of runCandidates) {
    const expired = nowMs - cand.mtimeMs >= runsRetentionMs
    const overBudget = totalRunBytes > maxRunsBytes
    if (!expired && !overBudget) continue
    await rm(cand.path, { recursive: true, force: true }).catch(() => undefined)
    totalRunBytes -= cand.bytes
    prunedRuns += 1
  }

  // 2. Bounded `git-cache/` maintenance + LRU eviction for unpinned, inactive repos.
  let prunedGitCaches = 0
  const gitCacheRoot = join(opts.rootDir, 'git-cache')
  interface CacheCandidate {
    readonly path: string
    readonly slug: string
    readonly mtimeMs: number
    readonly bytes: number
    readonly pinned: boolean
  }
  const cacheCandidates: CacheCandidate[] = []
  try {
    for (const name of await readdir(gitCacheRoot)) {
      if (!name.endsWith('.git')) continue
      const full = join(gitCacheRoot, name)
      const slug = name.slice(0, -'.git'.length)
      try {
        const st = await stat(full)
        if (!st.isDirectory()) continue
        const refsRes = await runSubprocess(
          'git',
          ['--git-dir', full, 'for-each-ref', 'refs/glade/checkpoints/'],
          { env: process.env },
        )
        const hasPins = refsRes.code === 0 && refsRes.stdout.trim().length > 0
        cacheCandidates.push({
          path: full,
          slug,
          mtimeMs: st.mtimeMs,
          bytes: await dirSizeBytes(full),
          pinned: hasPins || activeProjects.has(slug),
        })
      } catch {
        // skip
      }
    }
  } catch {
    // git-cache/ absent
  }

  cacheCandidates.sort((a, b) => a.mtimeMs - b.mtimeMs)
  let totalCacheBytes = cacheCandidates.reduce((sum, c) => sum + c.bytes, 0)
  if (totalCacheBytes > maxGitCacheBytes) {
    // First pass: run `git gc --prune=now` (pinned refs remain reachable).
    for (const cand of cacheCandidates) {
      await runSubprocess(
        'git',
        ['--git-dir', cand.path, 'gc', '--prune=now'],
        {
          env: process.env,
        },
      ).catch(() => undefined)
    }
    totalCacheBytes = 0
    for (const cand of cacheCandidates) {
      totalCacheBytes += await dirSizeBytes(cand.path)
    }
    // Second pass: evict LRU unpinned & inactive bare clones if still over cap.
    for (const cand of cacheCandidates) {
      if (totalCacheBytes <= maxGitCacheBytes) break
      if (cand.pinned) continue
      const currentSize = await dirSizeBytes(cand.path)
      await rm(cand.path, { recursive: true, force: true }).catch(
        () => undefined,
      )
      totalCacheBytes -= currentSize
      prunedGitCaches += 1
    }
  }

  // 3. Size-bounded FD-safe rotation for supervisor & local board logs.
  let rotatedLogs = 0
  for (const logName of [
    'supervisor.log',
    'supervisor.stdout.log',
    'supervisor.stderr.log',
    'board.log',
  ]) {
    if (
      await rotateLogFileIfOversized(join(opts.rootDir, logName), maxLogBytes)
    ) {
      rotatedLogs += 1
    }
  }

  return { prunedRuns, prunedGitCaches, rotatedLogs }
}
