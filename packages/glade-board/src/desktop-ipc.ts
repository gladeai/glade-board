import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, rm } from 'node:fs/promises'
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  DESKTOP_DEFAULT_GRANT_TTL_MS,
  DESKTOP_MAX_PENDING_REQUESTS_PER_ATTEMPT,
  DESKTOP_MAX_TOTAL_REQUESTS_PER_ATTEMPT,
  DESKTOP_MAX_WAIT_SLICE_MS,
  DESKTOP_MIN_WAIT_SLICE_MS,
  DESKTOP_REQUEST_TTL_MS,
  DESKTOP_SAME_USER_NARROWING_NOTICE,
  checkNonGrantableTarget,
  computeDesktopRequestDigest,
  desktopAttemptKey,
  evaluateBrowserHandoffPostcondition,
  extractCanonicalOriginFromUrl,
  gladeDesktopRequestSchema,
  type DesktopActiveGrantSnapshot,
  type DesktopBrokerSession,
  type DesktopConfirmationSurface,
  type DesktopDecisionOutcome,
  type DesktopEndedGrantReceipt,
  type DesktopGrantAuditSummary,
  type DesktopGrantEndReason,
  type DesktopHandoffInboxSnapshot,
  type DesktopLocalDecisionInput,
  type DesktopLocalDecisionResult,
  type DesktopLocalRevokeResult,
  type DesktopPendingRequestProvisioningState,
  type DesktopPendingRequestSnapshot,
  type DesktopRememberedStandingGrantSummary,
  type DesktopSessionKind,
  type DesktopStandingGrantSnapshot,
  type DesktopWaitStatus,
  type GladeDesktopDecisionV1,
  type GladeDesktopGrantEndV1,
  type GladeDesktopGrantV1,
  type GladeDesktopRequestV1,
} from '@gladeai/glade-board-protocol/desktop'
import {
  DesktopAuditWal,
  resolveDesktopAuditWalPath,
  type DesktopWalBoardPoster,
} from './desktop-wal.ts'
import { resolveLocalBoardPaths } from './local.ts'
import {
  PlanControlHub,
  PlanControlIpcError,
  type PlanControlInboxSnapshot,
  type PlanLocalDecisionInput,
  type PlanLocalDecisionResult,
  type PlanManualRunInput,
  type PlanManualRunResult,
  type PlanRunDetailSnapshot,
  type PlanToggleInput,
  type PlanToggleResult,
} from './plan-control.ts'
import type { BoardMcpHub, BoardMcpRpcCallInput } from './mcp-hub.ts'
import {
  DESKTOP_CONTROL_TOOL_DEFINITIONS,
  STATIC_BROWSER_TOOL_DEFINITIONS,
} from './desktop-shim.ts'

const MAX_IPC_BODY_BYTES = 1024 * 1024
const MAX_RECENT_RECEIPTS = 12
const RECENT_RECEIPT_TTL_MS = 10 * 60 * 1_000
const VALID_CONFIRMATION_SURFACES = new Set<DesktopConfirmationSurface>([
  'workbench-local',
  'inspector-local',
  'cli-local',
])
const VALID_DECISIONS = new Set<DesktopDecisionOutcome>([
  'approved',
  'denied',
  'resumed',
])

export class DesktopControlIpcError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.name = 'DesktopControlIpcError'
    this.statusCode = statusCode
    this.code = code
  }
}

function sameSecret(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

/**
 * Resolve the user-private local confirmation IPC endpoint:
 * - Unix: mode-0600 Unix domain socket under `<rootDir>/desktop/control.sock`
 *   (falling back to a short hashed path in `tmpdir()` if the workspace path
 *   would exceed macOS's 104-byte `sun_path` limit).
 * - Windows: per-home named pipe `\\.\pipe\glade-board-desktop-<hash>`.
 */
export function resolveDesktopControlSocketPath(options?: {
  readonly rootDir?: string | undefined
  readonly socketPath?: string | undefined
}): string {
  const explicit =
    options?.socketPath?.trim() ||
    process.env.GLADE_DESKTOP_CONTROL_SOCKET?.trim()
  if (explicit) return explicit

  const { rootDir } = resolveLocalBoardPaths(options?.rootDir)
  if (process.platform === 'win32') {
    const hash = createHash('sha256').update(rootDir).digest('hex').slice(0, 16)
    return `\\\\.\\pipe\\glade-board-desktop-${hash}`
  }

  const candidate = join(rootDir, 'desktop', 'control.sock')
  if (Buffer.byteLength(candidate, 'utf8') <= 96) {
    return candidate
  }
  const hash = createHash('sha256').update(rootDir).digest('hex').slice(0, 16)
  return join(tmpdir(), `glade-desktop-${hash}.sock`)
}

function probeUnixSocketActive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = netConnect({ path: socketPath })
    const timer = setTimeout(() => {
      sock.destroy()
      resolve(false)
    }, 300)
    sock.once('connect', () => {
      clearTimeout(timer)
      sock.destroy()
      resolve(true)
    })
    sock.once('error', () => {
      clearTimeout(timer)
      resolve(false)
    })
  })
}

export interface DesktopAttemptRegistration {
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly leaseEpoch: number
  readonly project: string
  readonly colleague: string
  readonly persona: string
  readonly sessionKind?: DesktopSessionKind | undefined
  readonly originHost?: string | undefined
  readonly originSessionId?: string | undefined
  readonly originLabel?: string | undefined
  readonly extraDeniedOrigins?: readonly string[] | undefined
  /**
   * When true (interactive lead sessions), human `Revoke` closes Chrome and
   * suppresses silent standing-grant auto-open, while allowing a subsequent
   * explicit `desktop_request(kind: "expand")` approved by the human later in
   * the same conversation. Delegated worker attempts leave this false so
   * `human_revoked` latches for the remainder of the attempt.
   */
  readonly allowReRequestAfterRevoke?: boolean | undefined
  /** Optional per-attempt request cap override (default 8 for delegated turns). */
  readonly maxRequests?: number | undefined
  /**
   * Optional sliding idle TTL (ms) extended on tool activity up to
   * `hardMaxTtlMs` (used by connection-bound interactive lead sessions).
   */
  readonly slidingIdleTtlMs?: number | undefined
  /** Optional hard upper bound (ms) on grant lifetime from grant start. */
  readonly hardMaxTtlMs?: number | undefined
  /**
   * Optional lazy standing-grant activation invoked on first `browser_*` tool
   * call when no grant is open yet and standing-grant auto-open has not been
   * suppressed by a human revoke.
   */
  readonly onLazyStandingGrant?: (() => Promise<boolean>) | undefined
  /**
   * Verify and renew the active Board lease before unfreezing a handoff or
   * expanding origins. Rejecting triggers fail-closed `lease_lost` revocation.
   */
  readonly heldRenew: () => Promise<void>
  /**
   * Called after an `expand` request has been locally approved, WAL-fsynced,
   * and lease-verified. Returns the updated live allowed origins.
   */
  readonly onExpandApproved?:
    | ((
        addOrigins: readonly string[],
        decisionMessageId: string,
        overridePersona?: string | undefined,
      ) => Promise<readonly string[]>)
    | undefined
}

export interface DesktopAttachedGrant {
  readonly grantId: string
  readonly session: DesktopBrokerSession
  readonly issuedAt?: string | undefined
  readonly ttlMs?: number | undefined
  readonly hardMaxTtlMs?: number | undefined
  readonly grantFrame?: GladeDesktopGrantV1 | undefined
}

interface InternalGrantRecord {
  readonly grantId: string
  readonly attemptKey: string
  readonly session: DesktopBrokerSession
  readonly issuedAt: string
  readonly ttlMs: number
  readonly slidingIdleTtlMs: number | null
  readonly monotonicHardExpiresAtMs: number
  monotonicExpiresAtMs: number
  revoked: boolean
}

export interface DesktopRequestSettlement {
  readonly status: Exclude<DesktopWaitStatus, 'pending'>
  readonly decision?: DesktopDecisionOutcome | undefined
  readonly decisionMessageId?: string | null | undefined
  readonly landedUrl?: string | undefined
  readonly landedOrigin?: string | undefined
  readonly epoch?: number | undefined
  readonly allowedOrigins?: readonly string[] | undefined
  readonly reason?: string | undefined
}

interface InternalPendingRequest {
  readonly requestMessageId: string
  readonly requestId: string
  readonly requestDigest: string
  readonly brokerNonce: string
  readonly attemptKey: string
  readonly request: GladeDesktopRequestV1
  readonly monotonicCreatedAtMs: number
  readonly monotonicExpiresAtMs: number
  settled: DesktopRequestSettlement | null
  inFlightDecision: boolean
  provisioning: DesktopPendingRequestProvisioningState | null
  readonly waiters: Set<(settlement: DesktopRequestSettlement) => void>
}

interface InternalAttemptRecord {
  readonly attemptKey: string
  readonly registration: DesktopAttemptRegistration
  totalRequestCount: number
  humanRevoked: boolean
  standingGrantSuppressed: boolean
  lazyStandingGrantPromise: Promise<boolean> | null
  fencedReason: DesktopGrantEndReason | null
  activeGrant: InternalGrantRecord | null
  pendingRequest: InternalPendingRequest | null
}

export interface DesktopRememberStandingGrantHandlerInput {
  readonly project: string
  readonly origins: readonly string[]
  readonly profile?: string | undefined
}

export interface DesktopHandoffControlHubOptions {
  readonly rootDir?: string | undefined
  readonly walPath?: string | undefined
  readonly wal?: DesktopAuditWal | undefined
  readonly poster?: DesktopWalBoardPoster | undefined
  readonly nowMonotonicMs?: (() => number) | undefined
  readonly nowWallIso?: (() => string) | undefined
  readonly outboxRetryDelayMs?: number | undefined
  /**
   * Background monotonic TTL sweep cadence in ms (default 15_000; pass `0` to
   * disable periodic sweeps in deterministic unit tests).
   */
  readonly sweepIntervalMs?: number | undefined
  /**
   * Maximum time `submitLocalDecision()` waits for browser launch or clean-page
   * rotation before returning `status: "provisioning"` while work completes in
   * the background. Defaults to 1500ms so local confirmation clicks stay
   * responsive even during cold Chrome startup.
   */
  readonly decisionProvisionWaitMs?: number | undefined
  /**
   * Local human-only callback invoked when an `expand` approval includes
   * `remember: { scope: "project", profile? }`.
   */
  readonly onRememberStandingGrant?:
    | ((
        input: DesktopRememberStandingGrantHandlerInput,
      ) => Promise<DesktopRememberedStandingGrantSummary>)
    | undefined
  /**
   * Optional best-effort local notification callback fired once when a new
   * pending confirmation request enters the inbox.
   */
  readonly onPendingRequestCreated?:
    | ((snapshot: DesktopPendingRequestSnapshot) => void)
    | undefined
  /**
   * Optional read-only provider for standing browser grants from `targets.toml`
   * `[desktop.standing_grants]` so `GET /v1/inbox` surfaces Tier 3 standing
   * permissions without exposing write authority.
   */
  readonly getStandingGrants?:
    | (() => readonly DesktopStandingGrantSnapshot[])
    | undefined
}

