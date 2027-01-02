import { formatBoardBlock, type BoardAuthor } from './board.ts'
import type { GladeCheckpointRef } from './collaboration.ts'
import {
  canonicalizeJsonJcs,
  checkNonGrantableTarget,
  parseCanonicalOrigin,
} from './desktop.ts'
import {
  defineProtocol,
  formatProtocolFrame,
  protocolBoardSchemas,
  type ProtocolBoardSchemaRegistration,
  type ProtocolSchema,
} from './protocol.ts'

// ---------------------------------------------------------------------------
// Constants, channel isolation, and transition-safe idempotency keys (RFC 0011)
// ---------------------------------------------------------------------------

export const GLADE_PLAN_PROTOCOL_NAME = 'glade-plan' as const
export const PLANS_CONTROL_CHANNEL = 'plans/control' as const
export const AUTOMATIONS_REGISTRY_CHANNEL = 'automations/registry' as const
export const AUTOMATIONS_CHANNEL_PREFIX = 'automations/' as const

export const GLADE_PLAN_TEMPLATE_SCHEMA = 'glade-plan.template@1' as const
export const GLADE_PLAN_TRIGGER_SCHEMA = 'glade-plan.trigger@1' as const
export const GLADE_PLAN_TRIGGER_V2_SCHEMA = 'glade-plan.trigger@2' as const
export const GLADE_PLAN_STEP_SCHEMA = 'glade-plan.step@1' as const
export const GLADE_PLAN_STEP_V2_SCHEMA = 'glade-plan.step@2' as const
export const GLADE_PLAN_RUN_SCHEMA = 'glade-plan.run@1' as const
export const GLADE_PLAN_RUN_V2_SCHEMA = 'glade-plan.run@2' as const
export const GLADE_PLAN_PROPOSAL_SCHEMA = 'glade-plan.proposal@1' as const
export const GLADE_PLAN_DECISION_SCHEMA = 'glade-plan.decision@1' as const
export const GLADE_PLAN_EXECUTION_SCHEMA = 'glade-plan.execution@1' as const

/** Default single-use Proposed Plan expiry TTL (7 days; warm worktree reaps at 24h). */
export const DEFAULT_PROPOSAL_TTL_MS = 7 * 24 * 60 * 60 * 1000

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const GIT_OID_RE = /^[0-9a-f]{40,64}$/
const ISO_UTC_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

export function isValidAutomationSlug(slug: string): boolean {
  return typeof slug === 'string' && SLUG_RE.test(slug)
}

export function automationChannel(slug: string): string {
  if (!isValidAutomationSlug(slug)) {
    throw new Error(
      `Invalid automation slug "${slug}": must be lowercase ASCII kebab-case (1..64 chars).`,
    )
  }
  return `${AUTOMATIONS_CHANNEL_PREFIX}${slug}`
}

export function planTemplateIdempotencyKey(parts: {
  readonly machineId: string
  readonly slug: string
  readonly definitionDigest: string
  readonly state: PlanTemplateState
  readonly stateSeq: number
}): string {
  return `template:${parts.machineId}:${parts.slug}:${parts.definitionDigest}:${parts.state}:${parts.stateSeq}`
}

export function planTriggerKey(
  input:
    | { readonly triggerKind: 'cron'; readonly scheduledAt: string }
    | { readonly triggerKind: 'manual'; readonly runId: string }
    | { readonly triggerKind: 'board'; readonly eventKey: string },
): string {
  switch (input.triggerKind) {
    case 'cron':
      return `cron:${input.scheduledAt}`
    case 'manual':
      return `manual:${input.runId}`
    case 'board':
      return `board:${input.eventKey}`
  }
}

export function planTriggerIdempotencyKey(parts: {
  readonly slug: string
  readonly triggerKey: string
}): string {
  return `trigger:${parts.slug}:${parts.triggerKey}`
}

export function planStepIdempotencyKey(parts: {
  readonly runId: string
  readonly stepId: string
}): string {
  return `step:${parts.runId}:${parts.stepId}`
}

export function planRunIdempotencyKey(parts: {
  readonly runId: string
  readonly phase: PlanRunPhase
}): string {
  return `run:${parts.runId}:${parts.phase}`
}

export function planProposalIdempotencyKey(parts: {
  readonly runId: string
  readonly proposalId: string
}): string {
  return `proposal:${parts.runId}:${parts.proposalId}`
}

export function planDecisionIdempotencyKey(parts: {
  readonly targetId: string
  readonly brokerNonce: string
}): string {
  return `${parts.targetId}:decision:${parts.brokerNonce}`
}

export function planExecutionIdempotencyKey(parts: {
  readonly proposalId: string
  readonly phase: PlanExecutionPhase
}): string {
  return `exec:${parts.proposalId}:1:${parts.phase}`
}

// ---------------------------------------------------------------------------
// Core TypeScript payload contracts (RFC 0011 §1, §2, §6)
// ---------------------------------------------------------------------------

export type AutomationSource = 'local' | 'repository'
export type AutomationCoordination = 'local' | 'board'

export interface AutomationCapabilities {
  readonly canRunNow: boolean
  readonly canToggleEnabled: boolean
  readonly canApproveLocally: boolean
  readonly canEditScheduleInUi: boolean
  readonly editHintPath?: string | undefined
}

export type PlanTemplateState =
  | 'pending'
  | 'approved'
  | 'superseded'
  | 'revoked'

export type PlanRunPhase = 'started' | 'completed'

export type PlanRunStatus =
  | 'running'
  | 'ok'
  | 'degraded'
  | 'failed'
  | 'auth_required'
  | 'skipped_overlap'

export type PlanTriggerKind = 'cron' | 'manual' | 'board'

export type PlanMissedWindowDisposition =
  | 'on-time'
  | 'coalesced-wake'
  | 'skipped-outside-window'

export type PlanConfirmationSurface =
  | 'workbench-local'
  | 'inspector-local'
  | 'cli-local'

export type PlanDecisionOutcome = 'approved' | 'denied' | 'revoked'

export type PlanExecutionPhase = 'dispatched' | 'terminal'

export type PlanExecutionStatus =
  | 'dispatched'
  | 'succeeded'
  | 'failed'
  | 'refused'

export type PlanExecutionRefusalCode =
  | 'effects_changed'
  | 'policy_denied'
  | 'proposal_expired'
  | 'already_executed'

export type PlanScbCapability =
  | 'scb.core'
  | 'scb.l7_rules'
  | 'scb.companion'
  | 'scb.query'
  | 'scb.basic_username'

export type PlanEnforcementSpec =
  | {
      readonly tier: 'host-narrowed'
      readonly colleague: string
      readonly workspaceMode: 'none' | 'required' | 'worktree'
      readonly allowedTools?: readonly string[] | undefined
      readonly codexSandbox?: 'read-only' | 'workspace-write' | undefined
      /** Honest static notice: same-user harness narrowing, not a hard OS sandbox or host L7 firewall. */
      readonly narrowingNotice: string
    }
  | {
      readonly tier: 'browser-origin'
      readonly persona: string
      readonly allowedOrigins: readonly string[]
      readonly interactiveHandoff: 'deny' | 'allow-interactive-only'
    }
  | {
      readonly tier: 'scb-sandbox'
      readonly runtime: 'guest-sandbox'
      readonly imageRef: string
      readonly scbGrantProfiles: readonly string[]
      readonly requiredCapabilities: readonly PlanScbCapability[]
    }

export interface PlanAccessSpec {
  readonly workspace: 'none' | 'read-only' | 'worktree-write' | 'repo-write'
  /** Under Slice 1 `host-narrowed`, declared review intent (enforced at egress proxy in Slice 2 `scb-sandbox`). */
  readonly network: 'none' | 'read-only-egress' | 'scoped-egress'
  readonly allowedHosts?: readonly string[] | undefined
  readonly credentials: readonly string[]
  readonly scopes?: readonly string[] | undefined
}

export interface PlanPreflightExpectation {
  readonly repo?: string | undefined
  readonly branch?: string | undefined
  readonly expectedHeadOid?: string | undefined
  readonly inputCheckpointSha256?: string | undefined
  readonly requiredTemplateDigest?: string | undefined
}

export type ProposedPlanExecution =
  | {
      readonly kind: 'delegation'
      readonly colleague?: string | undefined
      readonly workspaceMode?: 'worktree' | 'required' | 'none' | undefined
      readonly warmResourceId?: string | undefined
      readonly inputCheckpoint?: GladeCheckpointRef | undefined
      /** Untrusted agent-authored instructions; UI MUST render visibly fenced before Approve. */
      readonly prompt: string
    }
  | {
      readonly kind: 'deterministic'
      readonly runner: 'scb-sandbox' | 'local-verified'
      readonly action: string
      readonly args: readonly string[]
      readonly cwdRef?: string | undefined
    }

export interface GladePlanTemplateV1 {
  readonly templateId: string
  readonly machineId: string
  readonly slug: string
  readonly title: string
  readonly project: string
  readonly source: AutomationSource
  readonly coordination: AutomationCoordination
  readonly enabled: boolean
  readonly state: PlanTemplateState
  readonly stateSeq: number
  /** SHA-256 hex (JCS RFC 8785) over normalized definition (excluding local `enabled` toggle). */
  readonly definitionDigest: string
  readonly scheduleSummary: string
  readonly nextScheduledAt?: string | undefined
  readonly access: PlanAccessSpec
  readonly enforcement: PlanEnforcementSpec
  readonly capabilities: AutomationCapabilities
  readonly updatedAt: string
}

export type PlanInputMissingPolicy = 'required' | 'optional'

export type PlanInputStatus =
  | 'fresh'
  | 'ok'
  | 'degraded'
  | 'missing'
  | 'auth_required'
  | 'waived'

export interface PlanInputCoverageEntry {
  readonly id: string
  readonly label?: string | undefined
  readonly onMissing: PlanInputMissingPolicy
  readonly status: PlanInputStatus
  readonly needs?: readonly string[] | undefined
  readonly backingGrant?: string | undefined
  readonly reconnectUrl?: string | undefined
  readonly reconnectCommand?: string | undefined
  readonly detail?: string | undefined
}

export interface PlanInputCoverageSummary {
  readonly evaluatedAt: string
  readonly allRequiredSatisfied: boolean
  readonly waivedInputs?: readonly string[] | undefined
  readonly entries: readonly PlanInputCoverageEntry[]
}

export interface GladePlanTriggerV1 {
  readonly runId: string
  readonly templateId: string
  readonly slug: string
  readonly machineId: string
  readonly triggerKind: PlanTriggerKind
  readonly triggerKey: string
  readonly scheduledAt?: string | undefined
  readonly missedWindowDisposition?: PlanMissedWindowDisposition | undefined
  readonly waivedInputs?: readonly string[] | undefined
  readonly origin: {
    readonly kind: 'automation'
    readonly surface?: 'cli-local' | 'workbench-local' | 'scheduler' | undefined
  }
  readonly triggeredAt: string
}

export interface GladePlanStepV1 {
  readonly runId: string
  readonly stepId: string
  readonly kind: 'pre-step' | 'agent-turn' | 'post-step'
  readonly exitCode?: number | undefined
  readonly durationMs: number
  readonly skippedAgent?: boolean | undefined
  readonly summary: string
  readonly artifacts?: readonly string[] | undefined
  readonly completedAt: string
}

export interface PlanRunUsage {
  readonly turns?: number | undefined
  readonly costUsd?: number | undefined
  readonly inputTokens?: number | undefined
  readonly outputTokens?: number | undefined
}

export interface PlanRunScbSummary {
  readonly totalRequests: number
  readonly matchedGrantIds: readonly string[]
  readonly hosts: readonly string[]
  readonly rejectedCount: number
}

export interface GladePlanRunV1 {
  readonly runId: string
  readonly templateId: string
  readonly definitionDigest: string
  readonly slug: string
  readonly machineId: string
  readonly phase: PlanRunPhase
  readonly status: PlanRunStatus
  readonly authScope?: string | undefined
  readonly reconnectUrl?: string | undefined
  readonly reconnectCommand?: string | undefined
  readonly inputCoverage?: PlanInputCoverageSummary | undefined
  readonly usage?: PlanRunUsage | undefined
  readonly scbSummary?: PlanRunScbSummary | undefined
  readonly recordedAt: string
}

