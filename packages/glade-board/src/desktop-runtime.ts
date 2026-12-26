import { createHash, randomBytes } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DESKTOP_DEFAULT_GRANT_TTL_MS,
  type DesktopBroker,
  type DesktopGrantEndReason,
  type DesktopPendingRequestSnapshot,
  type DesktopRememberedStandingGrantSummary,
} from '@gladeai/glade-board-protocol/desktop'
import {
  DesktopHandoffControlHub,
  startDesktopControlIpcServer,
  type DesktopRememberStandingGrantHandlerInput,
  type RunningDesktopControlIpcServer,
} from './desktop-ipc.ts'
import { createMacOsDesktopNotifier } from './desktop-notify.ts'
import {
  DESKTOP_MCP_SERVER_NAME,
  startDesktopAttemptBridgeServer,
  type DesktopAttemptBridgeServer,
} from './desktop-shim.ts'
import {
  DesktopAuditWal,
  resolveDesktopAuditWalPath,
  type DesktopWalBoardPoster,
} from './desktop-wal.ts'
import type { DoctorDesktopHealth } from './executor.ts'
import { resolveLocalBoardPaths } from './local.ts'
import {
  addDesktopStandingGrantViaWorker,
  loadTargetsConfig,
  matchesProjectPattern,
  type DesktopConfig,
  type DesktopStandingGrant,
} from './targets.ts'

const DESKTOP_BROKER_SPECIFIER = '@gladeai/glade-board-desktop'

export interface DesktopMcpInjection {
  readonly serverName: typeof DESKTOP_MCP_SERVER_NAME
  readonly command: string
  readonly args: readonly string[]
  readonly attemptToken: string
  readonly shimSocketPath: string
}

export interface WorkerDesktopAttemptInput {
  readonly taskId: string
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly leaseEpoch: number
  readonly project: string
  readonly colleague: string
  readonly heldRenew: () => Promise<void>
}

export interface WorkerDesktopAttemptHandle {
  readonly attemptKey: string
  readonly mcpInjection: DesktopMcpInjection
  readonly fenceSync: (reason: DesktopGrantEndReason) => void
  readonly revoke: (reason: DesktopGrantEndReason) => Promise<void>
}

export interface WorkerDesktopAttemptManager {
  prepareAttempt(
    input: WorkerDesktopAttemptInput,
  ): Promise<WorkerDesktopAttemptHandle | null>
}

export class DesktopPreflightError extends Error {
  readonly code: 'desktop_not_ready' | 'desktop_broker_unavailable'

  constructor(
    code: 'desktop_not_ready' | 'desktop_broker_unavailable',
    message: string,
  ) {
    super(message)
    this.name = 'DesktopPreflightError'
    this.code = code
  }
}

export function deriveFallbackProjectPersona(project: string): string {
  const cleaned = project
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  const hash = createHash('sha256')
    .update(project.trim())
    .digest('hex')
    .slice(0, 8)
  return `proj-${cleaned || 'unnamed'}-${hash}`
}

function selectMostSpecificMatch<T extends { readonly project: string }>(
  items: readonly T[],
  projectName: string,
): T | null {
  const exact = items.find((item) => item.project === projectName)
  if (exact) return exact
  const globs = items
    .filter(
      (item) =>
        item.project.endsWith('*') &&
        matchesProjectPattern(projectName, item.project),
    )
    .sort((a, b) => b.project.length - a.project.length)
  return globs[0] ?? null
}

export interface ResolvedProjectDesktopPolicy {
  readonly persona: string
  readonly profileRoot: string
  readonly standingGrant: DesktopStandingGrant | null
  readonly extraDeniedOrigins: readonly string[]
  readonly grantTtlMs: number
}