/**
 * Single-writer local confirmation hub for RFC 0008.
 *
 * Holds unguessable per-request `brokerNonce` values strictly in broker
 * memory, enforces monotonic request/grant TTLs and per-attempt budgets,
 * fsyncs every local decision and terminal grant-end record to the mode-0600
 * audit WAL before acting, and runs `held.renew()` in parallel with posting
 * `glade-desktop.decision@1` to `desktop/control`.
 */
export class DesktopHandoffControlHub {
  readonly wal: DesktopAuditWal
  private poster: DesktopWalBoardPoster | undefined
  private readonly nowMonotonicMs: () => number
  private readonly nowWallIso: () => string
  private readonly outboxRetryDelayMs: number
  private readonly decisionProvisionWaitMs: number
  private readonly onRememberStandingGrant:
    | ((
        input: DesktopRememberStandingGrantHandlerInput,
      ) => Promise<DesktopRememberedStandingGrantSummary>)
    | undefined
  private readonly onPendingRequestCreated:
    | ((snapshot: DesktopPendingRequestSnapshot) => void)
    | undefined
  private readonly getStandingGrants:
    | (() => readonly DesktopStandingGrantSnapshot[])
    | undefined
  private readonly attempts = new Map<string, InternalAttemptRecord>()
  private readonly grantsById = new Map<string, InternalGrantRecord>()
  private readonly requestsByMessageId = new Map<
    string,
    InternalPendingRequest
  >()
  private readonly requestsByRequestId = new Map<
    string,
    InternalPendingRequest
  >()
  private readonly recentReceipts: {
    readonly receipt: DesktopEndedGrantReceipt
    readonly monotonicRecordedAtMs: number
  }[] = []
  private outboxTimer: ReturnType<typeof setTimeout> | null = null
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private closed = false