export interface GladePlanProposalV1 {
  readonly proposalId: string
  readonly machineId: string
  readonly project: string
  readonly origin: {
    readonly kind: 'automation' | 'agent'
    readonly automationSlug?: string | undefined
    readonly templateId?: string | undefined
    readonly runId?: string | undefined
    readonly threadId?: string | undefined
  }
  /** Untrusted agent prose; UI MUST render inside a visually fenced block. */
  readonly intent: {
    readonly title: string
    readonly summary: string
  }
  /** Broker-verified facts computed independently by supervisor.ts. */
  readonly work: {
    readonly summary: string
    readonly diffstat?: string | undefined
    readonly files?: readonly string[] | undefined
    readonly checkpoint?: GladeCheckpointRef | undefined
  }
  readonly access: PlanAccessSpec
  readonly enforcement: PlanEnforcementSpec
  readonly preflight: PlanPreflightExpectation
  /** SHA-256 hex (JCS RFC 8785) over semantic work + access + enforcement + preflight + execution. */
  readonly effectsDigest: string
  readonly execution: ProposedPlanExecution
  readonly createdAt: string
  readonly expiresAt: string
}

export interface GladePlanDecisionV1 {
  readonly targetKind: 'template' | 'proposal'
  readonly targetId: string
  /** `definitionDigest` for templates; `proposalDigest` (SHA-256 JCS of full `GladePlanProposalV1`) for proposals. */
  readonly targetDigest: string
  readonly decision: PlanDecisionOutcome
  readonly confirmationSurface: PlanConfirmationSurface
  readonly decidedAt: string
  readonly notes?: string | undefined
}

export interface GladePlanExecutionV1 {
  readonly proposalId: string
  readonly decisionMessageId: string
  readonly effectsDigest: string
  readonly phase: PlanExecutionPhase
  readonly status: PlanExecutionStatus
  readonly errorCode?: PlanExecutionRefusalCode | undefined
  readonly delegationThreadId?: string | undefined
  readonly artifacts?: readonly string[] | undefined
  readonly recordedAt: string
}

// ---------------------------------------------------------------------------
// Workbench Unified Plan Inbox & PlanSource contracts (RFC 0011 §6)
// ---------------------------------------------------------------------------

export type PlanAuthorityKind = 'local-control-sock' | 'external-link-out'
export type PlanAttentionTier =
  | 'live-blocking'
  | 'pending-plan'
  | 'standing-discovered'

export interface PlanSealState {
  readonly authority: 'standing' | 'single-use' | 'pending' | 'active-grant'
  readonly credential:
    | 'none'
    | 'local-narrowed'
    | 'browser-persona'
    | 'scb-bound'
    | 'external-opaque'
}

export interface PlanLocalDecisionBinding {
  readonly targetKind: 'template' | 'proposal' | 'desktop-request'
  readonly targetId: string
  readonly targetDigest: string
  readonly brokerNonce: string
}

export type PlanTemplateApprovalReason =
  | 'initial-discovery'
  | 'local-initial'
  | 'digest-changed'

export interface PlanInboxItem {
  readonly id: string
  readonly sourceId: string
  readonly tier: PlanAttentionTier
  readonly kind:
    | 'template-approval'
    | 'proposed-plan'
    | 'desktop-request'
    | 'standing-grant'
    | 'auth-required'
    | 'external-plan'
  readonly authorityKind: PlanAuthorityKind
  readonly seal: PlanSealState
  readonly localBinding?: PlanLocalDecisionBinding | undefined
  readonly approvalReason?: PlanTemplateApprovalReason | undefined
  readonly previousApprovedDigest?: string | undefined
  readonly hydrationHint?:
    | {
        readonly mode: 'warm-worktree' | 'cold-checkpoint' | 'fresh'
        readonly warmExpiresAt?: string | undefined
      }
    | undefined
  readonly authStatus?:
    | {
        readonly authScope: string
        readonly failureCount: number
        readonly lastSeenAt: string
      }
    | undefined
  readonly principal: {
    readonly title: string
    readonly project?: string | undefined
    readonly machine?: string | undefined
    readonly actorLabel: string
    readonly digestShort?: string | undefined
  }
  readonly grammar: {
    readonly intent: { readonly text: string; readonly untrusted: boolean }
    readonly work: {
      readonly summary: string
      readonly details?: readonly string[] | undefined
      readonly untrustedExecutionPrompt?: string | undefined
    }
    readonly access: {
      readonly badges: readonly string[]
      readonly detail?: string | undefined
    }
    readonly enforcement: {
      readonly tierLabel: string
      readonly notice?: string | undefined
    }
  }
  readonly externalConfirmUrl?: string | undefined
  readonly reconnectCommand?: string | undefined
  readonly createdAt: string
  readonly expiresAt?: string | undefined
}

export interface PlanSource {
  readonly id: string
  readonly label: string
  readonly authorityKind: PlanAuthorityKind
  listPending(signal?: AbortSignal): Promise<readonly PlanInboxItem[]>
  decide?(input: {
    readonly itemId: string
    readonly binding: PlanLocalDecisionBinding
    readonly decision: 'approved' | 'denied' | 'revoked' | 'resumed'
    readonly remember?:
      | { readonly scope: 'origin'; readonly profile: string }
      | undefined
    readonly notes?: string | undefined
  }): Promise<{ readonly ok: boolean; readonly error?: string | undefined }>
  runNow?(
    slug: string,
  ): Promise<{ readonly ok: boolean; readonly error?: string | undefined }>
}

/**
 * Deterministic Tier 2 vs. Tier 3 routing for pending `PlanTemplate` approvals
 * (RFC 0011 §6). Newly cloned repository templates stay quiet in Tier 3 while
 * digest drift on an enabled template or local templates surface in Tier 2.
 */
export function classifyTemplateApprovalTier(input: {
  readonly source: AutomationSource
  readonly hasPriorApproval: boolean
  readonly enabled: boolean
  readonly previousState?: PlanTemplateState | undefined
}): {
  readonly tier: 'pending-plan' | 'standing-discovered'
  readonly approvalReason: PlanTemplateApprovalReason
} {
  if (input.source === 'repository' && !input.hasPriorApproval) {
    return {
      tier: 'standing-discovered',
      approvalReason: 'initial-discovery',
    }
  }
  if (
    input.hasPriorApproval &&
    (!input.enabled || input.previousState === 'revoked')
  ) {
    return {
      tier: 'standing-discovered',
      approvalReason: 'digest-changed',
    }
  }
  if (input.hasPriorApproval) {
    return {
      tier: 'pending-plan',
      approvalReason: 'digest-changed',
    }
  }
  return {
    tier: 'pending-plan',
    approvalReason: 'local-initial',
  }
}

// ---------------------------------------------------------------------------
// RFC 8785 (JCS) SHA-256 digests & constant-time verification
// ---------------------------------------------------------------------------

async function sha256HexUtf8(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text)
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  const view = new Uint8Array(digest)
  let hex = ''
  for (let i = 0; i < view.length; i++) {
    hex += view[i]!.toString(16).padStart(2, '0')
  }
  return hex
}

export function verifyPlanDigest(actual: string, expected: string): boolean {
  if (!SHA256_HEX_RE.test(actual) || !SHA256_HEX_RE.test(expected)) {
    return false
  }
  let diff = 0
  for (let i = 0; i < actual.length; i++) {
    diff |= actual.charCodeAt(i) ^ expected.charCodeAt(i)
  }
  return diff === 0
}

/**
 * Compute canonical `definitionDigest` (lowercase 64-char SHA-256 hex over
 * RFC 8785 JCS) for a normalized automation definition object.
 */
export async function computePlanDefinitionDigest(
  normalizedDefinition: Record<string, unknown>,
): Promise<string> {
  return sha256HexUtf8(canonicalizeJsonJcs(normalizedDefinition))
}

export interface PlanEffectsInput {
  readonly work: GladePlanProposalV1['work']
  readonly access: PlanAccessSpec
  readonly enforcement: PlanEnforcementSpec
  readonly preflight: PlanPreflightExpectation
  readonly execution: ProposedPlanExecution
}

/**
 * Compute canonical `effectsDigest` (SHA-256 JCS over semantic execution
 * payload: `work + access + enforcement + preflight + execution`, excluding
 * untrusted `intent` prose and envelope timestamps).
 */
export async function computePlanEffectsDigest(
  effects: PlanEffectsInput,
): Promise<string> {
  const work = validateProposalWork(effects.work)
  if (typeof work === 'string') {
    throw new Error(`Invalid effects work: ${work}`)
  }
  const access = validatePlanAccessSpec(effects.access)
  if (typeof access === 'string') {
    throw new Error(`Invalid effects access: ${access}`)
  }
  const enforcement = validatePlanEnforcementSpec(effects.enforcement)
  if (typeof enforcement === 'string') {
    throw new Error(`Invalid effects enforcement: ${enforcement}`)
  }
  const preflight = validatePlanPreflightExpectation(effects.preflight)
  if (typeof preflight === 'string') {
    throw new Error(`Invalid effects preflight: ${preflight}`)
  }
  const execution = validateProposedPlanExecution(
    effects.execution,
    enforcement,
  )
  if (typeof execution === 'string') {
    throw new Error(`Invalid effects execution: ${execution}`)
  }
  return sha256HexUtf8(
    canonicalizeJsonJcs({
      work,
      access,
      enforcement,
      preflight,
      execution,
    }),
  )
}

/**
 * Validate `proposal` against `gladePlanProposalSchema` and compute its
 * canonical `proposalDigest` (SHA-256 JCS of the full `GladePlanProposalV1`).
 */
export async function computePlanProposalDigest(
  proposal: GladePlanProposalV1,
): Promise<string> {
  const validated = gladePlanProposalSchema['~standard'].validate(proposal)
  if ('then' in validated) {
    throw new Error('Plan proposal schema validator must be synchronous.')
  }
  if (validated.issues !== undefined) {
    const details = validated.issues.map((i) => i.message).join('; ')
    throw new Error(`Invalid glade-plan.proposal@1: ${details}`)
  }
  return sha256HexUtf8(canonicalizeJsonJcs(validated.value))
}

// ---------------------------------------------------------------------------
// Schema helpers & strict runtime validators (zero external dependencies)
// ---------------------------------------------------------------------------

function makeSchema<T>(
  jsonSchema: Readonly<Record<string, unknown>>,
  validate: (input: unknown) => T | string,
): ProtocolSchema<T> {
  return {
    '~standard': {
      version: 1,
      vendor: '@gladeai/glade-board-protocol',
      validate(value: unknown) {
        const res = validate(value)
        if (typeof res === 'string') {
          return { issues: [{ message: res }] }
        }
        return { value: res }
      },
      jsonSchema: {
        input: () => ({ ...jsonSchema }),
        output: () => ({ ...jsonSchema }),
      },
    },
  }
}

function asObj(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return `Unexpected property "${key}" on ${label}.`
    }
  }
  return null
}

function reqStr(
  obj: Record<string, unknown>,
  key: string,
  maxLen = 256,
): string | null {
  const v = obj[key]
  if (typeof v !== 'string') return null
  if (v.trim().length === 0 || v.length > maxLen) return null
  return v
}

function optStr(
  obj: Record<string, unknown>,
  key: string,
  maxLen = 256,
):
  | { readonly ok: true; readonly value: string | undefined }
  | { readonly ok: false; readonly error: string } {
  const v = obj[key]
  if (v === undefined) return { ok: true, value: undefined }
  if (typeof v !== 'string' || v.trim().length === 0 || v.length > maxLen) {
    return {
      ok: false,
      error: `${key} must be a non-empty string (max ${maxLen} chars).`,
    }
  }
  return { ok: true, value: v }
}

function reqNonNegInt(
  obj: Record<string, unknown>,
  key: string,
): number | null {
  const v = obj[key]
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) return null
  return v
}

function reqPositiveInt(
  obj: Record<string, unknown>,
  key: string,
): number | null {
  const v = obj[key]
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) return null
  return v
}

function parseIsoUtcMs(raw: string): number | null {
  if (!ISO_UTC_RE.test(raw)) return null
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

function validateStringList(
  raw: unknown,
  label: string,
  opts: {
    readonly min?: number
    readonly max?: number
    readonly maxLen?: number
  } = {},
): readonly string[] | string {
  const min = opts.min ?? 0
  const max = opts.max ?? 128
  const maxLen = opts.maxLen ?? 256
  if (!Array.isArray(raw)) return `${label} must be an array.`
  if (raw.length < min || raw.length > max) {
    return `${label} must contain ${min}..${max} entries.`
  }
  const out: string[] = []
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      item.trim().length === 0 ||
      item.length > maxLen
    ) {
      return `${label} entries must be non-empty strings (max ${maxLen} chars).`
    }
    out.push(item)
  }
  return out
}

