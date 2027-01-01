import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { DesktopBroker } from '@gladeai/glade-board-protocol/desktop'
import {
  SESSIONS_RPC_CHANNEL,
  type SessionRef,
  type SessionRegistry,
  type SessionSummary,
} from '@gladeai/glade-board-protocol/sessions'
import { sweepAhpReconciliation } from './ahp-reconciliation.ts'
import {
  DesktopControlIpcError,
  type SupervisorDrainInput,
  type SupervisorDrainResult,
} from './desktop-ipc.ts'
import { DesktopRuntimeHost } from './desktop-runtime.ts'
import { createBoardHandleControlPoster } from './desktop-wal.ts'
import { BoardMcpHub } from './mcp-hub.ts'
import {
  createAgentDelegationExecutor,
  resolveWorkerWorkspace,
  runAgentDelegationDoctor,
  type DoctorDesktopHealth,
  type DoctorReport,
  type DoctorTargetHealth,
} from './executor.ts'
import {
  executeFleetUpdate,
  findPendingFleetUpdate,
  FLEET_UPDATE_RESTART_EXIT_CODE,
  postFleetUpdateStatus,
  type FleetUpdateDirective,
} from './fleet.ts'
import {
  createVercelBoardHandle,
  ensureCollaborationSchemas,
  toBoardClaim,
} from './index.ts'
import { resolveManagedInstallPaths } from './install.ts'
import { connectBoardAtUrl, resolveLocalBoardPaths } from './local.ts'
import { discoverAutomations } from './plan-config.ts'
import { PlanControlHub } from './plan-control.ts'
import {
  createAutomationWorktreePreparer,
  createLocalPlanAgentExecutor,
} from './plan-executor.ts'
import {
  LocalProposalNonceStore,
  resolveAutomationRepoDir,
  runPlanSchedulerTick,
  sweepAutomationClaims,
  WallClockWakeDetector,
  type AutomationAgentTurnInput,
  type AutomationAgentTurnOutput,
} from './plan-runner.ts'
import { createBoardHandlePlanPoster } from './plan-wal.ts'
import { readBoardProjectPolicies } from './policies.ts'
import {
  DEFAULT_PRESENCE_TTL_MS,
  defaultMachineId,
  publishWorkerPresence,
  toWorkerDesktopPresence,
} from './presence.ts'
import {
  DEFAULT_REAP_INTERVAL_MS,
  pruneLocalStorage,
  reapResources,
} from './resources.ts'
import { syncBoardServiceRegistration } from './service.ts'
import { listBoardThreads } from './threads.ts'
import {
  createSessionRegistry,
  DEFAULT_SESSION_PRESENCE_MIN_PUBLISH_INTERVAL_MS,
  handlePendingSessionRpcRequests,
  publishMachineSessionPresence,
  publishSessionPresenceTombstone,
  watchSessions,
  type SessionWatchEvent,
  type WatchSessionsOptions,
} from './sessions.ts'
import {
  loadTargetsConfig,
  type DelegationTarget,
  type SessionSharingConfig,
  type TargetsConfig,
} from './targets.ts'
import { createWorkerPoller } from './worker-polling.ts'
import {
  createFileClaimStore,
  runWorkerTask,
  sweepPersistedClaims,
  type DelegationExecutor,
} from './worker.ts'

export const SUPERVISOR_REPROBE_INTERVAL_MS = 120_000
export const DOCTOR_PROBE_TIMEOUT_MS = 45_000
export const SESSION_RPC_FALLBACK_INTERVAL_MS = 60_000
export const DEFAULT_WORKER_CONCURRENCY = 3
export const MAX_WORKER_CONCURRENCY = 16
export const DELEGATION_FALLBACK_POLL_MS = 15_000
export const DELEGATION_NO_SSE_POLL_MS = 2_000
const MISSING_WORKSPACE_COOLDOWN_MS = 15_000
const WRONG_MACHINE_COOLDOWN_MS = 5 * 60_000
/**
 * Consecutive unready `glade-worker doctor` probes required before draining a
 * previously healthy active worker (except explicit `provider_unconfigured`,
 * which drains immediately). Avoids tearing down all workers on a single
 * transient probe flake.
 */
export const DOCTOR_UNREADY_DRAIN_THRESHOLD = 3

interface ReadyTaskPreflight {
  readonly projectName?: string | undefined
  readonly workspace?: string | undefined
  readonly workspaceMode?: 'required' | 'none' | 'worktree' | undefined
  readonly machine?: string | undefined
  readonly targetProfile?: string | undefined
}

function parseAssignmentPreflightData(raw: unknown): ReadyTaskPreflight {
  if (typeof raw !== 'object' || raw === null) return {}
  const data = raw as {
    readonly project?: {
      readonly name?: unknown
      readonly workspace?: unknown
      readonly workspaceMode?: unknown
    }
    readonly target?: {
      readonly profile?: unknown
      readonly constraints?: {
        readonly machine?: unknown
      }
    }
  }
  const mode = data.project?.workspaceMode
  return {
    projectName:
      typeof data.project?.name === 'string' ? data.project.name : undefined,
    workspace:
      typeof data.project?.workspace === 'string'
        ? data.project.workspace
        : undefined,
    workspaceMode:
      mode === 'worktree' || mode === 'none' || mode === 'required'
        ? mode
        : undefined,
    machine:
      typeof data.target?.constraints?.machine === 'string'
        ? data.target.constraints.machine
        : undefined,
    targetProfile:
      typeof data.target?.profile === 'string'
        ? data.target.profile
        : undefined,
  }
}

function extractReadyTaskPreflight(msg: {
  readonly blocks?: unknown
  readonly text?: unknown
}): ReadyTaskPreflight {
  if (Array.isArray(msg.blocks)) {
    for (const b of msg.blocks as readonly {
      readonly schema?: unknown
      readonly data?: unknown
    }[]) {
      if (
        b.schema === 'glade.assignment' &&
        typeof b.data === 'object' &&
        b.data !== null
      ) {
        return parseAssignmentPreflightData(b.data)
      }
    }
  }
  // Fallback when tasks.list() omits parsed blocks and returns only raw message text.
  if (typeof msg.text === 'string' && msg.text.includes('glade.assignment@')) {
    const match = msg.text.match(
      /```json#glade\.assignment@\d+\s*\r?\n([\s\S]*?)\r?\n```/,
    )
    if (match?.[1]) {
      try {
        return parseAssignmentPreflightData(JSON.parse(match[1]))
      } catch {
        // Ignore malformed fenced JSON and let claim-time validation handle it.
      }
    }
  }
  return {}
}

function taskMatchesProfile(
  taskFor: string | null | undefined,
  assignmentProfile: string | undefined,
  workerProfile: string,
): boolean {
  if (typeof taskFor === 'string' && taskFor.length > 0) {
    return taskFor === workerProfile || taskFor.endsWith(`+${workerProfile}`)
  }
  if (assignmentProfile && assignmentProfile.length > 0) {
    return assignmentProfile === workerProfile
  }
  return true
}

function isBenignClaimRaceError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const rec = err as { readonly status?: unknown; readonly code?: unknown }
  if (rec.status === 409) return true
  if (typeof rec.code === 'string') {
    const code = rec.code.toLowerCase()
    return (
      code === 'already_claimed' ||
      code === 'claim_lost' ||
      code === 'not_ready' ||
      code === 'task_finished' ||
      code === 'task_waiting' ||
      code === 'not_found'
    )
  }
  return false
}

function clampConcurrency(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_WORKER_CONCURRENCY
  }
  return Math.max(1, Math.min(MAX_WORKER_CONCURRENCY, Math.floor(value)))
}

function normalizeWorkspaceLockKey(dirPath: string): string {
  return process.platform === 'win32' ? dirPath.toLowerCase() : dirPath
}

function logInfo(message: string): void {
  console.log(`${new Date().toISOString()} ${message}`)
}

function logError(message: string): void {
  console.error(`${new Date().toISOString()} ${message}`)
}

export interface ActiveWorkerHandle {
  readonly configHash: string
  readonly drain: () => void
  readonly abort: () => void
  readonly done: Promise<void>
}

export interface ReconcileSupervisorState {
  machineName?: string | undefined
  lastConfig?: TargetsConfig | undefined
  sessionShare: SessionSharingConfig['share']
  sessionAgentReads: NonNullable<SessionSharingConfig['agentReads']>
  doctorTargets: DoctorTargetHealth[]
  doctorDesktop?: DoctorDesktopHealth | undefined
  doctorVersion: string | undefined
  localProjects: readonly string[]
  reconcileInFlight: boolean
}