  constructor(options: DesktopHandoffControlHubOptions = {}) {
    this.wal =
      options.wal ??
      new DesktopAuditWal(
        options.walPath ?? resolveDesktopAuditWalPath(options.rootDir),
      )
    this.poster = options.poster
    this.nowMonotonicMs = options.nowMonotonicMs ?? (() => performance.now())
    this.nowWallIso = options.nowWallIso ?? (() => new Date().toISOString())
    this.outboxRetryDelayMs = options.outboxRetryDelayMs ?? 1_500
    this.decisionProvisionWaitMs = Math.max(
      0,
      options.decisionProvisionWaitMs ?? 1_500,
    )
    this.onRememberStandingGrant = options.onRememberStandingGrant
    this.onPendingRequestCreated = options.onPendingRequestCreated
    this.getStandingGrants = options.getStandingGrants

    const sweepIntervalMs = options.sweepIntervalMs ?? 15_000
    if (sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => {
        if (!this.closed) this.sweepExpired()
      }, sweepIntervalMs)
      this.sweepTimer.unref?.()
    }
  }

  setBoardPoster(poster: DesktopWalBoardPoster | undefined): void {
    this.poster = poster
    if (poster && !this.closed) {
      this.scheduleOutboxFlush()
    }
  }

  async flushOutbox(): Promise<{
    readonly flushed: number
    readonly remaining: number
    readonly lastError?: string | undefined
  }> {
    if (!this.poster) {
      const pending = await this.wal.pendingEntries()
      return { flushed: 0, remaining: pending.length }
    }
    return this.wal.flushPending(this.poster)
  }

  private scheduleOutboxFlush(): void {
    if (this.closed || !this.poster || this.outboxTimer !== null) return
    this.outboxTimer = setTimeout(() => {
      this.outboxTimer = null
      if (this.closed || !this.poster) return
      void this.wal
        .flushPending(this.poster)
        .then((res) => {
          if (res.remaining > 0 && !this.closed) {
            this.scheduleOutboxFlush()
          }
        })
        .catch(() => {
          if (!this.closed) this.scheduleOutboxFlush()
        })
    }, this.outboxRetryDelayMs)
    this.outboxTimer.unref?.()
  }

  registerAttempt(registration: DesktopAttemptRegistration): string {
    const key = desktopAttemptKey(
      registration.assignmentId,
      registration.attemptId,
    )
    const existing = this.attempts.get(key)
    if (existing) {
      return key
    }
    this.attempts.set(key, {
      attemptKey: key,
      registration,
      totalRequestCount: 0,
      humanRevoked: false,
      standingGrantSuppressed: false,
      lazyStandingGrantPromise: null,
      fencedReason: null,
      activeGrant: null,
      pendingRequest: null,
    })
    return key
  }

  /**
   * Extend a sliding-idle grant's expiration on active tool usage, clamped to
   * its monotonic hard cap. No-op for fixed-TTL grants.
   */
  touchAttemptActivity(attemptKey: string): void {
    this.sweepExpired()
    const attempt = this.attempts.get(attemptKey)
    const grant = attempt?.activeGrant
    if (!grant || grant.revoked || grant.slidingIdleTtlMs === null) return
    const now = this.nowMonotonicMs()
    if (now >= grant.monotonicHardExpiresAtMs) {
      grant.monotonicExpiresAtMs = grant.monotonicHardExpiresAtMs
      this.sweepExpired()
      return
    }
    const nextExpiry = Math.min(
      now + grant.slidingIdleTtlMs,
      grant.monotonicHardExpiresAtMs,
    )
    if (nextExpiry > grant.monotonicExpiresAtMs) {
      grant.monotonicExpiresAtMs = nextExpiry
    }
  }

  /**
   * Lazily activate a project's standing grant on the first `browser_*` tool
   * call for interactive lead sessions. Serialized per attempt and suppressed
   * once the human clicks Stop/Revoke so Chrome never silently re-opens.
   */
  async ensureLazyStandingGrant(attemptKey: string): Promise<boolean> {
    this.sweepExpired()
    const attempt = this.attempts.get(attemptKey)
    if (
      !attempt ||
      attempt.fencedReason !== null ||
      attempt.humanRevoked ||
      attempt.standingGrantSuppressed
    ) {
      return false
    }
    if (attempt.activeGrant && !attempt.activeGrant.revoked) {
      return true
    }
    const activator = attempt.registration.onLazyStandingGrant
    if (!activator) return false
    if (attempt.lazyStandingGrantPromise) {
      return attempt.lazyStandingGrantPromise
    }
    const work = activator().finally(() => {
      if (attempt.lazyStandingGrantPromise === work) {
        attempt.lazyStandingGrantPromise = null
      }
    })
    attempt.lazyStandingGrantPromise = work
    return work
  }

  isAttemptHumanRevoked(assignmentId: string, attemptId: string): boolean {
    const key = desktopAttemptKey(assignmentId, attemptId)
    return this.attempts.get(key)?.humanRevoked === true
  }

  /**
   * Synchronously fence admission for an attempt before awaiting async browser
   * teardown (`endAttempt`). Deterministic first-reason precedence preserves
   * whichever terminal barrier tripped first (`task_canceled` vs `lease_lost`).
   */
  fenceAttemptSync(attemptKey: string, reason: DesktopGrantEndReason): void {
    const attempt = this.attempts.get(attemptKey)
    if (!attempt) return
    if (attempt.fencedReason === null) {
      attempt.fencedReason = reason
    }
    if (reason === 'human_revoked') {
      attempt.humanRevoked = true
    }
    if (attempt.pendingRequest && attempt.pendingRequest.settled === null) {
      this.settlePendingRequest(attempt.pendingRequest, {
        status:
          attempt.fencedReason === 'lease_lost' ? 'lease_lost' : 'revoked',
        reason: `Attempt ended (${attempt.fencedReason}).`,
      })
    }
  }

  /**
   * Inspect an attempt's current broker session state for the per-attempt
   * stdio MCP bridge. Sweeps monotonic grant/request TTLs first.
   */
  getAttemptSessionState(attemptKey: string): {
    readonly exists: boolean
    readonly fencedReason: DesktopGrantEndReason | null
    readonly humanRevoked: boolean
    readonly activeGrant: {
      readonly grantId: string
      readonly session: DesktopBrokerSession
      readonly revoked: boolean
    } | null
  } {
    this.sweepExpired()
    const attempt = this.attempts.get(attemptKey)
    if (!attempt) {
      return {
        exists: false,
        fencedReason: null,
        humanRevoked: false,
        activeGrant: null,
      }
    }
    return {
      exists: true,
      fencedReason: attempt.fencedReason,
      humanRevoked: attempt.humanRevoked,
      activeGrant: attempt.activeGrant
        ? {
            grantId: attempt.activeGrant.grantId,
            session: attempt.activeGrant.session,
            revoked: attempt.activeGrant.revoked,
          }
        : null,
    }
  }

  async attachGrant(
    attemptKey: string,
    grant: DesktopAttachedGrant,
  ): Promise<void> {
    const attempt = this.attempts.get(attemptKey)
    if (!attempt) {
      throw new DesktopControlIpcError(
        404,
        'attempt_not_found',
        `Unknown desktop attempt "${attemptKey}".`,
      )
    }
    if (attempt.humanRevoked) {
      throw new DesktopControlIpcError(
        403,
        'attempt_revoked',
        `Desktop authority was revoked by the human for attempt "${attemptKey}".`,
      )
    }
    if (attempt.activeGrant && !attempt.activeGrant.revoked) {
      throw new DesktopControlIpcError(
        409,
        'single_grant_violation',
        `Attempt "${attemptKey}" already holds active grant "${attempt.activeGrant.grantId}".`,
      )
    }

    const nowMono = this.nowMonotonicMs()
    const slidingIdleTtlMs =
      attempt.registration.slidingIdleTtlMs !== undefined &&
      attempt.registration.slidingIdleTtlMs > 0
        ? attempt.registration.slidingIdleTtlMs
        : null
    const ttlMs =
      grant.ttlMs ?? slidingIdleTtlMs ?? DESKTOP_DEFAULT_GRANT_TTL_MS
    const hardMaxTtlMs = Math.max(
      ttlMs,
      grant.hardMaxTtlMs ?? attempt.registration.hardMaxTtlMs ?? ttlMs,
    )
    const issuedAt = grant.issuedAt ?? this.nowWallIso()
    const record: InternalGrantRecord = {
      grantId: grant.grantId,
      attemptKey,
      session: grant.session,
      issuedAt,
      ttlMs,
      slidingIdleTtlMs,
      monotonicHardExpiresAtMs: nowMono + hardMaxTtlMs,
      monotonicExpiresAtMs: nowMono + ttlMs,
      revoked: false,
    }
    attempt.activeGrant = record
    this.grantsById.set(grant.grantId, record)

    if (grant.grantFrame) {
      const walEntry = await this.wal.appendGrantStart(
        grant.grantFrame,
        issuedAt,
      )
      if (this.poster) {
        try {
          await this.wal.flushEntry(this.poster, walEntry)
        } catch {
          this.scheduleOutboxFlush()
        }
      }
    }
  }

  private settlePendingRequest(
    pending: InternalPendingRequest,
    settlement: DesktopRequestSettlement,
  ): void {
    if (pending.settled !== null) return
    pending.settled = settlement
    const attempt = this.attempts.get(pending.attemptKey)
    if (attempt && attempt.pendingRequest === pending) {
      attempt.pendingRequest = null
    }
    for (const notify of pending.waiters) {
      notify(settlement)
    }
    pending.waiters.clear()
  }

  private sweepExpired(): void {
    const now = this.nowMonotonicMs()
    for (const attempt of this.attempts.values()) {
      const pending = attempt.pendingRequest
      if (
        pending &&
        pending.settled === null &&
        !pending.inFlightDecision &&
        now >= pending.monotonicExpiresAtMs
      ) {
        this.settlePendingRequest(pending, {
          status: 'timeout',
          reason: 'Desktop confirmation request TTL expired.',
        })
      }
      const grant = attempt.activeGrant
      if (grant && !grant.revoked && now >= grant.monotonicExpiresAtMs) {
        void this.revokeGrantInternal(grant.grantId, 'ttl_expired').catch(
          () => {},
        )
      }
    }
  }

  /**
   * Register a worker's `glade-desktop.request@1` in the local confirmation
   * inbox. Enforces revocation latching, per-attempt budgets (max 1 pending,
   * max 8 total), v1 surface/kind restrictions, and permanent non-grantable
   * denylist checks before minting a per-request `brokerNonce`.
   */
  async submitAgentRequest(input: {
    readonly requestMessageId: string
    readonly request: GladeDesktopRequestV1
  }): Promise<
    | {
        readonly status: 'pending'
        readonly requestId: string
        readonly requestMessageId: string
        readonly requestDigest: string
      }
    | {
        readonly status: 'declined' | 'revoked'
        readonly reason: string
      }
  > {
    this.sweepExpired()

    const validated = gladeDesktopRequestSchema['~standard'].validate(
      input.request,
    )
    if ('then' in validated || validated.issues !== undefined) {
      const msg =
        'issues' in validated && validated.issues
          ? validated.issues.map((i) => i.message).join('; ')
          : 'Invalid request payload.'
      return { status: 'declined', reason: msg }
    }
    const req = validated.value
    const attemptKey = desktopAttemptKey(req.assignmentId, req.attemptId)
    const attempt = this.attempts.get(attemptKey)
    if (!attempt) {
      return {
        status: 'declined',
        reason: `Unknown desktop attempt "${attemptKey}".`,
      }
    }
    if (attempt.registration.leaseEpoch !== req.leaseEpoch) {
      return {
        status: 'declined',
        reason: `Stale leaseEpoch ${String(req.leaseEpoch)} (expected ${String(attempt.registration.leaseEpoch)}).`,
      }
    }
    if (attempt.humanRevoked) {
      return {
        status: 'revoked',
        reason:
          'Desktop authority was revoked by the human for this attempt; no further requests are permitted.',
      }
    }
    if (req.kind === 'foreground' || req.surface !== 'browser-origin') {
      return {
        status: 'declined',
        reason: `Request kind "${req.kind}" on surface "${req.surface}" is unsupported in v1 browser-only broker.`,
      }
    }

    // Per-attempt request budgets (RFC 0008 anti-prompt-fatigue limits)
    const maxRequests =
      attempt.registration.maxRequests ?? DESKTOP_MAX_TOTAL_REQUESTS_PER_ATTEMPT
    if (attempt.totalRequestCount >= maxRequests) {
      return {
        status: 'declined',
        reason: `Attempt exceeded maximum of ${String(maxRequests)} desktop requests.`,
      }
    }
    if (
      attempt.pendingRequest !== null &&
      DESKTOP_MAX_PENDING_REQUESTS_PER_ATTEMPT <= 1
    ) {
      return {
        status: 'declined',
        reason:
          'An unresolved desktop request is already pending for this attempt; wait for or cancel it first.',
      }
    }

    // Non-grantable denylist checks (silent auto-decline without prompting)
    const extraDenied = attempt.registration.extraDeniedOrigins ?? []
    if (req.kind === 'expand' && req.addOrigins) {
      for (const origin of req.addOrigins) {
        const deny = checkNonGrantableTarget(origin, extraDenied)
        if (deny.denied) {
          attempt.totalRequestCount += 1
          return { status: 'declined', reason: deny.reason }
        }
      }
    }
    if (req.kind === 'handoff' && req.postcondition) {
      if (req.postcondition.type === 'origin_matches') {
        const deny = checkNonGrantableTarget(
          req.postcondition.origin,
          extraDenied,
        )
        if (deny.denied) {
          attempt.totalRequestCount += 1
          return { status: 'declined', reason: deny.reason }
        }
      } else if (req.postcondition.type === 'url_matches') {
        const baseTarget = req.postcondition.pattern.replace(/\*.*$/, '')
        const deny = checkNonGrantableTarget(baseTarget, extraDenied)
        if (deny.denied) {
          attempt.totalRequestCount += 1
          return { status: 'declined', reason: deny.reason }
        }
      }
    }

    const requestDigest = await computeDesktopRequestDigest(req)
    const brokerNonce = randomBytes(24).toString('base64url')
    const nowMono = this.nowMonotonicMs()
    const wallSpanMs = Math.max(
      1_000,
      Math.min(
        DESKTOP_REQUEST_TTL_MS,
        Date.parse(req.expiresAt) - Date.parse(req.requestedAt),
      ),
    )

    const pending: InternalPendingRequest = {
      requestMessageId: input.requestMessageId,
      requestId: req.requestId,
      requestDigest,
      brokerNonce,
      attemptKey,
      request: req,
      monotonicCreatedAtMs: nowMono,
      monotonicExpiresAtMs: nowMono + wallSpanMs,
      settled: null,
      inFlightDecision: false,
      provisioning: null,
      waiters: new Set(),
    }

    attempt.totalRequestCount += 1
    attempt.pendingRequest = pending
    this.requestsByMessageId.set(input.requestMessageId, pending)
    this.requestsByRequestId.set(req.requestId, pending)

    if (this.onPendingRequestCreated) {
      try {
        this.onPendingRequestCreated(
          this.buildPendingRequestSnapshot(attempt, pending, nowMono),
        )
      } catch {
        // Notification errors must never disrupt request registration.
      }
    }

    return {
      status: 'pending',
      requestId: req.requestId,
      requestMessageId: input.requestMessageId,
      requestDigest,
    }
  }

  /**
   * Bounded long-poll backing `desktop_wait` and `desktop_request`'s optional
   * initial wait slice.
   */
  async waitForRequest(
    attemptKey: string,
    requestId: string,
    waitMs?: number,
    options?: { readonly minWaitMs?: number | undefined },
  ): Promise<
    | { readonly status: 'pending'; readonly retryAfterMs: number }
    | DesktopRequestSettlement
  > {
    this.sweepExpired()
    const pending = this.requestsByRequestId.get(requestId)
    if (!pending || pending.attemptKey !== attemptKey) {
      return {
        status: 'declined',
        reason: `Unknown requestId "${requestId}" for attempt "${attemptKey}".`,
      }
    }
    if (pending.settled !== null) {
      return pending.settled
    }

    const minWaitMs = Math.max(
      1,
      Math.min(
        DESKTOP_MAX_WAIT_SLICE_MS,
        options?.minWaitMs ?? DESKTOP_MIN_WAIT_SLICE_MS,
      ),
    )
    const clampedWait = Math.max(
      minWaitMs,
      Math.min(DESKTOP_MAX_WAIT_SLICE_MS, waitMs ?? DESKTOP_MAX_WAIT_SLICE_MS),
    )
    const remainingMs = Math.max(
      0,
      pending.monotonicExpiresAtMs - this.nowMonotonicMs(),
    )
    if (remainingMs <= 0) {
      this.sweepExpired()
      return (
        pending.settled ?? {
          status: 'timeout',
          reason: 'Desktop confirmation request TTL expired.',
        }
      )
    }

    const sliceMs = Math.min(clampedWait, remainingMs)
    return new Promise((resolve) => {
      const onSettled = (settlement: DesktopRequestSettlement) => {
        clearTimeout(timer)
        resolve(settlement)
      }
      const timer = setTimeout(() => {
        pending.waiters.delete(onSettled)
        this.sweepExpired()
        if (pending.settled !== null) {
          resolve(pending.settled)
          return
        }
        resolve({
          status: 'pending',
          retryAfterMs: Math.min(
            1_000,
            Math.max(
              100,
              Math.ceil(pending.monotonicExpiresAtMs - this.nowMonotonicMs()),
            ),
          ),
        })
      }, sliceMs)
      pending.waiters.add(onSettled)
    })
  }

  /**
   * Handle `desktop_cancel` from the delegated agent. Canceling a pending
   * `handoff` removes it from the inbox and settles `desktop_wait` as
   * `declined`, while NEVER lifting the browser handoff freeze.
   */
  async cancelAgentTarget(
    attemptKey: string,
    target:
      | { readonly requestId: string }
      | { readonly grantId: string }
      | { readonly scope: 'grant' },
  ): Promise<{ readonly canceled: boolean; readonly detail: string }> {
    this.sweepExpired()
    const attempt = this.attempts.get(attemptKey)
    if (!attempt) {
      return { canceled: false, detail: `Unknown attempt "${attemptKey}".` }
    }

    if ('requestId' in target) {
      const pending = attempt.pendingRequest
      if (!pending || pending.requestId !== target.requestId) {
        return {
          canceled: false,
          detail: `No pending request "${target.requestId}" on attempt "${attemptKey}".`,
        }
      }
      this.settlePendingRequest(pending, {
        status: 'declined',
        reason: 'Canceled by agent via desktop_cancel.',
      })
      return {
        canceled: true,
        detail:
          pending.request.kind === 'handoff'
            ? `Canceled pending handoff request "${target.requestId}" (handoff freeze remains active until human resume or grant end).`
            : `Canceled pending request "${target.requestId}".`,
      }
    }

    const grant = attempt.activeGrant
    if (
      !grant ||
      grant.revoked ||
      ('grantId' in target && grant.grantId !== target.grantId)
    ) {
      return {
        canceled: false,
        detail: `No matching active grant for attempt "${attemptKey}".`,
      }
    }
    await this.revokeGrantInternal(grant.grantId, 'agent_canceled')
    return {
      canceled: true,
      detail: `Terminated grant "${grant.grantId}" (endReason: agent_canceled).`,
    }
  }

  /**
   * Tear down an attempt on turn exit, lease loss, or task cancellation.
   */
  async endAttempt(
    attemptKey: string,
    reason: DesktopGrantEndReason,
  ): Promise<void> {
    const attempt = this.attempts.get(attemptKey)
    if (!attempt) return
    this.fenceAttemptSync(attemptKey, reason)
    const effectiveReason = attempt.fencedReason ?? reason
    if (attempt.activeGrant && !attempt.activeGrant.revoked) {
      await this.revokeGrantInternal(
        attempt.activeGrant.grantId,
        effectiveReason,
      )
    }
  }

  /**
   * Remove a finished attempt's in-memory records after `endAttempt()` settles.
   */
  unregisterAttempt(attemptKey: string): void {
    const attempt = this.attempts.get(attemptKey)
    if (!attempt) return
    if (attempt.activeGrant) {
      this.grantsById.delete(attempt.activeGrant.grantId)
    }
    for (const [msgId, req] of this.requestsByMessageId.entries()) {
      if (req.attemptKey === attemptKey) {
        this.requestsByMessageId.delete(msgId)
      }
    }
    for (const [reqId, req] of this.requestsByRequestId.entries()) {
      if (req.attemptKey === attemptKey) {
        this.requestsByRequestId.delete(reqId)
      }
    }
    this.attempts.delete(attemptKey)
  }

  /**
   * Build the local confirmation inbox snapshot served ONLY over the
   * mode-0600 local confirmation socket.
   */
  getInboxSnapshot(): DesktopHandoffInboxSnapshot {
    this.sweepExpired()
    const nowMono = this.nowMonotonicMs()
    const nowWallMs = Date.parse(this.nowWallIso())

    const grants: DesktopActiveGrantSnapshot[] = []
    const requests: DesktopPendingRequestSnapshot[] = []

    for (const attempt of this.attempts.values()) {
      const reg = attempt.registration
      const grant = attempt.activeGrant
      if (grant && !grant.revoked && grant.session.state() !== 'revoked') {
        const remainingMs = Math.max(
          0,
          Math.round(grant.monotonicExpiresAtMs - nowMono),
        )
        grants.push({
          grantId: grant.grantId,
          threadId: reg.threadId,
          assignmentId: reg.assignmentId,
          attemptId: reg.attemptId,
          leaseEpoch: reg.leaseEpoch,
          project: reg.project,
          colleague: reg.colleague,
          ...(reg.sessionKind !== undefined
            ? { sessionKind: reg.sessionKind }
            : {}),
          ...(reg.originHost !== undefined
            ? { originHost: reg.originHost }
            : {}),
          ...(reg.originSessionId !== undefined
            ? { originSessionId: reg.originSessionId }
            : {}),
          ...(reg.originLabel !== undefined
            ? { originLabel: reg.originLabel }
            : {}),
          persona: grant.session.persona,
          surface: 'browser-origin',
          profileTier: 'dedicated',
          state: grant.session.state(),
          epoch: grant.session.epoch(),
          allowedOrigins: grant.session.allowedOrigins(),
          originatingPageUrl: grant.session.originatingPageUrl(),
          issuedAt: grant.issuedAt,
          expiresAt: new Date(nowWallMs + remainingMs).toISOString(),
          remainingMs,
          backend: grant.session.backend,
        })
      }

      const pending = attempt.pendingRequest
      if (pending && pending.settled === null) {
        requests.push(
          this.buildPendingRequestSnapshot(attempt, pending, nowMono),
        )
      }
    }

    const recentlyEnded = this.getRecentReceipts(nowMono)
    const standingGrants = this.getStandingGrants?.() ?? []

    return {
      narrowingNotice: DESKTOP_SAME_USER_NARROWING_NOTICE,
      grants,
      requests,
      ...(recentlyEnded.length > 0 ? { recentlyEnded } : {}),
      ...(standingGrants.length > 0 ? { standingGrants } : {}),
    }
  }

  private recordReceipt(receipt: DesktopEndedGrantReceipt): void {
    const nowMono = this.nowMonotonicMs()
    this.recentReceipts.unshift({
      receipt,
      monotonicRecordedAtMs: nowMono,
    })
    while (this.recentReceipts.length > MAX_RECENT_RECEIPTS) {
      this.recentReceipts.pop()
    }
  }

  private getRecentReceipts(
    nowMono: number,
  ): readonly DesktopEndedGrantReceipt[] {
    const cutoff = nowMono - RECENT_RECEIPT_TTL_MS
    while (
      this.recentReceipts.length > 0 &&
      this.recentReceipts[this.recentReceipts.length - 1]!
        .monotonicRecordedAtMs < cutoff
    ) {
      this.recentReceipts.pop()
    }
    return this.recentReceipts
      .filter((entry) => entry.monotonicRecordedAtMs >= cutoff)
      .map((entry) => entry.receipt)
  }

  private buildPendingRequestSnapshot(
    attempt: InternalAttemptRecord,
    pending: InternalPendingRequest,
    nowMono: number,
  ): DesktopPendingRequestSnapshot {
    const reg = attempt.registration
    const grant = attempt.activeGrant
    const remainingMs = Math.max(
      0,
      Math.round(pending.monotonicExpiresAtMs - nowMono),
    )
    const session = grant && !grant.revoked ? grant.session : null
    return {
      requestMessageId: pending.requestMessageId,
      requestId: pending.requestId,
      requestDigest: pending.requestDigest,
      brokerNonce: pending.brokerNonce,
      threadId: pending.request.threadId,
      assignmentId: pending.request.assignmentId,
      attemptId: pending.request.attemptId,
      leaseEpoch: pending.request.leaseEpoch,
      kind: pending.request.kind,
      surface: pending.request.surface,
      project: reg.project,
      colleague: reg.colleague,
      ...(reg.sessionKind !== undefined
        ? { sessionKind: reg.sessionKind }
        : {}),
      ...(reg.originHost !== undefined ? { originHost: reg.originHost } : {}),
      ...(reg.originSessionId !== undefined
        ? { originSessionId: reg.originSessionId }
        : {}),
      ...(reg.originLabel !== undefined
        ? { originLabel: reg.originLabel }
        : {}),
      persona: session ? session.persona : reg.persona,
      originatingPageUrl: session ? session.originatingPageUrl() : null,
      blockedNavigation: session
        ? session.lastBlockedMainFrameNavigation()
        : null,
      ...(pending.request.addOrigins !== undefined
        ? { addOrigins: pending.request.addOrigins }
        : {}),
      ...(pending.request.postcondition !== undefined
        ? { postcondition: pending.request.postcondition }
        : {}),
      requestedAt: pending.request.requestedAt,
      expiresAt: pending.request.expiresAt,
      remainingMs,
      ...(pending.provisioning !== null
        ? { provisioning: pending.provisioning }
        : {}),
      untrustedAgentReason: pending.request.reason,
    }
  }

  /**
   * Process a local human confirmation decision (`approved` | `denied` |
   * `resumed`) verified by per-request `brokerNonce` and RFC 8785
   * `requestDigest`.
   */
  async submitLocalDecision(
    input: DesktopLocalDecisionInput,
  ): Promise<DesktopLocalDecisionResult> {
    this.sweepExpired()

    if (
      typeof input.requestMessageId !== 'string' ||
      input.requestMessageId.length === 0 ||
      typeof input.requestDigest !== 'string' ||
      input.requestDigest.length === 0 ||
      typeof input.brokerNonce !== 'string' ||
      input.brokerNonce.length === 0
    ) {
      throw new DesktopControlIpcError(
        400,
        'invalid_decision_payload',
        'requestMessageId, requestDigest, and brokerNonce are required.',
      )
    }
    if (!VALID_DECISIONS.has(input.decision)) {
      throw new DesktopControlIpcError(
        400,
        'invalid_decision',
        `Unsupported decision "${String(input.decision)}".`,
      )
    }
    if (!VALID_CONFIRMATION_SURFACES.has(input.confirmationSurface)) {
      throw new DesktopControlIpcError(
        400,
        'invalid_confirmation_surface',
        `Unsupported confirmationSurface "${String(input.confirmationSurface)}".`,
      )
    }

    const pending = this.requestsByMessageId.get(input.requestMessageId)
    if (!pending) {
      throw new DesktopControlIpcError(
        404,
        'request_not_found',
        `No pending desktop request found for requestMessageId "${input.requestMessageId}".`,
      )
    }

    if (
      !sameSecret(input.brokerNonce, pending.brokerNonce) ||
      !sameSecret(input.requestDigest, pending.requestDigest)
    ) {
      throw new DesktopControlIpcError(
        403,
        'invalid_local_proof',
        'Local confirmation proof (brokerNonce or requestDigest) did not match.',
      )
    }

    if (pending.settled !== null) {
      throw new DesktopControlIpcError(
        409,
        'request_already_settled',
        `Request "${pending.requestId}" already settled as "${pending.settled.status}".`,
      )
    }
    if (pending.inFlightDecision) {
      throw new DesktopControlIpcError(
        409,
        'decision_in_flight',
        `Request "${pending.requestId}" already has a confirmation in flight.`,
      )
    }
    if (this.nowMonotonicMs() >= pending.monotonicExpiresAtMs) {
      this.settlePendingRequest(pending, {
        status: 'timeout',
        reason: 'Desktop confirmation request TTL expired.',
      })
      throw new DesktopControlIpcError(
        410,
        'request_expired',
        `Request "${pending.requestId}" expired before confirmation.`,
      )
    }

    const attempt = this.attempts.get(pending.attemptKey)
    if (!attempt) {
      throw new DesktopControlIpcError(
        404,
        'attempt_not_found',
        `Attempt "${pending.attemptKey}" is no longer active.`,
      )
    }
    if (attempt.humanRevoked) {
      throw new DesktopControlIpcError(
        409,
        'attempt_revoked',
        `Desktop authority for attempt "${pending.attemptKey}" was revoked.`,
      )
    }
    if (attempt.registration.leaseEpoch !== pending.request.leaseEpoch) {
      throw new DesktopControlIpcError(
        409,
        'lease_epoch_mismatch',
        `Request leaseEpoch ${String(pending.request.leaseEpoch)} does not match active leaseEpoch ${String(attempt.registration.leaseEpoch)}.`,
      )
    }

    // Validate decision outcome matches request kind.
    if (pending.request.kind === 'handoff') {
      if (input.decision !== 'resumed' && input.decision !== 'denied') {
        throw new DesktopControlIpcError(
          400,
          'decision_kind_mismatch',
          `Handoff request "${pending.requestId}" only accepts "resumed" or "denied" (got "${input.decision}").`,
        )
      }
    } else if (pending.request.kind === 'expand') {
      if (input.decision !== 'approved' && input.decision !== 'denied') {
        throw new DesktopControlIpcError(
          400,
          'decision_kind_mismatch',
          `Expand request "${pending.requestId}" only accepts "approved" or "denied" (got "${input.decision}").`,
        )
      }
    } else {
      throw new DesktopControlIpcError(
        400,
        'unsupported_request_kind',
        `Unsupported request kind "${pending.request.kind}" in v1.`,
      )
    }

    // Validate optional local-human-only `remember` instruction.
    let rememberNormalized:
      | { readonly scope: 'project'; readonly profile?: string | undefined }
      | undefined
    if (input.remember !== undefined) {
      if (pending.request.kind !== 'expand' || input.decision !== 'approved') {
        throw new DesktopControlIpcError(
          400,
          'remember_not_allowed',
          'remember is only supported when approving an "expand" request.',
        )
      }
      if (
        typeof input.remember !== 'object' ||
        input.remember === null ||
        input.remember.scope !== 'project'
      ) {
        throw new DesktopControlIpcError(
          400,
          'invalid_remember_payload',
          'remember.scope must be "project".',
        )
      }
      let profile: string | undefined
      if (input.remember.profile !== undefined) {
        if (typeof input.remember.profile !== 'string') {
          throw new DesktopControlIpcError(
            400,
            'invalid_remember_payload',
            'remember.profile must be a string when provided.',
          )
        }
        const trimmed = input.remember.profile.trim()
        if (trimmed.length > 0) {
          profile = trimmed
        }
      }
      rememberNormalized = {
        scope: 'project',
        ...(profile !== undefined ? { profile } : {}),
      }
    }

    pending.inFlightDecision = true
    let handedOffToBackground = false
    try {
      // 1. Denied (for either `handoff` or `expand`)
      if (input.decision === 'denied') {
        const decisionFrame = this.buildDecisionFrame(pending, input)
        const walEntry = await this.wal.appendDecision({
          brokerNonce: pending.brokerNonce,
          frame: decisionFrame,
          recordedAt: decisionFrame.decidedAt,
        })
        let decisionMessageId: string | null = null
        let outboxQueued = false
        if (this.poster) {
          try {
            decisionMessageId = await this.wal.flushEntry(this.poster, walEntry)
          } catch {
            outboxQueued = true
            this.scheduleOutboxFlush()
          }
        }
        this.settlePendingRequest(pending, {
          status: 'declined',
          decision: 'denied',
          decisionMessageId,
          reason: input.notes ?? 'Denied by local human operator.',
        })
        return {
          status: 'declined',
          decision: 'denied',
          requestId: pending.requestId,
          requestMessageId: pending.requestMessageId,
          decisionMessageId,
          outboxQueued,
        }
      }

      // 2. Handoff Resume (`handoff` + `resumed`)
      if (pending.request.kind === 'handoff') {
        const grant = attempt.activeGrant
        if (!grant || grant.revoked) {
          throw new DesktopControlIpcError(
            409,
            'no_active_grant',
            `No active browser grant found to resume for attempt "${pending.attemptKey}".`,
          )
        }
        const postcondition = pending.request.postcondition
        if (!postcondition) {
          throw new DesktopControlIpcError(
            400,
            'missing_postcondition',
            `Handoff request "${pending.requestId}" is missing a postcondition.`,
          )
        }

        // Pre-check originating page origin + postcondition BEFORE consuming
        // the request or emitting a terminal `resumed` decision so early
        // clicks return `unsatisfied` and keep the freeze active.
        const currentUrl = grant.session.originatingPageUrl()
        if (!currentUrl) {
          return {
            status: 'unsatisfied',
            requestId: pending.requestId,
            requestMessageId: pending.requestMessageId,
            reason: 'Originating browser page was closed.',
          }
        }
        const extraDenied = attempt.registration.extraDeniedOrigins ?? []
        const currentOrigin =
          extractCanonicalOriginFromUrl(currentUrl) ?? undefined
        const postCheck = evaluateBrowserHandoffPostcondition(
          postcondition,
          currentUrl,
          grant.session.allowedOrigins(),
          extraDenied,
        )
        if (!postCheck.ok) {
          return {
            status: 'unsatisfied',
            requestId: pending.requestId,
            requestMessageId: pending.requestMessageId,
            reason: postCheck.reason,
            ...(currentOrigin ? { currentOrigin } : {}),
          }
        }

        // Fsync local audit WAL (<1ms), then run `held.renew()` in parallel
        // with posting `glade-desktop.decision@1` (RFC 0008 write-ahead audit).
        const decisionFrame = this.buildDecisionFrame(pending, input)
        const walEntry = await this.wal.appendDecision({
          brokerNonce: pending.brokerNonce,
          frame: decisionFrame,
          recordedAt: decisionFrame.decidedAt,
        })
        const [renewRes, postRes] = await Promise.allSettled([
          attempt.registration.heldRenew(),
          this.poster
            ? this.wal.flushEntry(this.poster, walEntry)
            : Promise.resolve<string | null>(null),
        ])

        if (renewRes.status === 'rejected') {
          await this.endAttempt(pending.attemptKey, 'lease_lost')
          throw new DesktopControlIpcError(
            409,
            'lease_lost',
            `Board lease renewal failed during resume: ${renewRes.reason instanceof Error ? renewRes.reason.message : String(renewRes.reason)}`,
          )
        }

        let decisionMessageId: string | null = null
        let outboxQueued = false
        if (postRes.status === 'fulfilled') {
          decisionMessageId = postRes.value
        } else {
          outboxQueued = true
          this.scheduleOutboxFlush()
        }

        pending.provisioning = {
          decision: 'resumed',
          startedAt: this.nowWallIso(),
        }

        type ResumeOutcome =
          | { readonly ok: true; readonly result: DesktopLocalDecisionResult }
          | { readonly ok: false; readonly error: unknown }

        const resumeWork: Promise<ResumeOutcome> = grant.session
          .resumeHandoff(postcondition)
          .then<ResumeOutcome>((resumeResult) => {
            if (resumeResult.status === 'unsatisfied') {
              return {
                ok: true,
                result: {
                  status: 'unsatisfied',
                  requestId: pending.requestId,
                  requestMessageId: pending.requestMessageId,
                  reason: resumeResult.reason,
                  ...(resumeResult.currentOrigin
                    ? { currentOrigin: resumeResult.currentOrigin }
                    : {}),
                },
              }
            }
            if (pending.settled === null) {
              this.settlePendingRequest(pending, {
                status: 'satisfied',
                decision: 'resumed',
                decisionMessageId,
                landedUrl: resumeResult.landedUrl,
                landedOrigin: resumeResult.landedOrigin,
                epoch: resumeResult.epoch,
              })
            }
            return {
              ok: true,
              result: {
                status: 'satisfied',
                decision: 'resumed',
                requestId: pending.requestId,
                requestMessageId: pending.requestMessageId,
                decisionMessageId,
                outboxQueued,
                landedUrl: resumeResult.landedUrl,
                landedOrigin: resumeResult.landedOrigin,
                epoch: resumeResult.epoch,
              },
            }
          })
          .catch<ResumeOutcome>((error: unknown) => ({ ok: false, error }))
          .finally(() => {
            pending.provisioning = null
            pending.inFlightDecision = false
          })

        const raced = await this.raceProvisioning(resumeWork)
        if (raced.completed) {
          if (!raced.value.ok) throw raced.value.error
          return raced.value.result
        }
        handedOffToBackground = true
        return {
          status: 'provisioning',
          decision: 'resumed',
          requestId: pending.requestId,
          requestMessageId: pending.requestMessageId,
          decisionMessageId,
          outboxQueued,
        }
      }

      // 3. Origin Expansion (`expand` + `approved`)
      const addOrigins = pending.request.addOrigins ?? []
      if (addOrigins.length === 0) {
        throw new DesktopControlIpcError(
          400,
          'missing_add_origins',
          `Expand request "${pending.requestId}" has no addOrigins.`,
        )
      }

      if (rememberNormalized && !this.onRememberStandingGrant) {
        throw new DesktopControlIpcError(
          501,
          'remember_unavailable',
          'Standing grant persistence is not configured on this desktop control hub.',
        )
      }

      const decisionFrame = this.buildDecisionFrame(pending, input)
      const walEntry = await this.wal.appendDecision({
        brokerNonce: pending.brokerNonce,
        frame: decisionFrame,
        recordedAt: decisionFrame.decidedAt,
      })
      const [renewRes, postRes] = await Promise.allSettled([
        attempt.registration.heldRenew(),
        this.poster
          ? this.wal.flushEntry(this.poster, walEntry)
          : Promise.resolve<string | null>(null),
      ])

      if (renewRes.status === 'rejected') {
        await this.endAttempt(pending.attemptKey, 'lease_lost')
        throw new DesktopControlIpcError(
          409,
          'lease_lost',
          `Board lease renewal failed during expand approval: ${renewRes.reason instanceof Error ? renewRes.reason.message : String(renewRes.reason)}`,
        )
      }

      let decisionMessageId: string | null = null
      let outboxQueued = false
      if (postRes.status === 'fulfilled') {
        decisionMessageId = postRes.value
      } else {
        outboxQueued = true
        this.scheduleOutboxFlush()
      }

      let remembered: DesktopRememberedStandingGrantSummary | undefined
      if (rememberNormalized && this.onRememberStandingGrant) {
        try {
          remembered = await this.onRememberStandingGrant({
            project: attempt.registration.project,
            origins: addOrigins,
            ...(rememberNormalized.profile !== undefined
              ? { profile: rememberNormalized.profile }
              : {}),
          })
        } catch (err) {
          throw new DesktopControlIpcError(
            422,
            'remember_failed',
            `Failed to persist standing grant in targets.toml: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }

      const executeExpand = async (): Promise<readonly string[]> => {
        if (attempt.registration.onExpandApproved) {
          return attempt.registration.onExpandApproved(
            addOrigins,
            decisionMessageId ?? walEntry.idempotencyKey,
            rememberNormalized?.profile,
          )
        }
        if (attempt.activeGrant && !attempt.activeGrant.revoked) {
          return attempt.activeGrant.session.expandOrigins(addOrigins)
        }
        throw new DesktopControlIpcError(
          409,
          'no_active_grant',
          `No active browser grant or bootstrap handler registered for attempt "${pending.attemptKey}".`,
        )
      }

      pending.provisioning = {
        decision: 'approved',
        startedAt: this.nowWallIso(),
      }

      type ExpandOutcome =
        | { readonly ok: true; readonly result: DesktopLocalDecisionResult }
        | { readonly ok: false; readonly error: unknown }

      let returnedProvisioning = false
      const expandWork: Promise<ExpandOutcome> = executeExpand()
        .then<ExpandOutcome>((updatedOrigins) => {
          if (pending.settled === null) {
            this.settlePendingRequest(pending, {
              status: 'satisfied',
              decision: 'approved',
              decisionMessageId,
              allowedOrigins: updatedOrigins,
            })
          }
          return {
            ok: true,
            result: {
              status: 'satisfied',
              decision: 'approved',
              requestId: pending.requestId,
              requestMessageId: pending.requestMessageId,
              decisionMessageId,
              outboxQueued,
              allowedOrigins: updatedOrigins,
              ...(remembered !== undefined ? { remembered } : {}),
            },
          }
        })
        .catch<ExpandOutcome>((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          if (returnedProvisioning && pending.settled === null) {
            this.settlePendingRequest(pending, {
              status: 'declined',
              reason: `Browser provisioning failed: ${message}`,
            })
            this.recordReceipt({
              id: `receipt-prov-${pending.requestId}`,
              kind: 'provisioning_failed',
              requestId: pending.requestId,
              threadId: attempt.registration.threadId,
              assignmentId: attempt.registration.assignmentId,
              attemptId: attempt.registration.attemptId,
              project: attempt.registration.project,
              colleague: attempt.registration.colleague,
              ...(attempt.registration.sessionKind !== undefined
                ? { sessionKind: attempt.registration.sessionKind }
                : {}),
              ...(attempt.registration.originHost !== undefined
                ? { originHost: attempt.registration.originHost }
                : {}),
              ...(attempt.registration.originSessionId !== undefined
                ? { originSessionId: attempt.registration.originSessionId }
                : {}),
              ...(attempt.registration.originLabel !== undefined
                ? { originLabel: attempt.registration.originLabel }
                : {}),
              persona:
                rememberNormalized?.profile ?? attempt.registration.persona,
              allowedOrigins: [...addOrigins],
              endReason: message,
              endedAt: this.nowWallIso(),
              totalActions: 0,
              actionCounts: {},
              ...(remembered !== undefined
                ? { rememberedProject: remembered.project }
                : {}),
            })
          }
          return { ok: false, error }
        })
        .finally(() => {
          pending.provisioning = null
          pending.inFlightDecision = false
        })

      const raced = await this.raceProvisioning(expandWork)
      if (raced.completed) {
        if (!raced.value.ok) throw raced.value.error
        return raced.value.result
      }
      returnedProvisioning = true
      handedOffToBackground = true
      return {
        status: 'provisioning',
        decision: 'approved',
        requestId: pending.requestId,
        requestMessageId: pending.requestMessageId,
        decisionMessageId,
        outboxQueued,
        ...(remembered !== undefined ? { remembered } : {}),
      }
    } finally {
      if (!handedOffToBackground) {
        pending.provisioning = null
        pending.inFlightDecision = false
      }
    }
  }

  private raceProvisioning<T>(
    work: Promise<T>,
  ): Promise<
    | { readonly completed: true; readonly value: T }
    | { readonly completed: false }
  > {
    if (this.decisionProvisionWaitMs === 0) {
      return Promise.resolve({ completed: false })
    }
    return new Promise((resolve) => {
      let done = false
      const timer = setTimeout(() => {
        if (done) return
        done = true
        resolve({ completed: false })
      }, this.decisionProvisionWaitMs)
      timer.unref?.()
      void work.then((value) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve({ completed: true, value })
      })
    })
  }

  private buildDecisionFrame(
    pending: InternalPendingRequest,
    input: DesktopLocalDecisionInput,
  ): GladeDesktopDecisionV1 {
    return {
      requestMessageId: pending.requestMessageId,
      requestDigest: pending.requestDigest,
      threadId: pending.request.threadId,
      assignmentId: pending.request.assignmentId,
      attemptId: pending.request.attemptId,
      leaseEpoch: pending.request.leaseEpoch,
      decision: input.decision,
      confirmationSurface: input.confirmationSurface,
      decidedAt: this.nowWallIso(),
      ...(input.notes !== undefined && input.notes.trim().length > 0
        ? { notes: input.notes.trim() }
        : {}),
    }
  }

  /**
   * Human-triggered revocation via local IPC (`glade-board handoff revoke` or
   * loopback inspector). Latches revocation for the remainder of the attempt.
   */
  async revokeGrant(grantId: string): Promise<DesktopLocalRevokeResult> {
    const result = await this.revokeGrantInternal(grantId, 'human_revoked')
    if (!result) {
      throw new DesktopControlIpcError(
        404,
        'grant_not_found',
        `No active desktop grant found for grantId "${grantId}".`,
      )
    }
    return {
      grantId,
      endReason: 'human_revoked',
      grantEndMessageId: result.grantEndMessageId,
      outboxQueued: result.outboxQueued,
      auditSummary: result.auditSummary,
    }
  }

  /**
   * Bring an active grant's dedicated Chrome window to the foreground for a
   * local human operator (e.g. from the loopback inspector "Focus Chrome"
   * button during a suspended handoff).
   */
  async focusGrant(grantId: string): Promise<{
    readonly ok: true
    readonly grantId: string
    readonly activated: boolean
    readonly detail?: string | undefined
  }> {
    this.sweepExpired()
    const grant = this.grantsById.get(grantId)
    if (!grant || grant.revoked) {
      throw new DesktopControlIpcError(
        404,
        'grant_not_found',
        `No active desktop grant found for grantId "${grantId}".`,
      )
    }
    if (typeof grant.session.focusWindow === 'function') {
      const outcome = await grant.session.focusWindow()
      if (outcome && typeof outcome === 'object' && 'activated' in outcome) {
        return {
          ok: true,
          grantId,
          activated: outcome.activated,
          ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
        }
      }
      return { ok: true, grantId, activated: true }
    }
    return {
      ok: true,
      grantId,
      activated: false,
      detail: 'Browser session does not support window focus.',
    }
  }

  private async revokeGrantInternal(
    grantId: string,
    endReason: DesktopGrantEndReason,
  ): Promise<{
    readonly grantEndMessageId: string | null
    readonly outboxQueued: boolean
    readonly auditSummary: DesktopGrantAuditSummary
  } | null> {
    const grant = this.grantsById.get(grantId)
    if (!grant || grant.revoked) return null
    grant.revoked = true

    const allowedOriginsSnapshot = [...grant.session.allowedOrigins()]
    const personaSnapshot = grant.session.persona
    const attempt = this.attempts.get(grant.attemptKey)
    if (attempt) {
      if (
        attempt.activeGrant === grant &&
        attempt.registration.allowReRequestAfterRevoke
      ) {
        attempt.activeGrant = null
      }
      if (endReason === 'human_revoked') {
        attempt.standingGrantSuppressed = true
        if (!attempt.registration.allowReRequestAfterRevoke) {
          attempt.humanRevoked = true
        }
      }
      if (attempt.pendingRequest && attempt.pendingRequest.settled === null) {
        this.settlePendingRequest(attempt.pendingRequest, {
          status: endReason === 'lease_lost' ? 'lease_lost' : 'revoked',
          reason: `Grant "${grantId}" revoked (${endReason}).`,
        })
      }
    }

    const auditSummary = await grant.session.revoke(endReason)
    const reg = attempt?.registration
    const endedAt = this.nowWallIso()
    let grantEndMessageId: string | null = null
    let outboxQueued = false

    if (reg) {
      const totalActions = Object.entries(auditSummary.actionCounts).reduce(
        (sum, [action, n]) =>
          action === 'grant_start' || action === 'grant_end'
            ? sum
            : sum + (Number.isFinite(n) ? n : 0),
        0,
      )
      this.recordReceipt({
        id: `receipt-grant-${grant.grantId}`,
        kind: 'grant_ended',
        grantId: grant.grantId,
        threadId: reg.threadId,
        assignmentId: reg.assignmentId,
        attemptId: reg.attemptId,
        project: reg.project,
        colleague: reg.colleague,
        ...(reg.sessionKind !== undefined
          ? { sessionKind: reg.sessionKind }
          : {}),
        ...(reg.originHost !== undefined ? { originHost: reg.originHost } : {}),
        ...(reg.originSessionId !== undefined
          ? { originSessionId: reg.originSessionId }
          : {}),
        ...(reg.originLabel !== undefined
          ? { originLabel: reg.originLabel }
          : {}),
        persona: personaSnapshot,
        allowedOrigins: allowedOriginsSnapshot,
        endReason,
        endedAt,
        totalActions,
        actionCounts: { ...auditSummary.actionCounts },
        auditDigestPrefix: auditSummary.auditDigest.slice(0, 12),
      })

      // Flush any buffered decisions ahead of `grant-end` so audit order stays intact.
      if (this.poster) {
        await this.wal.flushPending(this.poster).catch(() => {})
      }
      const grantEndFrame: GladeDesktopGrantEndV1 = {
        grantId: grant.grantId,
        threadId: reg.threadId,
        assignmentId: reg.assignmentId,
        attemptId: reg.attemptId,
        leaseEpoch: reg.leaseEpoch,
        endReason,
        endedAt,
        actionCounts: auditSummary.actionCounts,
        auditDigest: auditSummary.auditDigest,
      }
      const walEntry = await this.wal.appendGrantEnd(grantEndFrame, endedAt)
      if (this.poster) {
        try {
          grantEndMessageId = await this.wal.flushEntry(this.poster, walEntry)
        } catch {
          outboxQueued = true
          this.scheduleOutboxFlush()
        }
      }
    }

    return { grantEndMessageId, outboxQueued, auditSummary }
  }

  close(): void {
    this.closed = true
    if (this.outboxTimer !== null) {
      clearTimeout(this.outboxTimer)
      this.outboxTimer = null
    }
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
  }
}

// ---------------------------------------------------------------------------
// Local mode-0600 HTTP-over-Unix-Socket / Named-Pipe IPC server & client
// ---------------------------------------------------------------------------

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_IPC_BODY_BYTES) {
        reject(
          new DesktopControlIpcError(
            413,
            'payload_too_large',
            'IPC request payload exceeds limit.',
          ),
        )
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw.length === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(
          new DesktopControlIpcError(
            400,
            'invalid_json',
            'IPC request body is not valid JSON.',
          ),
        )
      }
    })
    req.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

export interface DesktopLeadSessionRegisterInput {
  readonly project: string
  readonly originHost?: string | undefined
  readonly originSessionId?: string | undefined
  readonly originLabel?: string | undefined
  readonly clientPid?: number | undefined
  readonly idleTtlMs?: number | undefined
  readonly hardMaxTtlMs?: number | undefined
}

export interface DesktopLeadSessionRegisterResult {
  readonly leadSessionId: string
  readonly attemptKey: string
  readonly attemptToken: string
  readonly shimSocketPath: string
  readonly project: string
  readonly persona: string
  readonly idleTtlMs: number
  readonly hardMaxTtlMs: number
  readonly hasStandingGrant: boolean
}

export interface DesktopLeadSessionCloseResult {
  readonly ok: true
  readonly leadSessionId: string
  readonly closed: boolean
}

export interface SupervisorHealthDetails {
  readonly version?: string | undefined
  readonly draining?: boolean | undefined
  readonly activeWorkerTasks?: number | undefined
  readonly inFlightMcpCalls?: number | undefined
}

export interface SupervisorDrainInput {
  readonly reason?: string | undefined
  readonly restart?: boolean | undefined
  readonly waitMs?: number | undefined
}

export interface SupervisorDrainResult {
  readonly ok: true
  readonly draining: true
  readonly drained: boolean
  readonly restartRequested: boolean
  readonly pid: number
  readonly version?: string | undefined
  readonly remaining: {
    readonly workers: number
    readonly mcpCalls: number
    readonly activeGrants: number
    readonly pendingRequests: number
  }
}

export interface RunningDesktopControlIpcServer {
  readonly socketPath: string
  close(): Promise<void>
}

export async function startDesktopControlIpcServer(options: {
  readonly hub: DesktopHandoffControlHub
  readonly planHub?: PlanControlHub | undefined
  readonly mcpHub?: BoardMcpHub | undefined
  readonly supervisorVersion?: string | undefined
  readonly onSupervisorHealth?: (() => SupervisorHealthDetails) | undefined
  readonly onSupervisorDrain?:
    | ((input: SupervisorDrainInput) => Promise<SupervisorDrainResult>)
    | undefined
  readonly rootDir?: string | undefined
  readonly socketPath?: string | undefined
  readonly onRegisterLeadSession?:
    | ((
        input: DesktopLeadSessionRegisterInput,
      ) => Promise<DesktopLeadSessionRegisterResult>)
    | undefined
  readonly onCloseLeadSession?:
    | ((
        leadSessionId: string,
        reason?: DesktopGrantEndReason | undefined,
      ) => Promise<DesktopLeadSessionCloseResult>)
    | undefined
}): Promise<RunningDesktopControlIpcServer> {
  const socketPath = resolveDesktopControlSocketPath({
    rootDir: options.rootDir,
    socketPath: options.socketPath,
  })

  if (process.platform !== 'win32') {
    await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 })
    const active = await probeUnixSocketActive(socketPath)
    if (active) {
      throw new DesktopControlIpcError(
        409,
        'socket_in_use',
        `Desktop control socket is already active at "${socketPath}".`,
      )
    }
    await rm(socketPath, { force: true }).catch(() => {})
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      let url: URL
      try {
        url = new URL(req.url ?? '/', 'http://desktop-ipc.local')
      } catch {
        sendJson(res, 400, {
          error: { code: 'bad_request', message: 'Malformed IPC request URL.' },
        })
        return
      }

      if (req.method === 'GET' && url.pathname === '/v1/health') {
        const inbox = options.hub.getInboxSnapshot()
        const sup = options.onSupervisorHealth?.()
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          ...((sup?.version ?? options.supervisorVersion)
            ? { version: sup?.version ?? options.supervisorVersion }
            : {}),
          draining: sup?.draining === true,
          activeGrants: inbox.grants.length,
          pendingRequests: inbox.requests.length,
          activeWorkerTasks: sup?.activeWorkerTasks ?? 0,
          inFlightMcpCalls:
            sup?.inFlightMcpCalls ?? options.mcpHub?.inFlightCount ?? 0,
          plansEnabled: Boolean(options.planHub),
          mcpEnabled: Boolean(options.mcpHub),
        })
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/supervisor/drain') {
        if (!options.onSupervisorDrain) {
          sendJson(res, 501, {
            error: {
              code: 'drain_unavailable',
              message:
                'Cooperative supervisor drain is not enabled on this control server.',
            },
          })
          return
        }
        const rawBody = (await readJsonBody(
          req,
        )) as Partial<SupervisorDrainInput>
        const result = await options.onSupervisorDrain({
          ...(typeof rawBody.reason === 'string' && rawBody.reason.trim()
            ? { reason: rawBody.reason.trim().slice(0, 120) }
            : {}),
          ...(typeof rawBody.restart === 'boolean'
            ? { restart: rawBody.restart }
            : {}),
          ...(typeof rawBody.waitMs === 'number' &&
          Number.isFinite(rawBody.waitMs)
            ? { waitMs: rawBody.waitMs }
            : {}),
        })
        sendJson(res, 200, result)
        return
      }

      if (req.method === 'GET' && url.pathname === '/v1/mcp/tools') {
        if (!options.mcpHub) {
          sendJson(res, 501, {
            error: {
              code: 'mcp_unavailable',
              message:
                'Supervisor-hosted Board MCP routes are not enabled on this control server.',
            },
          })
          return
        }
        const fencedParam = url.searchParams.get('fenced')
        const fenced = fencedParam === '1' || fencedParam === 'true'
        sendJson(res, 200, options.mcpHub.listTools({ fenced }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/mcp/call') {
        if (!options.mcpHub) {
          sendJson(res, 501, {
            error: {
              code: 'mcp_unavailable',
              message:
                'Supervisor-hosted Board MCP routes are not enabled on this control server.',
            },
          })
          return
        }
        const rawBody = (await readJsonBody(
          req,
        )) as Partial<BoardMcpRpcCallInput>
        const connectionId =
          typeof rawBody.connectionId === 'string'
            ? rawBody.connectionId.trim()
            : ''
        const name = typeof rawBody.name === 'string' ? rawBody.name.trim() : ''
        if (!connectionId || !name) {
          throw new DesktopControlIpcError(
            400,
            'invalid_mcp_call',
            'MCP call requires non-empty connectionId and name.',
          )
        }
        const argsObj =
          typeof rawBody.arguments === 'object' &&
          rawBody.arguments !== null &&
          !Array.isArray(rawBody.arguments)
            ? rawBody.arguments
            : {}
        const result = await options.mcpHub.callTool({
          connectionId,
          name,
          arguments: argsObj,
          fenced: rawBody.fenced === true,
          ...(typeof rawBody.clientPid === 'number' &&
          Number.isInteger(rawBody.clientPid) &&
          rawBody.clientPid > 0
            ? { clientPid: rawBody.clientPid }
            : {}),
          ...(typeof rawBody.originHost === 'string' &&
          rawBody.originHost.trim()
            ? { originHost: rawBody.originHost.trim() }
            : {}),
          ...(typeof rawBody.originSessionId === 'string' &&
          rawBody.originSessionId.trim()
            ? { originSessionId: rawBody.originSessionId.trim() }
            : {}),
          ...(typeof rawBody.originLabel === 'string' &&
          rawBody.originLabel.trim()
            ? { originLabel: rawBody.originLabel.trim() }
            : {}),
          ...(typeof rawBody.cwd === 'string' && rawBody.cwd.trim()
            ? { cwd: rawBody.cwd.trim() }
            : {}),
        })
        sendJson(res, 200, result)
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/mcp/close') {
        if (!options.mcpHub) {
          sendJson(res, 501, {
            error: {
              code: 'mcp_unavailable',
              message:
                'Supervisor-hosted Board MCP routes are not enabled on this control server.',
            },
          })
          return
        }
        const rawBody = (await readJsonBody(req)) as {
          readonly connectionId?: string | undefined
        }
        const connectionId =
          typeof rawBody.connectionId === 'string'
            ? rawBody.connectionId.trim()
            : ''
        const closed = connectionId
          ? options.mcpHub.closeConnection(connectionId)
          : false
        sendJson(res, 200, { ok: true, closed })
        return
      }

      if (req.method === 'GET' && url.pathname === '/v1/desktop/tools') {
        sendJson(res, 200, {
          version: options.supervisorVersion ?? '0.0.0',
          tools: [
            ...STATIC_BROWSER_TOOL_DEFINITIONS,
            ...DESKTOP_CONTROL_TOOL_DEFINITIONS,
          ],
        })
        return
      }

      if (req.method === 'GET' && url.pathname === '/v1/inbox') {
        sendJson(res, 200, options.hub.getInboxSnapshot())
        return
      }

      if (req.method === 'GET' && url.pathname === '/v1/plans/inbox') {
        if (!options.planHub) {
          sendJson(res, 501, {
            error: {
              code: 'plans_unavailable',
              message:
                'Local Plan confirmation routes are not enabled on this control server.',
            },
          })
          return
        }
        const planInbox = await options.planHub.getInbox()
        sendJson(res, 200, planInbox)
        return
      }

      if (req.method === 'GET' && url.pathname.startsWith('/v1/plans/runs/')) {
        if (!options.planHub) {
          sendJson(res, 501, {
            error: {
              code: 'plans_unavailable',
              message:
                'Local Plan confirmation routes are not enabled on this control server.',
            },
          })
          return
        }
        const rawSegment = url.pathname.slice('/v1/plans/runs/'.length)
        if (!rawSegment || rawSegment.includes('/')) {
          throw new PlanControlIpcError(
            400,
            'invalid_run_id',
            'runId must be a single canonical run_<16 lowercase hex> segment.',
          )
        }
        let decodedRunId: string
        try {
          decodedRunId = decodeURIComponent(rawSegment)
        } catch {
          throw new PlanControlIpcError(
            400,
            'invalid_run_id',
            'Malformed runId encoding.',
          )
        }
        const detail = await options.planHub.getRunDetail(decodedRunId)
        sendJson(res, 200, detail)
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/plans/decisions') {
        if (!options.planHub) {
          sendJson(res, 501, {
            error: {
              code: 'plans_unavailable',
              message:
                'Local Plan confirmation routes are not enabled on this control server.',
            },
          })
          return
        }
        const rawBody = await readJsonBody(req)
        if (
          typeof rawBody !== 'object' ||
          rawBody === null ||
          Array.isArray(rawBody)
        ) {
          throw new DesktopControlIpcError(
            400,
            'invalid_body',
            'Request body must be a JSON object.',
          )
        }
        const result = await options.planHub.submitDecision(
          rawBody as PlanLocalDecisionInput,
        )
        sendJson(res, 200, result)
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/plans/toggle') {
        if (!options.planHub) {
          sendJson(res, 501, {
            error: {
              code: 'plans_unavailable',
              message:
                'Local Plan confirmation routes are not enabled on this control server.',
            },
          })
          return
        }
        const rawBody = await readJsonBody(req)
        if (
          typeof rawBody !== 'object' ||
          rawBody === null ||
          Array.isArray(rawBody)
        ) {
          throw new DesktopControlIpcError(
            400,
            'invalid_body',
            'Request body must be a JSON object.',
          )
        }
        const result = await options.planHub.toggleAutomation(
          rawBody as PlanToggleInput,
        )
        sendJson(res, 200, result)
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/plans/run') {
        if (!options.planHub) {
          sendJson(res, 501, {
            error: {
              code: 'plans_unavailable',
              message:
                'Local Plan confirmation routes are not enabled on this control server.',
            },
          })
          return
        }
        const rawBody = await readJsonBody(req)
        if (
          typeof rawBody !== 'object' ||
          rawBody === null ||
          Array.isArray(rawBody)
        ) {
          throw new DesktopControlIpcError(
            400,
            'invalid_body',
            'Request body must be a JSON object.',
          )
        }
        const result = await options.planHub.runManual(
          rawBody as PlanManualRunInput,
        )
        sendJson(res, 200, result)
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/decisions') {
        const body = (await readJsonBody(
          req,
        )) as Partial<DesktopLocalDecisionInput>
        const result = await options.hub.submitLocalDecision(
          body as DesktopLocalDecisionInput,
        )
        sendJson(res, 200, result)
        return
      }

      const revokeMatch = /^\/v1\/grants\/([^/]+)\/revoke$/.exec(url.pathname)
      if (req.method === 'POST' && revokeMatch) {
        const grantId = decodeURIComponent(revokeMatch[1]!)
        const result = await options.hub.revokeGrant(grantId)
        sendJson(res, 200, result)
        return
      }

      const focusMatch = /^\/v1\/grants\/([^/]+)\/focus$/.exec(url.pathname)
      if (req.method === 'POST' && focusMatch) {
        const grantId = decodeURIComponent(focusMatch[1]!)
        const result = await options.hub.focusGrant(grantId)
        sendJson(res, 200, result)
        return
      }

      if (req.method === 'POST' && url.pathname === '/v1/lead-sessions') {
        if (!options.onRegisterLeadSession) {
          sendJson(res, 501, {
            error: {
              code: 'lead_sessions_unavailable',
              message:
                'Direct lead desktop sessions are not enabled on this control server.',
            },
          })
          return
        }
        const body = (await readJsonBody(
          req,
        )) as Partial<DesktopLeadSessionRegisterInput>
        const project =
          typeof body.project === 'string' ? body.project.trim() : ''
        if (!project) {
          throw new DesktopControlIpcError(
            400,
            'invalid_lead_session',
            'Lead session registration requires a non-empty project.',
          )
        }
        const result = await options.onRegisterLeadSession({
          project,
          ...(typeof body.originHost === 'string' && body.originHost.trim()
            ? { originHost: body.originHost.trim() }
            : {}),
          ...(typeof body.originSessionId === 'string' &&
          body.originSessionId.trim()
            ? { originSessionId: body.originSessionId.trim() }
            : {}),
          ...(typeof body.originLabel === 'string' && body.originLabel.trim()
            ? { originLabel: body.originLabel.trim() }
            : {}),
          ...(typeof body.clientPid === 'number' &&
          Number.isInteger(body.clientPid) &&
          body.clientPid > 0
            ? { clientPid: body.clientPid }
            : {}),
          ...(typeof body.idleTtlMs === 'number' &&
          Number.isFinite(body.idleTtlMs) &&
          body.idleTtlMs > 0
            ? { idleTtlMs: body.idleTtlMs }
            : {}),
          ...(typeof body.hardMaxTtlMs === 'number' &&
          Number.isFinite(body.hardMaxTtlMs) &&
          body.hardMaxTtlMs > 0
            ? { hardMaxTtlMs: body.hardMaxTtlMs }
            : {}),
        })
        sendJson(res, 200, result)
        return
      }

      const closeLeadMatch = /^\/v1\/lead-sessions\/([^/]+)\/close$/.exec(
        url.pathname,
      )
      if (req.method === 'POST' && closeLeadMatch) {
        if (!options.onCloseLeadSession) {
          sendJson(res, 501, {
            error: {
              code: 'lead_sessions_unavailable',
              message:
                'Direct lead desktop sessions are not enabled on this control server.',
            },
          })
          return
        }
        const leadSessionId = decodeURIComponent(closeLeadMatch[1]!)
        const body = (await readJsonBody(req)) as {
          readonly reason?: DesktopGrantEndReason | undefined
        }
        const result = await options.onCloseLeadSession(
          leadSessionId,
          body.reason,
        )
        sendJson(res, 200, result)
        return
      }

      sendJson(res, 404, {
        error: { code: 'not_found', message: `Unknown route ${url.pathname}` },
      })
    })().catch((err: unknown) => {
      if (res.headersSent) {
        res.end()
        return
      }
      if (
        err instanceof DesktopControlIpcError ||
        err instanceof PlanControlIpcError
      ) {
        sendJson(res, err.statusCode, {
          error: { code: err.code, message: err.message },
        })
        return
      }
      sendJson(res, 500, {
        error: {
          code: 'internal_error',
          message: err instanceof Error ? err.message : String(err),
        },
      })
    })
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(socketPath)
  })

  if (process.platform !== 'win32') {
    await chmod(socketPath, 0o600)
  }

  return {
    socketPath,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
      if (process.platform !== 'win32') {
        await rm(socketPath, { force: true }).catch(() => {})
      }
    },
  }
}

export interface DesktopControlIpcClient {
  readonly socketPath: string
  health(): Promise<{
    readonly ok: boolean
    readonly pid: number
    readonly version?: string | undefined
    readonly draining?: boolean | undefined
    readonly activeGrants: number
    readonly pendingRequests: number
    readonly activeWorkerTasks?: number | undefined
    readonly inFlightMcpCalls?: number | undefined
    readonly plansEnabled?: boolean | undefined
    readonly mcpEnabled?: boolean | undefined
  }>
  drainSupervisor(
    input?: SupervisorDrainInput,
    options?: { readonly timeoutMs?: number | undefined },
  ): Promise<SupervisorDrainResult>
  getInbox(): Promise<DesktopHandoffInboxSnapshot>
  submitDecision(
    input: DesktopLocalDecisionInput,
  ): Promise<DesktopLocalDecisionResult>
  revokeGrant(grantId: string): Promise<DesktopLocalRevokeResult>
  focusGrant(grantId: string): Promise<{
    readonly ok: true
    readonly grantId: string
    readonly activated: boolean
    readonly detail?: string | undefined
  }>
  registerLeadSession(
    input: DesktopLeadSessionRegisterInput,
  ): Promise<DesktopLeadSessionRegisterResult>
  closeLeadSession(
    leadSessionId: string,
    reason?: DesktopGrantEndReason | undefined,
  ): Promise<DesktopLeadSessionCloseResult>
  getPlansInbox(): Promise<PlanControlInboxSnapshot>
  getPlanRunDetail(runId: string): Promise<PlanRunDetailSnapshot>
  submitPlanDecision(
    input: PlanLocalDecisionInput,
  ): Promise<PlanLocalDecisionResult>
  togglePlanAutomation(input: PlanToggleInput): Promise<PlanToggleResult>
  runPlanAutomation(
    input: PlanManualRunInput,
    options?: { readonly timeoutMs?: number | undefined },
  ): Promise<PlanManualRunResult>
}

function sendIpcJsonRequest<T>(
  socketPath: string,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
  timeoutMs = 15_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const payload =
      body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null
    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: {
          accept: 'application/json',
          ...(payload !== null
            ? {
                'content-type': 'application/json; charset=utf-8',
                'content-length': String(payload.length),
              }
            : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed: unknown
          try {
            parsed = text.length > 0 ? JSON.parse(text) : {}
          } catch {
            reject(
              new DesktopControlIpcError(
                res.statusCode ?? 500,
                'invalid_response',
                `Desktop control IPC returned invalid JSON (${String(res.statusCode)}).`,
              ),
            )
            return
          }
          const status = res.statusCode ?? 500
          if (status >= 200 && status < 300) {
            resolve(parsed as T)
            return
          }
          const errObj = (
            parsed as { error?: { code?: string; message?: string } }
          )?.error
          reject(
            new DesktopControlIpcError(
              status,
              errObj?.code ?? 'ipc_error',
              errObj?.message ??
                `Desktop control IPC failed with status ${String(status)}.`,
            ),
          )
        })
      },
    )
    req.on('timeout', () => {
      req.destroy(
        new DesktopControlIpcError(
          504,
          'ipc_timeout',
          `Timed out waiting for desktop control socket at "${socketPath}".`,
        ),
      )
    })
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err instanceof DesktopControlIpcError) {
        reject(err)
        return
      }
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') {
        reject(
          new DesktopControlIpcError(
            503,
            'broker_unavailable',
            `No local desktop broker control socket is listening at "${socketPath}". Start a worker supervisor with [desktop] mode = "browser" first.`,
          ),
        )
        return
      }
      reject(
        new DesktopControlIpcError(
          502,
          err.code ?? 'ipc_transport_error',
          err.message,
        ),
      )
    })
    if (payload !== null) {
      req.write(payload)
    }
    req.end()
  })
}

export function createDesktopControlIpcClient(options?: {
  readonly rootDir?: string | undefined
  readonly socketPath?: string | undefined
  readonly timeoutMs?: number | undefined
}): DesktopControlIpcClient {
  const socketPath = resolveDesktopControlSocketPath(options)
  const timeoutMs = options?.timeoutMs ?? 15_000
  return {
    socketPath,
    health() {
      return sendIpcJsonRequest(
        socketPath,
        'GET',
        '/v1/health',
        undefined,
        timeoutMs,
      )
    },
    drainSupervisor(input = {}, callOpts) {
      const waitMs = input.waitMs ?? 30_000
      return sendIpcJsonRequest(
        socketPath,
        'POST',
        '/v1/supervisor/drain',
        input,
        callOpts?.timeoutMs ?? Math.max(timeoutMs, waitMs + 5_000),
      )
    },
    getInbox() {
      return sendIpcJsonRequest(
        socketPath,
        'GET',
        '/v1/inbox',
        undefined,
        timeoutMs,
      )
    },
    submitDecision(input) {
      return sendIpcJsonRequest(
        socketPath,
        'POST',
        '/v1/decisions',
        input,
        timeoutMs,
      )
    },
    revokeGrant(grantId) {
      return sendIpcJsonRequest(
        socketPath,
        'POST',
        `/v1/grants/${encodeURIComponent(grantId)}/revoke`,
        {},
        timeoutMs,
      )
    },
    focusGrant(grantId) {
      return sendIpcJsonRequest(
        socketPath,
        'POST',
        `/v1/grants/${encodeURIComponent(grantId)}/focus`,
        {},
        timeoutMs,
      )
    },
    registerLeadSession(input) {
      return sendIpcJsonRequest(
        socketPath,
        'POST',
        '/v1/lead-sessions',
        input,
        timeoutMs,
      )
    },
    closeLeadSession(leadSessionId, reason) {
      return sendIpcJsonRequest(
        socketPath,
        'POST',
        `/v1/lead-sessions/${encodeURIComponent(leadSessionId)}/close`,
        reason ? { reason } : {},
        timeoutMs,
      )
    },
    getPlansInbox() {
      return sendIpcJsonRequest(
        socketPath,
        'GET',
        '/v1/plans/inbox',
        undefined,
        timeoutMs,
      )
    },
    getPlanRunDetail(runId) {
      return sendIpcJsonRequest(
        socketPath,
        'GET',
        `/v1/plans/runs/${encodeURIComponent(runId)}`,
        undefined,
        timeoutMs,
      )
    },
    submitPlanDecision(input) {
      return sendIpcJsonRequest(
        socketPath,
        'POST',
        '/v1/plans/decisions',
        input,
        timeoutMs,
      )
    },
    togglePlanAutomation(input) {
      return sendIpcJsonRequest(
        socketPath,
        'POST',
        '/v1/plans/toggle',
        input,
        timeoutMs,
      )
    },
    runPlanAutomation(input, runOpts) {
      return sendIpcJsonRequest(
        socketPath,
        'POST',
        '/v1/plans/run',
        input,
        runOpts?.timeoutMs ?? (input.wait ? 300_000 : timeoutMs),
      )
    },
  }
}