const CHECKPOINT_KEYS = new Set([
  'attachmentId',
  'baseOid',
  'commitOid',
  'treeOid',
  'sha256',
  'files',
  'diffstat',
])

function validateCheckpointRef(input: unknown): GladeCheckpointRef | string {
  const o = asObj(input)
  if (!o) return 'checkpoint must be an object.'
  const extra = checkAllowedKeys(o, CHECKPOINT_KEYS, 'GladeCheckpointRef')
  if (extra) return extra
  const attachmentId = reqStr(o, 'attachmentId', 256)
  const baseOid = reqStr(o, 'baseOid', 64)
  const commitOid = reqStr(o, 'commitOid', 64)
  const sha256 = reqStr(o, 'sha256', 64)
  if (
    !attachmentId ||
    !baseOid ||
    !GIT_OID_RE.test(baseOid) ||
    !commitOid ||
    !GIT_OID_RE.test(commitOid) ||
    !sha256 ||
    !SHA256_HEX_RE.test(sha256)
  ) {
    return 'GladeCheckpointRef requires valid attachmentId, baseOid, commitOid, and sha256.'
  }
  const files = validateStringList(o.files, 'checkpoint.files', {
    min: 0,
    max: 500,
    maxLen: 512,
  })
  if (typeof files === 'string') return files
  const treeOid = optStr(o, 'treeOid', 64)
  if (!treeOid.ok) return treeOid.error
  if (treeOid.value !== undefined && !GIT_OID_RE.test(treeOid.value)) {
    return 'checkpoint.treeOid must be a valid git OID.'
  }
  const diffstat = optStr(o, 'diffstat', 4096)
  if (!diffstat.ok) return diffstat.error
  return {
    attachmentId,
    baseOid,
    commitOid,
    ...(treeOid.value !== undefined ? { treeOid: treeOid.value } : {}),
    sha256,
    files,
    ...(diffstat.value !== undefined ? { diffstat: diffstat.value } : {}),
  }
}

const HOST_NARROWED_KEYS = new Set([
  'tier',
  'colleague',
  'workspaceMode',
  'allowedTools',
  'codexSandbox',
  'narrowingNotice',
])
const BROWSER_ORIGIN_ENF_KEYS = new Set([
  'tier',
  'persona',
  'allowedOrigins',
  'interactiveHandoff',
])
const SCB_SANDBOX_KEYS = new Set([
  'tier',
  'runtime',
  'imageRef',
  'scbGrantProfiles',
  'requiredCapabilities',
])
const SCB_CAPABILITY_SET = new Set<PlanScbCapability>([
  'scb.core',
  'scb.l7_rules',
  'scb.companion',
  'scb.query',
  'scb.basic_username',
])

export function validatePlanEnforcementSpec(
  input: unknown,
): PlanEnforcementSpec | string {
  const o = asObj(input)
  if (!o) return 'Expected PlanEnforcementSpec object.'
  if (o.tier === 'host-narrowed') {
    const extra = checkAllowedKeys(
      o,
      HOST_NARROWED_KEYS,
      'PlanEnforcementSpec(host-narrowed)',
    )
    if (extra) return extra
    const colleague = reqStr(o, 'colleague', 128)
    const narrowingNotice = reqStr(o, 'narrowingNotice', 1024)
    if (!colleague || !narrowingNotice) {
      return 'host-narrowed requires non-empty colleague and narrowingNotice.'
    }
    if (
      o.workspaceMode !== 'none' &&
      o.workspaceMode !== 'required' &&
      o.workspaceMode !== 'worktree'
    ) {
      return 'host-narrowed.workspaceMode must be "none", "required", or "worktree".'
    }
    let allowedTools: readonly string[] | undefined
    if (o.allowedTools !== undefined) {
      const parsed = validateStringList(o.allowedTools, 'allowedTools', {
        min: 0,
        max: 128,
        maxLen: 128,
      })
      if (typeof parsed === 'string') return parsed
      allowedTools = parsed
    }
    let codexSandbox: 'read-only' | 'workspace-write' | undefined
    if (o.codexSandbox !== undefined) {
      if (
        o.codexSandbox !== 'read-only' &&
        o.codexSandbox !== 'workspace-write'
      ) {
        return 'host-narrowed.codexSandbox must be "read-only" or "workspace-write".'
      }
      codexSandbox = o.codexSandbox
    }
    return {
      tier: 'host-narrowed',
      colleague,
      workspaceMode: o.workspaceMode,
      ...(allowedTools !== undefined ? { allowedTools } : {}),
      ...(codexSandbox !== undefined ? { codexSandbox } : {}),
      narrowingNotice,
    }
  }
  if (o.tier === 'browser-origin') {
    const extra = checkAllowedKeys(
      o,
      BROWSER_ORIGIN_ENF_KEYS,
      'PlanEnforcementSpec(browser-origin)',
    )
    if (extra) return extra
    const persona = reqStr(o, 'persona', 128)
    if (!persona) return 'browser-origin requires non-empty persona.'
    if (
      !Array.isArray(o.allowedOrigins) ||
      o.allowedOrigins.length === 0 ||
      o.allowedOrigins.length > 64
    ) {
      return 'browser-origin.allowedOrigins must contain 1..64 canonical origins.'
    }
    const origins: string[] = []
    const seen = new Set<string>()
    for (const rawOrigin of o.allowedOrigins) {
      if (typeof rawOrigin !== 'string') {
        return 'browser-origin.allowedOrigins entries must be strings.'
      }
      const canonical = parseCanonicalOrigin(rawOrigin)
      if (canonical === null || canonical !== rawOrigin) {
        return `browser-origin.allowedOrigins entry "${rawOrigin}" must be a canonical lowercase http(s) origin.`
      }
      const deny = checkNonGrantableTarget(canonical)
      if (deny.denied) return deny.reason
      if (seen.has(canonical)) {
        return `Duplicate origin "${canonical}" in browser-origin.allowedOrigins.`
      }
      seen.add(canonical)
      origins.push(canonical)
    }
    if (
      o.interactiveHandoff !== 'deny' &&
      o.interactiveHandoff !== 'allow-interactive-only'
    ) {
      return 'browser-origin.interactiveHandoff must be "deny" or "allow-interactive-only".'
    }
    return {
      tier: 'browser-origin',
      persona,
      allowedOrigins: origins,
      interactiveHandoff: o.interactiveHandoff,
    }
  }
  if (o.tier === 'scb-sandbox') {
    const extra = checkAllowedKeys(
      o,
      SCB_SANDBOX_KEYS,
      'PlanEnforcementSpec(scb-sandbox)',
    )
    if (extra) return extra
    if (o.runtime !== 'guest-sandbox') {
      return 'scb-sandbox.runtime must be "guest-sandbox".'
    }
    const imageRef = reqStr(o, 'imageRef', 512)
    if (!imageRef) return 'scb-sandbox.imageRef is required.'
    const scbGrantProfiles = validateStringList(
      o.scbGrantProfiles,
      'scbGrantProfiles',
      { min: 0, max: 64, maxLen: 128 },
    )
    if (typeof scbGrantProfiles === 'string') return scbGrantProfiles
    if (
      !Array.isArray(o.requiredCapabilities) ||
      o.requiredCapabilities.length === 0 ||
      o.requiredCapabilities.length > 16
    ) {
      return 'scb-sandbox.requiredCapabilities must contain 1..16 SCB capability IDs.'
    }
    const caps: PlanScbCapability[] = []
    for (const c of o.requiredCapabilities) {
      if (
        typeof c !== 'string' ||
        !SCB_CAPABILITY_SET.has(c as PlanScbCapability)
      ) {
        return `Unknown SCB capability "${String(c)}".`
      }
      caps.push(c as PlanScbCapability)
    }
    return {
      tier: 'scb-sandbox',
      runtime: 'guest-sandbox',
      imageRef,
      scbGrantProfiles,
      requiredCapabilities: caps,
    }
  }
  return 'PlanEnforcementSpec.tier must be "host-narrowed", "browser-origin", or "scb-sandbox".'
}

const ACCESS_KEYS = new Set([
  'workspace',
  'network',
  'allowedHosts',
  'credentials',
  'scopes',
])

export function validatePlanAccessSpec(
  input: unknown,
): PlanAccessSpec | string {
  const o = asObj(input)
  if (!o) return 'Expected PlanAccessSpec object.'
  const extra = checkAllowedKeys(o, ACCESS_KEYS, 'PlanAccessSpec')
  if (extra) return extra
  if (
    o.workspace !== 'none' &&
    o.workspace !== 'read-only' &&
    o.workspace !== 'worktree-write' &&
    o.workspace !== 'repo-write'
  ) {
    return 'PlanAccessSpec.workspace must be "none", "read-only", "worktree-write", or "repo-write".'
  }
  if (
    o.network !== 'none' &&
    o.network !== 'read-only-egress' &&
    o.network !== 'scoped-egress'
  ) {
    return 'PlanAccessSpec.network must be "none", "read-only-egress", or "scoped-egress".'
  }
  let allowedHosts: readonly string[] | undefined
  if (o.allowedHosts !== undefined) {
    const parsed = validateStringList(o.allowedHosts, 'allowedHosts', {
      min: 0,
      max: 64,
      maxLen: 256,
    })
    if (typeof parsed === 'string') return parsed
    allowedHosts = parsed
  }
  const credentials = validateStringList(o.credentials, 'credentials', {
    min: 0,
    max: 64,
    maxLen: 128,
  })
  if (typeof credentials === 'string') return credentials
  let scopes: readonly string[] | undefined
  if (o.scopes !== undefined) {
    const parsed = validateStringList(o.scopes, 'scopes', {
      min: 0,
      max: 64,
      maxLen: 128,
    })
    if (typeof parsed === 'string') return parsed
    scopes = parsed
  }
  return {
    workspace: o.workspace,
    network: o.network,
    ...(allowedHosts !== undefined ? { allowedHosts } : {}),
    credentials,
    ...(scopes !== undefined ? { scopes } : {}),
  }
}

const CAPABILITIES_KEYS = new Set([
  'canRunNow',
  'canToggleEnabled',
  'canApproveLocally',
  'canEditScheduleInUi',
  'editHintPath',
])

function validateCapabilities(input: unknown): AutomationCapabilities | string {
  const o = asObj(input)
  if (!o) return 'Expected AutomationCapabilities object.'
  const extra = checkAllowedKeys(o, CAPABILITIES_KEYS, 'AutomationCapabilities')
  if (extra) return extra
  if (
    typeof o.canRunNow !== 'boolean' ||
    typeof o.canToggleEnabled !== 'boolean' ||
    typeof o.canApproveLocally !== 'boolean' ||
    typeof o.canEditScheduleInUi !== 'boolean'
  ) {
    return 'AutomationCapabilities boolean flags are required.'
  }
  const editHintPath = optStr(o, 'editHintPath', 512)
  if (!editHintPath.ok) return editHintPath.error
  return {
    canRunNow: o.canRunNow,
    canToggleEnabled: o.canToggleEnabled,
    canApproveLocally: o.canApproveLocally,
    canEditScheduleInUi: o.canEditScheduleInUi,
    ...(editHintPath.value !== undefined
      ? { editHintPath: editHintPath.value }
      : {}),
  }
}

const PREFLIGHT_KEYS = new Set([
  'repo',
  'branch',
  'expectedHeadOid',
  'inputCheckpointSha256',
  'requiredTemplateDigest',
])

