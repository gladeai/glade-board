import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { Board } from '@vercel/board'
import type { BoardHandle } from '@gladeai/glade-board-protocol/board'
import {
  createAssignment,
  type GladeAssignmentV1,
} from '@gladeai/glade-board-protocol/collaboration'
import {
  automationChannel,
  computePlanProposalDigest,
  isValidAutomationSlug,
  planTriggerKey,
  verifyPlanDigest,
  type AutomationCapabilities,
  type AutomationCoordination,
  type AutomationSource,
  type GladePlanDecisionV1,
  type GladePlanExecutionV1,
  type GladePlanProposalV1,
  type GladePlanTemplateV1,
  type PlanAccessSpec,
  type PlanConfirmationSurface,
  type PlanDecisionOutcome,
  type PlanEnforcementSpec,
  type PlanExecutionRefusalCode,
  type PlanInputCoverageSummary,
  type PlanInputMissingPolicy,
  type PlanRunStatus,
  type PlanTemplateApprovalReason,
  type PlanTemplateState,
} from '@gladeai/glade-board-protocol/plan'
import { resolveLocalBoardPaths } from './local.ts'
import {
  approvePlanTemplateViaWorker,
  discoverAutomations,
  revokePlanTemplateViaWorker,
  togglePlanAutomationViaWorker,
  type AutomationDiscoveryDiagnostic,
  type DiscoveredAutomation,
} from './plan-config.ts'
import { computeNextCronTickMs } from './plan-cron.ts'
import { createAutomationWorktreePreparer } from './plan-executor.ts'
import {
  isValidPlanRunId,
  PLAN_RUN_PRE_STEPS_MAX,
  readBoundedRunnerActivity,
  readBoundedRunnerFinalText,
  sanitizePreStepsForWire,
  sanitizeTerminalRunForWire,
  type PlanRunBackend,
  type PlanRunDetailSnapshot,
  type PlanRunDetailStage,
} from './plan-run-detail.ts'
import {
  claimProposalExecutionOnce,
  computeProposalHydrationHint,
  denyProposalExecutionOnce,
  executeAutomationRun,
  finalizeProposalExecutionClaim,
  listStoredLocalProposals,
  loadAuthRequiredRecords,
  loadPlanLastRuns,
  loadProposalExecutionClaim,
  loadStoredLocalProposal,
  LocalProposalNonceStore,
  resolveAutomationRepoDir,
  verifyProposalPreflight,
  type AuthRequiredStateRecord,
  type AutomationAgentTurnInput,
  type AutomationAgentTurnOutput,
  type ExecuteAutomationRunResult,
  type GitCommandRunner,
  type PlanRecentRunRecord,
  type PlanRecentRunStepRecord,
  type ProposalHydrationHint,
} from './plan-runner.ts'
import {
  PlanAuditWal,
  resolvePlanAuditWalPath,
  type PlanWalBoardPoster,
  type PlanWalFlushResult,
} from './plan-wal.ts'
import { projectChannelName } from './threads.ts'
import { loadTargetsConfig, type TargetsConfig } from './targets.ts'
import type { ResolveGladeWorkerBinaryOptions } from './worker-bin.ts'

const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const VALID_SURFACES = new Set<PlanConfirmationSurface>([
  'workbench-local',
  'inspector-local',
  'cli-local',
])
const VALID_DECISIONS = new Set<PlanDecisionOutcome>([
  'approved',
  'denied',
  'revoked',
])
const DEFAULT_OUTBOX_RETRY_MS = 5_000
const DEFAULT_OUTBOX_FLUSH_WAIT_MS = 3_000
const DEFAULT_MANUAL_RUN_WAIT_MS = 1_500

export class PlanControlIpcError extends Error {
  readonly statusCode: number
  readonly code: string

  constructor(statusCode: number, code: string, message: string) {
    super(message)
    this.name = 'PlanControlIpcError'
    this.statusCode = statusCode
    this.code = code
  }
}

export interface PlanAutomationInboxEntry {
  readonly templateId: string
  readonly slug: string
  readonly title: string
  readonly project: string
  readonly source: AutomationSource
  readonly coordination: AutomationCoordination
  readonly filePath: string
  readonly approvalState: PlanTemplateState
  readonly enabled: boolean
  readonly definitionDigest: string
  readonly stateSeq: number
  readonly scheduleSummary: string
  readonly nextScheduledAt?: string | undefined
  readonly access: PlanAccessSpec
  readonly enforcement: PlanEnforcementSpec
  readonly capabilities: AutomationCapabilities
  readonly attentionTier?: 'pending-plan' | 'standing-discovered' | undefined
  readonly approvalReason?: PlanTemplateApprovalReason | undefined
  readonly previousApprovedDigest?: string | undefined
  readonly preStepsSummary: readonly string[]
  readonly postStepsSummary?: readonly string[] | undefined
  readonly inputsSummary?:
    | readonly {
        readonly id: string
        readonly label: string
        readonly onMissing: PlanInputMissingPolicy
        readonly needs: readonly string[]
      }[]
    | undefined
  readonly promptText?: string | undefined
  readonly brokerNonce: string
  readonly updatedAt: string
}

export interface PlanProposalInboxEntry {
  readonly proposal: GladePlanProposalV1
  readonly proposalDigest: string
  readonly brokerNonce: string
  readonly hydrationHint: ProposalHydrationHint
  readonly createdAt: string
  readonly expiresAt: string
  readonly remainingMs: number
}

export interface PlanActiveRunSnapshot {
  readonly runId: string
  readonly slug: string
  readonly title: string
  readonly project: string
  readonly triggerKind: 'cron' | 'manual' | 'board'
  readonly interactive: boolean
  readonly startedAt: string
}

export type {
  PlanRunBackend,
  PlanRunDetailActivity,
  PlanRunDetailSnapshot,
  PlanRunDetailStage,
} from './plan-run-detail.ts'

export interface PlanControlInboxSnapshot {
  readonly machineId: string
  readonly automations: readonly PlanAutomationInboxEntry[]
  readonly proposals: readonly PlanProposalInboxEntry[]
  readonly activeRuns: readonly PlanActiveRunSnapshot[]
  readonly lastRuns?: readonly PlanRecentRunRecord[] | undefined
  readonly authRequired: readonly AuthRequiredStateRecord[]
  readonly diagnostics: readonly AutomationDiscoveryDiagnostic[]
}

export interface PlanLocalDecisionInput {
  readonly targetKind: 'template' | 'proposal'
  readonly targetId: string
  readonly targetDigest: string
  readonly decision: PlanDecisionOutcome
  readonly confirmationSurface: PlanConfirmationSurface
  readonly brokerNonce: string
  readonly notes?: string | undefined
}

export type PlanLocalDecisionResult =
  | {
      readonly ok: true
      readonly targetKind: 'template'
      readonly targetId: string
      readonly slug: string
      readonly targetDigest: string
      readonly decision: PlanDecisionOutcome
      readonly approvalState: PlanTemplateState
      readonly enabled: boolean
      readonly stateSeq: number
      readonly decisionMessageId: string | null
      readonly outboxQueued: boolean
    }
  | {
      readonly ok: true
      readonly targetKind: 'proposal'
      readonly targetId: string
      readonly targetDigest: string
      readonly decision: 'denied'
      readonly status: 'denied'
      readonly decisionMessageId: string | null
      readonly outboxQueued: boolean
    }
  | {
      readonly ok: true
      readonly targetKind: 'proposal'
      readonly targetId: string
      readonly targetDigest: string
      readonly decision: 'approved'
      readonly status: 'dispatched'
      readonly delegationThreadId: string
      readonly assignmentId: string
      readonly hydrationMode: ProposalHydrationHint['mode']
      readonly decisionMessageId: string | null
      readonly executionMessageId: string | null
      readonly outboxQueued: boolean
    }
  | {
      readonly ok: false
      readonly targetKind: 'proposal'
      readonly targetId: string
      readonly targetDigest: string
      readonly decision: 'approved'
      readonly status: 'refused' | 'failed'
      readonly errorCode?: PlanExecutionRefusalCode | undefined
      readonly reason: string
      readonly decisionMessageId: string | null
      readonly executionMessageId: string | null
      readonly outboxQueued: boolean
    }