export interface RunSupervisedWorkersOptions {
  readonly boardUrl: string
  readonly rootDir?: string | undefined
  readonly configPath: string
  readonly binaryPath: string
  readonly channel: string
  readonly boardVersion?: string | undefined
  readonly targetFilter?: string | undefined
  /**
   * Default maximum concurrent tasks per target when a target does not set
   * `concurrency` in `targets.toml`. Defaults to `DEFAULT_WORKER_CONCURRENCY` (3).
   */
  readonly defaultConcurrency?: number | undefined
  readonly once?: boolean | undefined
  readonly skipDoctor?: boolean | undefined
  readonly reprobeIntervalMs?: number | undefined
  readonly doctorTimeoutMs?: number | undefined
  /**
   * Consecutive unready doctor probes required before draining an active
   * worker (defaults to `DOCTOR_UNREADY_DRAIN_THRESHOLD = 3`; explicit
   * `provider_unconfigured` and removed targets still drain immediately).
   */
  readonly unreadyDrainThreshold?: number | undefined
  /**
   * Slow safety fallback timer for `sessions/rpc` in case an SSE stream drops
   * before reconnecting. Defaults to `SESSION_RPC_FALLBACK_INTERVAL_MS` (60s).
   */
  readonly rpcFallbackIntervalMs?: number | undefined
  /**
   * Minimum interval between `sessions/presence` publishes triggered by watch
   * bursts. Defaults to `DEFAULT_SESSION_PRESENCE_MIN_PUBLISH_INTERVAL_MS` (15s).
   */
  readonly sessionPresenceMinPublishIntervalMs?: number | undefined
  /** Optional session registry override for deterministic testing. */
  readonly sessionRegistry?: SessionRegistry | undefined
  /**
   * Optional session watch stream override for deterministic testing. When
   * `sessionRegistry` is omitted, the supervisor drives session presence from
   * `watchSessions` (snapshot bootstrap + live deltas) instead of polling
   * `listSessions()`.
   */
  readonly watchSessions?: (
    opts: WatchSessionsOptions,
  ) => AsyncIterable<SessionWatchEvent>
  /**
   * Optional graceful drain signal: when aborted, stops claiming new tasks
   * immediately and waits for any in-flight provider turns to finish posting
   * verdicts before returning cleanly. `signal` remains the hard-abort signal.
   */
  readonly drainSignal?: AbortSignal | undefined
  readonly signal: AbortSignal
  /**
   * Disable polling `delegation/control` for owner-authenticated fleet updates.
   * Defaults to enabled when running under `glade-board up`.
   */
  readonly disableFleetUpdate?: boolean | undefined
  /** Optional dependency hooks for deterministic testing. */
  readonly loadConfig?: (configPath: string) => Promise<TargetsConfig>
  readonly runDoctor?: (opts: {
    readonly binaryPath: string
    readonly configPath: string
    readonly signal: AbortSignal
  }) => Promise<DoctorReport>
  readonly createExecutor?: (opts: {
    readonly target: DelegationTarget
    readonly onProviderDegraded: (reason: string, remediation: string) => void
  }) => DelegationExecutor
  /** Optional hook overriding the fleet-update executor in tests. */
  readonly applyFleetUpdate?: (directive: FleetUpdateDirective) => Promise<{
    readonly ok: boolean
    readonly version?: string
    readonly error?: string
  }>
  /** Optional desktop runtime host or broker factory override for tests. */
  readonly desktopHost?: DesktopRuntimeHost | undefined
  readonly loadDesktopBroker?: (() => Promise<DesktopBroker>) | undefined
  /** Optional RFC 0011 Plan automation scheduler configuration. */
  readonly planScheduler?:
    | {
        readonly enabled?: boolean | undefined
        readonly tickIntervalMs?: number | undefined
        readonly nonceStore?: LocalProposalNonceStore | undefined
        readonly controlHub?: PlanControlHub | undefined
        readonly agentExecutor?: (
          input: AutomationAgentTurnInput,
        ) => Promise<AutomationAgentTurnOutput>
      }
    | undefined
}

export interface RunSupervisedWorkersResult {
  readonly restartRequested?: boolean | undefined
  readonly updatedToVersion?: string | undefined
}

/**
 * Supervise all ready local delegation workers against a local or hosted Board:
 * - Reconciles persisted claims from prior crashes on startup.
 * - Periodically re-probes `glade-worker doctor` and refreshes TTL-bounded
 *   presence heartbeats.
 * - Starts newly ready targets, drains degraded/removed/changed targets without
 *   aborting in-flight turns, and isolates per-worker claim/network errors.
 */