function validatePlanPreflightExpectation(
  input: unknown,
): PlanPreflightExpectation | string {
  const o = asObj(input)
  if (!o) return 'Expected PlanPreflightExpectation object.'
  const extra = checkAllowedKeys(o, PREFLIGHT_KEYS, 'PlanPreflightExpectation')
  if (extra) return extra
  const repo = optStr(o, 'repo', 256)
  if (!repo.ok) return repo.error
  const branch = optStr(o, 'branch', 256)
  if (!branch.ok) return branch.error
  const expectedHeadOid = optStr(o, 'expectedHeadOid', 64)
  if (!expectedHeadOid.ok) return expectedHeadOid.error
  if (
    expectedHeadOid.value !== undefined &&
    !GIT_OID_RE.test(expectedHeadOid.value)
  ) {
    return 'preflight.expectedHeadOid must be a valid git OID.'
  }
  const inputCheckpointSha256 = optStr(o, 'inputCheckpointSha256', 64)
  if (!inputCheckpointSha256.ok) return inputCheckpointSha256.error
  if (
    inputCheckpointSha256.value !== undefined &&
    !SHA256_HEX_RE.test(inputCheckpointSha256.value)
  ) {
    return 'preflight.inputCheckpointSha256 must be a 64-char lowercase SHA-256 hex digest.'
  }
  const requiredTemplateDigest = optStr(o, 'requiredTemplateDigest', 64)
  if (!requiredTemplateDigest.ok) return requiredTemplateDigest.error
  if (
    requiredTemplateDigest.value !== undefined &&
    !SHA256_HEX_RE.test(requiredTemplateDigest.value)
  ) {
    return 'preflight.requiredTemplateDigest must be a 64-char lowercase SHA-256 hex digest.'
  }
  return {
    ...(repo.value !== undefined ? { repo: repo.value } : {}),
    ...(branch.value !== undefined ? { branch: branch.value } : {}),
    ...(expectedHeadOid.value !== undefined
      ? { expectedHeadOid: expectedHeadOid.value }
      : {}),
    ...(inputCheckpointSha256.value !== undefined
      ? { inputCheckpointSha256: inputCheckpointSha256.value }
      : {}),
    ...(requiredTemplateDigest.value !== undefined
      ? { requiredTemplateDigest: requiredTemplateDigest.value }
      : {}),
  }
}

const DELEGATION_EXEC_KEYS = new Set([
  'kind',
  'colleague',
  'workspaceMode',
  'warmResourceId',
  'inputCheckpoint',
  'prompt',
])
const DETERMINISTIC_EXEC_KEYS = new Set([
  'kind',
  'runner',
  'action',
  'args',
  'cwdRef',
])

function validateProposedPlanExecution(
  input: unknown,
  enforcement: PlanEnforcementSpec,
): ProposedPlanExecution | string {
  const o = asObj(input)
  if (!o) return 'Expected ProposedPlanExecution object.'
  if (o.kind === 'delegation') {
    const extra = checkAllowedKeys(
      o,
      DELEGATION_EXEC_KEYS,
      'ProposedPlanExecution(delegation)',
    )
    if (extra) return extra
    const prompt = reqStr(o, 'prompt', 64_000)
    if (!prompt) return 'delegation execution requires non-empty prompt.'
    const colleague = optStr(o, 'colleague', 128)
    if (!colleague.ok) return colleague.error
    const warmResourceId = optStr(o, 'warmResourceId', 256)
    if (!warmResourceId.ok) return warmResourceId.error
    let workspaceMode: 'worktree' | 'required' | 'none' | undefined
    if (o.workspaceMode !== undefined) {
      if (
        o.workspaceMode !== 'worktree' &&
        o.workspaceMode !== 'required' &&
        o.workspaceMode !== 'none'
      ) {
        return 'delegation.workspaceMode must be "worktree", "required", or "none".'
      }
      workspaceMode = o.workspaceMode
    }
    if (enforcement.tier === 'host-narrowed') {
      if (
        colleague.value !== undefined &&
        colleague.value !== enforcement.colleague
      ) {
        return `delegation.colleague ("${colleague.value}") must match host-narrowed enforcement.colleague ("${enforcement.colleague}").`
      }
      if (
        workspaceMode !== undefined &&
        workspaceMode !== enforcement.workspaceMode
      ) {
        return `delegation.workspaceMode ("${workspaceMode}") must match host-narrowed enforcement.workspaceMode ("${enforcement.workspaceMode}").`
      }
    } else if (colleague.value === undefined) {
      return 'delegation execution requires explicit colleague when enforcement.tier is not "host-narrowed".'
    }
    let inputCheckpoint: GladeCheckpointRef | undefined
    if (o.inputCheckpoint !== undefined) {
      const parsed = validateCheckpointRef(o.inputCheckpoint)
      if (typeof parsed === 'string') return parsed
      inputCheckpoint = parsed
    }
    return {
      kind: 'delegation',
      ...(colleague.value !== undefined ? { colleague: colleague.value } : {}),
      ...(workspaceMode !== undefined ? { workspaceMode } : {}),
      ...(warmResourceId.value !== undefined
        ? { warmResourceId: warmResourceId.value }
        : {}),
      ...(inputCheckpoint !== undefined ? { inputCheckpoint } : {}),
      prompt,
    }
  }
  if (o.kind === 'deterministic') {
    const extra = checkAllowedKeys(
      o,
      DETERMINISTIC_EXEC_KEYS,
      'ProposedPlanExecution(deterministic)',
    )
    if (extra) return extra
    if (o.runner !== 'scb-sandbox' && o.runner !== 'local-verified') {
      return 'deterministic.runner must be "scb-sandbox" or "local-verified".'
    }
    const action = reqStr(o, 'action', 256)
    if (!action) return 'deterministic.action is required.'
    const args = validateStringList(o.args, 'deterministic.args', {
      min: 0,
      max: 128,
      maxLen: 2048,
    })
    if (typeof args === 'string') return args
    const cwdRef = optStr(o, 'cwdRef', 512)
    if (!cwdRef.ok) return cwdRef.error
    return {
      kind: 'deterministic',
      runner: o.runner,
      action,
      args,
      ...(cwdRef.value !== undefined ? { cwdRef: cwdRef.value } : {}),
    }
  }
  return 'ProposedPlanExecution.kind must be "delegation" or "deterministic".'
}

const PROPOSAL_WORK_KEYS = new Set([
  'summary',
  'diffstat',
  'files',
  'checkpoint',
])

function validateProposalWork(
  input: unknown,
): GladePlanProposalV1['work'] | string {
  const o = asObj(input)
  if (!o) return 'Expected proposal work object.'
  const extra = checkAllowedKeys(
    o,
    PROPOSAL_WORK_KEYS,
    'GladePlanProposalV1.work',
  )
  if (extra) return extra
  const summary = reqStr(o, 'summary', 4096)
  if (!summary) return 'proposal.work.summary is required.'
  const diffstat = optStr(o, 'diffstat', 8192)
  if (!diffstat.ok) return diffstat.error
  let files: readonly string[] | undefined
  if (o.files !== undefined) {
    const parsed = validateStringList(o.files, 'proposal.work.files', {
      min: 0,
      max: 500,
      maxLen: 512,
    })
    if (typeof parsed === 'string') return parsed
    files = parsed
  }
  let checkpoint: GladeCheckpointRef | undefined
  if (o.checkpoint !== undefined) {
    const parsed = validateCheckpointRef(o.checkpoint)
    if (typeof parsed === 'string') return parsed
    checkpoint = parsed
  }
  return {
    summary,
    ...(diffstat.value !== undefined ? { diffstat: diffstat.value } : {}),
    ...(files !== undefined ? { files } : {}),
    ...(checkpoint !== undefined ? { checkpoint } : {}),
  }
}

// ---------------------------------------------------------------------------
// Standard Schema + JSON Schema definitions for `glade-plan.*@1` (7 frames)
// ---------------------------------------------------------------------------

// Compact nested JSON Schema helpers sized to stay well within `@vercel/board`'s
// 64-subschema limit per registered schema; full nested field/cross-field
// validation runs in the Standard Schema validators below.
const planAccessJsonSchema = {
  type: 'object',
  required: ['workspace', 'network', 'credentials'],
  properties: {
    workspace: {
      type: 'string',
      enum: ['none', 'read-only', 'worktree-write', 'repo-write'],
    },
    network: {
      type: 'string',
      enum: ['none', 'read-only-egress', 'scoped-egress'],
    },
    credentials: { type: 'array', maxItems: 64, items: { type: 'string' } },
  },
} as const

const planEnforcementJsonSchema = {
  type: 'object',
  required: ['tier'],
  properties: {
    tier: {
      type: 'string',
      enum: ['host-narrowed', 'browser-origin', 'scb-sandbox'],
    },
  },
} as const

const planCapabilitiesJsonSchema = {
  type: 'object',
  required: [
    'canRunNow',
    'canToggleEnabled',
    'canApproveLocally',
    'canEditScheduleInUi',
  ],
  properties: {
    canRunNow: { type: 'boolean' },
    canToggleEnabled: { type: 'boolean' },
    canApproveLocally: { type: 'boolean' },
    canEditScheduleInUi: { type: 'boolean' },
  },
} as const

const planPreflightJsonSchema = {
  type: 'object',
} as const

const proposedPlanExecutionJsonSchema = {
  type: 'object',
  required: ['kind'],
  properties: {
    kind: { type: 'string', enum: ['delegation', 'deterministic'] },
  },
} as const

const TEMPLATE_KEYS = new Set([
  'templateId',
  'machineId',
  'slug',
  'title',
  'project',
  'source',
  'coordination',
  'enabled',
  'state',
  'stateSeq',
  'definitionDigest',
  'scheduleSummary',
  'nextScheduledAt',
  'access',
  'enforcement',
  'capabilities',
  'updatedAt',
])

const TEMPLATE_STATES = new Set<PlanTemplateState>([
  'pending',
  'approved',
  'superseded',
  'revoked',
])

export const gladePlanTemplateSchema = makeSchema<GladePlanTemplateV1>(
  {
    type: 'object',
    additionalProperties: false,
    required: [
      'templateId',
      'machineId',
      'slug',
      'title',
      'project',
      'source',
      'coordination',
      'enabled',
      'state',
      'stateSeq',
      'definitionDigest',
      'scheduleSummary',
      'access',
      'enforcement',
      'capabilities',
      'updatedAt',
    ],
    properties: {
      templateId: { type: 'string', minLength: 1, maxLength: 256 },
      machineId: { type: 'string', minLength: 1, maxLength: 128 },
      slug: { type: 'string', minLength: 1, maxLength: 64 },
      title: { type: 'string', minLength: 1, maxLength: 256 },
      project: { type: 'string', minLength: 1, maxLength: 256 },
      source: { type: 'string', enum: ['local', 'repository'] },
      coordination: { type: 'string', enum: ['local', 'board'] },
      enabled: { type: 'boolean' },
      state: {
        type: 'string',
        enum: ['pending', 'approved', 'superseded', 'revoked'],
      },
      stateSeq: { type: 'integer', minimum: 1 },
      definitionDigest: { type: 'string', minLength: 64, maxLength: 64 },
      scheduleSummary: { type: 'string', minLength: 1, maxLength: 256 },
      nextScheduledAt: { type: 'string', minLength: 20, maxLength: 64 },
      access: planAccessJsonSchema,
      enforcement: planEnforcementJsonSchema,
      capabilities: planCapabilitiesJsonSchema,
      updatedAt: { type: 'string', minLength: 20, maxLength: 64 },
    },
  },
  (input) => {
    const o = asObj(input)
    if (!o) return 'Expected glade-plan.template@1 object.'
    const extra = checkAllowedKeys(o, TEMPLATE_KEYS, 'glade-plan.template@1')
    if (extra) return extra
    const templateId = reqStr(o, 'templateId', 256)
    const machineId = reqStr(o, 'machineId', 128)
    const slug = reqStr(o, 'slug', 64)
    const title = reqStr(o, 'title', 256)
    const project = reqStr(o, 'project', 256)
    const definitionDigest = reqStr(o, 'definitionDigest', 64)
    const scheduleSummary = reqStr(o, 'scheduleSummary', 256)
    const updatedAt = reqStr(o, 'updatedAt', 64)
    const stateSeq = reqPositiveInt(o, 'stateSeq')
    if (
      !templateId ||
      !machineId ||
      !slug ||
      !isValidAutomationSlug(slug) ||
      !title ||
      !project ||
      !definitionDigest ||
      !SHA256_HEX_RE.test(definitionDigest) ||
      !scheduleSummary ||
      !updatedAt ||
      parseIsoUtcMs(updatedAt) === null ||
      stateSeq === null
    ) {
      return 'Missing or invalid required fields on glade-plan.template@1.'
    }
    if (o.source !== 'local' && o.source !== 'repository') {
      return 'template.source must be "local" or "repository".'
    }
    if (o.coordination !== 'local' && o.coordination !== 'board') {
      return 'template.coordination must be "local" or "board".'
    }
    if (typeof o.enabled !== 'boolean') {
      return 'template.enabled must be a boolean.'
    }
    if (
      typeof o.state !== 'string' ||
      !TEMPLATE_STATES.has(o.state as PlanTemplateState)
    ) {
      return 'template.state must be "pending", "approved", "superseded", or "revoked".'
    }
    const nextScheduledAt = optStr(o, 'nextScheduledAt', 64)
    if (!nextScheduledAt.ok) return nextScheduledAt.error
    if (
      nextScheduledAt.value !== undefined &&
      parseIsoUtcMs(nextScheduledAt.value) === null
    ) {
      return 'template.nextScheduledAt must be a valid ISO-8601 timestamp.'
    }
    const access = validatePlanAccessSpec(o.access)
    if (typeof access === 'string') return access
    const enforcement = validatePlanEnforcementSpec(o.enforcement)
    if (typeof enforcement === 'string') return enforcement
    const capabilities = validateCapabilities(o.capabilities)
    if (typeof capabilities === 'string') return capabilities
    return {
      templateId,
      machineId,
      slug,
      title,
      project,
      source: o.source,
      coordination: o.coordination,
      enabled: o.enabled,
      state: o.state as PlanTemplateState,
      stateSeq,
      definitionDigest,
      scheduleSummary,
      ...(nextScheduledAt.value !== undefined
        ? { nextScheduledAt: nextScheduledAt.value }
        : {}),
      access,
      enforcement,
      capabilities,
      updatedAt,
    }
  },
)