export interface PlanToggleInput {
  readonly slug: string
  readonly enabled: boolean
}

export interface PlanToggleResult {
  readonly ok: true
  readonly slug: string
  readonly templateId: string
  readonly enabled: boolean
  readonly stateSeq: number
  readonly definitionDigest: string
  readonly outboxQueued: boolean
}

export interface PlanManualRunInput {
  readonly slug: string
  readonly interactive?: boolean | undefined
  readonly wait?: boolean | undefined
  readonly waive?: readonly string[] | undefined
  readonly surface?: 'cli-local' | 'workbench-local' | undefined
}

export interface PlanManualRunResult {
  readonly ok: true
  readonly slug: string
  readonly runId: string
  readonly status: PlanRunStatus
  readonly skippedAgent?: boolean | undefined
  readonly inputCoverage?: PlanInputCoverageSummary | undefined
  readonly proposalId?: string | undefined
  readonly boardUnreachable?: boolean | undefined
  readonly error?: string | undefined
}

export interface PlanDelegationDispatchInput {
  readonly proposal: GladePlanProposalV1
  readonly proposalDigest: string
  readonly decisionMessageId: string
  readonly hydrationHint: ProposalHydrationHint
  readonly colleague: string
  readonly workspaceMode: 'worktree' | 'required' | 'none'
  readonly prompt: string
}

export interface PlanDelegationDispatchResult {
  readonly threadId: string
  readonly assignmentId: string
  readonly channel: string
}

export type PlanDelegationDispatcher = (
  input: PlanDelegationDispatchInput,
) => Promise<PlanDelegationDispatchResult>

/**
 * Default RFC 0011 §2 human-approved delegation dispatcher: creates a standard
 * `glade.assignment@1` stamped with `origin: { kind: 'human', label: 'plan:<proposalId>' }`
 * (keeping `glade.assignment@1` schema 100% immutable).
 */
export function createBoardHandlePlanDelegationDispatcher(
  handle: BoardHandle,
): PlanDelegationDispatcher {
  return async (input) => {
    const assignmentId = `plan-${input.proposal.proposalId}`
    const promptHash = `sha256:${createHash('sha256').update(input.prompt).digest('hex')}`
    const artifactRefs: string[] = []
    if (
      input.hydrationHint.mode === 'warm-worktree' &&
      input.hydrationHint.warmResourceId
    ) {
      artifactRefs.push(`glade-resource:${input.hydrationHint.warmResourceId}`)
    }
    const inputCheckpoint =
      input.proposal.execution.kind === 'delegation'
        ? (input.proposal.execution.inputCheckpoint ??
          input.proposal.work.checkpoint)
        : input.proposal.work.checkpoint

    const assignment: GladeAssignmentV1 = {
      assignmentId,
      origin: {
        kind: 'human',
        label: `plan:${input.proposal.proposalId}`,
      },
      reviewer: 'human',
      project: {
        name: input.proposal.project,
        workspaceMode: input.workspaceMode,
        ...(input.proposal.preflight.expectedHeadOid
          ? { revision: input.proposal.preflight.expectedHeadOid }
          : {}),
        ...(inputCheckpoint ? { inputCheckpoint } : {}),
      },
      target: {
        profile: input.colleague,
        // Pin to the originating machine when a warm worktree is still live.
        constraints:
          input.hydrationHint.mode === 'warm-worktree'
            ? { machine: input.proposal.machineId }
            : {},
      },
      guidance: { artifactDigest: 'local', revision: 'v1' },
      brief: {
        promptHash,
        summary: input.prompt,
        ...(artifactRefs.length > 0 ? { artifactRefs } : {}),
      },
      reviewPolicy: 'independent_review',
    }

    const channel = projectChannelName(input.proposal.project)
    const createOpts = assignment.target.constraints.machine
      ? { labels: { 'glade.machine': assignment.target.constraints.machine } }
      : undefined
    const msg = await createAssignment(handle, channel, assignment, createOpts)
    return {
      threadId: msg.id,
      assignmentId,
      channel,
    }
  }
}

export interface PlanControlHubOptions {
  readonly rootDir?: string | undefined
  readonly configPath?: string | undefined
  readonly binaryPath?: string | undefined
  readonly binaryOptions?: ResolveGladeWorkerBinaryOptions | undefined
  readonly machineId: string
  readonly wal?: PlanAuditWal | undefined
  readonly walPath?: string | undefined
  readonly poster?: PlanWalBoardPoster | undefined
  readonly board?: Board | null | undefined
  readonly boardHandle?: BoardHandle | undefined
  readonly targetsConfig?: TargetsConfig | undefined
  readonly nonceStore?: LocalProposalNonceStore | undefined
  readonly dispatchDelegation?: PlanDelegationDispatcher | undefined
  readonly agentExecutor?:
    | ((input: AutomationAgentTurnInput) => Promise<AutomationAgentTurnOutput>)
    | undefined
  readonly resolveRepoDir?:
    | ((project: string, config?: TargetsConfig) => string | undefined)
    | undefined
  readonly checkRemotePreflight?: boolean | undefined
  readonly gitRunner?: GitCommandRunner | undefined
  readonly nowMs?: (() => number) | undefined
  readonly outboxRetryDelayMs?: number | undefined
  readonly outboxFlushWaitMs?: number | undefined
  readonly manualRunInitialWaitMs?: number | undefined
}

function constantTimeStringEqual(a: string, b: string): boolean {
  if (a.length === 0 || a.length !== b.length) return false
  return verifyPlanDigest(
    createHash('sha256').update(a).digest('hex'),
    createHash('sha256').update(b).digest('hex'),
  )
}

function defaultResolveRepoDir(
  project: string,
  config?: TargetsConfig,
): string | undefined {
  return resolveAutomationRepoDir(project, config)
}

/**
 * Single-writer local confirmation and execution hub for RFC 0011 Plans &
 * Local Automations, served over RFC 0008's mode-0600 `control.sock`.
 */
export class PlanControlHub {
  readonly rootDir: string
  readonly machineId: string
  readonly wal: PlanAuditWal
  readonly nonceStore: LocalProposalNonceStore

  private readonly configPath: string | undefined
  private readonly binaryPath: string | undefined
  private readonly binaryOptions: ResolveGladeWorkerBinaryOptions | undefined
  private poster: PlanWalBoardPoster | undefined
  private board: Board | null | undefined
  private targetsConfig: TargetsConfig | undefined
  private dispatchDelegation: PlanDelegationDispatcher | undefined
  private agentExecutor:
    | ((input: AutomationAgentTurnInput) => Promise<AutomationAgentTurnOutput>)
    | undefined
  private readonly resolveRepoDirFn: (
    project: string,
    config?: TargetsConfig,
  ) => string | undefined
  private readonly checkRemotePreflight: boolean | undefined
  private readonly gitRunner: GitCommandRunner | undefined
  private readonly nowMs: () => number
  private readonly outboxRetryDelayMs: number
  private readonly outboxFlushWaitMs: number
  private readonly manualRunInitialWaitMs: number

  private readonly templateNonces = new Map<string, string>()
  private readonly activeRuns = new Map<string, PlanActiveRunSnapshot>()
  private readonly activeRunMeta = new Map<
    string,
    {
      stage: Exclude<PlanRunDetailStage, 'finished'>
      preSteps: PlanRecentRunStepRecord[]
      postSteps: PlanRecentRunStepRecord[]
      inputCoverage?: PlanInputCoverageSummary | undefined
      backend?: PlanRunBackend | undefined
      model?: string | undefined
    }
  >()
  private readonly shutdownCtrl = new AbortController()
  private approvalMutationChain: Promise<void> = Promise.resolve()
  private outboxFlushChain: Promise<void> = Promise.resolve()
  private outboxTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false