export function resolveProjectDesktopPolicy(opts: {
  readonly config: DesktopConfig
  readonly projectName: string
  readonly rootDir?: string | undefined
}): ResolvedProjectDesktopPolicy {
  const { rootDir } = resolveLocalBoardPaths(opts.rootDir)
  const standingGrant = selectMostSpecificMatch(
    opts.config.standingGrants,
    opts.projectName,
  )
  const profileRule = selectMostSpecificMatch(
    opts.config.profileRules,
    opts.projectName,
  )
  const persona =
    standingGrant?.profile ??
    profileRule?.profile ??
    deriveFallbackProjectPersona(opts.projectName)
  const profileRoot = isAbsolute(opts.config.profileRoot)
    ? opts.config.profileRoot
    : join(rootDir, opts.config.profileRoot)
  const ttlSec = standingGrant?.ttlSeconds ?? opts.config.defaultGrantTtlSeconds
  const grantTtlMs = Math.max(
    1_000,
    Math.min(
      86_400_000,
      Number.isFinite(ttlSec) && ttlSec > 0
        ? Math.floor(ttlSec * 1000)
        : DESKTOP_DEFAULT_GRANT_TTL_MS,
    ),
  )
  return {
    persona,
    profileRoot,
    standingGrant,
    extraDeniedOrigins: opts.config.extraDeniedOrigins,
    grantTtlMs,
  }
}

export function defaultDesktopShimCommand(): {
  readonly command: string
  readonly args: readonly string[]
} {
  const cliFile = import.meta.url.endsWith('.ts') ? './cli.ts' : './cli.js'
  const cliEntry = fileURLToPath(new URL(cliFile, import.meta.url))
  // Running directly via the current Node binary and built/source CLI entry
  // works consistently across dev workspaces, packaged npm installs, and
  // self-contained release archives without relying on PATH.
  return {
    command: process.execPath,
    args: [cliEntry, 'desktop-shim'],
  }
}

/**
 * Dynamically import the optional `@gladeai/glade-board-desktop` browser
 * broker package so environments with `[desktop].mode == "off"` never load
 * Playwright or `@playwright/mcp`.
 */