const TRIGGER_KEYS = new Set([
  'runId',
  'templateId',
  'slug',
  'machineId',
  'triggerKind',
  'triggerKey',
  'scheduledAt',
  'missedWindowDisposition',
  'waivedInputs',
  'origin',
  'triggeredAt',
])
const TRIGGER_ORIGIN_KEYS = new Set(['kind', 'surface'])

export const gladePlanTriggerSchema = makeSchema<GladePlanTriggerV1>(
  {
    type: 'object',
    additionalProperties: false,
    required: [
      'runId',
      'templateId',
      'slug',
      'machineId',
      'triggerKind',
      'triggerKey',
      'origin',
      'triggeredAt',
    ],
    properties: {
      runId: { type: 'string', minLength: 1, maxLength: 128 },
      templateId: { type: 'string', minLength: 1, maxLength: 256 },
      slug: { type: 'string', minLength: 1, maxLength: 64 },
      machineId: { type: 'string', minLength: 1, maxLength: 128 },
      triggerKind: { type: 'string', enum: ['cron', 'manual', 'board'] },
      triggerKey: { type: 'string', minLength: 1, maxLength: 256 },
      scheduledAt: { type: 'string', minLength: 20, maxLength: 64 },
      missedWindowDisposition: {
        type: 'string',
        enum: ['on-time', 'coalesced-wake', 'skipped-outside-window'],
      },
      waivedInputs: {
        type: 'array',
        maxItems: 64,
        items: { type: 'string', minLength: 1, maxLength: 128 },
      },
      origin: {
        type: 'object',
        additionalProperties: false,
        required: ['kind'],
        properties: {
          kind: { const: 'automation' },
          surface: {
            type: 'string',
            enum: ['cli-local', 'workbench-local', 'scheduler'],
          },
        },
      },
      triggeredAt: { type: 'string', minLength: 20, maxLength: 64 },
    },
  },
  (input) => {
    const o = asObj(input)
    if (!o) return 'Expected glade-plan.trigger@1 object.'
    const extra = checkAllowedKeys(o, TRIGGER_KEYS, 'glade-plan.trigger@1')
    if (extra) return extra
    const runId = reqStr(o, 'runId', 128)
    const templateId = reqStr(o, 'templateId', 256)
    const slug = reqStr(o, 'slug', 64)
    const machineId = reqStr(o, 'machineId', 128)
    const triggerKey = reqStr(o, 'triggerKey', 256)
    const triggeredAt = reqStr(o, 'triggeredAt', 64)
    if (
      !runId ||
      !templateId ||
      !slug ||
      !isValidAutomationSlug(slug) ||
      !machineId ||
      !triggerKey ||
      !triggeredAt ||
      parseIsoUtcMs(triggeredAt) === null
    ) {
      return 'Missing or invalid required fields on glade-plan.trigger@1.'
    }
    if (
      o.triggerKind !== 'cron' &&
      o.triggerKind !== 'manual' &&
      o.triggerKind !== 'board'
    ) {
      return 'trigger.triggerKind must be "cron", "manual", or "board".'
    }
    const scheduledAt = optStr(o, 'scheduledAt', 64)
    if (!scheduledAt.ok) return scheduledAt.error
    if (
      scheduledAt.value !== undefined &&
      parseIsoUtcMs(scheduledAt.value) === null
    ) {
      return 'trigger.scheduledAt must be a valid ISO-8601 timestamp.'
    }
    let missedWindowDisposition: PlanMissedWindowDisposition | undefined
    if (o.missedWindowDisposition !== undefined) {
      if (
        o.missedWindowDisposition !== 'on-time' &&
        o.missedWindowDisposition !== 'coalesced-wake' &&
        o.missedWindowDisposition !== 'skipped-outside-window'
      ) {
        return 'Invalid trigger.missedWindowDisposition.'
      }
      missedWindowDisposition = o.missedWindowDisposition
    }
    let waivedInputs: readonly string[] | undefined
    if (o.waivedInputs !== undefined) {
      const parsed = validateStringList(
        o.waivedInputs,
        'trigger.waivedInputs',
        {
          min: 0,
          max: 64,
          maxLen: 128,
        },
      )
      if (typeof parsed === 'string') return parsed
      if (parsed.length > 0 && o.triggerKind !== 'manual') {
        return 'trigger.waivedInputs is only permitted when triggerKind is "manual".'
      }
      waivedInputs = parsed
    }
    const originObj = asObj(o.origin)
    if (!originObj) return 'trigger.origin is required.'
    const originExtra = checkAllowedKeys(
      originObj,
      TRIGGER_ORIGIN_KEYS,
      'trigger.origin',
    )
    if (originExtra) return originExtra
    if (originObj.kind !== 'automation') {
      return 'trigger.origin.kind must be "automation".'
    }
    let surface: 'cli-local' | 'workbench-local' | 'scheduler' | undefined
    if (originObj.surface !== undefined) {
      if (
        originObj.surface !== 'cli-local' &&
        originObj.surface !== 'workbench-local' &&
        originObj.surface !== 'scheduler'
      ) {
        return 'Invalid trigger.origin.surface.'
      }
      surface = originObj.surface
    }
    return {
      runId,
      templateId,
      slug,
      machineId,
      triggerKind: o.triggerKind,
      triggerKey,
      ...(scheduledAt.value !== undefined
        ? { scheduledAt: scheduledAt.value }
        : {}),
      ...(missedWindowDisposition !== undefined
        ? { missedWindowDisposition }
        : {}),
      ...(waivedInputs !== undefined && waivedInputs.length > 0
        ? { waivedInputs }
        : {}),
      origin: {
        kind: 'automation',
        ...(surface !== undefined ? { surface } : {}),
      },
      triggeredAt,
    }
  },
)

const STEP_KEYS = new Set([
  'runId',
  'stepId',
  'kind',
  'exitCode',
  'durationMs',
  'skippedAgent',
  'summary',
  'artifacts',
  'completedAt',
])

export const gladePlanStepSchema = makeSchema<GladePlanStepV1>(
  {
    type: 'object',
    additionalProperties: false,
    required: [
      'runId',
      'stepId',
      'kind',
      'durationMs',
      'summary',
      'completedAt',
    ],
    properties: {
      runId: { type: 'string', minLength: 1, maxLength: 128 },
      stepId: { type: 'string', minLength: 1, maxLength: 128 },
      kind: { type: 'string', enum: ['pre-step', 'agent-turn', 'post-step'] },
      exitCode: { type: 'integer' },
      durationMs: { type: 'integer', minimum: 0 },
      skippedAgent: { type: 'boolean' },
      summary: { type: 'string', minLength: 1, maxLength: 4096 },
      artifacts: {
        type: 'array',
        maxItems: 64,
        items: { type: 'string', minLength: 1, maxLength: 512 },
      },
      completedAt: { type: 'string', minLength: 20, maxLength: 64 },
    },
  },
  (input) => {
    const o = asObj(input)
    if (!o) return 'Expected glade-plan.step@1 object.'
    const extra = checkAllowedKeys(o, STEP_KEYS, 'glade-plan.step@1')
    if (extra) return extra
    const runId = reqStr(o, 'runId', 128)
    const stepId = reqStr(o, 'stepId', 128)
    const durationMs = reqNonNegInt(o, 'durationMs')
    const summary = reqStr(o, 'summary', 4096)
    const completedAt = reqStr(o, 'completedAt', 64)
    if (
      !runId ||
      !stepId ||
      durationMs === null ||
      !summary ||
      !completedAt ||
      parseIsoUtcMs(completedAt) === null
    ) {
      return 'Missing or invalid required fields on glade-plan.step@1.'
    }
    if (
      o.kind !== 'pre-step' &&
      o.kind !== 'agent-turn' &&
      o.kind !== 'post-step'
    ) {
      return 'step.kind must be "pre-step", "agent-turn", or "post-step".'
    }
    let exitCode: number | undefined
    if (o.exitCode !== undefined) {
      if (typeof o.exitCode !== 'number' || !Number.isInteger(o.exitCode)) {
        return 'step.exitCode must be an integer.'
      }
      exitCode = o.exitCode
    }
    let skippedAgent: boolean | undefined
    if (o.skippedAgent !== undefined) {
      if (typeof o.skippedAgent !== 'boolean') {
        return 'step.skippedAgent must be a boolean.'
      }
      skippedAgent = o.skippedAgent
    }
    let artifacts: readonly string[] | undefined
    if (o.artifacts !== undefined) {
      const parsed = validateStringList(o.artifacts, 'step.artifacts', {
        min: 0,
        max: 64,
        maxLen: 512,
      })
      if (typeof parsed === 'string') return parsed
      artifacts = parsed
    }
    return {
      runId,
      stepId,
      kind: o.kind,
      ...(exitCode !== undefined ? { exitCode } : {}),
      durationMs,
      ...(skippedAgent !== undefined ? { skippedAgent } : {}),
      summary,
      ...(artifacts !== undefined ? { artifacts } : {}),
      completedAt,
    }
  },
)

const RUN_KEYS = new Set([
  'runId',
  'templateId',
  'definitionDigest',
  'slug',
  'machineId',
  'phase',
  'status',
  'authScope',
  'reconnectUrl',
  'reconnectCommand',
  'inputCoverage',
  'usage',
  'scbSummary',
  'recordedAt',
])
const RUN_STATUSES = new Set<PlanRunStatus>([
  'running',
  'ok',
  'degraded',
  'failed',
  'auth_required',
  'skipped_overlap',
])
const INPUT_STATUSES = new Set<PlanInputStatus>([
  'fresh',
  'ok',
  'degraded',
  'missing',
  'auth_required',
  'waived',
])
const INPUT_COVERAGE_KEYS = new Set([
  'evaluatedAt',
  'allRequiredSatisfied',
  'waivedInputs',
  'entries',
])
const INPUT_COVERAGE_ENTRY_KEYS = new Set([
  'id',
  'label',
  'onMissing',
  'status',
  'needs',
  'backingGrant',
  'reconnectUrl',
  'reconnectCommand',
  'detail',
])
const RUN_USAGE_KEYS = new Set([
  'turns',
  'costUsd',
  'inputTokens',
  'outputTokens',
])
const RUN_SCB_KEYS = new Set([
  'totalRequests',
  'matchedGrantIds',
  'hosts',
  'rejectedCount',
])