  constructor(options: PlanControlHubOptions) {
    this.rootDir = resolveLocalBoardPaths(options.rootDir).rootDir
    this.machineId = options.machineId
    this.configPath = options.configPath
    this.binaryPath = options.binaryPath
    this.binaryOptions = options.binaryOptions
    this.wal =
      options.wal ??
      new PlanAuditWal(options.walPath ?? resolvePlanAuditWalPath(this.rootDir))
    this.nonceStore = options.nonceStore ?? new LocalProposalNonceStore()
    this.poster = options.poster
    this.board = options.board
    this.targetsConfig = options.targetsConfig
    this.dispatchDelegation =
      options.dispatchDelegation ??
      (options.boardHandle
        ? createBoardHandlePlanDelegationDispatcher(options.boardHandle)
        : undefined)
    this.agentExecutor = options.agentExecutor
    this.resolveRepoDirFn = options.resolveRepoDir ?? defaultResolveRepoDir
    this.checkRemotePreflight = options.checkRemotePreflight
    this.gitRunner = options.gitRunner
    this.nowMs = options.nowMs ?? (() => Date.now())
    this.outboxRetryDelayMs =
      options.outboxRetryDelayMs ?? DEFAULT_OUTBOX_RETRY_MS
    this.outboxFlushWaitMs =
      options.outboxFlushWaitMs ?? DEFAULT_OUTBOX_FLUSH_WAIT_MS
    this.manualRunInitialWaitMs =
      options.manualRunInitialWaitMs ?? DEFAULT_MANUAL_RUN_WAIT_MS
  }

  setTargetsConfig(config: TargetsConfig | undefined): void {
    this.targetsConfig = config
  }

  setPoster(poster: PlanWalBoardPoster | undefined): void {
    this.poster = poster
    if (poster) {
      void this.flushOutbox().catch(() => undefined)
    }
  }

  setBoard(board: Board | null | undefined, handle?: BoardHandle): void {
    this.board = board
    if (handle && !this.dispatchDelegation) {
      this.dispatchDelegation =
        createBoardHandlePlanDelegationDispatcher(handle)
    }
  }

  setAgentExecutor(
    executor:
      | ((
          input: AutomationAgentTurnInput,
        ) => Promise<AutomationAgentTurnOutput>)
      | undefined,
  ): void {
    this.agentExecutor = executor
  }

  registerActiveRun(run: PlanActiveRunSnapshot): () => void {
    this.activeRuns.set(run.runId, run)
    this.activeRunMeta.set(run.runId, {
      stage: 'starting',
      preSteps: [],
      postSteps: [],
    })
    return () => {
      this.activeRuns.delete(run.runId)
      this.activeRunMeta.delete(run.runId)
    }
  }

  updateActiveRunStage(
    runId: string,
    stage: Exclude<PlanRunDetailStage, 'finished'>,
  ): void {
    const meta = this.activeRunMeta.get(runId)
    if (meta) {
      meta.stage = stage
    }
  }

  recordActiveRunPreStep(runId: string, step: PlanRecentRunStepRecord): void {
    const meta = this.activeRunMeta.get(runId)
    if (meta && meta.preSteps.length < PLAN_RUN_PRE_STEPS_MAX) {
      meta.preSteps.push(step)
    }
  }

  recordActiveRunPostStep(runId: string, step: PlanRecentRunStepRecord): void {
    const meta = this.activeRunMeta.get(runId)
    if (meta && meta.postSteps.length < PLAN_RUN_PRE_STEPS_MAX) {
      meta.postSteps.push(step)
    }
  }

  setActiveRunInputCoverage(
    runId: string,
    coverage: PlanInputCoverageSummary,
  ): void {
    const meta = this.activeRunMeta.get(runId)
    if (meta) {
      meta.inputCoverage = coverage
    }
  }

  setActiveRunTarget(
    runId: string,
    info: {
      readonly backend?: PlanRunBackend | undefined
      readonly model?: string | undefined
    },
  ): void {
    const meta = this.activeRunMeta.get(runId)
    if (!meta) return
    if (info.backend) meta.backend = info.backend
    if (info.model) meta.model = info.model
  }

  /**
   * Read-only local snapshot for `GET /v1/plans/runs/:runId` over `control.sock`.
   * Resolves strictly by canonical `run_<16hex>` against persisted terminal
   * latest runs (preferred during teardown) or active runs in memory; never
   * falls back to slug lookup or orphan run directories.
   */
  async getRunDetail(runId: string): Promise<PlanRunDetailSnapshot> {
    this.assertOpen()
    if (!isValidPlanRunId(runId)) {
      throw new PlanControlIpcError(
        400,
        'invalid_run_id',
        'runId must match canonical run_<16 lowercase hex> format.',
      )
    }

    const lastRuns = await loadPlanLastRuns(this.rootDir).catch(() => [])
    const terminal = lastRuns.find((r) => r.runId === runId)
    if (terminal) {
      const preSteps = terminal.preSteps ?? []
      if (preSteps.length > PLAN_RUN_PRE_STEPS_MAX) {
        throw new PlanControlIpcError(
          500,
          'pre_steps_overflow',
          'Recorded pre-steps exceed bounded snapshot limit.',
        )
      }
      const finalRes = await readBoundedRunnerFinalText(this.rootDir, runId)
      const activityRes = await readBoundedRunnerActivity(this.rootDir, runId, {
        finished: true,
        backend: terminal.backend,
        omitFinalText: finalRes.finalText,
        omitFinalTextTruncated: finalRes.finalTruncated,
      })
      return {
        run: sanitizeTerminalRunForWire(terminal),
        stage: 'finished',
        preSteps: sanitizePreStepsForWire(preSteps),
        ...(terminal.postSteps && terminal.postSteps.length > 0
          ? { postSteps: sanitizePreStepsForWire(terminal.postSteps) }
          : {}),
        ...(terminal.inputCoverage !== undefined
          ? { inputCoverage: terminal.inputCoverage }
          : {}),
        activity: activityRes.activity,
        activityTruncated: activityRes.activityTruncated,
        ...(finalRes.finalText !== undefined
          ? { finalText: finalRes.finalText }
          : {}),
        finalTruncated: finalRes.finalTruncated,
        ...(terminal.backend !== undefined
          ? { backend: terminal.backend }
          : {}),
        ...(terminal.model !== undefined
          ? { model: terminal.model.slice(0, 128) }
          : {}),
        ...(terminal.costUsd !== undefined &&
        Number.isFinite(terminal.costUsd) &&
        terminal.costUsd >= 0
          ? { costUsd: terminal.costUsd }
          : {}),
      }
    }

    const active = this.activeRuns.get(runId)
    if (!active) {
      throw new PlanControlIpcError(
        404,
        'run_not_found',
        'Automation run not found.',
      )
    }

    const meta = this.activeRunMeta.get(runId)
    const stage: PlanRunDetailStage = meta?.stage ?? 'starting'
    const preSteps = meta ? sanitizePreStepsForWire(meta.preSteps) : []
    const postSteps =
      meta && meta.postSteps.length > 0
        ? sanitizePreStepsForWire(meta.postSteps)
        : undefined
    const [activityRes, finalRes] = await Promise.all([
      readBoundedRunnerActivity(this.rootDir, runId, {
        finished: false,
        backend: meta?.backend,
      }),
      readBoundedRunnerFinalText(this.rootDir, runId),
    ])
    return {
      run: {
        runId: active.runId,
        slug: active.slug,
        title: active.title.slice(0, 512),
        project: active.project.slice(0, 512),
        triggerKind: active.triggerKind,
        interactive: active.interactive,
        startedAt: active.startedAt,
      },
      stage,
      preSteps,
      ...(postSteps !== undefined ? { postSteps } : {}),
      ...(meta?.inputCoverage !== undefined
        ? { inputCoverage: meta.inputCoverage }
        : {}),
      activity: activityRes.activity,
      activityTruncated: activityRes.activityTruncated,
      ...(finalRes.finalText !== undefined
        ? { finalText: finalRes.finalText }
        : {}),
      finalTruncated: finalRes.finalTruncated,
      ...(meta?.backend !== undefined ? { backend: meta.backend } : {}),
      ...(meta?.model !== undefined ? { model: meta.model.slice(0, 128) } : {}),
    }
  }

  close(): void {
    this.closed = true
    if (!this.shutdownCtrl.signal.aborted) {
      this.shutdownCtrl.abort(new Error('PlanControlHub closed'))
    }
    if (this.outboxTimer) {
      clearTimeout(this.outboxTimer)
      this.outboxTimer = null
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new PlanControlIpcError(
        503,
        'hub_closed',
        'Local Plan control hub is shutting down.',
      )
    }
  }