export async function loadPlaywrightDesktopBroker(): Promise<DesktopBroker> {
  const candidates: string[] = [DESKTOP_BROKER_SPECIFIER]
  if (import.meta.url.endsWith('.ts')) {
    candidates.push(new URL('../../desktop/src/index.ts', import.meta.url).href)
  }
  candidates.push(new URL('../../desktop/dist/index.js', import.meta.url).href)

  let lastErr: unknown
  for (const specifier of candidates) {
    try {
      const mod = (await import(specifier)) as {
        readonly createPlaywrightDesktopBroker?: () => DesktopBroker
      }
      if (typeof mod.createPlaywrightDesktopBroker !== 'function') {
        throw new DesktopPreflightError(
          'desktop_broker_unavailable',
          `Package "${DESKTOP_BROKER_SPECIFIER}" does not export createPlaywrightDesktopBroker().`,
        )
      }
      return mod.createPlaywrightDesktopBroker()
    } catch (err) {
      if (err instanceof DesktopPreflightError) throw err
      lastErr = err
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (
        code !== 'ERR_MODULE_NOT_FOUND' &&
        code !== 'MODULE_NOT_FOUND' &&
        code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED'
      ) {
        break
      }
    }
  }
  throw new DesktopPreflightError(
    'desktop_broker_unavailable',
    `Failed to load optional desktop broker package "${DESKTOP_BROKER_SPECIFIER}": ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
  )
}

export interface DesktopRuntimeHostOptions {
  readonly rootDir?: string | undefined
  readonly configPath?: string | undefined
  readonly binaryPath?: string | undefined
  readonly controlSocketPath?: string | undefined
  readonly shimSocketPath?: string | undefined
  readonly boardPoster?: DesktopWalBoardPoster | undefined
  readonly loadBroker?: (() => Promise<DesktopBroker>) | undefined
  readonly shimCommand?:
    | (() => { readonly command: string; readonly args: readonly string[] })
    | undefined
  readonly headless?: boolean | undefined
  readonly executablePath?: string | undefined
  readonly decisionProvisionWaitMs?: number | undefined
  readonly onRememberStandingGrant?:
    | ((
        input: DesktopRememberStandingGrantHandlerInput,
      ) => Promise<DesktopRememberedStandingGrantSummary>)
    | undefined
  readonly notifyOnPendingRequest?:
    | boolean
    | ((snapshot: DesktopPendingRequestSnapshot) => void)
    | undefined
}

/**
 * Supervisor-hosted runtime coordinating:
 * - Dynamic loading of `@gladeai/glade-board-desktop` when `[desktop].mode != "off"`
 * - Single-writer `DesktopHandoffControlHub` + mode-0600 audit WAL / outbox
 * - Mode-0600 local human confirmation IPC (`control.sock`)
 * - Mode-0600 per-attempt agent MCP bridge IPC (`shim.sock`)
 * - Per-attempt grant lifecycle, lazy expand provisioning, and fail-closed teardown
 */
export class DesktopRuntimeHost implements WorkerDesktopAttemptManager {
  private readonly rootDir: string | undefined
  private readonly configPath: string | undefined
  private readonly binaryPath: string | undefined
  private readonly controlSocketPath: string | undefined
  private readonly shimSocketPath: string | undefined
  private readonly boardPoster: DesktopWalBoardPoster | undefined
  private readonly loadBrokerFn: () => Promise<DesktopBroker>
  private readonly shimCommandFn: () => {
    readonly command: string
    readonly args: readonly string[]
  }
  private readonly headless: boolean | undefined
  private readonly executablePath: string | undefined
  private readonly decisionProvisionWaitMs: number | undefined
  private readonly customRememberHandler:
    | ((
        input: DesktopRememberStandingGrantHandlerInput,
      ) => Promise<DesktopRememberedStandingGrantSummary>)
    | undefined
  private readonly pendingRequestNotifier:
    | ((snapshot: DesktopPendingRequestSnapshot) => void)
    | undefined

  private desktopConfig: DesktopConfig | undefined
  private doctorHealth: DoctorDesktopHealth | undefined
  private broker: DesktopBroker | null = null
  private hub: DesktopHandoffControlHub | null = null
  private controlServer: RunningDesktopControlIpcServer | null = null
  private bridgeServer: DesktopAttemptBridgeServer | null = null
  private startPromise: Promise<void> | null = null
  private closed = false

  constructor(options: DesktopRuntimeHostOptions = {}) {
    this.rootDir = options.rootDir
    this.configPath = options.configPath
    this.binaryPath = options.binaryPath
    this.controlSocketPath = options.controlSocketPath
    this.shimSocketPath = options.shimSocketPath
    this.boardPoster = options.boardPoster
    this.loadBrokerFn = options.loadBroker ?? loadPlaywrightDesktopBroker
    this.shimCommandFn = options.shimCommand ?? defaultDesktopShimCommand
    this.headless = options.headless
    this.executablePath = options.executablePath
    this.decisionProvisionWaitMs = options.decisionProvisionWaitMs
    this.customRememberHandler = options.onRememberStandingGrant
    if (typeof options.notifyOnPendingRequest === 'function') {
      this.pendingRequestNotifier = options.notifyOnPendingRequest
    } else if (options.notifyOnPendingRequest !== false) {
      const macNotifier = createMacOsDesktopNotifier()
      this.pendingRequestNotifier = (snapshot) => macNotifier.notify(snapshot)
    } else {
      this.pendingRequestNotifier = undefined
    }
  }

  get controlHub(): DesktopHandoffControlHub | null {
    return this.hub
  }

  get controlSocket(): string | null {
    return this.controlServer?.socketPath ?? null
  }

  get shimSocket(): string | null {
    return this.bridgeServer?.socketPath ?? null
  }

  /**
   * Synchronize host state with the latest `targets.toml` `[desktop]` section
   * and `glade-worker doctor` desktop probe result.
   */
  async syncState(input: {
    readonly config?: DesktopConfig | undefined
    readonly doctor?: DoctorDesktopHealth | undefined
  }): Promise<void> {
    if (this.closed) return
    this.desktopConfig = input.config
    this.doctorHealth = input.doctor

    const enabled =
      input.config !== undefined &&
      input.config.mode !== 'off' &&
      (input.doctor === undefined || input.doctor.ready)

    if (!enabled) {
      return
    }

    await this.ensureStarted()
    if (this.hub && this.boardPoster) {
      void this.hub.flushOutbox().catch(() => undefined)
    }
  }

  private async ensureStarted(): Promise<void> {
    if (this.controlServer && this.bridgeServer && this.hub) return
    if (this.startPromise) {
      await this.startPromise
      return
    }
    this.startPromise = (async () => {
      const wal = new DesktopAuditWal(resolveDesktopAuditWalPath(this.rootDir))
      const hub = new DesktopHandoffControlHub({
        rootDir: this.rootDir,
        wal,
        poster: this.boardPoster,
        ...(this.decisionProvisionWaitMs !== undefined
          ? { decisionProvisionWaitMs: this.decisionProvisionWaitMs }
          : {}),
        onRememberStandingGrant: async (input) => {
          if (this.customRememberHandler) {
            return this.customRememberHandler(input)
          }
          const saved = await addDesktopStandingGrantViaWorker({
            configPath: this.configPath,
            binaryPath: this.binaryPath,
            project: input.project,
            origins: input.origins,
            ...(input.profile !== undefined ? { profile: input.profile } : {}),
          })
          // Refresh in-memory desktop policy immediately so subsequent turns
          // pick up the new standing grant without waiting for supervisor reconcile.
          try {
            const refreshed = await loadTargetsConfig(this.configPath, {
              binaryPath: this.binaryPath,
            })
            if (!this.closed && refreshed.desktop) {
              this.desktopConfig = refreshed.desktop
            }
          } catch {
            // Non-fatal: supervisor reconcile will reload targets.toml on next tick.
          }
          return saved
        },
        ...(this.pendingRequestNotifier
          ? { onPendingRequestCreated: this.pendingRequestNotifier }
          : {}),
      })
      const controlServer = await startDesktopControlIpcServer({
        hub,
        rootDir: this.rootDir,
        socketPath: this.controlSocketPath,
      })
      try {
        const bridgeServer = await startDesktopAttemptBridgeServer({
          hub,
          rootDir: this.rootDir,
          socketPath: this.shimSocketPath,
        })
        this.hub = hub
        this.controlServer = controlServer
        this.bridgeServer = bridgeServer
      } catch (err) {
        await controlServer.close().catch(() => undefined)
        hub.close()
        throw err
      }
    })()
    try {
      await this.startPromise
    } finally {
      this.startPromise = null
    }
  }

  private async ensureBroker(): Promise<DesktopBroker> {
    if (this.broker) return this.broker
    this.broker = await this.loadBrokerFn()
    return this.broker
  }

  async prepareAttempt(
    input: WorkerDesktopAttemptInput,
  ): Promise<WorkerDesktopAttemptHandle | null> {
    if (this.closed) return null
    const cfg = this.desktopConfig
    if (!cfg || cfg.mode === 'off') {
      return null
    }

    const policy = resolveProjectDesktopPolicy({
      config: cfg,
      projectName: input.project,
      rootDir: this.rootDir,
    })

    if (this.doctorHealth && !this.doctorHealth.ready) {
      const detail = this.doctorHealth.reason ?? 'desktop feature probe failed'
      const remediation = this.doctorHealth.remediation
        ? ` (${this.doctorHealth.remediation})`
        : ''
      if (policy.standingGrant) {
        throw new DesktopPreflightError(
          'desktop_not_ready',
          `Desktop brokerage is enabled for project "${input.project}" (standing grant "${policy.standingGrant.id}") but glade-worker doctor desktop probe is unready: ${detail}${remediation}`,
        )
      }
      return null
    }

    await this.ensureStarted()
    const hub = this.hub!
    const bridge = this.bridgeServer!

    const openAndAttachSession = async (
      allowedOrigins: readonly string[],
      handoffOrigins?: readonly string[] | undefined,
      personaOverride?: string | undefined,
    ): Promise<readonly string[]> => {
      const broker = await this.ensureBroker()
      const grantId = `dgrant-${input.attemptId}-${randomBytes(4).toString('hex')}`
      const effectivePersona =
        personaOverride && personaOverride.trim().length > 0
          ? personaOverride.trim()
          : policy.persona
      const session = await broker.openBrowserSession({
        grantId,
        project: input.project,
        persona: effectivePersona,
        profileRoot: policy.profileRoot,
        scope: {
          surface: 'browser-origin',
          profileTier: 'dedicated',
          allowedOrigins: [...allowedOrigins],
          ...(policy.standingGrant?.downloadPolicy
            ? { downloadPolicy: policy.standingGrant.downloadPolicy }
            : {}),
        },
        ...(handoffOrigins && handoffOrigins.length > 0
          ? { handoffOrigins }
          : {}),
        extraDeniedOrigins: policy.extraDeniedOrigins,
        ...(this.headless !== undefined ? { headless: this.headless } : {}),
        ...(this.executablePath ? { executablePath: this.executablePath } : {}),
      })
      try {
        await hub.attachGrant(attemptKey, {
          grantId,
          session,
          ttlMs: policy.grantTtlMs,
        })
      } catch (err) {
        await session.revoke('worker_aborted').catch(() => undefined)
        throw err
      }
      return session.allowedOrigins()
    }

    const attemptKey = hub.registerAttempt({
      threadId: input.threadId,
      assignmentId: input.assignmentId,
      attemptId: input.attemptId,
      leaseEpoch: input.leaseEpoch,
      project: input.project,
      colleague: input.colleague,
      persona: policy.persona,
      extraDeniedOrigins: policy.extraDeniedOrigins,
      heldRenew: input.heldRenew,
      onExpandApproved: async (
        addOrigins,
        _decisionMessageId,
        overridePersona,
      ) => {
        const current = hub.getAttemptSessionState(attemptKey)
        if (current.activeGrant && !current.activeGrant.revoked) {
          return current.activeGrant.session.expandOrigins(addOrigins)
        }
        return openAndAttachSession(
          addOrigins,
          policy.standingGrant?.handoffOrigins,
          overridePersona,
        )
      },
    })

    if (
      policy.standingGrant &&
      policy.standingGrant.surface === 'browser-origin' &&
      policy.standingGrant.allowedOrigins.length > 0
    ) {
      try {
        await openAndAttachSession(
          policy.standingGrant.allowedOrigins,
          policy.standingGrant.handoffOrigins,
        )
      } catch (err) {
        hub.unregisterAttempt(attemptKey)
        throw err
      }
    }

    const lease = bridge.registerAttemptBinding({
      threadId: input.threadId,
      assignmentId: input.assignmentId,
      attemptId: input.attemptId,
      leaseEpoch: input.leaseEpoch,
      project: input.project,
      colleague: input.colleague,
      ...(this.boardPoster
        ? {
            postRequestFrame: (frame) =>
              this.boardPoster!.postControlFrame(frame),
          }
        : {}),
    })

    const shimCmd = this.shimCommandFn()
    let fencedReason: DesktopGrantEndReason | null = null
    let revokePromise: Promise<void> | null = null

    const fenceSync = (reason: DesktopGrantEndReason): void => {
      if (fencedReason === null) {
        fencedReason = reason
      }
      lease.fenceSync(fencedReason)
    }

    const revoke = (reason: DesktopGrantEndReason): Promise<void> => {
      fenceSync(reason)
      if (!revokePromise) {
        const effectiveReason = fencedReason ?? reason
        revokePromise = (async () => {
          try {
            await hub.endAttempt(attemptKey, effectiveReason)
          } finally {
            lease.unregister()
            hub.unregisterAttempt(attemptKey)
          }
        })()
      }
      return revokePromise
    }

    return {
      attemptKey,
      mcpInjection: {
        serverName: DESKTOP_MCP_SERVER_NAME,
        command: shimCmd.command,
        args: shimCmd.args,
        attemptToken: lease.attemptToken,
        shimSocketPath: lease.socketPath,
      },
      fenceSync,
      revoke,
    }
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined)
    }
    const bridge = this.bridgeServer
    const control = this.controlServer
    const hub = this.hub
    this.bridgeServer = null
    this.controlServer = null
    this.hub = null
    if (bridge) await bridge.close().catch(() => undefined)
    if (control) await control.close().catch(() => undefined)
    if (hub) hub.close()
  }
}