function validateInputCoverageSummary(
  input: unknown,
): PlanInputCoverageSummary | string {
  const o = asObj(input)
  if (!o) return 'run.inputCoverage must be an object.'
  const extra = checkAllowedKeys(o, INPUT_COVERAGE_KEYS, 'run.inputCoverage')
  if (extra) return extra
  const evaluatedAt = reqStr(o, 'evaluatedAt', 64)
  if (!evaluatedAt || parseIsoUtcMs(evaluatedAt) === null) {
    return 'run.inputCoverage.evaluatedAt must be a valid ISO-8601 timestamp.'
  }
  if (typeof o.allRequiredSatisfied !== 'boolean') {
    return 'run.inputCoverage.allRequiredSatisfied must be a boolean.'
  }
  let waivedInputs: readonly string[] | undefined
  if (o.waivedInputs !== undefined) {
    const parsed = validateStringList(
      o.waivedInputs,
      'run.inputCoverage.waivedInputs',
      { min: 0, max: 64, maxLen: 128 },
    )
    if (typeof parsed === 'string') return parsed
    waivedInputs = parsed
  }
  if (!Array.isArray(o.entries) || o.entries.length > 64) {
    return 'run.inputCoverage.entries must be an array of at most 64 items.'
  }
  const entries: PlanInputCoverageEntry[] = []
  for (const rawEntry of o.entries) {
    const e = asObj(rawEntry)
    if (!e) return 'run.inputCoverage.entries items must be objects.'
    const eExtra = checkAllowedKeys(
      e,
      INPUT_COVERAGE_ENTRY_KEYS,
      'run.inputCoverage.entries[]',
    )
    if (eExtra) return eExtra
    const id = reqStr(e, 'id', 128)
    if (!id) return 'run.inputCoverage entry requires non-empty id.'
    if (e.onMissing !== 'required' && e.onMissing !== 'optional') {
      return 'run.inputCoverage entry.onMissing must be "required" or "optional".'
    }
    if (
      typeof e.status !== 'string' ||
      !INPUT_STATUSES.has(e.status as PlanInputStatus)
    ) {
      return 'Invalid run.inputCoverage entry.status.'
    }
    const label = optStr(e, 'label', 256)
    if (!label.ok) return label.error
    let needs: readonly string[] | undefined
    if (e.needs !== undefined) {
      const parsed = validateStringList(e.needs, 'run.inputCoverage.needs', {
        min: 0,
        max: 32,
        maxLen: 128,
      })
      if (typeof parsed === 'string') return parsed
      needs = parsed
    }
    const backingGrant = optStr(e, 'backingGrant', 128)
    if (!backingGrant.ok) return backingGrant.error
    const reconnectUrl = optStr(e, 'reconnectUrl', 2048)
    if (!reconnectUrl.ok) return reconnectUrl.error
    const reconnectCommand = optStr(e, 'reconnectCommand', 512)
    if (!reconnectCommand.ok) return reconnectCommand.error
    const detail = optStr(e, 'detail', 1024)
    if (!detail.ok) return detail.error
    entries.push({
      id,
      ...(label.value !== undefined ? { label: label.value } : {}),
      onMissing: e.onMissing,
      status: e.status as PlanInputStatus,
      ...(needs !== undefined ? { needs } : {}),
      ...(backingGrant.value !== undefined
        ? { backingGrant: backingGrant.value }
        : {}),
      ...(reconnectUrl.value !== undefined
        ? { reconnectUrl: reconnectUrl.value }
        : {}),
      ...(reconnectCommand.value !== undefined
        ? { reconnectCommand: reconnectCommand.value }
        : {}),
      ...(detail.value !== undefined ? { detail: detail.value } : {}),
    })
  }
  return {
    evaluatedAt,
    allRequiredSatisfied: o.allRequiredSatisfied,
    ...(waivedInputs !== undefined && waivedInputs.length > 0
      ? { waivedInputs }
      : {}),
    entries,
  }
}

export const gladePlanRunSchema = makeSchema<GladePlanRunV1>(
  {
    type: 'object',
    additionalProperties: false,
    required: [
      'runId',
      'templateId',
      'definitionDigest',
      'slug',
      'machineId',
      'phase',
      'status',
      'recordedAt',
    ],
    properties: {
      runId: { type: 'string', minLength: 1, maxLength: 128 },
      templateId: { type: 'string', minLength: 1, maxLength: 256 },
      definitionDigest: { type: 'string', minLength: 64, maxLength: 64 },
      slug: { type: 'string', minLength: 1, maxLength: 64 },
      machineId: { type: 'string', minLength: 1, maxLength: 128 },
      phase: { type: 'string', enum: ['started', 'completed'] },
      status: {
        type: 'string',
        enum: [
          'running',
          'ok',
          'degraded',
          'failed',
          'auth_required',
          'skipped_overlap',
        ],
      },
      authScope: { type: 'string', minLength: 1, maxLength: 256 },
      reconnectUrl: { type: 'string', minLength: 1, maxLength: 2048 },
      reconnectCommand: { type: 'string', minLength: 1, maxLength: 512 },
      inputCoverage: {
        type: 'object',
        additionalProperties: false,
        required: ['evaluatedAt', 'allRequiredSatisfied', 'entries'],
        properties: {
          evaluatedAt: { type: 'string', minLength: 20, maxLength: 64 },
          allRequiredSatisfied: { type: 'boolean' },
          waivedInputs: {
            type: 'array',
            maxItems: 64,
            items: { type: 'string', minLength: 1, maxLength: 128 },
          },
          entries: {
            type: 'array',
            maxItems: 64,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'onMissing', 'status'],
              properties: {
                id: { type: 'string', minLength: 1, maxLength: 128 },
                label: { type: 'string', minLength: 1, maxLength: 256 },
                onMissing: {
                  type: 'string',
                  enum: ['required', 'optional'],
                },
                status: {
                  type: 'string',
                  enum: [
                    'fresh',
                    'ok',
                    'degraded',
                    'missing',
                    'auth_required',
                    'waived',
                  ],
                },
                needs: {
                  type: 'array',
                  maxItems: 32,
                  items: { type: 'string', minLength: 1, maxLength: 128 },
                },
                backingGrant: { type: 'string', minLength: 1, maxLength: 128 },
                reconnectUrl: { type: 'string', minLength: 1, maxLength: 2048 },
                reconnectCommand: {
                  type: 'string',
                  minLength: 1,
                  maxLength: 512,
                },
                detail: { type: 'string', minLength: 1, maxLength: 1024 },
              },
            },
          },
        },
      },
      usage: {
        type: 'object',
        additionalProperties: false,
        properties: {
          turns: { type: 'integer', minimum: 0 },
          costUsd: { type: 'number', minimum: 0 },
          inputTokens: { type: 'integer', minimum: 0 },
          outputTokens: { type: 'integer', minimum: 0 },
        },
      },
      scbSummary: {
        type: 'object',
        additionalProperties: false,
        required: [
          'totalRequests',
          'matchedGrantIds',
          'hosts',
          'rejectedCount',
        ],
        properties: {
          totalRequests: { type: 'integer', minimum: 0 },
          matchedGrantIds: {
            type: 'array',
            maxItems: 64,
            items: { type: 'string', minLength: 1, maxLength: 128 },
          },
          hosts: {
            type: 'array',
            maxItems: 64,
            items: { type: 'string', minLength: 1, maxLength: 256 },
          },
          rejectedCount: { type: 'integer', minimum: 0 },
        },
      },
      recordedAt: { type: 'string', minLength: 20, maxLength: 64 },
    },
  },
  (input) => {
    const o = asObj(input)
    if (!o) return 'Expected glade-plan.run@1 object.'
    const extra = checkAllowedKeys(o, RUN_KEYS, 'glade-plan.run@1')
    if (extra) return extra
    const runId = reqStr(o, 'runId', 128)
    const templateId = reqStr(o, 'templateId', 256)
    const definitionDigest = reqStr(o, 'definitionDigest', 64)
    const slug = reqStr(o, 'slug', 64)
    const machineId = reqStr(o, 'machineId', 128)
    const recordedAt = reqStr(o, 'recordedAt', 64)
    if (
      !runId ||
      !templateId ||
      !definitionDigest ||
      !SHA256_HEX_RE.test(definitionDigest) ||
      !slug ||
      !isValidAutomationSlug(slug) ||
      !machineId ||
      !recordedAt ||
      parseIsoUtcMs(recordedAt) === null
    ) {
      return 'Missing or invalid required fields on glade-plan.run@1.'
    }
    if (o.phase !== 'started' && o.phase !== 'completed') {
      return 'run.phase must be "started" or "completed".'
    }
    if (
      typeof o.status !== 'string' ||
      !RUN_STATUSES.has(o.status as PlanRunStatus)
    ) {
      return 'Invalid run.status.'
    }
    if (o.phase === 'started' && o.status !== 'running') {
      return 'run.phase "started" must have status "running".'
    }
    if (o.phase === 'completed' && o.status === 'running') {
      return 'run.phase "completed" cannot have status "running".'
    }
    const authScope = optStr(o, 'authScope', 256)
    if (!authScope.ok) return authScope.error
    const reconnectUrl = optStr(o, 'reconnectUrl', 2048)
    if (!reconnectUrl.ok) return reconnectUrl.error
    const reconnectCommand = optStr(o, 'reconnectCommand', 512)
    if (!reconnectCommand.ok) return reconnectCommand.error
    let inputCoverage: PlanInputCoverageSummary | undefined
    if (o.inputCoverage !== undefined) {
      const parsed = validateInputCoverageSummary(o.inputCoverage)
      if (typeof parsed === 'string') return parsed
      inputCoverage = parsed
    }

    let usage: PlanRunUsage | undefined
    if (o.usage !== undefined) {
      const u = asObj(o.usage)
      if (!u) return 'run.usage must be an object.'
      const uExtra = checkAllowedKeys(u, RUN_USAGE_KEYS, 'run.usage')
      if (uExtra) return uExtra
      const out: {
        turns?: number
        costUsd?: number
        inputTokens?: number
        outputTokens?: number
      } = {}
      if (u.turns !== undefined) {
        const turns = reqNonNegInt(u, 'turns')
        if (turns === null)
          return 'run.usage.turns must be a non-negative integer.'
        out.turns = turns
      }
      if (u.costUsd !== undefined) {
        if (
          typeof u.costUsd !== 'number' ||
          !Number.isFinite(u.costUsd) ||
          u.costUsd < 0
        ) {
          return 'run.usage.costUsd must be a non-negative finite number.'
        }
        out.costUsd = u.costUsd
      }
      if (u.inputTokens !== undefined) {
        const n = reqNonNegInt(u, 'inputTokens')
        if (n === null)
          return 'run.usage.inputTokens must be a non-negative integer.'
        out.inputTokens = n
      }
      if (u.outputTokens !== undefined) {
        const n = reqNonNegInt(u, 'outputTokens')
        if (n === null)
          return 'run.usage.outputTokens must be a non-negative integer.'
        out.outputTokens = n
      }
      usage = out
    }

    let scbSummary: PlanRunScbSummary | undefined
    if (o.scbSummary !== undefined) {
      const s = asObj(o.scbSummary)
      if (!s) return 'run.scbSummary must be an object.'
      const sExtra = checkAllowedKeys(s, RUN_SCB_KEYS, 'run.scbSummary')
      if (sExtra) return sExtra
      const totalRequests = reqNonNegInt(s, 'totalRequests')
      const rejectedCount = reqNonNegInt(s, 'rejectedCount')
      if (totalRequests === null || rejectedCount === null) {
        return 'run.scbSummary requires non-negative integer totalRequests and rejectedCount.'
      }
      const matchedGrantIds = validateStringList(
        s.matchedGrantIds,
        'run.scbSummary.matchedGrantIds',
        { min: 0, max: 64, maxLen: 128 },
      )
      if (typeof matchedGrantIds === 'string') return matchedGrantIds
      const hosts = validateStringList(s.hosts, 'run.scbSummary.hosts', {
        min: 0,
        max: 64,
        maxLen: 256,
      })
      if (typeof hosts === 'string') return hosts
      scbSummary = { totalRequests, matchedGrantIds, hosts, rejectedCount }
    }

    return {
      runId,
      templateId,
      definitionDigest,
      slug,
      machineId,
      phase: o.phase,
      status: o.status as PlanRunStatus,
      ...(authScope.value !== undefined ? { authScope: authScope.value } : {}),
      ...(reconnectUrl.value !== undefined
        ? { reconnectUrl: reconnectUrl.value }
        : {}),
      ...(reconnectCommand.value !== undefined
        ? { reconnectCommand: reconnectCommand.value }
        : {}),
      ...(inputCoverage !== undefined ? { inputCoverage } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(scbSummary !== undefined ? { scbSummary } : {}),
      recordedAt,
    }
  },
)