  private runSerializedApprovalMutation<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.approvalMutationChain.then(fn, fn)
    this.approvalMutationChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /**
   * Drain queued WAL entries strictly in FIFO order, serialized behind one
   * in-flight chain so concurrent flushes or reconnect transitions can never
   * deliver `template` or `decision` frames out of causal order.
   */
  flushOutbox(): Promise<PlanWalFlushResult> {
    const run = async (): Promise<PlanWalFlushResult> => {
      if (!this.poster) {
        const pending = await this.wal.pendingEntries()
        return { flushed: 0, remaining: pending.length }
      }
      const result = await this.wal.flushPending(this.poster)
      if (result.remaining > 0 && !this.closed) {
        this.scheduleOutboxFlush()
      }
      return result
    }
    const next = this.outboxFlushChain.then(run, run)
    this.outboxFlushChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private scheduleOutboxFlush(): void {
    if (this.closed || this.outboxTimer !== null || !this.poster) return
    if (this.outboxRetryDelayMs <= 0) return
    this.outboxTimer = setTimeout(() => {
      this.outboxTimer = null
      if (!this.closed && this.poster) {
        void this.flushOutbox().catch(() => undefined)
      }
    }, this.outboxRetryDelayMs)
    this.outboxTimer.unref?.()
  }

  private async tryFlushWalEntry(
    entry: Parameters<PlanAuditWal['flushEntry']>[1],
  ): Promise<{ readonly messageId: string | null; readonly queued: boolean }> {
    if (!this.poster) {
      return { messageId: null, queued: true }
    }
    const flushPromise = this.flushOutbox().catch(() => undefined)
    const waitMs = Math.max(0, this.outboxFlushWaitMs)
    let timedOut = false
    if (waitMs === 0) {
      timedOut = true
    } else {
      let timer: ReturnType<typeof setTimeout> | null = null
      try {
        timedOut = await Promise.race([
          flushPromise.then(() => false),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(true), waitMs)
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    if (timedOut) {
      return { messageId: null, queued: true }
    }
    const { ackedKeys } = await this.wal.readAllLines()
    const messageId = ackedKeys.get(entry.walKey) ?? null
    return { messageId, queued: messageId === null }
  }

  private templateNonceKey(templateId: string, digest: string): string {
    return `${templateId}:${digest}`
  }

  private mintTemplateNonce(templateId: string, digest: string): string {
    const key = this.templateNonceKey(templateId, digest)
    const existing = this.templateNonces.get(key)
    if (existing) return existing
    const nonce = randomBytes(16).toString('hex')
    this.templateNonces.set(key, nonce)
    return nonce
  }

  private verifyTemplateNonce(
    templateId: string,
    digest: string,
    candidate: string,
  ): boolean {
    const key = this.templateNonceKey(templateId, digest)
    const expected = this.templateNonces.get(key)
    if (!expected) return false
    return constantTimeStringEqual(expected, candidate)
  }

  private consumeTemplateNonce(templateId: string, digest: string): void {
    this.templateNonces.delete(this.templateNonceKey(templateId, digest))
  }

  private async loadEffectiveTargetsConfig(options?: {
    readonly preferFreshReload?: boolean | undefined
  }): Promise<TargetsConfig | undefined> {
    if (options?.preferFreshReload && this.configPath) {
      try {
        const fresh = await loadTargetsConfig(this.configPath, {
          binaryPath: this.binaryPath,
        })
        if (fresh.targets.length > 0 || fresh.projects.length > 0) {
          this.targetsConfig = fresh
          return fresh
        }
      } catch {
        // Fall through to cached config if provided; fail closed if none exists.
      }
    }
    if (this.targetsConfig) return this.targetsConfig
    try {
      const loaded = await loadTargetsConfig(this.configPath, {
        binaryPath: this.binaryPath,
      })
      return loaded
    } catch {
      return undefined
    }
  }

  private async discoverCurrentAutomations(
    nowIso: string,
    options?: { readonly preferFreshTargetsConfig?: boolean | undefined },
  ): Promise<{
    readonly automations: readonly DiscoveredAutomation[]
    readonly diagnostics: readonly AutomationDiscoveryDiagnostic[]
    readonly targetsConfig: TargetsConfig | undefined
  }> {
    const targetsConfig = await this.loadEffectiveTargetsConfig({
      preferFreshReload: options?.preferFreshTargetsConfig,
    })
    const res = await discoverAutomations({
      configPath: this.configPath,
      targetsConfig,
      machineId: this.machineId,
      nowIso,
    })
    return {
      automations: res.automations,
      diagnostics: res.diagnostics,
      targetsConfig,
    }
  }

  async getInbox(): Promise<PlanControlInboxSnapshot> {
    const now = this.nowMs()
    const nowIso = new Date(now).toISOString()
    const { automations: discovered, diagnostics } =
      await this.discoverCurrentAutomations(nowIso)

    const automations: PlanAutomationInboxEntry[] = discovered.map((item) => {
      const def = item.definition
      let nextScheduledAt: string | undefined
      if (item.approvalState === 'approved' && item.enabled) {
        try {
          const nextMs = computeNextCronTickMs({
            cron: def.schedule.cron,
            timeZone: def.schedule.timezone,
            afterMs: now,
          })
          if (nextMs !== null) {
            nextScheduledAt = new Date(nextMs).toISOString()
          }
        } catch {
          // Leave nextScheduledAt omitted if cron computation fails.
        }
      }
      const brokerNonce = this.mintTemplateNonce(
        def.templateId,
        def.definitionDigest,
      )
      return {
        templateId: def.templateId,
        slug: def.slug,
        title: def.title,
        project: def.project,
        source: def.source,
        coordination: def.coordination,
        filePath: def.filePath,
        approvalState: item.approvalState,
        enabled: item.enabled,
        definitionDigest: def.definitionDigest,
        stateSeq: item.template.stateSeq,
        scheduleSummary: item.template.scheduleSummary,
        ...(nextScheduledAt !== undefined ? { nextScheduledAt } : {}),
        access: def.access,
        enforcement: def.enforcement,
        capabilities: item.template.capabilities,
        ...(item.attentionTier !== undefined
          ? { attentionTier: item.attentionTier }
          : {}),
        ...(item.approvalReason !== undefined
          ? { approvalReason: item.approvalReason }
          : {}),
        ...(item.previousApprovedDigest !== undefined
          ? { previousApprovedDigest: item.previousApprovedDigest }
          : {}),
        preStepsSummary: def.preSteps.map(
          (step) => `${step.id}: ${step.command.join(' ')}`,
        ),
        ...(def.postSteps.length > 0
          ? {
              postStepsSummary: def.postSteps.map(
                (step) => `${step.id}: ${step.command.join(' ')}`,
              ),
            }
          : {}),
        ...(def.inputs.length > 0
          ? {
              inputsSummary: def.inputs.map((input) => ({
                id: input.id,
                label: input.label ?? input.id,
                onMissing: input.onMissing,
                needs: input.needs ?? [],
              })),
            }
          : {}),
        ...(def.agent !== undefined
          ? { promptText: def.agent.promptText }
          : {}),
        brokerNonce,
        updatedAt: item.template.updatedAt,
      }
    })

    // Only locally stored, broker-verified proposals ever enter the inbox.
    // Raw `glade-plan.proposal@1` Board frames are NEVER minted or listed here.
    const storedProposals = await listStoredLocalProposals(this.rootDir)
    const proposals: PlanProposalInboxEntry[] = []
    for (const stored of storedProposals) {
      const proposal = stored.proposal
      const expiresMs = Date.parse(proposal.expiresAt)
      if (!Number.isFinite(expiresMs) || now >= expiresMs) {
        continue
      }
      const existingClaim = await loadProposalExecutionClaim(
        this.rootDir,
        proposal.proposalId,
      )
      if (existingClaim !== null) {
        continue
      }
      const recomputedDigest = await computePlanProposalDigest(proposal)
      if (!verifyPlanDigest(recomputedDigest, stored.proposalDigest)) {
        continue
      }
      const brokerNonce = this.nonceStore.mint(proposal.proposalId)
      const hydrationHint = await computeProposalHydrationHint({
        rootDir: this.rootDir,
        stored,
        nowMs: now,
      })
      proposals.push({
        proposal,
        proposalDigest: stored.proposalDigest,
        brokerNonce,
        hydrationHint,
        createdAt: proposal.createdAt,
        expiresAt: proposal.expiresAt,
        remainingMs: Math.max(0, expiresMs - now),
      })
    }

    const authRequired = await loadAuthRequiredRecords(this.rootDir)
    const lastRuns = await loadPlanLastRuns(this.rootDir).catch(() => [])
    const activeRuns = [...this.activeRuns.values()]

    return {
      machineId: this.machineId,
      automations,
      proposals,
      activeRuns,
      lastRuns,
      authRequired,
      diagnostics,
    }
  }

  async submitDecision(
    rawInput: PlanLocalDecisionInput,
  ): Promise<PlanLocalDecisionResult> {
    this.assertOpen()
    if (
      typeof rawInput !== 'object' ||
      rawInput === null ||
      Array.isArray(rawInput)
    ) {
      throw new PlanControlIpcError(
        400,
        'invalid_body',
        'Decision payload must be a JSON object.',
      )
    }
    if (
      rawInput.targetKind !== 'template' &&
      rawInput.targetKind !== 'proposal'
    ) {
      throw new PlanControlIpcError(
        400,
        'invalid_target_kind',
        'targetKind must be "template" or "proposal".',
      )
    }
    const targetId =
      typeof rawInput.targetId === 'string' ? rawInput.targetId.trim() : ''
    if (!targetId) {
      throw new PlanControlIpcError(
        400,
        'invalid_target_id',
        'targetId is required.',
      )
    }
    const targetDigest =
      typeof rawInput.targetDigest === 'string'
        ? rawInput.targetDigest.trim()
        : ''
    if (!SHA256_HEX_RE.test(targetDigest)) {
      throw new PlanControlIpcError(
        400,
        'invalid_target_digest',
        'targetDigest must be a 64-character lowercase hex SHA-256 digest.',
      )
    }
    if (!VALID_DECISIONS.has(rawInput.decision)) {
      throw new PlanControlIpcError(
        400,
        'invalid_decision',
        'decision must be "approved", "denied", or "revoked".',
      )
    }
    if (!VALID_SURFACES.has(rawInput.confirmationSurface)) {
      throw new PlanControlIpcError(
        400,
        'invalid_confirmation_surface',
        'confirmationSurface must be "workbench-local", "inspector-local", or "cli-local".',
      )
    }
    const brokerNonce =
      typeof rawInput.brokerNonce === 'string'
        ? rawInput.brokerNonce.trim()
        : ''
    if (!brokerNonce) {
      throw new PlanControlIpcError(
        400,
        'missing_broker_nonce',
        'brokerNonce is required for local Plan confirmation.',
      )
    }
    const notes =
      typeof rawInput.notes === 'string' && rawInput.notes.trim().length > 0
        ? rawInput.notes.trim().slice(0, 1024)
        : undefined

    const now = this.nowMs()
    const nowIso = new Date(now).toISOString()

    if (rawInput.targetKind === 'template') {
      return this.submitTemplateDecision({
        targetId,
        targetDigest,
        decision: rawInput.decision,
        confirmationSurface: rawInput.confirmationSurface,
        brokerNonce,
        notes,
        nowIso,
      })
    }
    return this.submitProposalDecision({
      targetId,
      targetDigest,
      decision: rawInput.decision,
      confirmationSurface: rawInput.confirmationSurface,
      brokerNonce,
      notes,
      now,
      nowIso,
    })
  }

  private submitTemplateDecision(input: {
    readonly targetId: string
    readonly targetDigest: string
    readonly decision: PlanDecisionOutcome
    readonly confirmationSurface: PlanConfirmationSurface
    readonly brokerNonce: string
    readonly notes?: string | undefined
    readonly nowIso: string
  }): Promise<
    Extract<PlanLocalDecisionResult, { readonly targetKind: 'template' }>
  > {
    return this.runSerializedApprovalMutation(async () => {
      const { automations } = await this.discoverCurrentAutomations(
        input.nowIso,
      )
      const matched = automations.find(
        (a) =>
          a.definition.templateId === input.targetId ||
          a.definition.slug === input.targetId,
      )
      if (!matched) {
        throw new PlanControlIpcError(
          404,
          'template_not_found',
          `No local or repository automation template found for "${input.targetId}".`,
        )
      }
      const def = matched.definition

      // Check TOCTOU digest first so edits since rendering produce a crisp `digest_mismatch`.
      if (!verifyPlanDigest(def.definitionDigest, input.targetDigest)) {
        throw new PlanControlIpcError(
          409,
          'digest_mismatch',
          `Automation "${def.slug}" definitionDigest changed since it was rendered (expected ${def.definitionDigest.slice(0, 12)}…, received ${input.targetDigest.slice(0, 12)}…). Re-inspect before confirming.`,
        )
      }

      if (
        !this.verifyTemplateNonce(
          def.templateId,
          def.definitionDigest,
          input.brokerNonce,
        )
      ) {
        throw new PlanControlIpcError(
          409,
          'invalid_broker_nonce',
          `Invalid or expired brokerNonce for template "${def.templateId}". Refresh the inbox and retry.`,
        )
      }

      if (input.decision === 'revoked' && !matched.approvalRecord) {
        throw new PlanControlIpcError(
          409,
          'template_not_approved',
          `Automation "${def.slug}" has no local approval record to revoke.`,
        )
      }

      // Consume single-use template nonce before fsyncing decision.
      this.consumeTemplateNonce(def.templateId, def.definitionDigest)

      const decisionFrame: GladePlanDecisionV1 = {
        targetKind: 'template',
        targetId: def.templateId,
        targetDigest: def.definitionDigest,
        decision: input.decision,
        confirmationSurface: input.confirmationSurface,
        decidedAt: input.nowIso,
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
      }

      // RFC 0011 §3: fsync local mode-0600 WAL BEFORE mutating plan-approvals.json.
      const decisionWalEntry = await this.wal.appendDecision({
        brokerNonce: input.brokerNonce,
        frame: decisionFrame,
        recordedAt: input.nowIso,
      })

      let nextState: PlanTemplateState = matched.approvalState
      let nextEnabled = matched.enabled
      let nextSeq = matched.template.stateSeq
      let mirrorDigest = def.definitionDigest
      let mirrorState: PlanTemplateState | null = null

      if (input.decision === 'approved') {
        const mutation = await approvePlanTemplateViaWorker({
          configPath: this.configPath,
          binaryPath: this.binaryPath,
          binaryOptions: this.binaryOptions,
          templateId: def.templateId,
          slug: def.slug,
          source: def.source,
          digest: def.definitionDigest,
          surface: input.confirmationSurface,
          enabled: true,
        })
        nextState = 'approved'
        nextEnabled = mutation.record.enabled
        nextSeq = mutation.record.stateSeq
        mirrorDigest = def.definitionDigest
        mirrorState = 'approved'
      } else if (input.decision === 'revoked') {
        const mutation = await revokePlanTemplateViaWorker({
          configPath: this.configPath,
          binaryPath: this.binaryPath,
          binaryOptions: this.binaryOptions,
          slug: def.slug,
          surface: input.confirmationSurface,
        })
        const revokedSameDigest = verifyPlanDigest(
          mutation.record.approvedDigest,
          def.definitionDigest,
        )
        nextState = revokedSameDigest ? 'revoked' : 'pending'
        nextEnabled = mutation.record.enabled
        nextSeq = mutation.record.stateSeq
        mirrorDigest = mutation.record.approvedDigest
        mirrorState = 'revoked'
      } else if (input.decision === 'denied' && matched.approvalRecord) {
        // Denying a digest change on a previously approved template revokes the
        // prior standing record (preserving its revoked `approvedDigest`) so it
        // stops alerting in Tier 2 while the new unapproved digest stays pending.
        const mutation = await revokePlanTemplateViaWorker({
          configPath: this.configPath,
          binaryPath: this.binaryPath,
          binaryOptions: this.binaryOptions,
          slug: def.slug,
          surface: input.confirmationSurface,
        })
        const revokedSameDigest = verifyPlanDigest(
          mutation.record.approvedDigest,
          def.definitionDigest,
        )
        nextState = revokedSameDigest ? 'revoked' : 'pending'
        nextEnabled = mutation.record.enabled
        nextSeq = mutation.record.stateSeq
        mirrorDigest = mutation.record.approvedDigest
        mirrorState = 'revoked'
      }

      if (mirrorState !== null) {
        const templateFrame: GladePlanTemplateV1 = {
          ...matched.template,
          definitionDigest: mirrorDigest,
          state: mirrorState,
          enabled: nextEnabled,
          stateSeq: nextSeq,
          capabilities: {
            ...matched.template.capabilities,
            canRunNow: mirrorState === 'approved',
            canToggleEnabled: mirrorState === 'approved',
          },
          updatedAt: input.nowIso,
        }
        await this.wal.appendTemplate(templateFrame, input.nowIso)
      }

      const decisionFlush = await this.tryFlushWalEntry(decisionWalEntry)
      const pendingAfter = await this.wal.pendingEntries()

      return {
        ok: true,
        targetKind: 'template',
        targetId: def.templateId,
        slug: def.slug,
        targetDigest: def.definitionDigest,
        decision: input.decision,
        approvalState: nextState,
        enabled: nextEnabled,
        stateSeq: nextSeq,
        decisionMessageId: decisionFlush.messageId,
        outboxQueued: decisionFlush.queued || pendingAfter.length > 0,
      }
    })
  }

  private async submitProposalDecision(input: {
    readonly targetId: string
    readonly targetDigest: string
    readonly decision: PlanDecisionOutcome
    readonly confirmationSurface: PlanConfirmationSurface
    readonly brokerNonce: string
    readonly notes?: string | undefined
    readonly now: number
    readonly nowIso: string
  }): Promise<
    Extract<PlanLocalDecisionResult, { readonly targetKind: 'proposal' }>
  > {
    if (input.decision === 'revoked') {
      throw new PlanControlIpcError(
        400,
        'invalid_decision',
        'Proposed Plans support "approved" or "denied" decisions (not "revoked").',
      )
    }

    const stored = await loadStoredLocalProposal(this.rootDir, input.targetId)
    if (!stored) {
      throw new PlanControlIpcError(
        404,
        'proposal_not_found',
        `No locally verified Proposed Plan found for "${input.targetId}".`,
      )
    }
    const proposal = stored.proposal
    const recomputedDigest = await computePlanProposalDigest(proposal)
    if (!verifyPlanDigest(recomputedDigest, stored.proposalDigest)) {
      throw new PlanControlIpcError(
        409,
        'proposal_corrupted',
        `Local proposal "${proposal.proposalId}" failed digest integrity check.`,
      )
    }

    // Check TOCTOU digest and brokerNonce before claiming execution.
    if (!verifyPlanDigest(stored.proposalDigest, input.targetDigest)) {
      throw new PlanControlIpcError(
        409,
        'digest_mismatch',
        `Proposal "${proposal.proposalId}" digest mismatch (expected ${stored.proposalDigest.slice(0, 12)}…, received ${input.targetDigest.slice(0, 12)}…).`,
      )
    }

    if (!this.nonceStore.verify(proposal.proposalId, input.brokerNonce)) {
      throw new PlanControlIpcError(
        409,
        'invalid_broker_nonce',
        `Invalid or expired brokerNonce for proposal "${proposal.proposalId}". Refresh the inbox and retry.`,
      )
    }

    const decisionFrame: GladePlanDecisionV1 = {
      targetKind: 'proposal',
      targetId: proposal.proposalId,
      targetDigest: stored.proposalDigest,
      decision: input.decision,
      confirmationSurface: input.confirmationSurface,
      decidedAt: input.nowIso,
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
    }

    if (input.decision === 'denied') {
      const denyClaim = await denyProposalExecutionOnce(
        this.rootDir,
        proposal.proposalId,
        input.nowIso,
      )
      if (!denyClaim.ok) {
        throw new PlanControlIpcError(
          denyClaim.httpStatus,
          denyClaim.code,
          `Proposal "${proposal.proposalId}" has already been settled (${denyClaim.code}).`,
        )
      }
      this.nonceStore.delete(proposal.proposalId)

      const walEntry = await this.wal.appendDecision({
        brokerNonce: input.brokerNonce,
        frame: decisionFrame,
        recordedAt: input.nowIso,
      })
      const flush = await this.tryFlushWalEntry(walEntry)
      return {
        ok: true,
        targetKind: 'proposal',
        targetId: proposal.proposalId,
        targetDigest: stored.proposalDigest,
        decision: 'denied',
        status: 'denied',
        decisionMessageId: flush.messageId,
        outboxQueued: flush.queued,
      }
    }

    // Approved proposal: OS-atomic O_CREAT|O_EXCL single-use claim FIRST so
    // concurrent approvals can never double-execute.
    const claim = await claimProposalExecutionOnce(
      this.rootDir,
      proposal.proposalId,
      input.nowIso,
    )
    if (!claim.ok) {
      throw new PlanControlIpcError(
        claim.httpStatus,
        claim.code,
        `Proposal "${proposal.proposalId}" cannot be executed again (${claim.code}).`,
      )
    }
    this.nonceStore.delete(proposal.proposalId)

    // RFC 0011 §3: fsync local WAL decision BEFORE preflight/execution.
    const decisionWalEntry = await this.wal.appendDecision({
      brokerNonce: input.brokerNonce,
      frame: decisionFrame,
      recordedAt: input.nowIso,
    })
    const decisionFlush = await this.tryFlushWalEntry(decisionWalEntry)
    let outboxQueued = decisionFlush.queued
    const decisionMessageRef =
      decisionFlush.messageId ?? `wal:${decisionWalEntry.idempotencyKey}`

    const recordExecutionRefusalOrFailure = async (opts: {
      readonly status: 'refused' | 'failed'
      readonly errorCode?: PlanExecutionRefusalCode | undefined
      readonly reason: string
    }): Promise<
      Extract<
        PlanLocalDecisionResult,
        { readonly targetKind: 'proposal'; readonly ok: false }
      >
    > => {
      const execFrame: GladePlanExecutionV1 = {
        proposalId: proposal.proposalId,
        decisionMessageId: decisionMessageRef,
        effectsDigest: proposal.effectsDigest,
        phase: 'terminal',
        status: opts.status,
        ...(opts.errorCode !== undefined ? { errorCode: opts.errorCode } : {}),
        recordedAt: new Date(this.nowMs()).toISOString(),
      }
      let executionMessageId: string | null = null
      if (
        proposal.origin.kind === 'automation' &&
        proposal.origin.automationSlug &&
        isValidAutomationSlug(proposal.origin.automationSlug)
      ) {
        const execWal = await this.wal.appendExecution({
          channel: automationChannel(proposal.origin.automationSlug),
          frame: execFrame,
          recordedAt: execFrame.recordedAt,
        })
        const execFlush = await this.tryFlushWalEntry(execWal)
        executionMessageId = execFlush.messageId
        outboxQueued = outboxQueued || execFlush.queued
      } else if (proposal.origin.kind === 'agent' && proposal.origin.threadId) {
        const execWal = await this.wal.appendExecution({
          threadId: proposal.origin.threadId,
          frame: execFrame,
          recordedAt: execFrame.recordedAt,
        })
        const execFlush = await this.tryFlushWalEntry(execWal)
        executionMessageId = execFlush.messageId
        outboxQueued = outboxQueued || execFlush.queued
      }
      await finalizeProposalExecutionClaim(
        this.rootDir,
        proposal.proposalId,
        execFrame.recordedAt,
        decisionMessageRef,
      )
      return {
        ok: false,
        targetKind: 'proposal',
        targetId: proposal.proposalId,
        targetDigest: stored.proposalDigest,
        decision: 'approved',
        status: opts.status,
        ...(opts.errorCode !== undefined ? { errorCode: opts.errorCode } : {}),
        reason: opts.reason,
        decisionMessageId: decisionFlush.messageId,
        executionMessageId,
        outboxQueued,
      }
    }

    // Slice 1 supports `delegation` execution; `deterministic` belongs to Slice 2.
    if (proposal.execution.kind !== 'delegation') {
      return recordExecutionRefusalOrFailure({
        status: 'refused',
        errorCode: 'policy_denied',
        reason:
          'Deterministic Proposed Plan execution requires Slice 2 scb-sandbox containment.',
      })
    }

    // Fresh local + remote preflight immediately before dispatch. Wrapped in
    // try/catch so unexpected git/FS errors (e.g. deleted repoDir ENOENT)
    // finalize the execution claim cleanly instead of wedging `in_flight`.
    let preflight: Awaited<ReturnType<typeof verifyProposalPreflight>>
    try {
      const { automations, targetsConfig } =
        await this.discoverCurrentAutomations(input.nowIso, {
          preferFreshTargetsConfig: true,
        })
      if (!targetsConfig) {
        return recordExecutionRefusalOrFailure({
          status: 'refused',
          errorCode: 'policy_denied',
          reason:
            'Cannot verify project policy ceilings: targets.toml configuration is unavailable.',
        })
      }
      const originAuto = proposal.origin.automationSlug
        ? automations.find(
            (a) => a.definition.slug === proposal.origin.automationSlug,
          )
        : undefined
      const repoDir = this.resolveRepoDirFn(proposal.project, targetsConfig)

      preflight = await verifyProposalPreflight({
        proposal,
        expectedProposalDigest: stored.proposalDigest,
        targetsConfig,
        currentTemplateDigest: originAuto?.definition.definitionDigest,
        repoDir,
        ...(this.checkRemotePreflight !== undefined
          ? { checkRemote: this.checkRemotePreflight }
          : {}),
        gitRunner: this.gitRunner,
        nowMs: this.nowMs(),
      })
    } catch (err) {
      return recordExecutionRefusalOrFailure({
        status: 'refused',
        errorCode: 'effects_changed',
        reason:
          err instanceof Error
            ? `Preflight verification failed: ${err.message}`
            : `Preflight verification failed: ${String(err)}`,
      })
    }
    if (!preflight.ok) {
      return recordExecutionRefusalOrFailure({
        status: 'refused',
        errorCode: preflight.errorCode,
        reason: preflight.reason,
      })
    }

    const colleague =
      proposal.execution.colleague ??
      (proposal.enforcement.tier === 'host-narrowed'
        ? proposal.enforcement.colleague
        : undefined)
    const workspaceMode =
      proposal.execution.workspaceMode ??
      (proposal.enforcement.tier === 'host-narrowed'
        ? proposal.enforcement.workspaceMode
        : undefined)
    if (!colleague || !workspaceMode) {
      return recordExecutionRefusalOrFailure({
        status: 'refused',
        errorCode: 'policy_denied',
        reason:
          'Delegation proposal is missing resolved colleague or workspaceMode.',
      })
    }

    if (!this.dispatchDelegation) {
      return recordExecutionRefusalOrFailure({
        status: 'failed',
        reason:
          'Delegation dispatcher is not connected on this control server (Board unavailable).',
      })
    }

    let hydrationHint: ProposalHydrationHint
    let dispatched: PlanDelegationDispatchResult
    try {
      hydrationHint = await computeProposalHydrationHint({
        rootDir: this.rootDir,
        stored,
        nowMs: this.nowMs(),
      })
      dispatched = await this.dispatchDelegation({
        proposal,
        proposalDigest: stored.proposalDigest,
        decisionMessageId: decisionMessageRef,
        hydrationHint,
        colleague,
        workspaceMode,
        prompt: proposal.execution.prompt,
      })
    } catch (err) {
      return recordExecutionRefusalOrFailure({
        status: 'failed',
        reason:
          err instanceof Error
            ? `Failed to dispatch delegation assignment: ${err.message}`
            : `Failed to dispatch delegation assignment: ${String(err)}`,
      })
    }

    const dispatchedAt = new Date(this.nowMs()).toISOString()
    const execFrame: GladePlanExecutionV1 = {
      proposalId: proposal.proposalId,
      decisionMessageId: decisionMessageRef,
      effectsDigest: proposal.effectsDigest,
      phase: 'dispatched',
      status: 'dispatched',
      delegationThreadId: dispatched.threadId,
      recordedAt: dispatchedAt,
    }

    let executionMessageId: string | null = null
    // Post on `automations/<slug>` for automation-origin proposals.
    if (
      proposal.origin.kind === 'automation' &&
      proposal.origin.automationSlug &&
      isValidAutomationSlug(proposal.origin.automationSlug)
    ) {
      const autoExecWal = await this.wal.appendExecution({
        channel: automationChannel(proposal.origin.automationSlug),
        frame: execFrame,
        recordedAt: dispatchedAt,
      })
      const autoExecFlush = await this.tryFlushWalEntry(autoExecWal)
      executionMessageId = autoExecFlush.messageId
      outboxQueued = outboxQueued || autoExecFlush.queued
    }

    // Post sibling `glade-plan.execution@1` on the delegation thread itself
    // (RFC 0011 §2 frame table). Use `:thread` suffix when also posted to
    // `automations/<slug>` because `@vercel/board` message `id`s are global.
    const postedToAutomationChannel =
      proposal.origin.kind === 'automation' &&
      Boolean(proposal.origin.automationSlug) &&
      isValidAutomationSlug(proposal.origin.automationSlug!)
    const threadExecWal = await this.wal.appendExecution({
      threadId: dispatched.threadId,
      frame: execFrame,
      ...(postedToAutomationChannel ? { idempotencySuffix: 'thread' } : {}),
      recordedAt: dispatchedAt,
    })
    const threadExecFlush = await this.tryFlushWalEntry(threadExecWal)
    executionMessageId ??= threadExecFlush.messageId
    outboxQueued = outboxQueued || threadExecFlush.queued

    await finalizeProposalExecutionClaim(
      this.rootDir,
      proposal.proposalId,
      dispatchedAt,
      decisionMessageRef,
    )

    return {
      ok: true,
      targetKind: 'proposal',
      targetId: proposal.proposalId,
      targetDigest: stored.proposalDigest,
      decision: 'approved',
      status: 'dispatched',
      delegationThreadId: dispatched.threadId,
      assignmentId: dispatched.assignmentId,
      hydrationMode: hydrationHint.mode,
      decisionMessageId: decisionFlush.messageId,
      executionMessageId,
      outboxQueued,
    }
  }

  toggleAutomation(input: PlanToggleInput): Promise<PlanToggleResult> {
    this.assertOpen()
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new PlanControlIpcError(
        400,
        'invalid_body',
        'Toggle payload must be a JSON object.',
      )
    }
    const slug = typeof input.slug === 'string' ? input.slug.trim() : ''
    if (!isValidAutomationSlug(slug)) {
      throw new PlanControlIpcError(
        400,
        'invalid_slug',
        `Invalid automation slug "${slug}".`,
      )
    }
    if (typeof input.enabled !== 'boolean') {
      throw new PlanControlIpcError(
        400,
        'invalid_enabled',
        'enabled must be a boolean.',
      )
    }

    return this.runSerializedApprovalMutation(async () => {
      const nowIso = new Date(this.nowMs()).toISOString()
      const { automations } = await this.discoverCurrentAutomations(nowIso)
      const matched = automations.find((a) => a.definition.slug === slug)
      if (!matched) {
        throw new PlanControlIpcError(
          404,
          'template_not_found',
          `No automation found with slug "${slug}".`,
        )
      }
      if (matched.approvalState !== 'approved') {
        throw new PlanControlIpcError(
          409,
          'template_not_approved',
          `Automation "${slug}" is "${matched.approvalState}" and must be locally approved before toggling enabled state.`,
        )
      }

      const mutation = await togglePlanAutomationViaWorker({
        configPath: this.configPath,
        binaryPath: this.binaryPath,
        binaryOptions: this.binaryOptions,
        slug,
        enabled: input.enabled,
      })

      let outboxQueued = false
      if (
        mutation.record.enabled !== matched.enabled ||
        mutation.record.stateSeq !== matched.template.stateSeq
      ) {
        const templateFrame: GladePlanTemplateV1 = {
          ...matched.template,
          enabled: mutation.record.enabled,
          stateSeq: mutation.record.stateSeq,
          updatedAt: nowIso,
        }
        const walEntry = await this.wal.appendTemplate(templateFrame, nowIso)
        const flush = await this.tryFlushWalEntry(walEntry)
        outboxQueued = flush.queued
      }

      return {
        ok: true,
        slug,
        templateId: matched.definition.templateId,
        enabled: mutation.record.enabled,
        stateSeq: mutation.record.stateSeq,
        definitionDigest: matched.definition.definitionDigest,
        outboxQueued,
      }
    })
  }

  async runManual(input: PlanManualRunInput): Promise<PlanManualRunResult> {
    this.assertOpen()
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new PlanControlIpcError(
        400,
        'invalid_body',
        'Manual run payload must be a JSON object.',
      )
    }
    const slug = typeof input.slug === 'string' ? input.slug.trim() : ''
    if (!isValidAutomationSlug(slug)) {
      throw new PlanControlIpcError(
        400,
        'invalid_slug',
        `Invalid automation slug "${slug}".`,
      )
    }
    if (
      input.interactive !== undefined &&
      typeof input.interactive !== 'boolean'
    ) {
      throw new PlanControlIpcError(
        400,
        'invalid_interactive',
        'interactive must be a boolean when provided.',
      )
    }
    if (input.wait !== undefined && typeof input.wait !== 'boolean') {
      throw new PlanControlIpcError(
        400,
        'invalid_wait',
        'wait must be a boolean when provided.',
      )
    }
    let waive: string[] | undefined
    if (input.waive !== undefined) {
      if (
        !Array.isArray(input.waive) ||
        input.waive.length > 64 ||
        input.waive.some(
          (entry) => typeof entry !== 'string' || entry.trim().length === 0,
        )
      ) {
        throw new PlanControlIpcError(
          400,
          'invalid_waive',
          'waive must be an array of non-empty input IDs.',
        )
      }
      waive = [...new Set(input.waive.map((entry) => entry.trim()))]
    }
    if (
      input.surface !== undefined &&
      input.surface !== 'cli-local' &&
      input.surface !== 'workbench-local'
    ) {
      throw new PlanControlIpcError(
        400,
        'invalid_surface',
        'surface must be "cli-local" or "workbench-local".',
      )
    }

    const nowIso = new Date(this.nowMs()).toISOString()
    const { automations, targetsConfig } =
      await this.discoverCurrentAutomations(nowIso)
    const matched = automations.find((a) => a.definition.slug === slug)
    if (!matched) {
      throw new PlanControlIpcError(
        404,
        'template_not_found',
        `No automation found with slug "${slug}".`,
      )
    }
    if (waive && waive.length > 0) {
      const declaredIds = new Set(
        matched.definition.inputs.map((inp) => inp.id),
      )
      for (const waivedId of waive) {
        if (!declaredIds.has(waivedId)) {
          throw new PlanControlIpcError(
            400,
            'unknown_waived_input',
            `Cannot waive unknown input "${waivedId}" for automation "${slug}".`,
          )
        }
      }
    }
    if (matched.approvalState !== 'approved') {
      throw new PlanControlIpcError(
        409,
        'template_not_approved',
        `Automation "${slug}" is "${matched.approvalState}". Approve its PlanTemplate locally before running.`,
      )
    }
    if (!targetsConfig) {
      throw new PlanControlIpcError(
        503,
        'targets_config_unavailable',
        'targets.toml configuration is not available on this control server.',
      )
    }
    if (matched.definition.agent && !this.agentExecutor) {
      throw new PlanControlIpcError(
        503,
        'agent_executor_unavailable',
        `Automation "${slug}" declares an [agent] turn, but no automation agent executor is configured on this supervisor.`,
      )
    }

    const runId = `run_${randomUUID().replace(/-/g, '').slice(0, 16)}`
    const interactive = input.interactive === true
    const surface = input.surface ?? 'cli-local'
    const repoDir = this.resolveRepoDirFn(
      matched.definition.project,
      targetsConfig,
    )
    const workspaceMode =
      matched.definition.enforcement.tier === 'host-narrowed'
        ? matched.definition.enforcement.workspaceMode
        : undefined
    if (
      (workspaceMode === 'required' || workspaceMode === 'worktree') &&
      !repoDir
    ) {
      throw new PlanControlIpcError(
        409,
        'workspace_not_configured',
        `Automation "${slug}" requires workspaceMode="${workspaceMode}" for project "${matched.definition.project}", but no local workspace path is configured in targets.toml.`,
      )
    }

    const releaseActive = this.registerActiveRun({
      runId,
      slug,
      title: matched.definition.title,
      project: matched.definition.project,
      triggerKind: 'manual',
      interactive,
      startedAt: nowIso,
    })

    const executor =
      this.agentExecutor ??
      (() =>
        Promise.reject(
          new Error('No automation agent executor is configured.'),
        ))

    const runPromise: Promise<ExecuteAutomationRunResult> =
      executeAutomationRun({
        runId,
        automation: matched,
        targetsConfig,
        rootDir: this.rootDir,
        machineId: this.machineId,
        triggerKind: 'manual',
        triggerKey: planTriggerKey({ triggerKind: 'manual', runId }),
        ...(waive && waive.length > 0 ? { waive } : {}),
        surface,
        interactive,
        board: this.board,
        nonceStore: this.nonceStore,
        repoDir,
        ...(workspaceMode === 'required' && repoDir
          ? { workspaceDir: repoDir }
          : {}),
        ...(workspaceMode === 'worktree' && repoDir
          ? {
              prepareWorktree: createAutomationWorktreePreparer({
                gladeRootDir: this.rootDir,
                projectName: matched.definition.project,
                sourceRepoPath: repoDir,
                slug,
                runId,
                binaryPath: this.binaryPath,
                signal: this.shutdownCtrl.signal,
              }),
            }
          : {}),
        agentExecutor: executor,
        onStageChange: (stage) => this.updateActiveRunStage(runId, stage),
        onPreStepComplete: (step) => this.recordActiveRunPreStep(runId, step),
        onPostStepComplete: (step) => this.recordActiveRunPostStep(runId, step),
        onInputCoverage: (coverage) =>
          this.setActiveRunInputCoverage(runId, coverage),
        onTargetResolved: (info) => this.setActiveRunTarget(runId, info),
        gitRunner: this.gitRunner,
        signal: this.shutdownCtrl.signal,
        now: this.nowMs,
      }).finally(() => {
        releaseActive()
      })

    const toManualResult = (
      res: ExecuteAutomationRunResult,
    ): PlanManualRunResult => ({
      ok: true,
      slug,
      runId: res.runId,
      status: res.status,
      skippedAgent: res.skippedAgent,
      ...(res.inputCoverage !== undefined
        ? { inputCoverage: res.inputCoverage }
        : {}),
      ...(res.proposal !== undefined
        ? { proposalId: res.proposal.stored.proposal.proposalId }
        : {}),
      ...(res.boardUnreachable !== undefined
        ? { boardUnreachable: res.boardUnreachable }
        : {}),
      ...(res.error !== undefined ? { error: res.error } : {}),
    })

    if (input.wait) {
      const res = await runPromise
      return toManualResult(res)
    }

    const waitMs = Math.max(0, this.manualRunInitialWaitMs)
    if (waitMs === 0) {
      // Prevent unhandled rejection when running asynchronously.
      void runPromise.catch(() => undefined)
      return {
        ok: true,
        slug,
        runId,
        status: 'running',
      }
    }

    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      const race = await Promise.race([
        runPromise.then((res) => ({ done: true as const, res })),
        new Promise<{ readonly done: false }>((resolve) => {
          timer = setTimeout(() => resolve({ done: false }), waitMs)
          timer.unref?.()
        }),
      ])
      if (race.done) {
        return toManualResult(race.res)
      }
      // Still running in background; keep unhandled rejections suppressed.
      void runPromise.catch(() => undefined)
      return {
        ok: true,
        slug,
        runId,
        status: 'running',
      }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