export async function runSupervisedWorkers(
  opts: RunSupervisedWorkersOptions,
): Promise<RunSupervisedWorkersResult> {
  const { raw } = connectBoardAtUrl(opts.boardUrl)
  const handle = createVercelBoardHandle(raw)
  const paths = resolveLocalBoardPaths(opts.rootDir)
  const claimStore = createFileClaimStore(join(paths.rootDir, 'claims'))
  const machineId = defaultMachineId()
  const loadConfig = opts.loadConfig ?? loadTargetsConfig
  const runDoctor =
    opts.runDoctor ??
    ((d) =>
      runAgentDelegationDoctor({
        binaryPath: d.binaryPath,
        configPath: d.configPath,
        signal: d.signal,
      }))
  const reprobeIntervalMs =
    opts.reprobeIntervalMs ?? SUPERVISOR_REPROBE_INTERVAL_MS
  const doctorTimeoutMs = opts.doctorTimeoutMs ?? DOCTOR_PROBE_TIMEOUT_MS
  const unreadyDrainThreshold = Math.max(
    1,
    opts.unreadyDrainThreshold ?? DOCTOR_UNREADY_DRAIN_THRESHOLD,
  )

  const activeWorkers = new Map<string, ActiveWorkerHandle>()
  // Replaced or removed loops still own claims until their last turn settles.
  const workerLoops = new Set<
    ActiveWorkerHandle & {
      target: string
      inFlight: Map<string, Promise<void>>
    }
  >()
  const activeTasks = () =>
    [...workerLoops].flatMap(({ target, inFlight }) =>
      [...inFlight.keys()].map((threadId) => ({ threadId, target })),
    )
  const consecutiveUnreadyCounts = new Map<string, number>()
  const lastReadyHealth = new Map<string, DoctorTargetHealth>()
  // Machine-wide mutual exclusion for direct (non-worktree) tasks targeting
  // the exact same local checkout directory, plus dedupe of in-flight task IDs.
  const activeDirectWorkspaces = new Map<string, string>()
  const inFlightTaskIds = new Set<string>()
  const workerWakers = new Set<() => void>()
  let delegationEventsCtrl: AbortController | null = null
  let delegationEventsLive = false

  // The ready query has no `for` filter. Share it, then match locally and
  // perform each claim through the matching profile's own scoped client.
  const polling = createWorkerPoller(() =>
    raw.tasks.list({
      channel: opts.channel,
      state: 'ready',
      limit: 30,
    }),
  )
  const wakeAllWorkers = () => {
    polling.invalidate()
    for (const wake of workerWakers) {
      try {
        wake()
      } catch {
        // ignore individual waker errors
      }
    }
  }

  const resolveDirectWorkspaceLockKey = async (
    preflight: ReadyTaskPreflight,
  ): Promise<string | null> => {
    if (
      preflight.workspaceMode === 'worktree' ||
      preflight.workspaceMode === 'none' ||
      !preflight.projectName
    ) {
      return null
    }
    const res = await resolveWorkerWorkspace({
      projectName: preflight.projectName,
      assignmentWorkspace: preflight.workspace,
      workspaceMode: preflight.workspaceMode,
      localConfig: state.lastConfig,
      configPath: opts.configPath,
    }).catch(() => null)
    if (!res?.ok) return null
    const canonical = await realpath(res.workspace).catch(() => res.workspace)
    return normalizeWorkspaceLockKey(canonical)
  }

  const stopDelegationEventsWatcher = () => {
    delegationEventsLive = false
    if (delegationEventsCtrl) {
      delegationEventsCtrl.abort()
      delegationEventsCtrl = null
    }
  }

  const startDelegationEventsWatcher = () => {
    if (
      delegationEventsCtrl ||
      opts.once ||
      opts.signal.aborted ||
      opts.drainSignal?.aborted ||
      pendingFleetUpdate ||
      typeof raw.events !== 'function'
    ) {
      return
    }
    const ctrl = new AbortController()
    delegationEventsCtrl = ctrl
    void (async () => {
      let backoffMs = 1_000
      try {
        while (
          !ctrl.signal.aborted &&
          !opts.signal.aborted &&
          !opts.drainSignal?.aborted &&
          !pendingFleetUpdate
        ) {
          try {
            for await (const event of raw.events(
              { channel: opts.channel },
              {
                signal: ctrl.signal,
                onState: (streamState) => {
                  delegationEventsLive = streamState === 'live'
                  if (streamState === 'live') {
                    backoffMs = 1_000
                    wakeAllWorkers()
                  }
                },
              },
            )) {
              if (ctrl.signal.aborted) break
              const type = (event as { readonly type?: string }).type
              if (
                type === 'task.created' ||
                type === 'task.ready' ||
                type === 'task.released' ||
                type === 'task.expired' ||
                type === 'task.assigned' ||
                type === 'task.reopened' ||
                type === 'task.unblocked'
              ) {
                wakeAllWorkers()
              } else if (type === 'message.posted') {
                const re = (
                  event as {
                    readonly message?: { readonly re?: string | null }
                  }
                ).message?.re
                if (re === null || re === undefined) {
                  wakeAllWorkers()
                }
              }
            }
          } catch (err) {
            polling.observe(err)
            // Stream closed or errored; reconnect with backoff while fallback polling stays active.
          } finally {
            delegationEventsLive = false
          }
          if (ctrl.signal.aborted || opts.signal.aborted) break
          await new Promise<void>((resolve) => {
            const onAbort = () => {
              clearTimeout(t)
              resolve()
            }
            const t = setTimeout(() => {
              ctrl.signal.removeEventListener('abort', onAbort)
              resolve()
            }, backoffMs)
            ctrl.signal.addEventListener('abort', onAbort, { once: true })
          })
          backoffMs = Math.min(backoffMs * 2, 30_000)
        }
      } finally {
        delegationEventsLive = false
        if (delegationEventsCtrl === ctrl) {
          delegationEventsCtrl = null
        }
      }
    })()
  }
  const state: ReconcileSupervisorState = {
    sessionShare: 'off',
    sessionAgentReads: 'off',
    doctorTargets: [],
    doctorDesktop: undefined,
    doctorVersion: undefined,
    localProjects: [],
    reconcileInFlight: false,
  }
  const planNonceStore =
    opts.planScheduler?.controlHub?.nonceStore ??
    opts.planScheduler?.nonceStore ??
    new LocalProposalNonceStore()
  const effectivePlanAgentExecutor =
    opts.planScheduler?.agentExecutor ??
    createLocalPlanAgentExecutor({
      binaryPath: opts.binaryPath,
      configPath: opts.configPath,
      getTargetsConfig: () => state.lastConfig,
    })
  const ownsPlanHub = !opts.planScheduler?.controlHub
  const planControlHub =
    opts.planScheduler?.controlHub ??
    new PlanControlHub({
      rootDir: paths.rootDir,
      configPath: opts.configPath,
      binaryPath: opts.binaryPath,
      machineId,
      poster: createBoardHandlePlanPoster(handle),
      board: raw,
      boardHandle: handle,
      nonceStore: planNonceStore,
      agentExecutor: effectivePlanAgentExecutor,
    })
  const mcpHub = new BoardMcpHub({
    rootDir: paths.rootDir,
    configPath: opts.configPath,
    binaryPath: opts.binaryPath,
    version: opts.boardVersion,
    machineId,
    ...(opts.sessionRegistry ? { sessionRegistry: opts.sessionRegistry } : {}),
  })
  let localDrainInProgress = false
  let triggerCooperativeDrain:
    | ((input: SupervisorDrainInput) => Promise<SupervisorDrainResult>)
    | null = null
  const ownsDesktopHost = !opts.desktopHost
  const desktopHost =
    opts.desktopHost ??
    new DesktopRuntimeHost({
      rootDir: paths.rootDir,
      configPath: opts.configPath,
      binaryPath: opts.binaryPath,
      boardPoster: createBoardHandleControlPoster(handle),
      planHub: planControlHub,
      mcpHub,
      supervisorVersion: opts.boardVersion,
      onSupervisorHealth: () => ({
        version: opts.boardVersion,
        draining: isShuttingDown(),
        activeWorkerTasks: activeTasks().length,
        inFlightMcpCalls: mcpHub.inFlightCount,
      }),
      onSupervisorDrain: async (input) => {
        if (!triggerCooperativeDrain) {
          throw new DesktopControlIpcError(
            503,
            'supervisor_not_ready',
            'Supervisor drain controller is not active yet.',
          )
        }
        return triggerCooperativeDrain(input)
      },
      ...(opts.loadDesktopBroker ? { loadBroker: opts.loadDesktopBroker } : {}),
    })

  const watchTaskCancellation = ({
    taskId,
    signal,
    onCanceled,
  }: {
    readonly taskId: string
    readonly signal: AbortSignal
    readonly onCanceled: () => void
  }) => {
    if (typeof raw.events !== 'function') return
    const checkTaskState = async () => {
      if (signal.aborted) return
      try {
        const readTask = (
          raw as {
            readonly tasks?: {
              readonly get?: (
                id: string,
              ) => Promise<{ readonly state?: string } | null>
            }
          }
        ).tasks?.get
        if (typeof readTask === 'function') {
          const t = await readTask(taskId)
          if (t?.state === 'canceled') {
            onCanceled()
          }
        }
      } catch (err) {
        polling.observe(err)
        // Best-effort gap reconciliation; lease renewal remains authoritative.
      }
    }
    void (async () => {
      try {
        for await (const event of raw.events(
          { channel: opts.channel },
          {
            signal,
            onState: (streamState) => {
              if (streamState === 'live') {
                void checkTaskState()
              }
            },
          },
        )) {
          if (signal.aborted) break
          const ev = event as {
            readonly type?: string
            readonly taskId?: string
            readonly task?: { readonly id?: string; readonly state?: string }
          }
          const evTaskId = ev.taskId ?? ev.task?.id
          if (evTaskId !== taskId) continue
          if (ev.type === 'task.canceled' || ev.task?.state === 'canceled') {
            onCanceled()
            break
          }
        }
      } catch (err) {
        polling.observe(err)
        // Stream closed or aborted; lease renewal safety fence remains active.
      }
    })()
  }
  const useSessionWatch = !opts.sessionRegistry
  const sessionRegistry =
    opts.sessionRegistry ??
    createSessionRegistry({
      machineId,
      workerBinaryPath: opts.binaryPath,
      gladeBoardHome: paths.rootDir,
    })
  const watchSessionsFn = opts.watchSessions ?? watchSessions
  const answeredSessionRequests = new Set<string>()
  const watchedSessions = new Map<string, SessionSummary>()
  let lastWatchCursor: string | undefined
  let watchedSnapshotReady = false
  let watchedSessionsDirty = false
  let lastSessionDigest: string | undefined
  let lastSessionPublishedAtMs: number | undefined
  let sessionSchemasEnsured = false
  let sessionPresenceInFlight = false
  const sessionPresenceState = { pending: false }
  let sessionWatchCtrl: AbortController | null = null
  let sessionRpcInFlight = false
  const sessionRpcState = { pending: false }
  let sessionRpcEventsCtrl: AbortController | null = null
  let loggedSessionPresenceError = false
  let loggedSessionRpcError = false
  let pendingFleetUpdate: FleetUpdateDirective | null = null
  let fleetUpdateResult: RunSupervisedWorkersResult = {}
  let supervisorSettled = false
  let reconcilePromise: Promise<void> | null = null
  let activeDoctorCtrl: AbortController | null = null

  const isShuttingDown = () =>
    supervisorSettled ||
    opts.signal.aborted ||
    Boolean(opts.drainSignal?.aborted) ||
    pendingFleetUpdate !== null ||
    localDrainInProgress

  const publishPresence = async (targets: readonly DoctorTargetHealth[]) => {
    await publishWorkerPresence(raw, {
      schemaVersion: 1,
      machineId,
      machineName: state.machineName,
      platform: process.platform,
      updatedAt: new Date().toISOString(),
      ttlMs: DEFAULT_PRESENCE_TTL_MS,
      ...(opts.boardVersion ? { boardVersion: opts.boardVersion } : {}),
      ...(state.doctorVersion
        ? { delegationVersion: state.doctorVersion }
        : {}),
      ...(state.localProjects.length > 0
        ? { projects: state.localProjects }
        : {}),
      ...(state.doctorDesktop
        ? { desktop: toWorkerDesktopPresence(state.doctorDesktop) }
        : {}),
      ...(pendingFleetUpdate
        ? {
            status: 'draining' as const,
            drainReason: 'fleet_update' as const,
            updateId: pendingFleetUpdate.data.updateId,
            targetVersion: pendingFleetUpdate.data.targetVersion,
            activeTasks: activeTasks(),
            targets: targets.map((t) => ({
              ...t,
              ready: false,
              status: 'degraded' as const,
              reason: 'fleet_update',
            })),
          }
        : { targets }),
    }).catch(polling.observe)
  }

  const startWorkerLoop = (target: DelegationTarget) => {
    if (isShuttingDown()) return
    const configHash = JSON.stringify(target)
    const existing = activeWorkers.get(target.name)
    if (existing) {
      if (existing.configHash === configHash) return
      // Configuration for this target changed; drain old loop and start fresh.
      existing.drain()
      activeWorkers.delete(target.name)
    }

    let draining = false
    const claimCtrl = new AbortController()
    const runCtrl = new AbortController()
    let resolveDone: (() => void) | undefined
    const done = new Promise<void>((r) => {
      resolveDone = r
    })
    const inFlight = new Map<string, Promise<void>>()
    const entry = {
      target: target.name,
      inFlight,
      configHash,
      drain: () => {
        draining = true
        claimCtrl.abort()
      },
      abort: () => {
        draining = true
        claimCtrl.abort()
        runCtrl.abort()
      },
      done,
    }
    activeWorkers.set(target.name, entry)
    workerLoops.add(entry)

    const onParentAbort = () => entry.abort()
    if (opts.signal.aborted) {
      entry.abort()
    } else {
      opts.signal.addEventListener('abort', onParentAbort, { once: true })
    }
    if (opts.drainSignal?.aborted) {
      entry.drain()
    }

    const onProviderDegraded = (reason: string, remediation: string) => {
      logError(
        `[glade-board] target "${target.name}" marked degraded (${reason}): ${remediation}`,
      )
      consecutiveUnreadyCounts.delete(target.name)
      lastReadyHealth.delete(target.name)
      entry.drain()
      state.doctorTargets = state.doctorTargets.map((d) =>
        d.name === target.name
          ? {
              ...d,
              ready: false,
              status: 'degraded' as const,
              reason,
              remediation,
            }
          : d,
      )
      void publishPresence(state.doctorTargets)
    }

    const executor = opts.createExecutor
      ? opts.createExecutor({ target, onProviderDegraded })
      : createAgentDelegationExecutor({
          target,
          binaryPath: opts.binaryPath,
          runsDir: join(paths.rootDir, 'runs'),
          gladeRootDir: paths.rootDir,
          configPath: opts.configPath,
          getBoardPolicies: () =>
            readBoardProjectPolicies(raw).catch((err: unknown) => {
              polling.observe(err)
              return []
            }),
          onProviderDegraded,
        })

    const maxConcurrency = clampConcurrency(
      target.concurrency ?? opts.defaultConcurrency,
    )
    const workerMachine = executor.attested.machine ?? machineId

    logInfo(
      `[glade-board] started worker "${target.name}" on ${opts.boardUrl} as ${machineId} (concurrency=${String(maxConcurrency)})`,
    )

    void (async () => {
      let backoffMs = 1000
      const taskCooldownUntil = new Map<string, number>()
      // Track wrong-machine skips separately so they never shorten poll waits
      // to rush re-claiming a task pinned to another machine.
      const wrongMachineCooldownUntil = new Map<string, number>()
      let pendingWake = false
      let wakeResolve: (() => void) | null = null
      const signalWake = () => {
        pendingWake = true
        if (wakeResolve) {
          const fn = wakeResolve
          wakeResolve = null
          fn()
        }
      }
      workerWakers.add(signalWake)

      const waitForWake = (ms: number): Promise<void> => {
        if (pendingWake || opts.signal.aborted || draining) {
          pendingWake = false
          return Promise.resolve()
        }
        return new Promise<void>((resolve) => {
          let settledWait = false
          const doneWait = () => {
            if (settledWait) return
            settledWait = true
            clearTimeout(timer)
            claimCtrl.signal.removeEventListener('abort', doneWait)
            if (wakeResolve === doneWait) wakeResolve = null
            pendingWake = false
            resolve()
          }
          wakeResolve = doneWait
          const timer = setTimeout(doneWait, Math.max(25, ms))
          claimCtrl.signal.addEventListener('abort', doneWait, { once: true })
        })
      }

      const spawnClaimedTask = (
        existingClaim: ReturnType<typeof toBoardClaim>,
        directWorkspaceKey: string | null,
      ) => {
        const taskId = existingClaim.taskId
        logInfo(
          `[glade-board worker:${executor.profile}] claimed task #${taskId} (active=${String(inFlight.size + 1)}/${String(maxConcurrency)})`,
        )
        const taskPromise: Promise<void> = (async () => {
          try {
            const outcome = await runWorkerTask({
              board: handle,
              taskId,
              executor,
              existingClaim,
              claimStore,
              desktopManager: desktopHost,
              watchTaskCancellation,
              onRenewError: polling.observe,
              signal: runCtrl.signal,
            })
            const reasonSuffix = outcome.leaseLossReason
              ? `; reason: ${outcome.leaseLossReason}`
              : ''
            logInfo(
              `[glade-board worker:${executor.profile}] task #${taskId} -> ${outcome.status} (verdict: ${outcome.verdictMessageId ?? 'none'}${reasonSuffix})`,
            )
            if (outcome.status === 'skipped_wrong_machine') {
              wrongMachineCooldownUntil.set(
                taskId,
                Date.now() + WRONG_MACHINE_COOLDOWN_MS,
              )
            } else if (outcome.status === 'skipped_missing_workspace') {
              taskCooldownUntil.set(
                taskId,
                Date.now() + MISSING_WORKSPACE_COOLDOWN_MS,
              )
            }
          } catch (err) {
            polling.observe(err)
            if (!opts.signal.aborted && !draining) {
              logError(
                `[glade-board worker:${executor.profile}] task #${taskId} failed: ${err instanceof Error ? err.message : String(err)}`,
              )
            }
          } finally {
            inFlightTaskIds.delete(taskId)
            if (
              directWorkspaceKey &&
              activeDirectWorkspaces.get(directWorkspaceKey) === taskId
            ) {
              activeDirectWorkspaces.delete(directWorkspaceKey)
            }
          }
        })()
        inFlight.set(taskId, taskPromise)
        void taskPromise.finally(() => {
          inFlight.delete(taskId)
          wakeAllWorkers()
        })
      }

      const scopedClient = raw.as(executor.profile)
      const supportsTaskList = typeof scopedClient.tasks.list === 'function'

      try {
        while (!opts.signal.aborted && !draining) {
          if (inFlight.size >= maxConcurrency) {
            let onClaimAbort: (() => void) | undefined
            const abortPromise = new Promise<void>((resolve) => {
              if (claimCtrl.signal.aborted) {
                resolve()
                return
              }
              onClaimAbort = () => resolve()
              claimCtrl.signal.addEventListener('abort', onClaimAbort, {
                once: true,
              })
            })
            try {
              await Promise.race([...inFlight.values(), abortPromise])
            } finally {
              if (onClaimAbort) {
                claimCtrl.signal.removeEventListener('abort', onClaimAbort)
              }
            }
            continue
          }

          try {
            if (supportsTaskList) {
              const nowMs = Date.now()
              for (const [id, until] of taskCooldownUntil) {
                if (until <= nowMs) taskCooldownUntil.delete(id)
              }
              for (const [id, until] of wrongMachineCooldownUntil) {
                if (until <= nowMs) wrongMachineCooldownUntil.delete(id)
              }

              const page = await polling.ready(claimCtrl.signal)
              backoffMs = 1000
              let claimedAny = false

              for (const entry of page.tasks ?? []) {
                if (
                  opts.signal.aborted ||
                  draining ||
                  inFlight.size >= maxConcurrency
                ) {
                  break
                }
                const msg = entry.message
                const taskId = msg.id
                if (
                  msg.channel === 'delegation/workers' ||
                  msg.channel === 'delegation/policies' ||
                  msg.channel === 'delegation/control'
                ) {
                  continue
                }
                if (inFlightTaskIds.has(taskId)) continue
                const nowCheck = Date.now()
                const cooldownUntil = taskCooldownUntil.get(taskId)
                if (cooldownUntil !== undefined && cooldownUntil > nowCheck) {
                  continue
                }
                const wrongMachineUntil = wrongMachineCooldownUntil.get(taskId)
                if (
                  wrongMachineUntil !== undefined &&
                  wrongMachineUntil > nowCheck
                ) {
                  continue
                }

                const preflight = extractReadyTaskPreflight(msg)
                if (
                  !taskMatchesProfile(
                    msg.task?.for,
                    preflight.targetProfile,
                    executor.profile,
                  )
                ) {
                  continue
                }
                if (
                  preflight.machine !== undefined &&
                  preflight.machine !== workerMachine
                ) {
                  // Pinned to another machine: skip without claiming so we
                  // never spin-claim, flicker status, or starve sibling tasks.
                  continue
                }

                const directWorkspaceKey =
                  await resolveDirectWorkspaceLockKey(preflight)
                const busy = () =>
                  inFlightTaskIds.has(taskId) ||
                  (directWorkspaceKey &&
                    activeDirectWorkspaces.has(directWorkspaceKey))
                if (busy()) continue
                await polling.beforeClaim(claimCtrl.signal)
                // Another worker may have acquired either lock while we waited.
                if (opts.signal.aborted || draining) break
                if (busy()) continue
                inFlightTaskIds.add(taskId)
                if (directWorkspaceKey) {
                  activeDirectWorkspaces.set(directWorkspaceKey, taskId)
                }

                let claimed: Awaited<
                  ReturnType<typeof scopedClient.tasks.claim>
                >
                try {
                  // Once sent, let the claim resolve on graceful drain: the
                  // Board may already have granted it before we see the reply.
                  claimed = await scopedClient.tasks.claim(taskId, {
                    signal: runCtrl.signal,
                  })
                } catch (claimErr) {
                  inFlightTaskIds.delete(taskId)
                  if (
                    directWorkspaceKey &&
                    activeDirectWorkspaces.get(directWorkspaceKey) === taskId
                  ) {
                    activeDirectWorkspaces.delete(directWorkspaceKey)
                  }
                  if (isBenignClaimRaceError(claimErr)) {
                    continue
                  }
                  throw claimErr
                }

                if (!claimed) {
                  inFlightTaskIds.delete(taskId)
                  if (
                    directWorkspaceKey &&
                    activeDirectWorkspaces.get(directWorkspaceKey) === taskId
                  ) {
                    activeDirectWorkspaces.delete(directWorkspaceKey)
                  }
                  continue
                }

                claimedAny = true
                spawnClaimedTask(toBoardClaim(claimed), directWorkspaceKey)
                if (opts.once) break
              }

              if (opts.once) {
                if (claimedAny || inFlight.size === 0) break
              }
              if (!claimedAny && !opts.signal.aborted && !draining) {
                let waitMs = delegationEventsLive
                  ? DELEGATION_FALLBACK_POLL_MS
                  : DELEGATION_NO_SSE_POLL_MS
                const nowAfter = Date.now()
                for (const until of taskCooldownUntil.values()) {
                  const remaining = until - nowAfter
                  if (remaining > 0 && remaining < waitMs) {
                    waitMs = remaining
                  }
                }
                await waitForWake(waitMs + Math.random() * 200)
              }
            } else {
              // Fallback for minimal Board test doubles without tasks.list().
              await polling.beforeClaim(claimCtrl.signal)
              if (opts.signal.aborted || draining) break
              const next = await scopedClient.tasks.claim(
                { channel: opts.channel, wait: 30 },
                { signal: claimCtrl.signal },
              )
              if (!next) {
                backoffMs = 1000
                if (opts.once) break
                continue
              }
              backoffMs = 1000
              const existingClaim = toBoardClaim(next)
              inFlightTaskIds.add(existingClaim.taskId)
              spawnClaimedTask(existingClaim, null)
              if (opts.once) break
            }
          } catch (err) {
            const sharedDelay = polling.observe(err)
            if (opts.signal.aborted || draining) break
            // Isolate per-worker failures so one claim_lost or transient network
            // error never crashes sibling workers.
            logError(
              `[glade-board worker:${executor.profile}] error (${sharedDelay ? 'shared cooldown' : 'backing off'} ${String(sharedDelay ?? backoffMs)}ms): ${err instanceof Error ? err.message : String(err)}`,
            )
            if (sharedDelay === undefined) {
              await waitForWake(backoffMs)
              backoffMs = Math.min(backoffMs * 2, 30_000)
            }
          }
        }
        if (inFlight.size > 0) {
          await Promise.allSettled(inFlight.values())
        }
      } finally {
        workerLoops.delete(entry)
        workerWakers.delete(signalWake)
        opts.signal.removeEventListener('abort', onParentAbort)
        if (activeWorkers.get(target.name) === entry) {
          activeWorkers.delete(target.name)
        }
        resolveDone?.()
      }
    })()
  }

  const reconcile = async (initial: boolean) => {
    if (state.reconcileInFlight || isShuttingDown()) return
    state.reconcileInFlight = true
    const run = (async () => {
      let config: TargetsConfig
      try {
        config = await loadConfig(opts.configPath)
      } catch (err) {
        logError(
          `[glade-board] failed to load targets.toml during reconcile: ${err instanceof Error ? err.message : String(err)}`,
        )
        return
      }
      if (isShuttingDown()) return
      state.lastConfig = config
      planControlHub.setTargetsConfig(config)
      state.machineName = config.board?.name
      const prevSessionShare = state.sessionShare
      const prevAgentReads = state.sessionAgentReads
      state.sessionShare = config.sessions?.share ?? 'off'
      state.sessionAgentReads = config.sessions?.agentReads ?? 'off'
      if (state.sessionShare === 'off') {
        stopSessionPresenceWatcher()
        stopSessionRpcEvents()
        if (
          prevSessionShare !== 'off' ||
          lastSessionPublishedAtMs !== undefined
        ) {
          lastSessionDigest = undefined
          lastSessionPublishedAtMs = undefined
          await ensureSessionSchemasOnce()
            .then(() => publishSessionPresenceTombstone(raw, { machineId }))
            .catch((err: unknown) => {
              logError(
                `[glade-board] failed to publish session presence tombstone: ${err instanceof Error ? err.message : String(err)}`,
              )
            })
        }
      } else {
        if (
          prevSessionShare !== state.sessionShare ||
          prevAgentReads !== state.sessionAgentReads
        ) {
          lastSessionDigest = undefined
        }
        startSessionPresenceWatcher()
        startSessionRpcEvents()
      }
      if (isShuttingDown()) return
      state.localProjects = config.projects
        .filter((p) => Boolean(p.workspace))
        .map((p) => p.pattern)
      const selectedTargets = opts.targetFilter
        ? config.targets.filter((t) => t.name === opts.targetFilter)
        : config.targets

      // Reading retained results does not require a live editor or a ready doctor.
      const harvested = await sweepAhpReconciliation({
        board: handle,
        rootDir: paths.rootDir,
        machineId,
        binaryPath: opts.binaryPath,
        channel: opts.channel,
        tasks: raw.tasks,
        claimStore,
        profiles: new Map(
          selectedTargets.flatMap((t) =>
            t.kind === 'colleague' && t.backend === 'ahp'
              ? [[t.name, t.profile || t.name] as const]
              : [],
          ),
        ),
        inFlight: inFlightTaskIds,
        signal: opts.signal,
        isShuttingDown,
        logError,
      })
      if (harvested)
        logInfo(
          `[glade-board] harvested ${String(harvested)} retained AHP result(s)`,
        )
      if (isShuttingDown()) return

      if (opts.skipDoctor) {
        await desktopHost
          .syncState({ config: config.desktop })
          .catch((err: unknown) => {
            logError(
              `[glade-board] failed to start desktop runtime host: ${err instanceof Error ? err.message : String(err)}`,
            )
          })
        for (const target of selectedTargets) {
          if (isShuttingDown()) return
          startWorkerLoop(target)
        }
        return
      }

      const doctorCtrl = new AbortController()
      activeDoctorCtrl = doctorCtrl
      const onParentAbort = () => doctorCtrl.abort()
      opts.signal.addEventListener('abort', onParentAbort, { once: true })
      const doctorTimeout = setTimeout(
        () => doctorCtrl.abort(new Error('doctor timed out')),
        doctorTimeoutMs,
      )

      let nextDoctorTargets: DoctorTargetHealth[] = []
      let nextDoctorDesktop: DoctorDesktopHealth | undefined
      let doctorOk = false
      try {
        const report = await runDoctor({
          binaryPath: opts.binaryPath,
          configPath: opts.configPath,
          signal: doctorCtrl.signal,
        })
        if (report.configError) {
          logError(
            `[glade-board] doctor reported configError (fail-closed): ${report.configError}`,
          )
        } else {
          nextDoctorTargets = [...report.targets]
          nextDoctorDesktop = report.desktop
          state.doctorVersion = report.version
          doctorOk = true
        }
      } catch (err) {
        if (!isShuttingDown()) {
          logError(
            `[glade-board] doctor check failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      } finally {
        clearTimeout(doctorTimeout)
        opts.signal.removeEventListener('abort', onParentAbort)
        if (activeDoctorCtrl === doctorCtrl) {
          activeDoctorCtrl = null
        }
      }

      if (isShuttingDown()) return

      if (!doctorOk) {
        // On transient doctor failure after initial startup, keep existing
        // in-flight turns alive and refresh heartbeat with last known targets.
        if (initial) {
          state.doctorTargets = []
          await publishPresence(state.doctorTargets)
        } else {
          await publishPresence(state.doctorTargets)
        }
        return
      }

      state.doctorDesktop = nextDoctorDesktop
      await desktopHost
        .syncState({
          config: config.desktop,
          doctor: nextDoctorDesktop,
        })
        .catch((err: unknown) => {
          logError(
            `[glade-board] desktop runtime host sync failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        })

      const selectedNames = new Set(selectedTargets.map((t) => t.name))
      const healthByName = new Map(nextDoctorTargets.map((t) => [t.name, t]))
      const keepActiveNames = new Set<string>()
      const preservedHealth = new Map<string, DoctorTargetHealth>()

      for (const target of selectedTargets) {
        if (isShuttingDown()) return
        const h = healthByName.get(target.name)
        if (h?.ready) {
          consecutiveUnreadyCounts.delete(target.name)
          lastReadyHealth.set(target.name, h)
          keepActiveNames.add(target.name)
          startWorkerLoop(target)
        } else if (activeWorkers.has(target.name)) {
          const reason = h?.reason ?? 'missing_doctor_record'
          const remediation = h?.remediation ? ` (${h.remediation})` : ''
          if (
            reason === 'provider_unconfigured' ||
            reason.startsWith('provider_unconfigured:')
          ) {
            consecutiveUnreadyCounts.delete(target.name)
            lastReadyHealth.delete(target.name)
            // Will be drained immediately below.
          } else {
            const count = (consecutiveUnreadyCounts.get(target.name) ?? 0) + 1
            consecutiveUnreadyCounts.set(target.name, count)
            if (count < unreadyDrainThreshold) {
              keepActiveNames.add(target.name)
              const prior = lastReadyHealth.get(target.name)
              if (prior) preservedHealth.set(target.name, prior)
              logInfo(
                `[glade-board] target "${target.name}" reported unready (${String(count)}/${String(unreadyDrainThreshold)}; reason=${reason})${remediation} — keeping active worker alive`,
              )
            }
          }
        } else if (initial) {
          logInfo(
            `[glade-board] skipping unready target "${target.name}": ${h?.reason ?? 'missing_doctor_record'} (${h?.remediation ?? ''})`,
          )
        }
      }

      // Drain workers whose target was removed from targets.toml or crossed the
      // unready threshold without aborting an in-flight turn mid-execution.
      for (const [name, entry] of activeWorkers.entries()) {
        if (!keepActiveNames.has(name)) {
          const h = healthByName.get(name)
          const reason = !selectedNames.has(name)
            ? 'removed from targets.toml'
            : (h?.reason ?? 'missing_doctor_record')
          const remediation =
            selectedNames.has(name) && h?.remediation
              ? ` (${h.remediation})`
              : ''
          const count = consecutiveUnreadyCounts.get(name)
          const countNote =
            count && count > 1
              ? ` after ${String(count)} consecutive unready probes`
              : ''
          logInfo(
            `[glade-board] draining worker "${name}" (${reason}${countNote})${remediation}`,
          )
          consecutiveUnreadyCounts.delete(name)
          lastReadyHealth.delete(name)
          entry.drain()
          activeWorkers.delete(name)
        }
      }

      const nextTargetNames = new Set(nextDoctorTargets.map((t) => t.name))
      state.doctorTargets = [
        ...nextDoctorTargets.map((t) => preservedHealth.get(t.name) ?? t),
        ...[...preservedHealth.entries()]
          .filter(([name]) => !nextTargetNames.has(name))
          .map(([, health]) => health),
      ]
      await publishPresence(state.doctorTargets)
    })()
    reconcilePromise = run
    try {
      await run
    } finally {
      state.reconcileInFlight = false
      if (reconcilePromise === run) {
        reconcilePromise = null
      }
    }
  }

  const ensureSessionSchemasOnce = async () => {
    if (sessionSchemasEnsured) return
    sessionSchemasEnsured = true
    try {
      await ensureCollaborationSchemas(raw)
    } catch (err) {
      polling.observe(err)
      // Retry on a subsequent poll if transient; never fail delegation workers.
      sessionSchemasEnsured = false
      if (!loggedSessionPresenceError) {
        loggedSessionPresenceError = true
        logError(
          `[glade-board] session schema registration failed (will retry): ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  const sessionSummaryKey = (ref: SessionRef): string =>
    `${ref.machineId}:${ref.host}:${ref.nativeId}`

  const canRunSessionPresence = () =>
    state.sessionShare !== 'off' &&
    !opts.once &&
    !opts.signal.aborted &&
    !opts.drainSignal?.aborted &&
    !pendingFleetUpdate

  let sessionPresenceDebounceTimer: ReturnType<typeof setTimeout> | null = null

  const clearSessionPresenceDebounce = () => {
    if (sessionPresenceDebounceTimer) {
      clearTimeout(sessionPresenceDebounceTimer)
      sessionPresenceDebounceTimer = null
    }
  }

  const flushWatchedSessionPresence = async () => {
    if (!watchedSnapshotReady || !canRunSessionPresence()) {
      return
    }
    clearSessionPresenceDebounce()
    if (sessionPresenceInFlight) {
      sessionPresenceState.pending = true
      return
    }
    sessionPresenceInFlight = true
    try {
      do {
        sessionPresenceState.pending = false
        await ensureSessionSchemasOnce()
        const published = await publishMachineSessionPresence(raw, {
          machineId,
          sessions: [...watchedSessions.values()],
          share:
            state.sessionShare === 'summaries' ? 'summaries' : 'transcripts',
          agentReads: state.sessionAgentReads,
          lastDigest: lastSessionDigest,
          lastPublishedAtMs: lastSessionPublishedAtMs,
          minPublishIntervalMs:
            opts.sessionPresenceMinPublishIntervalMs ??
            DEFAULT_SESSION_PRESENCE_MIN_PUBLISH_INTERVAL_MS,
        })
        lastSessionDigest = published.digest
        lastSessionPublishedAtMs = published.publishedAtMs
        loggedSessionPresenceError = false
        if (
          published.deferredMs !== undefined &&
          published.deferredMs > 0 &&
          canRunSessionPresence()
        ) {
          clearSessionPresenceDebounce()
          sessionPresenceDebounceTimer = setTimeout(() => {
            sessionPresenceDebounceTimer = null
            void flushWatchedSessionPresence()
          }, published.deferredMs)
          break
        }
      } while (sessionPresenceState.pending && canRunSessionPresence())
    } catch (err) {
      polling.observe(err)
      if (!loggedSessionPresenceError) {
        loggedSessionPresenceError = true
        logError(
          `[glade-board] session presence publish failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    } finally {
      sessionPresenceInFlight = false
    }
  }

  const sleepWithAbort = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      if (signal.aborted) {
        resolve()
        return
      }
      const onAbort = () => {
        clearTimeout(t)
        resolve()
      }
      const t = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal.addEventListener('abort', onAbort, { once: true })
    })

  const stopSessionPresenceWatcher = () => {
    clearSessionPresenceDebounce()
    if (sessionWatchCtrl) {
      sessionWatchCtrl.abort()
      sessionWatchCtrl = null
    }
  }

  const startSessionPresenceWatcher = () => {
    if (!useSessionWatch || sessionWatchCtrl || !canRunSessionPresence()) {
      return
    }
    const ctrl = new AbortController()
    sessionWatchCtrl = ctrl
    void (async () => {
      let backoffMs = 1_000
      try {
        while (!ctrl.signal.aborted && canRunSessionPresence()) {
          try {
            for await (const event of watchSessionsFn({
              machineId,
              workerBinaryPath: opts.binaryPath,
              gladeBoardHome: paths.rootDir,
              limit: 40,
              ...(lastWatchCursor ? { since: lastWatchCursor } : {}),
              signal: ctrl.signal,
            })) {
              if (ctrl.signal.aborted) break
              if (event.type === 'session_upserted') {
                watchedSessions.set(
                  sessionSummaryKey(event.session.ref),
                  event.session,
                )
                watchedSessionsDirty = true
              } else if (event.type === 'session_removed') {
                if (watchedSessions.delete(sessionSummaryKey(event.ref))) {
                  watchedSessionsDirty = true
                }
              } else if (event.type === 'cursor') {
                lastWatchCursor = event.cursor
                backoffMs = 1_000
                if (!watchedSnapshotReady || watchedSessionsDirty) {
                  watchedSnapshotReady = true
                  watchedSessionsDirty = false
                  void flushWatchedSessionPresence()
                }
              }
            }
          } catch (err) {
            if (ctrl.signal.aborted || !canRunSessionPresence()) break
            if (!loggedSessionPresenceError) {
              loggedSessionPresenceError = true
              logError(
                `[glade-board] session watch stream failed (reconnecting in ${String(backoffMs)}ms): ${err instanceof Error ? err.message : String(err)}`,
              )
            }
          }
          if (ctrl.signal.aborted || !canRunSessionPresence()) break
          await sleepWithAbort(backoffMs, ctrl.signal)
          backoffMs = Math.min(backoffMs * 2, 30_000)
        }
      } finally {
        if (sessionWatchCtrl === ctrl) {
          sessionWatchCtrl = null
        }
      }
    })()
  }

  const pollSessionPresence = async () => {
    if (useSessionWatch) {
      await flushWatchedSessionPresence()
      return
    }
    if (
      state.sessionShare === 'off' ||
      sessionPresenceInFlight ||
      opts.once ||
      opts.signal.aborted ||
      opts.drainSignal?.aborted
    ) {
      return
    }
    sessionPresenceInFlight = true
    try {
      await ensureSessionSchemasOnce()
      const { sessions } = await sessionRegistry.listSessions({ limit: 40 })
      const published = await publishMachineSessionPresence(raw, {
        machineId,
        sessions,
        share: state.sessionShare === 'summaries' ? 'summaries' : 'transcripts',
        agentReads: state.sessionAgentReads,
        lastDigest: lastSessionDigest,
        lastPublishedAtMs: lastSessionPublishedAtMs,
      })
      lastSessionDigest = published.digest
      lastSessionPublishedAtMs = published.publishedAtMs
      loggedSessionPresenceError = false
    } catch (err) {
      polling.observe(err)
      if (!loggedSessionPresenceError) {
        loggedSessionPresenceError = true
        logError(
          `[glade-board] session presence publish failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    } finally {
      sessionPresenceInFlight = false
    }
  }

  const canPollSessionRpc = () =>
    state.sessionShare !== 'off' &&
    !opts.once &&
    !opts.signal.aborted &&
    !opts.drainSignal?.aborted &&
    !pendingFleetUpdate

  const pollSessionRpc = async () => {
    if (!canPollSessionRpc()) {
      return
    }
    if (sessionRpcInFlight) {
      sessionRpcState.pending = true
      return
    }
    sessionRpcInFlight = true
    try {
      do {
        sessionRpcState.pending = false
        await ensureSessionSchemasOnce()
        await handlePendingSessionRpcRequests(raw, {
          machineId,
          share: state.sessionShare,
          agentReads: state.sessionAgentReads,
          registry: sessionRegistry,
          answeredRequestIds: answeredSessionRequests,
          onRpcEvent: (ev) => {
            const hostPart = ev.host ? ` host=${ev.host}` : ''
            const errPart = ev.errorCode ? ` (${ev.errorCode})` : ''
            const truncPart = ev.truncated ? ' truncated=true' : ''
            const line = `[glade-board sessions/rpc] ${ev.op} req=${ev.requestId} caller=${ev.caller}${hostPart} -> ${ev.status}${errPart} delivery=${ev.delivery}${truncPart} (${String(ev.durationMs)}ms)`
            if (ev.status === 'error') {
              logError(line)
            } else {
              logInfo(line)
            }
          },
        })
        loggedSessionRpcError = false
      } while (sessionRpcState.pending && canPollSessionRpc())
    } catch (err) {
      polling.observe(err)
      if (!loggedSessionRpcError) {
        loggedSessionRpcError = true
        logError(
          `[glade-board] session RPC poll failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    } finally {
      sessionRpcInFlight = false
    }
  }

  const stopSessionRpcEvents = () => {
    if (sessionRpcEventsCtrl) {
      sessionRpcEventsCtrl.abort()
      sessionRpcEventsCtrl = null
    }
  }

  const startSessionRpcEvents = () => {
    if (
      sessionRpcEventsCtrl ||
      state.sessionShare === 'off' ||
      opts.once ||
      opts.signal.aborted ||
      opts.drainSignal?.aborted ||
      pendingFleetUpdate ||
      typeof raw.events !== 'function'
    ) {
      return
    }
    const ctrl = new AbortController()
    sessionRpcEventsCtrl = ctrl
    void (async () => {
      try {
        for await (const event of raw.events(
          { channel: SESSIONS_RPC_CHANNEL },
          {
            signal: ctrl.signal,
            onState: (streamState) => {
              if (streamState === 'live') {
                void pollSessionRpc()
              }
            },
          },
        )) {
          if (ctrl.signal.aborted) break
          if (event.type === 'message.posted') {
            const re = (
              event as { readonly message?: { readonly re?: string | null } }
            ).message?.re
            if (re === null || re === undefined) {
              void pollSessionRpc()
            }
          }
        }
      } catch (err) {
        if (!ctrl.signal.aborted && !opts.signal.aborted) {
          if (!loggedSessionRpcError) {
            loggedSessionRpcError = true
            logError(
              `[glade-board] session RPC SSE stream ended (safety timer remains active): ${err instanceof Error ? err.message : String(err)}`,
            )
          }
        }
      } finally {
        if (sessionRpcEventsCtrl === ctrl) {
          sessionRpcEventsCtrl = null
        }
      }
    })()
  }

  let reaperInFlight = false
  const runReaperPass = async (startupRecovery: boolean) => {
    if (
      reaperInFlight ||
      opts.once ||
      opts.signal.aborted ||
      opts.drainSignal?.aborted ||
      pendingFleetUpdate
    ) {
      return
    }
    reaperInFlight = true
    try {
      const resolvedRootDir = resolveLocalBoardPaths(opts.rootDir).rootDir
      const report = await reapResources({
        rootDir: resolvedRootDir,
        startupRecovery,
        loadBoardThreads: async () => {
          try {
            const threads = await listBoardThreads(raw, {
              state: 'all',
              limit: 2000,
            })
            return threads.map((summary) => ({ summary }))
          } catch {
            return null
          }
        },
      })
      if (report.reaped > 0 || report.retriedPartialFailure > 0) {
        logInfo(
          `[glade-board] resource reaper: reaped=${String(report.reaped)} partial_failure=${String(report.retriedPartialFailure)} scanned=${String(report.scanned)}`,
        )
      }
      await pruneLocalStorage({ rootDir: resolvedRootDir }).catch(
        () => undefined,
      )
    } catch (err) {
      logError(
        `[glade-board] resource reaper pass failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    } finally {
      reaperInFlight = false
    }
  }

  const swept = await sweepPersistedClaims({ board: handle, claimStore })
  if (swept > 0) {
    logInfo(
      `[glade-board] reconciled ${String(swept)} persisted claim(s) from previous run`,
    )
  }
  await ensureSessionSchemasOnce()
  const sweptPlans = await sweepAutomationClaims({
    board: raw,
    rootDir: paths.rootDir,
  }).catch((err: unknown) => {
    logError(
      `[glade-board] automation claim sweep failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    return { swept: 0, recordedFailed: 0, alreadyCompleted: 0, errors: [] }
  })
  if (sweptPlans.swept > 0) {
    logInfo(
      `[glade-board] reconciled ${String(sweptPlans.swept)} automation claim(s) from previous run`,
    )
  }
  if (process.platform === 'win32' && !opts.once) {
    void syncBoardServiceRegistration({
      rootDir: opts.rootDir,
      launcherPath: resolveManagedInstallPaths(opts.rootDir).launcherPath,
    })
      .then((res) => {
        if (res.updated) {
          logInfo(`[glade-board] ${res.detail}`)
        }
      })
      .catch(() => undefined)
  }
  await reconcile(true)
  void runReaperPass(true)

  if (opts.once) {
    try {
      // Wait until all single-shot worker loops finish their first turn.
      while (activeWorkers.size > 0 && !opts.signal.aborted) {
        await new Promise((r) => setTimeout(r, 100))
      }
      return {}
    } finally {
      if (ownsDesktopHost) {
        await desktopHost.close().catch(() => undefined)
      }
      mcpHub.close()
      if (ownsPlanHub) {
        planControlHub.close()
      }
    }
  }

  // Stay alive and periodically re-probe doctor + refresh presence heartbeats
  // so targets (e.g. VS Code AHP) come online automatically if opened after login,
  // and live machines remain fresh within DEFAULT_PRESENCE_TTL_MS.
  // On `drainSignal` (or an authorized `glade.fleet-update@1` directive), stop
  // claiming new tasks and wait for any in-flight turns to finish cleanly
  // instead of interrupting active colleagues.
  await new Promise<void>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setInterval> | undefined
    let fleetTimer: ReturnType<typeof setInterval> | undefined
    let drainTimer: ReturnType<typeof setInterval> | undefined
    let sessionRpcTimer: ReturnType<typeof setInterval> | undefined
    let reaperTimer: ReturnType<typeof setInterval> | undefined
    let planSchedulerTimer: ReturnType<typeof setInterval> | undefined
    const wakeDetector = new WallClockWakeDetector()
    let planTickInFlight = false

    const runPlanTickPass = async () => {
      const planCfg = opts.planScheduler
      if (
        planCfg?.enabled === false ||
        planTickInFlight ||
        settled ||
        opts.signal.aborted ||
        opts.drainSignal?.aborted
      ) {
        return
      }
      planTickInFlight = true
      try {
        const wake = wakeDetector.sample()
        if (wake.woke) {
          logInfo(
            `[glade-board] detected system wake jump (${String(Math.round(wake.sleepGapMs / 1000))}s); evaluating automation missed_window schedules`,
          )
        }
        const cfg = state.lastConfig
        if (!cfg) return
        const discovered = await discoverAutomations({
          configPath: opts.configPath,
          targetsConfig: cfg,
          machineId,
        })
        const resolveRepoForAuto = (
          auto: (typeof discovered.automations)[number],
        ) => resolveAutomationRepoDir(auto.definition.project, cfg)
        await runPlanSchedulerTick({
          automations: discovered.automations,
          targetsConfig: cfg,
          rootDir: paths.rootDir,
          machineId,
          board: raw,
          nonceStore: planNonceStore,
          resolveRepoDir: resolveRepoForAuto,
          prepareWorktreeFor: (auto, runId) => {
            const sourceRepoPath = resolveRepoForAuto(auto)
            if (!sourceRepoPath) {
              throw new Error(
                `Automation "${auto.definition.slug}" requires workspace_mode="worktree" for project "${auto.definition.project}", but no local workspace path is configured in targets.toml.`,
              )
            }
            return createAutomationWorktreePreparer({
              gladeRootDir: paths.rootDir,
              projectName: auto.definition.project,
              sourceRepoPath,
              slug: auto.definition.slug,
              runId,
              binaryPath: opts.binaryPath,
              signal: opts.signal,
            })()
          },
          onRunStart: ({ runId, automation, triggerKind, startedAt }) =>
            planControlHub.registerActiveRun({
              runId,
              slug: automation.definition.slug,
              title: automation.definition.title,
              project: automation.definition.project,
              triggerKind,
              interactive: false,
              startedAt,
            }),
          onRunStageChange: (runId, stage) =>
            planControlHub.updateActiveRunStage(runId, stage),
          onRunPreStepComplete: (runId, step) =>
            planControlHub.recordActiveRunPreStep(runId, step),
          onRunPostStepComplete: (runId, step) =>
            planControlHub.recordActiveRunPostStep(runId, step),
          onRunInputCoverage: (runId, coverage) =>
            planControlHub.setActiveRunInputCoverage(runId, coverage),
          onRunTargetResolved: (runId, info) =>
            planControlHub.setActiveRunTarget(runId, info),
          agentExecutor: effectivePlanAgentExecutor,
          signal: opts.signal,
        })
      } catch (err) {
        logError(
          `[glade-board] plan scheduler tick failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      } finally {
        planTickInFlight = false
      }
    }

    const clearIntervalsOnly = () => {
      if (timer) clearInterval(timer)
      if (fleetTimer) clearInterval(fleetTimer)
      if (drainTimer) clearInterval(drainTimer)
      if (sessionRpcTimer) clearInterval(sessionRpcTimer)
      if (reaperTimer) clearInterval(reaperTimer)
      if (planSchedulerTimer) clearInterval(planSchedulerTimer)
      timer = undefined
      fleetTimer = undefined
      drainTimer = undefined
      sessionRpcTimer = undefined
      reaperTimer = undefined
      planSchedulerTimer = undefined
    }

    const stopTimers = () => {
      clearIntervalsOnly()
      stopDelegationEventsWatcher()
      stopSessionPresenceWatcher()
      stopSessionRpcEvents()
      activeDoctorCtrl?.abort(new Error('supervisor stopping'))
    }

    const startTimers = () => {
      clearIntervalsOnly()
      startDelegationEventsWatcher()
      timer = setInterval(() => {
        if (
          !opts.signal.aborted &&
          !opts.drainSignal?.aborted &&
          !pendingFleetUpdate
        ) {
          void reconcile(false)
        }
      }, reprobeIntervalMs)
      // Poll `delegation/control` more frequently than doctor re-probing so
      // `glade-board fleet update` feels responsive across connected machines.
      const fleetPollMs = Math.min(reprobeIntervalMs, 15_000)
      fleetTimer = setInterval(() => {
        void checkFleetUpdates()
        void pollSessionPresence()
      }, fleetPollMs)
      // Drive session presence from Rust `watchSessions()` (snapshot + deltas)
      // when using the default local session registry, and drive `sessions/rpc`
      // via Board SSE (`raw.events`) for sub-second wakeups.
      startSessionPresenceWatcher()
      startSessionRpcEvents()
      const rpcFallbackMs =
        opts.rpcFallbackIntervalMs ?? SESSION_RPC_FALLBACK_INTERVAL_MS
      sessionRpcTimer = setInterval(() => {
        void pollSessionRpc()
      }, rpcFallbackMs)
      reaperTimer = setInterval(() => {
        void runReaperPass(false)
      }, DEFAULT_REAP_INTERVAL_MS)
      if (opts.planScheduler?.enabled !== false) {
        const planTickMs = opts.planScheduler?.tickIntervalMs ?? 15_000
        planSchedulerTimer = setInterval(() => {
          void runPlanTickPass()
        }, planTickMs)
      }
    }

    const finish = () => {
      if (settled) return
      settled = true
      supervisorSettled = true
      stopTimers()
      resolve()
    }

    const drainAllWorkers = async () => {
      // Close admission synchronously, before waiting on reconcile or Board I/O.
      const pending = [...workerLoops]
      for (const entry of pending) entry.drain()
      if (pending.length > 0) {
        logInfo(
          `[glade-board] draining ${String(pending.length)} worker(s) cleanly before exit...`,
        )
      }
      await Promise.all([
        reconcilePromise?.catch(() => undefined),
        ...pending.map((entry) => entry.done),
      ])
    }

    const beginDrain = () => {
      stopTimers()
      void drainAllWorkers().then(finish)
    }

    let cooperativeDrainPromise: Promise<SupervisorDrainResult> | null = null
    triggerCooperativeDrain = async (
      input: SupervisorDrainInput,
    ): Promise<SupervisorDrainResult> => {
      if (cooperativeDrainPromise) {
        return cooperativeDrainPromise
      }
      localDrainInProgress = true
      const restartRequested = input.restart !== false
      const reason = input.reason ?? 'local_upgrade'
      const waitMs = Math.max(
        0,
        Math.min(120_000, Math.floor(input.waitMs ?? 30_000)),
      )
      logInfo(
        `[glade-board] cooperative supervisor drain requested (${reason}, restart=${String(restartRequested)}, waitMs=${String(waitMs)})`,
      )
      stopTimers()

      cooperativeDrainPromise = (async (): Promise<SupervisorDrainResult> => {
        const workersDrain = drainAllWorkers()
        const timedWorkers =
          waitMs > 0
            ? Promise.race([
                workersDrain.then(() => true),
                new Promise<boolean>((r) => {
                  const t = setTimeout(() => r(false), waitMs)
                  t.unref?.()
                }),
              ])
            : Promise.resolve(workerLoops.size === 0)
        const [workersSettled, mcpSettled, desktopSettled] = await Promise.all([
          timedWorkers,
          mcpHub.waitForIdle(waitMs),
          desktopHost.waitForActiveGrantsToSettle(waitMs),
        ])
        const remaining = {
          workers: activeTasks().length,
          mcpCalls: mcpHub.inFlightCount,
          activeGrants: desktopSettled.activeGrants,
          pendingRequests: desktopSettled.pendingRequests,
        }
        const drained =
          workersSettled &&
          mcpSettled &&
          desktopSettled.settled &&
          remaining.workers === 0 &&
          remaining.mcpCalls === 0 &&
          remaining.activeGrants === 0 &&
          remaining.pendingRequests === 0

        if (restartRequested) {
          fleetUpdateResult = {
            restartRequested: true,
          }
        }
        const exitTimer = setTimeout(() => {
          finish()
        }, 75)
        exitTimer.unref?.()

        return {
          ok: true,
          draining: true,
          drained,
          restartRequested,
          pid: process.pid,
          ...(opts.boardVersion ? { version: opts.boardVersion } : {}),
          remaining,
        }
      })()

      return cooperativeDrainPromise
    }

    let fleetPollInFlight = false
    const checkFleetUpdates = async () => {
      if (opts.disableFleetUpdate || fleetPollInFlight || isShuttingDown())
        return
      fleetPollInFlight = true
      const directive = await findPendingFleetUpdate({
        board: raw,
        rootDir: opts.rootDir,
        machineId,
        machineName: state.machineName,
        currentVersion: opts.boardVersion,
      }).catch((err: unknown) => {
        polling.observe(err)
        return null
      })
      fleetPollInFlight = false
      if (!directive || isShuttingDown()) return
      pendingFleetUpdate = directive
      logInfo(
        `[glade-board] authorized fleet update ${directive.data.updateId}: ${opts.boardVersion ?? 'unknown'} -> ${directive.data.targetVersion}`,
      )
      stopTimers()
      const drained = drainAllWorkers()
      const activeCount = activeTasks().length
      let heartbeat: Promise<void> | undefined
      const refresh = () => {
        heartbeat ??= publishPresence(state.doctorTargets).finally(() => {
          heartbeat = undefined
        })
      }
      refresh()
      drainTimer = setInterval(
        refresh,
        Math.min(reprobeIntervalMs, DEFAULT_PRESENCE_TTL_MS / 2),
      )
      await postFleetUpdateStatus(raw, directive.threadId, {
        updateId: directive.data.updateId,
        machineId,
        machineName: state.machineName,
        platform: process.platform,
        phase: activeCount > 0 ? 'draining' : 'seen',
        fromVersion: opts.boardVersion,
        targetVersion: directive.data.targetVersion,
        ...(activeCount > 0
          ? {
              detail: `draining ${String(activeCount)} active task(s)`,
            }
          : {}),
      }).catch(() => undefined)

      await drained
      if (settled || opts.signal.aborted || opts.drainSignal?.aborted) return

      const applied = await (
        opts.applyFleetUpdate
          ? opts.applyFleetUpdate(directive)
          : executeFleetUpdate({
              board: raw,
              directive,
              rootDir: opts.rootDir,
              machineId,
              machineName: state.machineName,
              currentVersion: opts.boardVersion,
            })
      ).catch((err: unknown) => ({
        ok: false as const,
        error: err instanceof Error ? err.message : String(err),
      }))
      clearInterval(drainTimer)
      await heartbeat
      if (settled) return

      if (applied.ok) {
        fleetUpdateResult = {
          restartRequested: true,
          updatedToVersion: applied.version ?? directive.data.targetVersion,
        }
        finish()
        return
      }

      // A failed install must not leave a live machine stuck in drain mode.
      logError(
        `[glade-board] fleet update ${directive.data.updateId} failed: ${applied.error ?? 'unknown error'}`,
      )
      pendingFleetUpdate = null
      await reconcile(false)
      if (opts.skipDoctor) await publishPresence(state.doctorTargets)
      if (!isShuttingDown()) startTimers()
    }

    const forceAbort = () => {
      stopTimers()
      for (const entry of workerLoops) entry.abort()
      activeWorkers.clear()
      finish()
    }

    if (opts.signal.aborted) {
      forceAbort()
      return
    }
    if (opts.drainSignal?.aborted) {
      beginDrain()
      return
    }
    opts.drainSignal?.addEventListener('abort', beginDrain, { once: true })
    opts.signal.addEventListener('abort', forceAbort, { once: true })
    startTimers()
    void checkFleetUpdates()
    void pollSessionPresence()
  })

  if (ownsDesktopHost) {
    await desktopHost.close().catch(() => undefined)
  }
  mcpHub.close()
  if (ownsPlanHub) {
    planControlHub.close()
  }

  return fleetUpdateResult
}

export { FLEET_UPDATE_RESTART_EXIT_CODE }