const PROPOSAL_KEYS = new Set([
  'proposalId',
  'machineId',
  'project',
  'origin',
  'intent',
  'work',
  'access',
  'enforcement',
  'preflight',
  'effectsDigest',
  'execution',
  'createdAt',
  'expiresAt',
])
const PROPOSAL_ORIGIN_KEYS = new Set([
  'kind',
  'automationSlug',
  'templateId',
  'runId',
  'threadId',
])
const PROPOSAL_INTENT_KEYS = new Set(['title', 'summary'])

export const gladePlanProposalSchema = makeSchema<GladePlanProposalV1>(
  {
    type: 'object',
    additionalProperties: false,
    required: [
      'proposalId',
      'machineId',
      'project',
      'origin',
      'intent',
      'work',
      'access',
      'enforcement',
      'preflight',
      'effectsDigest',
      'execution',
      'createdAt',
      'expiresAt',
    ],
    properties: {
      proposalId: { type: 'string', minLength: 1, maxLength: 128 },
      machineId: { type: 'string', minLength: 1, maxLength: 128 },
      project: { type: 'string', minLength: 1, maxLength: 256 },
      origin: {
        type: 'object',
        required: ['kind'],
        properties: {
          kind: { type: 'string', enum: ['automation', 'agent'] },
        },
      },
      intent: {
        type: 'object',
        required: ['title', 'summary'],
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 256 },
          summary: { type: 'string', minLength: 1, maxLength: 4096 },
        },
      },
      work: {
        type: 'object',
        required: ['summary'],
        properties: {
          summary: { type: 'string', minLength: 1, maxLength: 4096 },
        },
      },
      access: planAccessJsonSchema,
      enforcement: planEnforcementJsonSchema,
      preflight: planPreflightJsonSchema,
      effectsDigest: { type: 'string', minLength: 64, maxLength: 64 },
      execution: proposedPlanExecutionJsonSchema,
      createdAt: { type: 'string', minLength: 20, maxLength: 64 },
      expiresAt: { type: 'string', minLength: 20, maxLength: 64 },
    },
  },
  (input) => {
    const o = asObj(input)
    if (!o) return 'Expected glade-plan.proposal@1 object.'
    const extra = checkAllowedKeys(o, PROPOSAL_KEYS, 'glade-plan.proposal@1')
    if (extra) return extra
    const proposalId = reqStr(o, 'proposalId', 128)
    const machineId = reqStr(o, 'machineId', 128)
    const project = reqStr(o, 'project', 256)
    const effectsDigest = reqStr(o, 'effectsDigest', 64)
    const createdAt = reqStr(o, 'createdAt', 64)
    const expiresAt = reqStr(o, 'expiresAt', 64)
    if (
      !proposalId ||
      !machineId ||
      !project ||
      !effectsDigest ||
      !SHA256_HEX_RE.test(effectsDigest) ||
      !createdAt ||
      !expiresAt
    ) {
      return 'Missing or invalid required fields on glade-plan.proposal@1.'
    }
    const createdMs = parseIsoUtcMs(createdAt)
    const expiresMs = parseIsoUtcMs(expiresAt)
    if (createdMs === null || expiresMs === null || expiresMs <= createdMs) {
      return 'proposal.expiresAt must be a valid ISO-8601 timestamp strictly after createdAt.'
    }
    const originObj = asObj(o.origin)
    if (!originObj) return 'proposal.origin is required.'
    const originExtra = checkAllowedKeys(
      originObj,
      PROPOSAL_ORIGIN_KEYS,
      'proposal.origin',
    )
    if (originExtra) return originExtra
    if (originObj.kind !== 'automation' && originObj.kind !== 'agent') {
      return 'proposal.origin.kind must be "automation" or "agent".'
    }
    const automationSlug = optStr(originObj, 'automationSlug', 64)
    if (!automationSlug.ok) return automationSlug.error
    if (
      automationSlug.value !== undefined &&
      !isValidAutomationSlug(automationSlug.value)
    ) {
      return 'proposal.origin.automationSlug must be a valid automation slug.'
    }
    const templateId = optStr(originObj, 'templateId', 256)
    if (!templateId.ok) return templateId.error
    const runId = optStr(originObj, 'runId', 128)
    if (!runId.ok) return runId.error
    const threadId = optStr(originObj, 'threadId', 256)
    if (!threadId.ok) return threadId.error

    const intentObj = asObj(o.intent)
    if (!intentObj) return 'proposal.intent is required.'
    const intentExtra = checkAllowedKeys(
      intentObj,
      PROPOSAL_INTENT_KEYS,
      'proposal.intent',
    )
    if (intentExtra) return intentExtra
    const intentTitle = reqStr(intentObj, 'title', 256)
    const intentSummary = reqStr(intentObj, 'summary', 4096)
    if (!intentTitle || !intentSummary) {
      return 'proposal.intent requires non-empty title and summary.'
    }

    const work = validateProposalWork(o.work)
    if (typeof work === 'string') return work
    const access = validatePlanAccessSpec(o.access)
    if (typeof access === 'string') return access
    const enforcement = validatePlanEnforcementSpec(o.enforcement)
    if (typeof enforcement === 'string') return enforcement
    const preflight = validatePlanPreflightExpectation(o.preflight)
    if (typeof preflight === 'string') return preflight
    const execution = validateProposedPlanExecution(o.execution, enforcement)
    if (typeof execution === 'string') return execution

    return {
      proposalId,
      machineId,
      project,
      origin: {
        kind: originObj.kind,
        ...(automationSlug.value !== undefined
          ? { automationSlug: automationSlug.value }
          : {}),
        ...(templateId.value !== undefined
          ? { templateId: templateId.value }
          : {}),
        ...(runId.value !== undefined ? { runId: runId.value } : {}),
        ...(threadId.value !== undefined ? { threadId: threadId.value } : {}),
      },
      intent: { title: intentTitle, summary: intentSummary },
      work,
      access,
      enforcement,
      preflight,
      effectsDigest,
      execution,
      createdAt,
      expiresAt,
    }
  },
)

const DECISION_KEYS = new Set([
  'targetKind',
  'targetId',
  'targetDigest',
  'decision',
  'confirmationSurface',
  'decidedAt',
  'notes',
])

export const gladePlanDecisionSchema = makeSchema<GladePlanDecisionV1>(
  {
    type: 'object',
    additionalProperties: false,
    required: [
      'targetKind',
      'targetId',
      'targetDigest',
      'decision',
      'confirmationSurface',
      'decidedAt',
    ],
    properties: {
      targetKind: { type: 'string', enum: ['template', 'proposal'] },
      targetId: { type: 'string', minLength: 1, maxLength: 256 },
      targetDigest: { type: 'string', minLength: 64, maxLength: 64 },
      decision: { type: 'string', enum: ['approved', 'denied', 'revoked'] },
      confirmationSurface: {
        type: 'string',
        enum: ['workbench-local', 'inspector-local', 'cli-local'],
      },
      decidedAt: { type: 'string', minLength: 20, maxLength: 64 },
      notes: { type: 'string', minLength: 1, maxLength: 2000 },
    },
  },
  (input) => {
    const o = asObj(input)
    if (!o) return 'Expected glade-plan.decision@1 object.'
    const extra = checkAllowedKeys(o, DECISION_KEYS, 'glade-plan.decision@1')
    if (extra) return extra
    if (o.targetKind !== 'template' && o.targetKind !== 'proposal') {
      return 'decision.targetKind must be "template" or "proposal".'
    }
    const targetId = reqStr(o, 'targetId', 256)
    const targetDigest = reqStr(o, 'targetDigest', 64)
    const decidedAt = reqStr(o, 'decidedAt', 64)
    if (
      !targetId ||
      !targetDigest ||
      !SHA256_HEX_RE.test(targetDigest) ||
      !decidedAt ||
      parseIsoUtcMs(decidedAt) === null
    ) {
      return 'Missing or invalid required fields on glade-plan.decision@1.'
    }
    if (
      o.decision !== 'approved' &&
      o.decision !== 'denied' &&
      o.decision !== 'revoked'
    ) {
      return 'decision.decision must be "approved", "denied", or "revoked".'
    }
    if (
      o.confirmationSurface !== 'workbench-local' &&
      o.confirmationSurface !== 'inspector-local' &&
      o.confirmationSurface !== 'cli-local'
    ) {
      return 'Invalid decision.confirmationSurface.'
    }
    const notes = optStr(o, 'notes', 2000)
    if (!notes.ok) return notes.error
    return {
      targetKind: o.targetKind,
      targetId,
      targetDigest,
      decision: o.decision,
      confirmationSurface: o.confirmationSurface,
      decidedAt,
      ...(notes.value !== undefined ? { notes: notes.value } : {}),
    }
  },
)

const EXECUTION_KEYS = new Set([
  'proposalId',
  'decisionMessageId',
  'effectsDigest',
  'phase',
  'status',
  'errorCode',
  'delegationThreadId',
  'artifacts',
  'recordedAt',
])
const REFUSAL_CODES = new Set<PlanExecutionRefusalCode>([
  'effects_changed',
  'policy_denied',
  'proposal_expired',
  'already_executed',
])

export const gladePlanExecutionSchema = makeSchema<GladePlanExecutionV1>(
  {
    type: 'object',
    additionalProperties: false,
    required: [
      'proposalId',
      'decisionMessageId',
      'effectsDigest',
      'phase',
      'status',
      'recordedAt',
    ],
    properties: {
      proposalId: { type: 'string', minLength: 1, maxLength: 128 },
      decisionMessageId: { type: 'string', minLength: 1, maxLength: 256 },
      effectsDigest: { type: 'string', minLength: 64, maxLength: 64 },
      phase: { type: 'string', enum: ['dispatched', 'terminal'] },
      status: {
        type: 'string',
        enum: ['dispatched', 'succeeded', 'failed', 'refused'],
      },
      errorCode: {
        type: 'string',
        enum: [
          'effects_changed',
          'policy_denied',
          'proposal_expired',
          'already_executed',
        ],
      },
      delegationThreadId: { type: 'string', minLength: 1, maxLength: 256 },
      artifacts: {
        type: 'array',
        maxItems: 64,
        items: { type: 'string', minLength: 1, maxLength: 512 },
      },
      recordedAt: { type: 'string', minLength: 20, maxLength: 64 },
    },
  },
  (input) => {
    const o = asObj(input)
    if (!o) return 'Expected glade-plan.execution@1 object.'
    const extra = checkAllowedKeys(o, EXECUTION_KEYS, 'glade-plan.execution@1')
    if (extra) return extra
    const proposalId = reqStr(o, 'proposalId', 128)
    const decisionMessageId = reqStr(o, 'decisionMessageId', 256)
    const effectsDigest = reqStr(o, 'effectsDigest', 64)
    const recordedAt = reqStr(o, 'recordedAt', 64)
    if (
      !proposalId ||
      !decisionMessageId ||
      !effectsDigest ||
      !SHA256_HEX_RE.test(effectsDigest) ||
      !recordedAt ||
      parseIsoUtcMs(recordedAt) === null
    ) {
      return 'Missing or invalid required fields on glade-plan.execution@1.'
    }
    if (o.phase !== 'dispatched' && o.phase !== 'terminal') {
      return 'execution.phase must be "dispatched" or "terminal".'
    }
    if (
      o.status !== 'dispatched' &&
      o.status !== 'succeeded' &&
      o.status !== 'failed' &&
      o.status !== 'refused'
    ) {
      return 'Invalid execution.status.'
    }
    if (o.phase === 'dispatched' && o.status !== 'dispatched') {
      return 'execution.phase "dispatched" must have status "dispatched".'
    }
    if (o.phase === 'terminal' && o.status === 'dispatched') {
      return 'execution.phase "terminal" cannot have status "dispatched".'
    }
    let errorCode: PlanExecutionRefusalCode | undefined
    if (o.errorCode !== undefined) {
      if (
        typeof o.errorCode !== 'string' ||
        !REFUSAL_CODES.has(o.errorCode as PlanExecutionRefusalCode)
      ) {
        return 'Invalid execution.errorCode.'
      }
      errorCode = o.errorCode as PlanExecutionRefusalCode
    }
    if (o.status === 'refused' && errorCode === undefined) {
      return 'execution with status "refused" requires errorCode.'
    }
    const delegationThreadId = optStr(o, 'delegationThreadId', 256)
    if (!delegationThreadId.ok) return delegationThreadId.error
    let artifacts: readonly string[] | undefined
    if (o.artifacts !== undefined) {
      const parsed = validateStringList(o.artifacts, 'execution.artifacts', {
        min: 0,
        max: 64,
        maxLen: 512,
      })
      if (typeof parsed === 'string') return parsed
      artifacts = parsed
    }
    return {
      proposalId,
      decisionMessageId,
      effectsDigest,
      phase: o.phase,
      status: o.status,
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(delegationThreadId.value !== undefined
        ? { delegationThreadId: delegationThreadId.value }
        : {}),
      ...(artifacts !== undefined ? { artifacts } : {}),
      recordedAt,
    }
  },
)

// ---------------------------------------------------------------------------
// Separate `glade-plan` protocol definition & pure reducer (RFC 0004 / 0011)
// ---------------------------------------------------------------------------

export interface PlanRecordedFrame<T> {
  readonly messageId: string
  readonly by: BoardAuthor
  readonly noSync: boolean
  readonly data: T
}

export interface PlanProtocolState {
  readonly templates: readonly PlanRecordedFrame<GladePlanTemplateV1>[]
  readonly triggers: readonly PlanRecordedFrame<GladePlanTriggerV1>[]
  readonly steps: readonly PlanRecordedFrame<GladePlanStepV1>[]
  readonly runs: readonly PlanRecordedFrame<GladePlanRunV1>[]
  readonly proposals: readonly PlanRecordedFrame<GladePlanProposalV1>[]
  readonly decisions: readonly PlanRecordedFrame<GladePlanDecisionV1>[]
  readonly executions: readonly PlanRecordedFrame<GladePlanExecutionV1>[]
  /** Latest template snapshot keyed by `${machineId}:${slug}`. */
  readonly latestTemplateByKey: Readonly<
    Record<string, PlanRecordedFrame<GladePlanTemplateV1>>
  >
  /** Latest run frame keyed by `runId`. */
  readonly latestRunById: Readonly<
    Record<string, PlanRecordedFrame<GladePlanRunV1>>
  >
  /** Pending/recorded proposals keyed by `proposalId`. */
  readonly proposalsById: Readonly<
    Record<string, PlanRecordedFrame<GladePlanProposalV1>>
  >
  /** First-decision-wins map keyed by `${targetKind}:${targetId}:${targetDigest}`. */
  readonly firstDecisionByTarget: Readonly<
    Record<string, PlanRecordedFrame<GladePlanDecisionV1>>
  >
  /** Execution lifecycle keyed by `proposalId`. */
  readonly executionByProposalId: Readonly<
    Record<
      string,
      {
        readonly dispatched?:
          | PlanRecordedFrame<GladePlanExecutionV1>
          | undefined
        readonly terminal?: PlanRecordedFrame<GladePlanExecutionV1> | undefined
      }
    >
  >
}

export function planTemplateKey(machineId: string, slug: string): string {
  return `${machineId}:${slug}`
}

export function planDecisionTargetKey(
  targetKind: 'template' | 'proposal',
  targetId: string,
  targetDigest: string,
): string {
  return `${targetKind}:${targetId}:${targetDigest}`
}

export function hasProposalExecutionAttempt(
  state: PlanProtocolState,
  proposalId: string,
): boolean {
  const entry = state.executionByProposalId[proposalId]
  return (
    entry !== undefined &&
    (entry.dispatched !== undefined || entry.terminal !== undefined)
  )
}

export const gladePlanProtocol = defineProtocol({
  name: GLADE_PLAN_PROTOCOL_NAME,
  version: 1,
  frames: {
    template: {
      description:
        'Immutable PlanTemplate visibility snapshot on automations/registry.',
      by: ['owner'] as const,
      noSync: true,
      schema: gladePlanTemplateSchema,
    },
    trigger: {
      description:
        'Automation trigger record (cron, manual, or board) on automations/<slug>.',
      by: ['owner'] as const,
      noSync: true,
      acceptedVersions: [1, 2],
      schema: gladePlanTriggerSchema,
    },
    step: {
      description:
        'Outcome of a deterministic pre_step, bounded agent turn, or post_step on automations/<slug>.',
      by: ['owner', 'worker'] as const,
      noSync: true,
      acceptedVersions: [1, 2],
      schema: gladePlanStepSchema,
    },
    run: {
      description:
        '1:1 Execution Plan lifecycle record (started / completed) on automations/<slug>.',
      by: ['owner'] as const,
      noSync: true,
      acceptedVersions: [1, 2],
      schema: gladePlanRunSchema,
    },
    proposal: {
      description:
        'Broker-verified single-use Proposed Plan mirror with 4-part Plan grammar.',
      by: ['owner'] as const,
      noSync: true,
      schema: gladePlanProposalSchema,
    },
    decision: {
      description:
        'Single-use, digest-bound local human decision mirrored to plans/control.',
      by: ['owner'] as const,
      noSync: true,
      schema: gladePlanDecisionSchema,
    },
    execution: {
      description:
        'At-most-once Proposed Plan execution record (dispatched / terminal).',
      by: ['owner'] as const,
      noSync: true,
      schema: gladePlanExecutionSchema,
    },
  },
  initial: (): PlanProtocolState => ({
    templates: [],
    triggers: [],
    steps: [],
    runs: [],
    proposals: [],
    decisions: [],
    executions: [],
    latestTemplateByKey: {},
    latestRunById: {},
    proposalsById: {},
    firstDecisionByTarget: {},
    executionByProposalId: {},
  }),
  reduce(state, frame): PlanProtocolState {
    const base = {
      messageId: frame.messageId,
      by: frame.by,
      noSync: frame.noSync,
    }
    switch (frame.kind) {
      case 'template': {
        const rec: PlanRecordedFrame<GladePlanTemplateV1> = {
          ...base,
          data: frame.data,
        }
        const key = planTemplateKey(frame.data.machineId, frame.data.slug)
        const existing = state.latestTemplateByKey[key]
        const nextLatest =
          !existing || frame.data.stateSeq >= existing.data.stateSeq
            ? rec
            : existing
        return {
          ...state,
          templates: [...state.templates, rec],
          latestTemplateByKey: {
            ...state.latestTemplateByKey,
            [key]: nextLatest,
          },
        }
      }
      case 'trigger': {
        const rec: PlanRecordedFrame<GladePlanTriggerV1> = {
          ...base,
          data: frame.data,
        }
        return { ...state, triggers: [...state.triggers, rec] }
      }
      case 'step': {
        const rec: PlanRecordedFrame<GladePlanStepV1> = {
          ...base,
          data: frame.data,
        }
        return { ...state, steps: [...state.steps, rec] }
      }
      case 'run': {
        const rec: PlanRecordedFrame<GladePlanRunV1> = {
          ...base,
          data: frame.data,
        }
        return {
          ...state,
          runs: [...state.runs, rec],
          latestRunById: {
            ...state.latestRunById,
            [frame.data.runId]: rec,
          },
        }
      }
      case 'proposal': {
        const rec: PlanRecordedFrame<GladePlanProposalV1> = {
          ...base,
          data: frame.data,
        }
        return {
          ...state,
          proposals: [...state.proposals, rec],
          proposalsById: {
            ...state.proposalsById,
            [frame.data.proposalId]: rec,
          },
        }
      }
      case 'decision': {
        const rec: PlanRecordedFrame<GladePlanDecisionV1> = {
          ...base,
          data: frame.data,
        }
        const key = planDecisionTargetKey(
          frame.data.targetKind,
          frame.data.targetId,
          frame.data.targetDigest,
        )
        const nextFirst =
          state.firstDecisionByTarget[key] === undefined
            ? { ...state.firstDecisionByTarget, [key]: rec }
            : state.firstDecisionByTarget
        return {
          ...state,
          decisions: [...state.decisions, rec],
          firstDecisionByTarget: nextFirst,
        }
      }
      case 'execution': {
        const rec: PlanRecordedFrame<GladePlanExecutionV1> = {
          ...base,
          data: frame.data,
        }
        const prev = state.executionByProposalId[frame.data.proposalId] ?? {}
        const updated =
          frame.data.phase === 'dispatched'
            ? { ...prev, dispatched: prev.dispatched ?? rec }
            : { ...prev, terminal: prev.terminal ?? rec }
        return {
          ...state,
          executions: [...state.executions, rec],
          executionByProposalId: {
            ...state.executionByProposalId,
            [frame.data.proposalId]: updated,
          },
        }
      }
    }
  },
})

export const PLAN_BOARD_SCHEMAS: readonly ProtocolBoardSchemaRegistration[] =
  Object.freeze([
    ...protocolBoardSchemas(gladePlanProtocol),
    // Board schema registrations are immutable. Boards initialized before
    // RFC 0011 inputs / post_steps / waive retain `@1` schemas without
    // `waivedInputs`, `kind: "post-step"`, `reconnectUrl`, or `inputCoverage`,
    // so register `@2` schemas alongside `@1` for frames carrying those fields.
    Object.freeze({
      schema: GLADE_PLAN_TRIGGER_V2_SCHEMA,
      description:
        'Automation trigger record (cron, manual, or board; with optional manual waivedInputs) on automations/<slug>.',
      jsonSchema: Object.freeze({
        ...gladePlanTriggerSchema['~standard'].jsonSchema.input({
          target: 'draft-2020-12',
        }),
      }),
    }),
    Object.freeze({
      schema: GLADE_PLAN_STEP_V2_SCHEMA,
      description:
        'Outcome of a deterministic pre_step, bounded agent turn, or post_step on automations/<slug>.',
      jsonSchema: Object.freeze({
        ...gladePlanStepSchema['~standard'].jsonSchema.input({
          target: 'draft-2020-12',
        }),
      }),
    }),
    Object.freeze({
      schema: GLADE_PLAN_RUN_V2_SCHEMA,
      description:
        '1:1 Execution Plan lifecycle record (started / completed; with optional inputCoverage and reconnectUrl) on automations/<slug>.',
      jsonSchema: Object.freeze({
        ...gladePlanRunSchema['~standard'].jsonSchema.input({
          target: 'draft-2020-12',
        }),
      }),
    }),
  ])
export const gladePlanBoardSchemas = PLAN_BOARD_SCHEMAS

function validatePlanFrameSync<T>(
  label: string,
  schema: ProtocolSchema<T>,
  data: T,
): T {
  const res = schema['~standard'].validate(data)
  if ('then' in res) {
    throw new Error(`Frame "${label}" validator must be synchronous.`)
  }
  if (res.issues !== undefined) {
    const details = res.issues.map((i) => i.message).join('; ')
    throw new Error(`Invalid ${label}: ${details}`)
  }
  return res.value
}

export function formatPlanTemplateBlock(data: GladePlanTemplateV1): string {
  return formatProtocolFrame(gladePlanProtocol, 'template', data)
}

export function formatPlanTriggerBlock(data: GladePlanTriggerV1): string {
  const validated = validatePlanFrameSync(
    'glade-plan.trigger',
    gladePlanTriggerSchema,
    data,
  )
  const schema =
    validated.waivedInputs !== undefined && validated.waivedInputs.length > 0
      ? GLADE_PLAN_TRIGGER_V2_SCHEMA
      : GLADE_PLAN_TRIGGER_SCHEMA
  return formatBoardBlock(schema, validated)
}

export function formatPlanStepBlock(data: GladePlanStepV1): string {
  const validated = validatePlanFrameSync(
    'glade-plan.step',
    gladePlanStepSchema,
    data,
  )
  const schema =
    validated.kind === 'post-step'
      ? GLADE_PLAN_STEP_V2_SCHEMA
      : GLADE_PLAN_STEP_SCHEMA
  return formatBoardBlock(schema, validated)
}

export function formatPlanRunBlock(data: GladePlanRunV1): string {
  const validated = validatePlanFrameSync(
    'glade-plan.run',
    gladePlanRunSchema,
    data,
  )
  const schema =
    validated.inputCoverage !== undefined ||
    validated.reconnectUrl !== undefined
      ? GLADE_PLAN_RUN_V2_SCHEMA
      : GLADE_PLAN_RUN_SCHEMA
  return formatBoardBlock(schema, validated)
}

export function formatPlanProposalBlock(data: GladePlanProposalV1): string {
  return formatProtocolFrame(gladePlanProtocol, 'proposal', data)
}

export function formatPlanDecisionBlock(data: GladePlanDecisionV1): string {
  return formatProtocolFrame(gladePlanProtocol, 'decision', data)
}

export function formatPlanExecutionBlock(data: GladePlanExecutionV1): string {
  return formatProtocolFrame(gladePlanProtocol, 'execution', data)
}
