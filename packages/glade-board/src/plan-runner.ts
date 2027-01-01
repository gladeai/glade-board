import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  chmod,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { Board, MessageView } from '@vercel/board'
import type {
  BoardBlock,
  BoardMessage,
} from '@gladeai/glade-board-protocol/board'
import { checkNonGrantableTarget } from '@gladeai/glade-board-protocol/desktop'
import {
  automationChannel,
  computePlanEffectsDigest,
  computePlanProposalDigest,
  formatPlanProposalBlock,
  formatPlanRunBlock,
  formatPlanStepBlock,
  formatPlanTriggerBlock,
  gladePlanProposalSchema,
  gladePlanProtocol,
  planProposalIdempotencyKey,
  planRunIdempotencyKey,
  planStepIdempotencyKey,
  planTriggerIdempotencyKey,
  verifyPlanDigest,
  type GladePlanProposalV1,
  type GladePlanRunV1,
  type GladePlanStepV1,
  type GladePlanTriggerV1,
  type PlanAccessSpec,
  type PlanEnforcementSpec,
  type PlanExecutionRefusalCode,
  type PlanInputCoverageEntry,
  type PlanInputCoverageSummary,
  type PlanInputStatus,
  type PlanMissedWindowDisposition,
  type PlanPreflightExpectation,
  type PlanRunStatus,
  type PlanRunUsage,
  type ProposedPlanExecution,
} from '@gladeai/glade-board-protocol/plan'
import { reduceProtocolThread } from '@gladeai/glade-board-protocol/protocol'
import type {
  AutomationInputConfig,
  AutomationPostStepConfig,
  AutomationPreStepConfig,
  DiscoveredAutomation,
  NormalizedAutomationDefinition,
} from './plan-config.ts'
import { evaluateMissedWindow } from './plan-cron.ts'
import {
  DEFAULT_TRANSFER_PENDING_TTL_MS,
  loadResourceManifest,
  markResourceTransferPending,
} from './resources.ts'
import { runSubprocess, sanitizedAutomationEnv } from './subprocess.ts'
import {
  matchesProjectPattern,
  type ColleagueTarget,
  type DelegationTarget,
  type DesktopStandingGrant,
  type PlansUsageGateConfig,
  type TargetsConfig,
} from './targets.ts'

export const DEFAULT_PROPOSAL_TTL_MS = 7 * 24 * 60 * 60 * 1000 // 7d
export const DEFAULT_WARM_WORKTREE_TTL_MS = DEFAULT_TRANSFER_PENDING_TTL_MS // 24h
export const DEFAULT_MAX_TURNS_PER_RUN = 20
export const DEFAULT_MAX_BUDGET_USD_PER_RUN = 5.0
export const DEFAULT_MAX_REPEATED_TOOL_CALLS = 5
export const DEFAULT_PRE_STEP_TIMEOUT_MS = 5 * 60 * 1000

const AUTH_BACKOFF_SCHEDULE_MS = [
  15 * 60 * 1000, // 15m
  60 * 60 * 1000, // 1h
  4 * 60 * 60 * 1000, // 4h
  24 * 60 * 60 * 1000, // 24h
] as const

const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS

// ---------------------------------------------------------------------------
// Path & atomic mode-0600 helpers
// ---------------------------------------------------------------------------

export function plansStateDir(rootDir: string): string {
  return join(rootDir, 'plans')
}

export function planLocksDir(rootDir: string): string {
  return join(plansStateDir(rootDir), 'locks')
}

export function planClaimsDir(rootDir: string): string {
  return join(plansStateDir(rootDir), 'claims')
}

export function planProposalsDir(rootDir: string): string {
  return join(plansStateDir(rootDir), 'proposals')
}

export function planUsageLedgerPath(rootDir: string): string {
  return join(plansStateDir(rootDir), 'usage-ledger.jsonl')
}

export function planAuthRequiredPath(rootDir: string): string {
  return join(plansStateDir(rootDir), 'auth-required.json')
}

export function planExecutionClaimsDir(rootDir: string): string {
  return join(plansStateDir(rootDir), 'execution-claims')
}

export function planSchedulerStatePath(rootDir: string): string {
  return join(plansStateDir(rootDir), 'scheduler-state.json')
}

export function planLastRunsPath(rootDir: string): string {
  return join(plansStateDir(rootDir), 'last-runs.json')
}

export interface PlanRecentRunStepRecord {
  readonly stepId: string
  readonly exitCode: number
  readonly durationMs: number
  readonly skippedAgent?: boolean | undefined
  readonly summary: string
}

export interface PlanRecentRunRecord {
  readonly runId: string
  readonly slug: string
  readonly triggerKind: 'cron' | 'manual' | 'board'
  readonly status: PlanRunStatus
  readonly startedAt: string
  readonly finishedAt: string
  readonly durationMs: number
  readonly skippedAgent: boolean
  readonly summary?: string | undefined
  readonly error?: string | undefined
  readonly preSteps?: readonly PlanRecentRunStepRecord[] | undefined
  readonly postSteps?: readonly PlanRecentRunStepRecord[] | undefined
  readonly inputCoverage?: PlanInputCoverageSummary | undefined
  readonly backend?: 'claude' | 'codex' | 'google' | undefined
  readonly model?: string | undefined
  readonly costUsd?: number | undefined
}

interface PlanLastRunsFile {
  readonly schema: 1
  readonly runs: Record<string, PlanRecentRunRecord>
}

export async function loadPlanLastRuns(
  rootDir: string,
): Promise<readonly PlanRecentRunRecord[]> {
  try {
    const raw = await readFile(planLastRunsPath(rootDir), 'utf8')
    const parsed = JSON.parse(raw) as Partial<PlanLastRunsFile>
    if (
      parsed.schema !== 1 ||
      typeof parsed.runs !== 'object' ||
      parsed.runs === null ||
      Array.isArray(parsed.runs)
    ) {
      return []
    }
    return Object.values(parsed.runs).sort((a, b) =>
      b.finishedAt.localeCompare(a.finishedAt),
    )
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
}

/**
 * Resolve the local workspace directory for an automation's `project` from
 * `targets.toml` `[[projects]]` entries: exact `pattern` or `repo` match first,
 * then longest matching wildcard via `matchesProjectPattern(project, pattern)`.
 */
export function resolveAutomationRepoDir(
  project: string,
  targetsConfig?: TargetsConfig | undefined,
): string | undefined {
  if (!targetsConfig) return undefined
  const withWorkspace = targetsConfig.projects.filter((p) =>
    Boolean(p.workspace),
  )
  const exact = withWorkspace.find(
    (p) => p.pattern === project || p.repo === project,
  )
  if (exact?.workspace) return exact.workspace
  const wildcard = withWorkspace
    .filter((p) => matchesProjectPattern(project, p.pattern))
    .sort((a, b) => b.pattern.length - a.pattern.length)[0]
  return wildcard?.workspace
}

const lastRunMutationChains = new Map<string, Promise<void>>()

export async function recordPlanLastRun(
  rootDir: string,
  record: PlanRecentRunRecord,
): Promise<void> {
  const key = resolve(rootDir)
  const prev = lastRunMutationChains.get(key) ?? Promise.resolve()
  const next = prev
    .catch(() => undefined)
    .then(async () => {
      let existing: readonly PlanRecentRunRecord[] = []
      try {
        existing = await loadPlanLastRuns(rootDir)
      } catch (err) {
        if (
          !(err instanceof SyntaxError) &&
          (err as NodeJS.ErrnoException).code !== 'ENOENT'
        ) {
          throw err
        }
      }
      const runs: Record<string, PlanRecentRunRecord> = Object.create(null)
      for (const item of existing) {
        runs[item.slug] = item
      }
      runs[record.slug] = record
      await writePrivateFileAtomic(
        planLastRunsPath(rootDir),
        `${JSON.stringify({ schema: 1, runs }, null, 2)}\n`,
      )
    })
  lastRunMutationChains.set(key, next)
  try {
    await next
  } finally {
    if (lastRunMutationChains.get(key) === next) {
      lastRunMutationChains.delete(key)
    }
  }
}

async function writePrivateFileAtomic(
  filePath: string,
  content: string,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  const fh = await open(tmpPath, 'wx', 0o600)
  try {
    await fh.writeFile(content, 'utf8')
    await fh.sync()
  } finally {
    await fh.close()
  }
  if (process.platform !== 'win32') {
    await chmod(tmpPath, 0o600).catch(() => undefined)
  }
  await rename(tmpPath, filePath)
}

async function appendPrivateLine(
  filePath: string,
  line: string,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const fh = await open(filePath, 'a', 0o600)
  try {
    await fh.writeFile(`${line}\n`, 'utf8')
    await fh.sync()
  } finally {
    await fh.close()
  }
  if (process.platform !== 'win32') {
    await chmod(filePath, 0o600).catch(() => undefined)
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    return code === 'EPERM'
  }
}

// ---------------------------------------------------------------------------
// Machine [plans] UsageGate & per-automation policy clamping
// ---------------------------------------------------------------------------

export interface EffectiveAutomationPolicy {
  readonly interactiveApproval: 'deny'
  readonly maxTurns: number
  readonly maxBudgetUsd: number
  readonly maxRepeatedToolCalls: number
}

/**
 * Clamp per-automation `[policy]` against machine `[plans]` defaults:
 * per-automation values may only tighten, never raise, machine caps.
 */
export function resolveEffectiveAutomationPolicy(
  definition: NormalizedAutomationDefinition,
  machinePlans?: PlansUsageGateConfig | undefined,
): EffectiveAutomationPolicy {
  if (definition.policy.interactiveApproval !== 'deny') {
    throw new Error(
      `Automation "${definition.slug}" must set interactiveApproval = "deny".`,
    )
  }
  const machineMaxTurns =
    machinePlans?.maxTurnsPerRun ?? DEFAULT_MAX_TURNS_PER_RUN
  const machineMaxBudget =
    machinePlans?.maxBudgetUsdPerRun ?? DEFAULT_MAX_BUDGET_USD_PER_RUN
  const maxTurns =
    definition.policy.maxTurns !== undefined
      ? Math.min(definition.policy.maxTurns, machineMaxTurns)
      : machineMaxTurns
  const maxBudgetUsd =
    definition.policy.maxBudgetUsd !== undefined
      ? Math.min(definition.policy.maxBudgetUsd, machineMaxBudget)
      : machineMaxBudget
  const maxRepeatedToolCalls =
    machinePlans?.maxRepeatedToolCalls ?? DEFAULT_MAX_REPEATED_TOOL_CALLS
  return {
    interactiveApproval: 'deny',
    maxTurns,
    maxBudgetUsd,
    maxRepeatedToolCalls,
  }
}

export interface UsageLedgerEntry {
  readonly slug: string
  readonly runId: string
  readonly costUsd: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly recordedAt: string
}

export async function recordUsageEntry(options: {
  readonly rootDir: string
  readonly slug: string
  readonly runId: string
  readonly usage: PlanRunUsage
  readonly recordedAt: string
}): Promise<void> {
  const entry: UsageLedgerEntry = {
    slug: options.slug,
    runId: options.runId,
    costUsd: options.usage.costUsd ?? 0,
    inputTokens: options.usage.inputTokens ?? 0,
    outputTokens: options.usage.outputTokens ?? 0,
    recordedAt: options.recordedAt,
  }
  await appendPrivateLine(
    planUsageLedgerPath(options.rootDir),
    JSON.stringify(entry),
  )
}

export type UsageGateCheckResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false
      readonly limitKind:
        | 'daily_per_automation'
        | 'daily_global'
        | 'weekly_global'
        | 'daily_tokens_global'
      readonly reason: string
    }

export async function checkUsageGate(options: {
  readonly rootDir: string
  readonly slug: string
  readonly machinePlans?: PlansUsageGateConfig | undefined
  readonly nowMs: number
}): Promise<UsageGateCheckResult> {
  const caps = options.machinePlans
  if (
    !caps ||
    (caps.dailyBudgetUsdPerAutomation === undefined &&
      caps.dailyBudgetUsdGlobal === undefined &&
      caps.weeklyBudgetUsdGlobal === undefined &&
      caps.maxTokensDailyGlobal === undefined)
  ) {
    return { allowed: true }
  }

  let raw = ''
  try {
    raw = await readFile(planUsageLedgerPath(options.rootDir), 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { allowed: true }
    }
    throw err
  }

  const dayCutoff = options.nowMs - DAY_MS
  const weekCutoff = options.nowMs - WEEK_MS
  let dailySlugCost = 0
  let dailyGlobalCost = 0
  let weeklyGlobalCost = 0
  let dailyGlobalTokens = 0

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: UsageLedgerEntry
    try {
      parsed = JSON.parse(trimmed) as UsageLedgerEntry
    } catch {
      continue
    }
    const ts = Date.parse(parsed.recordedAt)
    if (
      !Number.isFinite(ts) ||
      ts < weekCutoff ||
      ts > options.nowMs + 60_000
    ) {
      continue
    }
    const cost =
      typeof parsed.costUsd === 'number' && Number.isFinite(parsed.costUsd)
        ? Math.max(0, parsed.costUsd)
        : 0
    const tokens =
      (typeof parsed.inputTokens === 'number'
        ? Math.max(0, parsed.inputTokens)
        : 0) +
      (typeof parsed.outputTokens === 'number'
        ? Math.max(0, parsed.outputTokens)
        : 0)

    weeklyGlobalCost += cost
    if (ts >= dayCutoff) {
      dailyGlobalCost += cost
      dailyGlobalTokens += tokens
      if (parsed.slug === options.slug) {
        dailySlugCost += cost
      }
    }
  }

  if (
    caps.dailyBudgetUsdPerAutomation !== undefined &&
    dailySlugCost >= caps.dailyBudgetUsdPerAutomation
  ) {
    return {
      allowed: false,
      limitKind: 'daily_per_automation',
      reason: `Automation "${options.slug}" reached daily spend cap ($${dailySlugCost.toFixed(2)} / $${caps.dailyBudgetUsdPerAutomation.toFixed(2)}).`,
    }
  }
  if (
    caps.dailyBudgetUsdGlobal !== undefined &&
    dailyGlobalCost >= caps.dailyBudgetUsdGlobal
  ) {
    return {
      allowed: false,
      limitKind: 'daily_global',
      reason: `Global daily automation spend cap reached ($${dailyGlobalCost.toFixed(2)} / $${caps.dailyBudgetUsdGlobal.toFixed(2)}).`,
    }
  }
  if (
    caps.weeklyBudgetUsdGlobal !== undefined &&
    weeklyGlobalCost >= caps.weeklyBudgetUsdGlobal
  ) {
    return {
      allowed: false,
      limitKind: 'weekly_global',
      reason: `Global weekly automation spend cap reached ($${weeklyGlobalCost.toFixed(2)} / $${caps.weeklyBudgetUsdGlobal.toFixed(2)}).`,
    }
  }
  if (
    caps.maxTokensDailyGlobal !== undefined &&
    dailyGlobalTokens >= caps.maxTokensDailyGlobal
  ) {
    return {
      allowed: false,
      limitKind: 'daily_tokens_global',
      reason: `Global daily automation token cap reached (${dailyGlobalTokens} / ${caps.maxTokensDailyGlobal}).`,
    }
  }
  return { allowed: true }
}

/**
 * Circuit breaker that trips when a harness issues the same tool call
 * (`toolName` + canonicalized args digest) `threshold` consecutive times.
 */
export class ToolCallLoopBreaker {
  readonly #threshold: number
  #lastKey: string | null = null
  #consecutive = 0
  #tripped = false

  constructor(threshold: number = DEFAULT_MAX_REPEATED_TOOL_CALLS) {
    this.#threshold = Math.max(2, Math.trunc(threshold))
  }

  record(
    toolName: string,
    argsSummary: string,
  ): {
    readonly tripped: boolean
    readonly consecutive: number
  } {
    const key = `${toolName}:${createHash('sha256').update(argsSummary).digest('hex').slice(0, 16)}`
    if (key === this.#lastKey) {
      this.#consecutive += 1
    } else {
      this.#lastKey = key
      this.#consecutive = 1
    }
    if (this.#consecutive >= this.#threshold) {
      this.#tripped = true
    }
    return { tripped: this.#tripped, consecutive: this.#consecutive }
  }

  get tripped(): boolean {
    return this.#tripped
  }
}

// ---------------------------------------------------------------------------
// Enforcement lowering: host-narrowed & browser-origin (fail-closed)
// ---------------------------------------------------------------------------

export interface CompiledHarnessInvocation {
  readonly backend: DelegationTarget['backend']
  readonly args: readonly string[]
  readonly envOverrides: Readonly<Record<string, string>>
  readonly narrowingNotice: string
}

const CLAUDE_READ_ONLY_DEFAULT_TOOLS = ['Read', 'Grep', 'Glob'] as const
const CLAUDE_WRITE_TOOL_NAMES = new Set([
  'Write',
  'Edit',
  'MultiEdit',
  'NotebookEdit',
])

function extractBaseToolName(spec: string): string {
  const idx = spec.indexOf('(')
  return (idx === -1 ? spec : spec.slice(0, idx)).trim()
}

function normalizeClaudeAllowedToolRule(spec: string): string {
  // Claude Code's `--allowedTools` matcher applies `Edit(<pattern>)` rules to
  // both `Edit` and `Write` tool invocations; `Write(<pattern>)` is not matched
  // under `--permission-mode dontAsk`.
  const trimmed = spec.trim()
  if (trimmed.startsWith('Write(') && trimmed.endsWith(')')) {
    return `Edit${trimmed.slice('Write'.length)}`
  }
  return trimmed
}

/**
 * Compile Slice 1 `host-narrowed` access & enforcement constraints onto grounded
 * `glade-worker` harness flags. Fails closed whenever a target backend cannot
 * honor the restrictions it claims to enforce (RFC 0011 §5).
 */
export function compileHostNarrowedHarnessArgs(
  definition: NormalizedAutomationDefinition,
  target: DelegationTarget,
  effectivePolicy: EffectiveAutomationPolicy,
): CompiledHarnessInvocation {
  if (definition.enforcement.tier !== 'host-narrowed') {
    throw new Error(
      `compileHostNarrowedHarnessArgs requires enforcement.tier === "host-narrowed" (got "${definition.enforcement.tier}").`,
    )
  }
  const enf = definition.enforcement
  const access = definition.access
  const wantsReadOnly =
    access.workspace === 'none' || access.workspace === 'read-only'
  const args: string[] = []
  const envOverrides: Record<string, string> = {
    GLADE_AUTOMATION_RUN: '1',
    GLADE_ORIGIN_KIND: 'automation',
  }

  switch (target.backend) {
    case 'claude': {
      args.push(
        '--background-tasks',
        'disabled',
        '--max-turns',
        String(effectivePolicy.maxTurns),
        '--max-budget-usd',
        String(effectivePolicy.maxBudgetUsd),
      )
      const requestedAllowed =
        enf.allowedTools && enf.allowedTools.length > 0
          ? enf.allowedTools
          : wantsReadOnly
            ? [...CLAUDE_READ_ONLY_DEFAULT_TOOLS]
            : undefined
      if (requestedAllowed && requestedAllowed.length > 0) {
        if (wantsReadOnly) {
          for (const spec of requestedAllowed) {
            const base = extractBaseToolName(spec)
            if (CLAUDE_WRITE_TOOL_NAMES.has(base)) {
              throw new Error(
                `Claude host-narrowed automation "${definition.slug}" with workspace="${access.workspace}" cannot allow write tool "${spec}".`,
              )
            }
          }
        }
        // `--tools` takes base tool names (no `(...)` specifiers); `--allowed-tools` preserves scoped rules like `Bash(git status)` and normalizes `Write(<path>)` -> `Edit(<path>)` for Claude Code's matcher.
        const baseTools = [
          ...new Set(requestedAllowed.map(extractBaseToolName)),
        ]
        const compiledAllowed = [
          ...new Set(requestedAllowed.map(normalizeClaudeAllowedToolRule)),
        ]
        args.push(
          '--tools',
          baseTools.join(','),
          '--allowed-tools',
          compiledAllowed.join(','),
        )
      }
      envOverrides.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = '1'
      break
    }
    case 'codex': {
      if (enf.allowedTools && enf.allowedTools.length > 0) {
        throw new Error(
          `Codex host-narrowed automation "${definition.slug}" does not support per-tool allowed_tools allowlists in Slice 1; fail closed or choose claude.`,
        )
      }
      const sandboxMode =
        enf.codexSandbox ?? (wantsReadOnly ? 'read-only' : 'workspace-write')
      if (wantsReadOnly && sandboxMode !== 'read-only') {
        throw new Error(
          `Codex host-narrowed automation "${definition.slug}" with workspace="${access.workspace}" requires codexSandbox="read-only".`,
        )
      }
      // `codex.rs` always passes top-level `-a never`; never emit danger-full-access.
      args.push('--sandbox', sandboxMode)
      break
    }
    case 'google': {
      if (enf.allowedTools && enf.allowedTools.length > 0) {
        throw new Error(
          `Antigravity (google) host-narrowed automation "${definition.slug}" does not support per-tool allowed_tools allowlists in Slice 1; fail closed or choose claude/codex.`,
        )
      }
      args.push(
        '--tool-permission',
        wantsReadOnly ? 'strict' : 'always-proceed',
      )
      break
    }
    case 'ahp': {
      if (enf.allowedTools && enf.allowedTools.length > 0) {
        throw new Error(
          `VS Code AHP target "${target.name}" does not support per-tool allowed_tools allowlists in Slice 1; fail closed or choose claude.`,
        )
      }
      const colleague = target as ColleagueTarget
      if (colleague.autoApprove !== 'autoApprove') {
        throw new Error(
          `VS Code AHP target "${target.name}" (autoApprove="${colleague.autoApprove ?? 'default'}") cannot suppress interactive prompts for interactive_approval="deny"; fail closed.`,
        )
      }
      if (wantsReadOnly) {
        throw new Error(
          `VS Code AHP target "${target.name}" with autoApprove cannot enforce workspace="${access.workspace}" in Slice 1 host-narrowed; fail closed and use claude, codex, google, or scb-sandbox.`,
        )
      }
      break
    }
  }

  return {
    backend: target.backend,
    args,
    envOverrides,
    narrowingNotice: enf.narrowingNotice,
  }
}

export interface BrowserOriginAutomationBinding {
  readonly persona: string
  readonly grant: DesktopStandingGrant
  readonly interactiveHandoff: 'deny' | 'allow-interactive-only'
}

/**
 * Validate Slice 1 `browser-origin` automation binding against RFC 0008
 * standing grants in `targets.toml` `[desktop]`.
 */
export function validateBrowserOriginAutomation(
  definition: NormalizedAutomationDefinition,
  targetsConfig: TargetsConfig,
  options: { readonly interactive?: boolean | undefined } = {},
): BrowserOriginAutomationBinding {
  if (definition.enforcement.tier !== 'browser-origin') {
    throw new Error(
      `validateBrowserOriginAutomation requires enforcement.tier === "browser-origin" (got "${definition.enforcement.tier}").`,
    )
  }
  const desktop = targetsConfig.desktop
  if (!desktop || desktop.mode === 'off') {
    throw new Error(
      `Automation "${definition.slug}" requires [desktop] mode "browser" or "desktop" in targets.toml.`,
    )
  }
  const enf = definition.enforcement
  for (const origin of enf.allowedOrigins) {
    const deny = checkNonGrantableTarget(origin, desktop.extraDeniedOrigins)
    if (deny.denied) {
      throw new Error(
        `Automation "${definition.slug}" origin "${origin}" is denied by desktop policy: ${deny.reason}`,
      )
    }
  }

  const interactive = options.interactive === true
  const effectiveHandoff: 'deny' | 'allow-interactive-only' =
    interactive && enf.interactiveHandoff === 'allow-interactive-only'
      ? 'allow-interactive-only'
      : 'deny'

  const matchingGrant = desktop.standingGrants.find((grant) => {
    if (grant.surface !== 'browser-origin') return false
    if (grant.profileTier !== 'dedicated') return false
    if (grant.project !== definition.project && grant.project !== '*') {
      return false
    }
    if (grant.profile !== enf.persona) {
      return false
    }
    return enf.allowedOrigins.every((origin: string) =>
      grant.allowedOrigins.includes(origin),
    )
  })
  if (!matchingGrant) {
    throw new Error(
      `No matching dedicated [desktop.standing_grants] entry for project "${definition.project}" and persona "${enf.persona}" covering origins [${enf.allowedOrigins.join(', ')}].`,
    )
  }

  return {
    persona: enf.persona,
    grant: matchingGrant,
    interactiveHandoff: effectiveHandoff,
  }
}

export interface AuthRequiredClassification {
  readonly isAuthRequired: boolean
  readonly authScope?: string | undefined
  readonly reconnectCommand?: string | undefined
}

const AUTH_WALL_PATTERNS = [
  /auth[_\s-]?required/i,
  /auth[_\s-]?refused/i,
  /sso\s+(expired|login|required)/i,
  /session\s+expired/i,
  /interactive\s+handoff\s+denied/i,
  /touch\s*id|passkey|webauthn/i,
  /sign\s+in\s+(required|with\s+personal\s+google)|login\s+wall/i,
  /requires\s+loggedIn\s+claude\.ai|google\s+account\s+preflight\s+failed/i,
  /http\s*401|unauthorized/i,
] as const

export function classifyAuthRequiredFailure(
  message: string,
  definition: NormalizedAutomationDefinition,
): AuthRequiredClassification {
  if (!AUTH_WALL_PATTERNS.some((re) => re.test(message))) {
    return { isAuthRequired: false }
  }
  if (definition.enforcement.tier === 'browser-origin') {
    const persona = definition.enforcement.persona
    return {
      isAuthRequired: true,
      authScope: `browser:${persona}`,
      reconnectCommand: `glade-board plan run ${definition.slug} --interactive`,
    }
  }
  const colleague =
    definition.enforcement.tier === 'host-narrowed'
      ? definition.enforcement.colleague
      : 'sandbox'
  return {
    isAuthRequired: true,
    authScope: `colleague:${colleague}`,
    reconnectCommand: `glade-board doctor`,
  }
}

// ---------------------------------------------------------------------------
// `auth_required` deduplication and bounded exponential backoff
// ---------------------------------------------------------------------------

export interface AuthRequiredStateRecord {
  readonly automationSlug: string
  readonly authScope: string
  readonly failureCount: number
  readonly firstSeenAt: string
  readonly lastSeenAt: string
  readonly nextNotifyAt: string
  readonly reconnectUrl?: string | undefined
  readonly reconnectCommand?: string | undefined
  readonly lastSummary: string
}

interface AuthRequiredStoreFile {
  readonly schema: 1
  readonly records: Record<string, AuthRequiredStateRecord>
}

function authRequiredKey(slug: string, authScope: string): string {
  return `${slug}::${authScope}`
}

export async function loadAuthRequiredRecords(
  rootDir: string,
): Promise<readonly AuthRequiredStateRecord[]> {
  try {
    const raw = await readFile(planAuthRequiredPath(rootDir), 'utf8')
    const parsed = JSON.parse(raw) as Partial<AuthRequiredStoreFile>
    if (
      parsed.schema !== 1 ||
      typeof parsed.records !== 'object' ||
      parsed.records === null ||
      Array.isArray(parsed.records)
    ) {
      return []
    }
    return Object.values(parsed.records)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
}

export async function recordAuthRequiredFailure(options: {
  readonly rootDir: string
  readonly automationSlug: string
  readonly authScope: string
  readonly reconnectUrl?: string | undefined
  readonly reconnectCommand?: string | undefined
  readonly summary: string
  readonly nowMs: number
}): Promise<{
  readonly record: AuthRequiredStateRecord
  readonly shouldNotify: boolean
}> {
  const existingList = await loadAuthRequiredRecords(options.rootDir)
  const records: Record<string, AuthRequiredStateRecord> = Object.create(null)
  for (const r of existingList) {
    records[authRequiredKey(r.automationSlug, r.authScope)] = r
  }
  const key = authRequiredKey(options.automationSlug, options.authScope)
  const prev = Object.hasOwn(records, key) ? records[key] : undefined
  const nowIso = new Date(options.nowMs).toISOString()

  const failureCount = (prev?.failureCount ?? 0) + 1
  const prevNotifyMs = prev ? Date.parse(prev.nextNotifyAt) : 0
  const shouldNotify =
    !prev || !Number.isFinite(prevNotifyMs) || options.nowMs >= prevNotifyMs
  const backoffIdx = Math.min(
    Math.max(0, failureCount - 1),
    AUTH_BACKOFF_SCHEDULE_MS.length - 1,
  )
  const nextNotifyAt = shouldNotify
    ? new Date(
        options.nowMs + AUTH_BACKOFF_SCHEDULE_MS[backoffIdx]!,
      ).toISOString()
    : prev.nextNotifyAt

  const next: AuthRequiredStateRecord = {
    automationSlug: options.automationSlug,
    authScope: options.authScope,
    failureCount,
    firstSeenAt: prev?.firstSeenAt ?? nowIso,
    lastSeenAt: nowIso,
    nextNotifyAt,
    ...(options.reconnectUrl !== undefined
      ? { reconnectUrl: options.reconnectUrl }
      : prev?.reconnectUrl !== undefined
        ? { reconnectUrl: prev.reconnectUrl }
        : {}),
    ...(options.reconnectCommand !== undefined
      ? { reconnectCommand: options.reconnectCommand }
      : prev?.reconnectCommand !== undefined
        ? { reconnectCommand: prev.reconnectCommand }
        : {}),
    lastSummary: options.summary,
  }
  records[key] = next
  await writePrivateFileAtomic(
    planAuthRequiredPath(options.rootDir),
    `${JSON.stringify({ schema: 1, records }, null, 2)}\n`,
  )
  return { record: next, shouldNotify }
}

export async function clearAuthRequiredForSlug(
  rootDir: string,
  automationSlug: string,
  authScope?: string | undefined,
): Promise<boolean> {
  const existingList = await loadAuthRequiredRecords(rootDir)
  if (existingList.length === 0) return false
  const records: Record<string, AuthRequiredStateRecord> = Object.create(null)
  let removed = false
  for (const r of existingList) {
    if (
      r.automationSlug === automationSlug &&
      (authScope === undefined || r.authScope === authScope)
    ) {
      removed = true
      continue
    }
    records[authRequiredKey(r.automationSlug, r.authScope)] = r
  }
  if (!removed) return false
  await writePrivateFileAtomic(
    planAuthRequiredPath(rootDir),
    `${JSON.stringify({ schema: 1, records }, null, 2)}\n`,
  )
  return true
}

// ---------------------------------------------------------------------------
// Machine-local credential fulfillment (`[credentials.*]` -> `[grants.*]`),
// broker-owned `input-coverage.json`, and deterministic `pre_steps`/`post_steps`
// ---------------------------------------------------------------------------

export const DEFAULT_CREDENTIAL_PROBE_TIMEOUT_MS = 30_000

export interface ResolvedCredentialFulfillment {
  readonly handle: string
  readonly backingGrant: string
  readonly probe?: readonly string[] | undefined
  readonly reconnectUrl?: string | undefined
  readonly reconnectCommand?: string | undefined
  readonly preserveEnv: readonly string[]
}

/**
 * Resolve a declared capability handle (`[credentials.<capability>]`) against
 * machine-local `targets.toml`, inheriting `probe`, `reconnectUrl`,
 * `reconnectCommand`, and `preserveEnv` from any referenced `[grants.<grant>]`.
 */
export function resolveCredentialFulfillment(
  handle: string,
  targetsConfig?: TargetsConfig | undefined,
): ResolvedCredentialFulfillment {
  const cred = targetsConfig?.credentials?.[handle]
  const grantName = cred?.grant
  const grant = grantName ? targetsConfig?.grants?.[grantName] : undefined
  if (grantName) {
    const preserveEnv = [...new Set(grant?.preserveEnv ?? [])].sort()
    return {
      handle,
      backingGrant: grantName,
      probe: grant?.probe,
      reconnectUrl: grant?.reconnectUrl,
      reconnectCommand: grant?.reconnectCommand,
      preserveEnv,
    }
  }
  const preserveEnv = [...new Set(cred?.preserveEnv ?? [])].sort()
  return {
    handle,
    backingGrant: handle,
    probe: cred?.probe,
    reconnectUrl: cred?.reconnectUrl,
    reconnectCommand: cred?.reconnectCommand,
    preserveEnv,
  }
}

export function resolvePreserveEnvForCredentials(
  handles: readonly string[] | undefined,
  targetsConfig?: TargetsConfig | undefined,
  extraPreserve?: readonly string[] | undefined,
): readonly string[] {
  const keys = new Set<string>(extraPreserve ?? [])
  for (const handle of handles ?? []) {
    const resolved = resolveCredentialFulfillment(handle, targetsConfig)
    for (const k of resolved.preserveEnv) {
      keys.add(k)
    }
  }
  return [...keys]
}

export function expandStepArgv(
  command: readonly string[],
  runDir?: string | undefined,
): readonly string[] {
  if (!runDir) return command
  return command.map((arg) => {
    if (arg === '$GLADE_RUN_DIR' || arg === '${GLADE_RUN_DIR}') return runDir
    if (arg.startsWith('$GLADE_RUN_DIR/')) {
      return join(runDir, arg.slice('$GLADE_RUN_DIR/'.length))
    }
    if (arg.startsWith('${GLADE_RUN_DIR}/')) {
      return join(runDir, arg.slice('${GLADE_RUN_DIR}/'.length))
    }
    return arg
      .replaceAll('${GLADE_RUN_DIR}', runDir)
      .replaceAll('$GLADE_RUN_DIR', runDir)
  })
}

function hasAsciiControl(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

async function resolveContainedRealFile(
  rootDir: string,
  relPath: string,
): Promise<string | null> {
  if (
    !relPath ||
    isAbsolute(relPath) ||
    hasAsciiControl(relPath) ||
    relPath.includes('\\')
  ) {
    return null
  }
  const lexicalRoot = resolve(rootDir)
  const lexicalCandidate = resolve(lexicalRoot, relPath)
  const lexicalRel = relative(lexicalRoot, lexicalCandidate)
  if (!lexicalRel || lexicalRel.startsWith('..') || isAbsolute(lexicalRel)) {
    return null
  }
  try {
    const realRoot = await realpath(lexicalRoot)
    const realCandidate = await realpath(lexicalCandidate)
    const realRel = relative(realRoot, realCandidate)
    if (!realRel || realRel.startsWith('..') || isAbsolute(realRel)) {
      return null
    }
    return realCandidate
  } catch {
    return null
  }
}

function isSafeReconnectUrl(raw: string): boolean {
  if (!raw || raw.length > 2048 || hasAsciiControl(raw)) return false
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    return false
  }
  if (parsed.username || parsed.password) return false
  if (parsed.protocol === 'https:') return true
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
  }
  return false
}

interface ParsedCoverageObservation {
  readonly status: PlanInputStatus
  readonly detail?: string | undefined
  readonly reconnectUrl?: string | undefined
  readonly reconnectCommand?: string | undefined
}

function sanitizeSingleLineControlChars(
  raw: string,
  maxLen: number,
): string | undefined {
  let cleaned = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      cleaned += ' '
    } else if (code >= 0x20 && code !== 0x7f) {
      cleaned += raw[i]
    }
  }
  const trimmed = cleaned.replace(/\s+/g, ' ').trim()
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : undefined
}

function classifyCoverageStatus(raw: {
  readonly status?: unknown
  readonly ok?: unknown
  readonly authRequired?: unknown
  readonly error?: unknown
  readonly detail?: unknown
  readonly reconnectUrl?: unknown
  readonly reconnectCommand?: unknown
}): ParsedCoverageObservation {
  const detail =
    typeof raw.detail === 'string'
      ? sanitizeSingleLineControlChars(raw.detail, 1024)
      : typeof raw.error === 'string'
        ? sanitizeSingleLineControlChars(raw.error, 1024)
        : undefined
  const rawReconnectUrl =
    typeof raw.reconnectUrl === 'string' ? raw.reconnectUrl.trim() : ''
  const reconnectUrl = isSafeReconnectUrl(rawReconnectUrl)
    ? rawReconnectUrl
    : undefined
  const rawReconnectCommand =
    typeof raw.reconnectCommand === 'string' ? raw.reconnectCommand.trim() : ''
  const reconnectCommand =
    rawReconnectCommand.length > 0 &&
    rawReconnectCommand.length <= 512 &&
    !hasAsciiControl(rawReconnectCommand)
      ? rawReconnectCommand
      : undefined

  // Coverage files are untrusted with respect to waivers: `waived` may only be
  // synthesized by the broker from explicit manual `waivedInputs`.
  if (
    raw.status === 'fresh' ||
    raw.status === 'ok' ||
    raw.status === 'degraded' ||
    raw.status === 'missing' ||
    raw.status === 'auth_required'
  ) {
    return {
      status: raw.status,
      ...(detail ? { detail } : {}),
      ...(reconnectUrl ? { reconnectUrl } : {}),
      ...(reconnectCommand ? { reconnectCommand } : {}),
    }
  }
  if (raw.status === 'waived') {
    return {
      status: 'missing',
      detail:
        detail ??
        'Coverage file attempted to self-waive an input; only manual triggers may waive inputs.',
    }
  }
  if (raw.ok === true) {
    return {
      status: 'fresh',
      ...(detail ? { detail } : {}),
    }
  }
  if (raw.ok === false) {
    const looksAuth =
      raw.authRequired === true ||
      Boolean(reconnectUrl) ||
      Boolean(detail && AUTH_WALL_PATTERNS.some((re) => re.test(detail)))
    return {
      status: looksAuth ? 'auth_required' : 'missing',
      ...(detail ? { detail } : {}),
      ...(reconnectUrl ? { reconnectUrl } : {}),
      ...(reconnectCommand ? { reconnectCommand } : {}),
    }
  }
  return {
    status: 'missing',
    ...(detail ? { detail } : {}),
    ...(reconnectUrl ? { reconnectUrl } : {}),
    ...(reconnectCommand ? { reconnectCommand } : {}),
  }
}

async function readCoverageObservations(options: {
  readonly preSteps: readonly AutomationPreStepConfig[]
  readonly cwd?: string | undefined
  readonly runDir: string
}): Promise<Map<string, ParsedCoverageObservation>> {
  const out = new Map<string, ParsedCoverageObservation>()
  for (const step of options.preSteps) {
    if (!step.coverageFile) continue
    let resolvedPath: string | null = null
    if (step.coverageFile.startsWith('$GLADE_RUN_DIR/')) {
      resolvedPath = await resolveContainedRealFile(
        options.runDir,
        step.coverageFile.slice('$GLADE_RUN_DIR/'.length),
      )
    } else if (options.cwd) {
      resolvedPath = await resolveContainedRealFile(
        options.cwd,
        step.coverageFile,
      )
    }
    if (!resolvedPath) continue
    let rawText: string
    try {
      rawText = await readFile(resolvedPath, 'utf8')
    } catch {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      continue
    }
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      continue
    }
    const obj = parsed as Record<string, unknown>

    // Shape 1: `{ connectors: [{ name, ok, error?, reconnectUrl?, reconnectCommand? }] }`
    if (Array.isArray(obj.connectors)) {
      for (const item of obj.connectors) {
        if (typeof item !== 'object' || item === null || Array.isArray(item)) {
          continue
        }
        const rec = item as Record<string, unknown>
        const name = typeof rec.name === 'string' ? rec.name.trim() : ''
        if (!name) continue
        out.set(name, classifyCoverageStatus(rec))
      }
    }

    // Shape 2: `{ inputs: { [id]: { status?, ok?, detail?, error?, authRequired?, reconnectUrl?, reconnectCommand? } } }`
    if (
      typeof obj.inputs === 'object' &&
      obj.inputs !== null &&
      !Array.isArray(obj.inputs)
    ) {
      for (const [id, rawVal] of Object.entries(
        obj.inputs as Record<string, unknown>,
      )) {
        if (
          typeof rawVal !== 'object' ||
          rawVal === null ||
          Array.isArray(rawVal)
        ) {
          continue
        }
        out.set(id, classifyCoverageStatus(rawVal as Record<string, unknown>))
      }
    }
  }
  return out
}

export interface EvaluateAutomationInputsResult {
  readonly summary: PlanInputCoverageSummary
  readonly coveragePath: string
  readonly blockingInputs: readonly PlanInputCoverageEntry[]
  readonly authBlockingInput?: PlanInputCoverageEntry | undefined
  readonly degradedByInputs: boolean
}

/**
 * Evaluate declared `[[inputs]]` deterministically on the host broker before
 * invoking the LLM turn: probes each referenced backing grant at most once per
 * run, merges any `pre_steps` `coverage_file` observations, applies run-scoped
 * human waivers, and writes an immutable mode-`0600` `input-coverage.json`
 * manifest into `<runDir>/`.
 */
export async function evaluateAutomationInputs(options: {
  readonly inputs: readonly AutomationInputConfig[]
  readonly preSteps: readonly AutomationPreStepConfig[]
  readonly targetsConfig?: TargetsConfig | undefined
  readonly cwd?: string | undefined
  readonly runDir: string
  readonly waivedInputs?: readonly string[] | undefined
  readonly baseEnv?: NodeJS.ProcessEnv | undefined
  readonly probeTimeoutMs?: number | undefined
  readonly signal?: AbortSignal | undefined
  readonly nowMs: number
}): Promise<EvaluateAutomationInputsResult> {
  const waivedSet = new Set(options.waivedInputs ?? [])
  const probeTimeoutMs =
    options.probeTimeoutMs ?? DEFAULT_CREDENTIAL_PROBE_TIMEOUT_MS

  // Probe each unique backing grant at most once per run.
  const grantProbeResults = new Map<
    string,
    {
      readonly ok: boolean
      readonly detail?: string | undefined
    }
  >()

  for (const inp of options.inputs) {
    for (const need of inp.needs ?? []) {
      if (options.signal?.aborted) {
        const abortErr = new Error('Input credential probing aborted.')
        abortErr.name = 'AbortError'
        throw abortErr
      }
      const resolved = resolveCredentialFulfillment(need, options.targetsConfig)
      if (!resolved.probe || resolved.probe.length === 0) continue
      if (grantProbeResults.has(resolved.backingGrant)) continue

      const expanded = expandStepArgv(resolved.probe, options.runDir)
      const [cmd, ...args] = expanded
      if (!cmd) continue

      const env = sanitizedAutomationEnv({
        baseEnv: options.baseEnv,
        preserveKeys: resolved.preserveEnv,
        runDir: options.runDir,
      })
      const probeCtrl = new AbortController()
      const onParentAbort = () => probeCtrl.abort()
      options.signal?.addEventListener('abort', onParentAbort, { once: true })
      const timer = setTimeout(() => probeCtrl.abort(), probeTimeoutMs)
      try {
        const res = await runSubprocess(cmd, args, {
          cwd: options.cwd,
          env,
          signal: probeCtrl.signal,
        })
        if (options.signal?.aborted) {
          const abortErr = new Error('Input credential probing aborted.')
          abortErr.name = 'AbortError'
          throw abortErr
        }
        const ok = res.code === 0
        const rawOut = (res.stderr || res.stdout).trim()
        grantProbeResults.set(resolved.backingGrant, {
          ok,
          ...(rawOut ? { detail: rawOut.slice(0, 1024) } : {}),
        })
      } catch (err) {
        if (options.signal?.aborted) {
          throw err
        }
        grantProbeResults.set(resolved.backingGrant, {
          ok: false,
          detail: (err instanceof Error ? err.message : String(err)).slice(
            0,
            1024,
          ),
        })
      } finally {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onParentAbort)
      }
    }
  }

  const coverageObservations = await readCoverageObservations({
    preSteps: options.preSteps,
    cwd: options.cwd,
    runDir: options.runDir,
  })

  const entries: PlanInputCoverageEntry[] = []
  const blockingInputs: PlanInputCoverageEntry[] = []
  let degradedByInputs = false

  for (const inp of options.inputs) {
    const resolvedNeeds = (inp.needs ?? []).map((need) =>
      resolveCredentialFulfillment(need, options.targetsConfig),
    )
    const primaryGrant = resolvedNeeds[0]?.backingGrant
    const fallbackReconnectUrl = resolvedNeeds.find(
      (n) => n.reconnectUrl,
    )?.reconnectUrl
    const fallbackReconnectCommand = resolvedNeeds.find(
      (n) => n.reconnectCommand,
    )?.reconnectCommand

    // Start fail-closed: an input is missing until a probe or coverage observation
    // explicitly establishes availability.
    let status: PlanInputStatus = 'missing'
    let detail: string | undefined
    let backingGrant = primaryGrant
    let reconnectUrl = fallbackReconnectUrl
    let reconnectCommand = fallbackReconnectCommand

    // 1. Check credential probe failures first.
    const failedNeed = resolvedNeeds.find((n) => {
      const probeRes = grantProbeResults.get(n.backingGrant)
      return probeRes !== undefined && !probeRes.ok
    })
    if (failedNeed) {
      const probeRes = grantProbeResults.get(failedNeed.backingGrant)!
      status = 'auth_required'
      backingGrant = failedNeed.backingGrant
      detail =
        probeRes.detail ??
        `Credential probe for "${failedNeed.backingGrant}" failed.`
      reconnectUrl = failedNeed.reconnectUrl ?? reconnectUrl
      reconnectCommand = failedNeed.reconnectCommand ?? reconnectCommand
    } else {
      // 2. Merge pre_step coverage file observation if present.
      const obs = coverageObservations.get(inp.id)
      if (obs) {
        status = obs.status
        detail = obs.detail
        reconnectUrl = obs.reconnectUrl ?? reconnectUrl
        reconnectCommand = obs.reconnectCommand ?? reconnectCommand
      } else if (
        resolvedNeeds.length > 0 &&
        resolvedNeeds.every(
          (n) => grantProbeResults.get(n.backingGrant)?.ok === true,
        )
      ) {
        status = 'fresh'
      } else {
        const unprobed = resolvedNeeds.find(
          (n) => grantProbeResults.get(n.backingGrant) === undefined,
        )
        detail = unprobed
          ? `No credential probe or coverage observation established availability for "${unprobed.handle}".`
          : `No coverage observation found for input "${inp.id}".`
      }
    }

    const isUnhealthy =
      status === 'missing' ||
      status === 'auth_required' ||
      status === 'degraded'
    if (waivedSet.has(inp.id) && isUnhealthy) {
      status = 'waived'
      degradedByInputs = true
    } else if (isUnhealthy) {
      if (inp.onMissing === 'required') {
        // Required missing / auth_required / degraded blocks LLM execution fail-closed.
      } else {
        degradedByInputs = true
      }
    }

    const entry: PlanInputCoverageEntry = {
      id: inp.id,
      ...(inp.label ? { label: inp.label } : {}),
      onMissing: inp.onMissing,
      status,
      ...(inp.needs && inp.needs.length > 0 ? { needs: inp.needs } : {}),
      ...(backingGrant ? { backingGrant } : {}),
      ...(status === 'auth_required' && reconnectUrl ? { reconnectUrl } : {}),
      ...(status === 'auth_required' && reconnectCommand
        ? { reconnectCommand }
        : {}),
      ...(detail ? { detail } : {}),
    }
    entries.push(entry)
    if (
      entry.onMissing === 'required' &&
      (entry.status === 'missing' ||
        entry.status === 'auth_required' ||
        entry.status === 'degraded')
    ) {
      blockingInputs.push(entry)
    }
  }

  const evaluatedAt = new Date(options.nowMs).toISOString()
  const activeWaived = entries
    .filter((e) => e.status === 'waived')
    .map((e) => e.id)
  const summary: PlanInputCoverageSummary = {
    evaluatedAt,
    allRequiredSatisfied: blockingInputs.length === 0,
    ...(activeWaived.length > 0 ? { waivedInputs: activeWaived } : {}),
    entries,
  }
  const coveragePath = join(options.runDir, 'input-coverage.json')
  await writePrivateFileAtomic(
    coveragePath,
    `${JSON.stringify({ schema: 1, ...summary }, null, 2)}\n`,
  )

  const authBlockingInput = blockingInputs.find(
    (e) => e.status === 'auth_required',
  )

  return {
    summary,
    coveragePath,
    blockingInputs,
    ...(authBlockingInput ? { authBlockingInput } : {}),
    degradedByInputs,
  }
}

export interface PreStepsRunResult {
  readonly steps: readonly GladePlanStepV1[]
  readonly skipAgent: boolean
  readonly failed: boolean
  readonly failureReason?: string | undefined
}

export async function runAutomationPreSteps(options: {
  readonly runId: string
  readonly preSteps: readonly AutomationPreStepConfig[]
  readonly targetsConfig?: TargetsConfig | undefined
  readonly cwd?: string | undefined
  readonly runDir?: string | undefined
  readonly preserveEnvKeys?: readonly string[] | undefined
  readonly baseEnv?: NodeJS.ProcessEnv | undefined
  readonly stepTimeoutMs?: number | undefined
  readonly signal?: AbortSignal | undefined
  readonly now?: (() => number) | undefined
  readonly onStep?:
    | ((step: GladePlanStepV1) => Promise<void> | void)
    | undefined
}): Promise<PreStepsRunResult> {
  const now = options.now ?? (() => Date.now())
  const stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_PRE_STEP_TIMEOUT_MS
  const completedSteps: GladePlanStepV1[] = []

  for (const step of options.preSteps) {
    if (options.signal?.aborted) {
      return {
        steps: completedSteps,
        skipAgent: false,
        failed: true,
        failureReason: `Aborted before pre_step "${step.id}".`,
      }
    }
    const expandedCommand = expandStepArgv(step.command, options.runDir)
    const [cmd, ...args] = expandedCommand
    if (!cmd) {
      return {
        steps: completedSteps,
        skipAgent: false,
        failed: true,
        failureReason: `Empty command for pre_step "${step.id}".`,
      }
    }

    const env = sanitizedAutomationEnv({
      baseEnv: options.baseEnv,
      preserveKeys: resolvePreserveEnvForCredentials(
        step.credentials,
        options.targetsConfig,
        options.preserveEnvKeys,
      ),
      runDir: options.runDir,
    })

    const startedMs = now()
    const stepController = new AbortController()
    const onParentAbort = () => stepController.abort()
    options.signal?.addEventListener('abort', onParentAbort, { once: true })
    const effectiveTimeoutMs = step.timeoutMs ?? stepTimeoutMs
    const timer = setTimeout(() => stepController.abort(), effectiveTimeoutMs)

    let execResult
    try {
      execResult = await runSubprocess(cmd, args, {
        cwd: options.cwd,
        env,
        signal: stepController.signal,
      })
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onParentAbort)
    }

    const finishedMs = now()
    const exitCode = execResult.code ?? (execResult.signal ? 128 : 1)
    const skippedAgent = step.skipAgentIfExitZero && exitCode === 0
    const rawOut = (execResult.stderr || execResult.stdout).trim()
    const summary =
      rawOut.length > 0
        ? rawOut.slice(0, 1024)
        : `pre_step "${step.id}" exited with code ${exitCode}.`

    const stepFrame: GladePlanStepV1 = {
      runId: options.runId,
      stepId: step.id,
      kind: 'pre-step',
      exitCode,
      durationMs: Math.max(0, finishedMs - startedMs),
      ...(skippedAgent ? { skippedAgent: true } : {}),
      summary,
      completedAt: new Date(finishedMs).toISOString(),
    }
    completedSteps.push(stepFrame)
    if (options.onStep) {
      await options.onStep(stepFrame)
    }

    if (skippedAgent) {
      return {
        steps: completedSteps,
        skipAgent: true,
        failed: false,
      }
    }
    if (exitCode !== 0 && !step.continueOnNonzero) {
      return {
        steps: completedSteps,
        skipAgent: false,
        failed: true,
        failureReason: `pre_step "${step.id}" failed with exit code ${exitCode}.`,
      }
    }
  }

  return {
    steps: completedSteps,
    skipAgent: false,
    failed: false,
  }
}

export interface PostStepsRunResult {
  readonly steps: readonly GladePlanStepV1[]
  readonly failed: boolean
  readonly failureReason?: string | undefined
}

/**
 * Execute linear deterministic `[[post_steps]]` after the agent turn finishes,
 * enforcing per-step `credentials` isolation via `sanitizedAutomationEnv()`
 * and `run_if` gating (`agent_ok` vs `always`).
 */
export async function runAutomationPostSteps(options: {
  readonly runId: string
  readonly postSteps: readonly AutomationPostStepConfig[]
  readonly agentStatus: Exclude<PlanRunStatus, 'running' | 'skipped_overlap'>
  readonly targetsConfig?: TargetsConfig | undefined
  readonly cwd?: string | undefined
  readonly runDir?: string | undefined
  readonly preserveEnvKeys?: readonly string[] | undefined
  readonly baseEnv?: NodeJS.ProcessEnv | undefined
  readonly stepTimeoutMs?: number | undefined
  readonly signal?: AbortSignal | undefined
  readonly now?: (() => number) | undefined
  readonly onStep?:
    | ((step: GladePlanStepV1) => Promise<void> | void)
    | undefined
}): Promise<PostStepsRunResult> {
  const now = options.now ?? (() => Date.now())
  const stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_PRE_STEP_TIMEOUT_MS
  const completedSteps: GladePlanStepV1[] = []
  const agentSucceeded = options.agentStatus === 'ok'

  for (const step of options.postSteps) {
    if (step.runIf === 'agent_ok' && !agentSucceeded) {
      continue
    }
    if (options.signal?.aborted) {
      return {
        steps: completedSteps,
        failed: true,
        failureReason: `Aborted before post_step "${step.id}".`,
      }
    }
    const expandedCommand = expandStepArgv(step.command, options.runDir)
    const [cmd, ...args] = expandedCommand
    if (!cmd) {
      return {
        steps: completedSteps,
        failed: true,
        failureReason: `Empty command for post_step "${step.id}".`,
      }
    }

    const env = sanitizedAutomationEnv({
      baseEnv: options.baseEnv,
      preserveKeys: resolvePreserveEnvForCredentials(
        step.credentials,
        options.targetsConfig,
        options.preserveEnvKeys,
      ),
      runDir: options.runDir,
    })

    const startedMs = now()
    const stepController = new AbortController()
    const onParentAbort = () => stepController.abort()
    options.signal?.addEventListener('abort', onParentAbort, { once: true })
    const effectiveTimeoutMs = step.timeoutMs ?? stepTimeoutMs
    const timer = setTimeout(() => stepController.abort(), effectiveTimeoutMs)

    let execResult
    try {
      execResult = await runSubprocess(cmd, args, {
        cwd: options.cwd,
        env,
        signal: stepController.signal,
      })
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onParentAbort)
    }

    const finishedMs = now()
    const exitCode = execResult.code ?? (execResult.signal ? 128 : 1)
    const rawOut = (execResult.stderr || execResult.stdout).trim()
    const summary =
      rawOut.length > 0
        ? rawOut.slice(0, 1024)
        : `post_step "${step.id}" exited with code ${exitCode}.`

    const stepFrame: GladePlanStepV1 = {
      runId: options.runId,
      stepId: step.id,
      kind: 'post-step',
      exitCode,
      durationMs: Math.max(0, finishedMs - startedMs),
      summary,
      completedAt: new Date(finishedMs).toISOString(),
    }
    completedSteps.push(stepFrame)
    if (options.onStep) {
      await options.onStep(stepFrame)
    }

    if (exitCode !== 0 && !step.continueOnNonzero) {
      return {
        steps: completedSteps,
        failed: true,
        failureReason: `post_step "${step.id}" failed with exit code ${exitCode}.`,
      }
    }
  }

  return {
    steps: completedSteps,
    failed: false,
  }
}

// ---------------------------------------------------------------------------
// Overlap locking (`local` lockfile + `board` singleton lock task) & sweep
// ---------------------------------------------------------------------------

export interface LocalAutomationLock {
  readonly kind: 'local'
  readonly path: string
  readonly slug: string
  readonly runId: string
}

interface LocalLockPayload {
  readonly slug: string
  readonly runId: string
  readonly pid: number
  readonly startedAt: string
}

export async function acquireLocalAutomationLock(
  rootDir: string,
  slug: string,
  runId: string,
  nowIso: string,
): Promise<
  | { readonly acquired: true; readonly lock: LocalAutomationLock }
  | { readonly acquired: false; readonly holderRunId?: string | undefined }
> {
  const dir = planLocksDir(rootDir)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const lockPath = join(dir, `${slug}.lock`)
  const payload: LocalLockPayload = {
    slug,
    runId,
    pid: process.pid,
    startedAt: nowIso,
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fh = await open(lockPath, 'wx', 0o600)
      try {
        await fh.writeFile(`${JSON.stringify(payload)}\n`, 'utf8')
        await fh.sync()
      } finally {
        await fh.close()
      }
      return {
        acquired: true,
        lock: { kind: 'local', path: lockPath, slug, runId },
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw err
      }
      // Inspect existing lock for stale dead PID before failing overlap.
      try {
        const existingRaw = await readFile(lockPath, 'utf8')
        const existing = JSON.parse(existingRaw) as Partial<LocalLockPayload>
        if (
          typeof existing.pid === 'number' &&
          !isProcessAlive(existing.pid) &&
          attempt === 0
        ) {
          // Atomically claim the stale file via unique rename before unlinking,
          // so two concurrent reclaimers can never delete a freshly acquired live lock.
          const stalePath = `${lockPath}.stale.${process.pid}.${randomBytes(4).toString('hex')}`
          try {
            await rename(lockPath, stalePath)
            const movedRaw = await readFile(stalePath, 'utf8').catch(() => '')
            if (movedRaw === existingRaw) {
              await rm(stalePath, { force: true }).catch(() => undefined)
              continue
            }
            // Another process replaced the lock between readFile and rename; restore if possible.
            await rename(stalePath, lockPath).catch(() => undefined)
          } catch {
            // Another process already moved/replaced it; retry open once.
          }
          continue
        }
        return {
          acquired: false,
          holderRunId:
            typeof existing.runId === 'string' ? existing.runId : undefined,
        }
      } catch {
        return { acquired: false }
      }
    }
  }
  return { acquired: false }
}

export async function releaseLocalAutomationLock(
  lock: LocalAutomationLock,
): Promise<void> {
  try {
    const raw = await readFile(lock.path, 'utf8')
    const parsed = JSON.parse(raw) as Partial<LocalLockPayload>
    if (parsed.runId !== lock.runId) return
  } catch {
    return
  }
  await rm(lock.path, { force: true }).catch(() => undefined)
}

export interface PersistedAutomationClaim {
  readonly version: 1
  readonly slug: string
  readonly runId: string
  readonly templateId: string
  readonly definitionDigest: string
  readonly machineId: string
  readonly channel: string
  readonly taskId: string
  readonly epoch: number
  readonly token: string
  readonly claimedAt: string
}

export interface BoardAutomationLock {
  readonly kind: 'board'
  readonly claimPath: string
  readonly claim: PersistedAutomationClaim
}

export type AcquireBoardLockResult =
  | { readonly status: 'acquired'; readonly lock: BoardAutomationLock }
  | { readonly status: 'overlap' }
  | { readonly status: 'board_unreachable'; readonly error: string }

function claimFilePath(rootDir: string, slug: string): string {
  return join(planClaimsDir(rootDir), `${slug}.json`)
}

/**
 * Acquire the singleton overlap lock task on `automations/<slug>` for
 * `coordination: 'board'` automations.
 *
 * Uses a single stable idempotency key (`plan-lock:<slug>:v1`) per slug so
 * concurrent peers can never create duplicate ready tasks, claims that exact
 * singleton task ID, and releases it back to `ready` via `.release()` on exit.
 * Fails closed when Board is unreachable.
 */
export async function acquireBoardAutomationLock(options: {
  readonly board: Board | null | undefined
  readonly rootDir: string
  readonly slug: string
  readonly runId: string
  readonly templateId: string
  readonly definitionDigest: string
  readonly machineId: string
  readonly leaseTtlSeconds?: number | undefined
  readonly nowIso: string
}): Promise<AcquireBoardLockResult> {
  if (!options.board) {
    return {
      status: 'board_unreachable',
      error:
        'Board client is unavailable; coordination="board" automations fail closed offline.',
    }
  }
  const channel = automationChannel(options.slug)
  const singletonKey = `plan-lock:${options.slug}:v1`
  const leaseSeconds = options.leaseTtlSeconds ?? 600

  let claimedTask: {
    readonly id: string
    readonly epoch: number
    readonly token: string
  } | null = null

  try {
    // Idempotently obtain the single stable lock task ID for this slug.
    const created = await options.board.tasks.create(channel, {
      text: `Automation overlap lock for ${options.slug}`,
      id: singletonKey,
      noSync: true,
    })
    const lockTaskId = created.task.id

    // Attempt to claim THAT exact singleton task. Any conflict / already-claimed
    // / non-ready state maps cleanly to `{ status: 'overlap' }`.
    let claimed
    try {
      claimed = await options.board.tasks.claim(lockTaskId, {
        lease: leaseSeconds,
      })
    } catch (claimErr) {
      const errObj = claimErr as {
        readonly code?: unknown
        readonly status?: unknown
      }
      const code = typeof errObj?.code === 'string' ? errObj.code : ''
      const status = typeof errObj?.status === 'number' ? errObj.status : 0
      const msg =
        claimErr instanceof Error ? claimErr.message : String(claimErr)
      if (
        status === 409 ||
        code === 'task_claimed' ||
        code === 'conflict' ||
        code === 'not_ready' ||
        code === 'already_claimed' ||
        /\bis\s+claimed\b|already\s+claimed|not\s+ready|conflict|409/i.test(msg)
      ) {
        return { status: 'overlap' }
      }
      throw claimErr
    }
    if (!claimed) {
      return { status: 'overlap' }
    }

    claimedTask = {
      id: claimed.task.id,
      epoch: claimed.epoch,
      token: claimed.token,
    }

    const persisted: PersistedAutomationClaim = {
      version: 1,
      slug: options.slug,
      runId: options.runId,
      templateId: options.templateId,
      definitionDigest: options.definitionDigest,
      machineId: options.machineId,
      channel,
      taskId: claimed.task.id,
      epoch: claimed.epoch,
      token: claimed.token,
      claimedAt: options.nowIso,
    }
    const cPath = claimFilePath(options.rootDir, options.slug)
    await writePrivateFileAtomic(
      cPath,
      `${JSON.stringify(persisted, null, 2)}\n`,
    )
    return {
      status: 'acquired',
      lock: { kind: 'board', claimPath: cPath, claim: persisted },
    }
  } catch (err) {
    // If local persistence threw AFTER claiming the singleton task on Board,
    // immediately release the lease so the singleton lock isn't stranded.
    if (claimedTask && options.board) {
      await options.board.tasks
        .held(claimedTask.id, {
          epoch: claimedTask.epoch,
          token: claimedTask.token,
        })
        .release()
        .catch(() => undefined)
    }
    return {
      status: 'board_unreachable',
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function releaseBoardAutomationLock(
  board: Board,
  lock: BoardAutomationLock,
): Promise<void> {
  try {
    await board.tasks
      .held(lock.claim.taskId, {
        epoch: lock.claim.epoch,
        token: lock.claim.token,
      })
      .release()
  } catch {
    // Best-effort release; startup sweepAutomationClaims() reconciles orphans.
  } finally {
    await rm(lock.claimPath, { force: true }).catch(() => undefined)
  }
}

export interface SweepAutomationClaimsResult {
  readonly swept: number
  readonly recordedFailed: number
  readonly alreadyCompleted: number
  readonly errors: readonly string[]
}

/**
 * Dedicated RFC 0011 startup claim sweep over `glade-plan.*@1` frames
 * (separate from `worker.ts`'s `glade@1` `sweepPersistedClaims()`).
 * Reconciles orphaned automation lock claims with `replay: 'never'`.
 */
export function toProtocolBoardMessage(m: MessageView): BoardMessage {
  const rawBlocks = (m as { readonly blocks?: readonly BoardBlock[] }).blocks
  return {
    id: m.id,
    channel: m.channel,
    re: m.re,
    text: m.text,
    noSync: Boolean(m.noSync),
    labels: { ...m.labels },
    blocks: Array.isArray(rawBlocks)
      ? rawBlocks.map((b) => ({
          schema: b.schema,
          version: b.version,
          data: b.data,
        }))
      : [],
    createdAt: m.createdAt,
    by: {
      actor: m.by.actor,
      principal: m.by.principal,
      ...(m.by.profile !== null && m.by.profile !== undefined
        ? { profile: m.by.profile }
        : {}),
    },
  }
}

export async function sweepAutomationClaims(options: {
  readonly board: Board
  readonly rootDir: string
  readonly nowIso?: string | undefined
}): Promise<SweepAutomationClaimsResult> {
  const dir = planClaimsDir(options.rootDir)
  let entries: string[]
  try {
    entries = (await readdir(dir)).filter((f) => f.endsWith('.json'))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { swept: 0, recordedFailed: 0, alreadyCompleted: 0, errors: [] }
    }
    throw err
  }

  const nowIso = options.nowIso ?? new Date().toISOString()
  let swept = 0
  let recordedFailed = 0
  let alreadyCompleted = 0
  const errors: string[] = []

  for (const name of entries) {
    const filePath = join(dir, name)
    let claim: PersistedAutomationClaim
    try {
      claim = JSON.parse(
        await readFile(filePath, 'utf8'),
      ) as PersistedAutomationClaim
    } catch (err) {
      errors.push(
        `Invalid automation claim file ${name}: ${err instanceof Error ? err.message : String(err)}`,
      )
      await rm(filePath, { force: true }).catch(() => undefined)
      continue
    }

    try {
      // Paginate channel messages forward via `after` so busy channels (>200
      // messages) still detect an already-recorded terminal `glade-plan.run@1`.
      const allProtoMessages: BoardMessage[] = []
      let afterCursor: string | undefined
      for (let pageIdx = 0; pageIdx < 10; pageIdx++) {
        const page = await options.board
          .channel(claim.channel)
          .messages(
            afterCursor ? { limit: 200, after: afterCursor } : { limit: 200 },
          )
        const batch = page.messages.map(toProtocolBoardMessage)
        if (batch.length === 0) break
        allProtoMessages.push(...batch)
        // Quick exit once we've seen the completed frame for this runId.
        const sawTerminal = batch.some((msg) =>
          msg.blocks.some(
            (b) =>
              b.schema === 'glade-plan.run' &&
              typeof b.data === 'object' &&
              b.data !== null &&
              (b.data as { readonly runId?: unknown }).runId === claim.runId &&
              (b.data as { readonly phase?: unknown }).phase === 'completed',
          ),
        )
        if (sawTerminal || batch.length < 200) break
        afterCursor = batch[batch.length - 1]?.id
        if (!afterCursor) break
      }
      const reduced = reduceProtocolThread(gladePlanProtocol, {
        root: allProtoMessages[0] ?? {
          id: claim.taskId,
          channel: claim.channel,
          re: null,
          text: '',
          noSync: false,
          labels: {},
          blocks: [],
          by: { actor: 'unknown', principal: 'unknown' },
          createdAt: claim.claimedAt,
        },
        replies: allProtoMessages.slice(1),
      })
      const runRecord = reduced.state.latestRunById[claim.runId]
      const isTerminal = runRecord?.data.phase === 'completed'

      if (isTerminal) {
        alreadyCompleted += 1
      } else {
        const failedFrame: GladePlanRunV1 = {
          runId: claim.runId,
          templateId: claim.templateId,
          definitionDigest: claim.definitionDigest,
          slug: claim.slug,
          machineId: claim.machineId,
          phase: 'completed',
          status: 'failed',
          recordedAt: nowIso,
        }
        await options.board.post(claim.channel, {
          text: formatPlanRunBlock(failedFrame),
          id: planRunIdempotencyKey({ runId: claim.runId, phase: 'completed' }),
          noSync: true,
        })
        recordedFailed += 1
      }

      try {
        await options.board.tasks
          .held(claim.taskId, {
            epoch: claim.epoch,
            token: claim.token,
          })
          .release()
      } catch {
        // Lease may already have expired on Board; remove local orphan file anyway.
      }
      await rm(filePath, { force: true })
      swept += 1
    } catch (err) {
      errors.push(
        `Failed to sweep automation claim "${claim.slug}" (${claim.runId}): ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  return { swept, recordedFailed, alreadyCompleted, errors }
}

// ---------------------------------------------------------------------------
// Broker-verified `proposal-candidate.json` ingestion, hydration & preflight
// ---------------------------------------------------------------------------

export interface ProposalCandidateFile {
  readonly intent: {
    readonly title: string
    readonly summary: string
  }
  readonly access: PlanAccessSpec
  readonly execution: {
    readonly kind: 'delegation'
    readonly colleague?: string | undefined
    readonly workspaceMode?: 'worktree' | 'required' | 'none' | undefined
    readonly prompt: string
  }
}

export interface StoredLocalProposal {
  readonly version: 1
  readonly proposal: GladePlanProposalV1
  readonly proposalDigest: string
  readonly warmResourceId?: string | undefined
  readonly warmExpiresAt?: string | undefined
  readonly repoDir?: string | undefined
  readonly branch?: string | undefined
  readonly storedAt: string
}

export interface ProposalHydrationHint {
  readonly mode: 'warm-worktree' | 'cold-checkpoint' | 'fresh'
  readonly warmResourceId?: string | undefined
  readonly warmExpiresAt?: string | undefined
}

/**
 * In-memory brokerNonce registry for locally verified `Proposed Plans`.
 * Nonces are NEVER read from raw `@vercel/board` messages.
 */
export class LocalProposalNonceStore {
  readonly #byProposalId = new Map<string, string>()

  mint(proposalId: string): string {
    const existing = this.#byProposalId.get(proposalId)
    if (existing) return existing
    const nonce = randomBytes(16).toString('hex')
    this.#byProposalId.set(proposalId, nonce)
    return nonce
  }

  verify(proposalId: string, candidateNonce: string): boolean {
    const expected = this.#byProposalId.get(proposalId)
    if (!expected || expected.length !== candidateNonce.length) return false
    return verifyPlanDigest(
      createHash('sha256').update(expected).digest('hex'),
      createHash('sha256').update(candidateNonce).digest('hex'),
    )
  }

  get(proposalId: string): string | undefined {
    return this.#byProposalId.get(proposalId)
  }

  delete(proposalId: string): void {
    this.#byProposalId.delete(proposalId)
  }
}

export type GitCommandRunner = (
  args: readonly string[],
  cwd: string,
) => Promise<{
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}>

export const DEFAULT_BROKER_GIT_TIMEOUT_MS = 15_000

/**
 * Trusted broker-side git runner for `work` inspection and remote `ls-remote`
 * preflight. Preserves SSH/askpass auth needed for private repos while forcing
 * non-interactive execution (`GIT_TERMINAL_PROMPT=0`) and a bounded timeout.
 */
export const defaultGitRunner: GitCommandRunner = async (args, cwd) => {
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(),
    DEFAULT_BROKER_GIT_TIMEOUT_MS,
  )
  try {
    const res = await runSubprocess('git', args, {
      cwd,
      env: {
        ...sanitizedAutomationEnv({
          preserveKeys: [
            'SSH_AUTH_SOCK',
            'GIT_ASKPASS',
            'GH_TOKEN',
            'GITHUB_TOKEN',
          ],
        }),
        GIT_TERMINAL_PROMPT: '0',
      },
      signal: controller.signal,
    })
    return {
      code: res.code ?? 1,
      stdout: res.stdout,
      stderr: res.stderr,
    }
  } finally {
    clearTimeout(timer)
  }
}

async function inspectGitWorkFacts(options: {
  readonly worktreeDir?: string | undefined
  readonly repoDir?: string | undefined
  readonly branch?: string | undefined
  readonly baseOid?: string | undefined
  readonly gitRunner: GitCommandRunner
}): Promise<{
  readonly diffstat?: string | undefined
  readonly files?: readonly string[] | undefined
  readonly expectedHeadOid?: string | undefined
}> {
  const inspectDir = options.worktreeDir ?? options.repoDir
  if (!inspectDir) return {}

  let diffstat: string | undefined
  const fileSet = new Set<string>()
  if (options.worktreeDir) {
    const statArgs = options.baseOid
      ? ['diff', '--stat', options.baseOid]
      : ['diff', '--stat']
    const statRes = await options.gitRunner(statArgs, options.worktreeDir)
    if (statRes.code === 0 && statRes.stdout.trim().length > 0) {
      diffstat = statRes.stdout.trim().slice(0, 8192)
    }
    const nameArgs = options.baseOid
      ? ['diff', '--name-only', options.baseOid]
      : ['diff', '--name-only']
    const nameRes = await options.gitRunner(nameArgs, options.worktreeDir)
    if (nameRes.code === 0 && nameRes.stdout.trim().length > 0) {
      for (const line of nameRes.stdout.trim().split('\n')) {
        const trimmed = line.trim()
        if (trimmed.length > 0) fileSet.add(trimmed)
      }
    }
    // Also surface untracked files so newly created files cannot hide from broker-verified `work.files`.
    const statusRes = await options.gitRunner(
      ['status', '--porcelain', '--untracked-files=all'],
      options.worktreeDir,
    )
    if (statusRes.code === 0 && statusRes.stdout.length > 0) {
      for (const line of statusRes.stdout.split('\n')) {
        if (line.startsWith('?? ')) {
          const rel = line.slice(3).trim()
          if (rel.length > 0) fileSet.add(rel)
        }
      }
    }
  }

  const files = fileSet.size > 0 ? [...fileSet].sort().slice(0, 500) : undefined

  let expectedHeadOid = options.baseOid
  if (!expectedHeadOid && options.repoDir) {
    const headRes = await options.gitRunner(
      ['rev-parse', 'HEAD'],
      options.repoDir,
    )
    if (headRes.code === 0 && /^[0-9a-f]{40,64}$/.test(headRes.stdout.trim())) {
      expectedHeadOid = headRes.stdout.trim()
    }
  }

  return {
    ...(diffstat !== undefined ? { diffstat } : {}),
    ...(files !== undefined && files.length > 0 ? { files } : {}),
    ...(expectedHeadOid !== undefined ? { expectedHeadOid } : {}),
  }
}

export interface IngestProposalResult {
  readonly stored: StoredLocalProposal
  readonly brokerNonce: string
}

const CANDIDATE_TOP_KEYS = new Set(['intent', 'access', 'execution'])
const CANDIDATE_DELEGATION_EXEC_KEYS = new Set([
  'kind',
  'colleague',
  'workspaceMode',
  'prompt',
])

function checkProjectPolicyCeilings(options: {
  readonly project: string
  readonly enforcement: PlanEnforcementSpec
  readonly execution: ProposedPlanExecution
  readonly targetsConfig?: TargetsConfig | undefined
}): string | null {
  if (!options.targetsConfig) return null
  const cfg = options.targetsConfig
  const colleagueName =
    options.execution.kind === 'delegation' && options.execution.colleague
      ? options.execution.colleague
      : options.enforcement.tier === 'host-narrowed'
        ? options.enforcement.colleague
        : undefined
  if (colleagueName) {
    const target = cfg.targets.find((t) => t.name === colleagueName)
    if (!target) {
      return `Target colleague "${colleagueName}" is not configured in targets.toml.`
    }
    const projectPolicy = cfg.projects.find(
      (p) => p.pattern === options.project || p.repo === options.project,
    )
    if (projectPolicy) {
      if (
        projectPolicy.allowedColleagues &&
        projectPolicy.allowedColleagues.length > 0 &&
        !projectPolicy.allowedColleagues.includes(colleagueName)
      ) {
        return `Target colleague "${colleagueName}" is not allowed for project "${options.project}".`
      }
      if (
        target.domain &&
        projectPolicy.allowedDomains.length > 0 &&
        !projectPolicy.allowedDomains.includes(target.domain)
      ) {
        return `Target colleague "${colleagueName}" (domain="${target.domain}") violates allowedDomains for project "${options.project}".`
      }
    }
  }
  return null
}

/**
 * Parse and broker-verify `<runDir>/proposal-candidate.json` at turn exit
 * (RFC 0011 §2). Strictly whitelists untrusted candidate fields, independently
 * computes `work`, `preflight`, `effectsDigest`, and `proposalDigest`, stores
 * in local mode-`0600` state, transitions warm worktree to `transfer_pending`
 * (`pendingProposalId`), and mirrors to Board.
 */
export async function ingestProposalCandidate(options: {
  readonly runDir: string
  readonly rootDir: string
  readonly definition: NormalizedAutomationDefinition
  readonly targetsConfig?: TargetsConfig | undefined
  readonly runId: string
  readonly machineId: string
  readonly worktreeDir?: string | undefined
  readonly repoDir?: string | undefined
  readonly branch?: string | undefined
  readonly baseOid?: string | undefined
  readonly checkpoint?: GladePlanProposalV1['work']['checkpoint'] | undefined
  readonly warmResource?:
    | {
        readonly resourceId: string
        readonly generation: number
      }
    | undefined
  readonly board?: Board | null | undefined
  readonly nonceStore: LocalProposalNonceStore
  readonly gitRunner?: GitCommandRunner | undefined
  readonly proposalTtlMs?: number | undefined
  readonly nowMs?: number | undefined
}): Promise<IngestProposalResult | null> {
  const candidatePath = join(options.runDir, 'proposal-candidate.json')
  let raw: string
  try {
    raw = await readFile(candidatePath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null
    }
    throw err
  }

  if (!options.definition.agent?.canProposePlans) {
    throw new Error(
      `Automation "${options.definition.slug}" emitted proposal-candidate.json but agent.can_propose_plans is false; rejecting fail-closed.`,
    )
  }

  let parsed: Record<string, unknown>
  try {
    const json = JSON.parse(raw) as unknown
    if (typeof json !== 'object' || json === null || Array.isArray(json)) {
      throw new Error('proposal-candidate.json must be a JSON object.')
    }
    parsed = json as Record<string, unknown>
  } catch (err) {
    throw new Error(
      `Invalid proposal-candidate.json: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  // Strictly whitelist top-level candidate keys so untrusted runs cannot forge
  // broker-owned fields (`effectsDigest`, `work`, `workSummary`, `preflight`, `enforcement`, etc.).
  for (const key of Object.keys(parsed)) {
    if (!CANDIDATE_TOP_KEYS.has(key)) {
      throw new Error(
        `proposal-candidate.json must not supply broker-owned or unknown field "${key}".`,
      )
    }
  }

  const rawExec = parsed.execution
  if (
    typeof rawExec !== 'object' ||
    rawExec === null ||
    Array.isArray(rawExec)
  ) {
    throw new Error('proposal-candidate.json execution must be an object.')
  }
  const execObj = rawExec as Record<string, unknown>
  if (execObj.kind !== 'delegation') {
    throw new Error(
      `proposal-candidate.json execution.kind "${String(execObj.kind)}" is not permitted in Slice 1 (expected "delegation").`,
    )
  }
  for (const key of Object.keys(execObj)) {
    if (!CANDIDATE_DELEGATION_EXEC_KEYS.has(key)) {
      throw new Error(
        `proposal-candidate.json execution must not supply broker-owned or unknown field "${key}".`,
      )
    }
  }

  const candidate = parsed as unknown as ProposalCandidateFile
  const nowMs = options.nowMs ?? Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const ttlMs = options.proposalTtlMs ?? DEFAULT_PROPOSAL_TTL_MS
  const expiresAt = new Date(nowMs + ttlMs).toISOString()
  const proposalId = `prop_${randomUUID().replace(/-/g, '').slice(0, 16)}`

  const gitRunner = options.gitRunner ?? defaultGitRunner
  const gitFacts = await inspectGitWorkFacts({
    worktreeDir: options.worktreeDir,
    repoDir: options.repoDir,
    branch: options.branch,
    baseOid: options.baseOid,
    gitRunner,
  })

  // Always inherit broker-verified enforcement from the approved automation definition.
  const enforcement: PlanEnforcementSpec = options.definition.enforcement
  if (enforcement.tier === 'scb-sandbox') {
    throw new Error('Enforcement tier "scb-sandbox" is scheduled for Slice 2.')
  }

  const preliminaryExecution: ProposedPlanExecution = {
    kind: 'delegation',
    ...(candidate.execution.colleague !== undefined
      ? { colleague: candidate.execution.colleague }
      : {}),
    ...(candidate.execution.workspaceMode !== undefined
      ? { workspaceMode: candidate.execution.workspaceMode }
      : {}),
    ...(options.checkpoint !== undefined
      ? { inputCheckpoint: options.checkpoint }
      : {}),
    prompt: candidate.execution.prompt,
  }

  const policyViolation = checkProjectPolicyCeilings({
    project: options.definition.project,
    enforcement,
    execution: preliminaryExecution,
    targetsConfig: options.targetsConfig,
  })
  if (policyViolation) {
    throw new Error(
      `proposal-candidate.json rejected by local policy ceiling: ${policyViolation}`,
    )
  }

  // Transition warm worktree first and verify generation check succeeded before
  // embedding `warmResourceId` into the signed proposal.
  let confirmedWarmResourceId: string | undefined
  let warmExpiresAt: string | undefined
  if (options.warmResource) {
    const transitioned = await markResourceTransferPending(
      options.rootDir,
      options.warmResource.resourceId,
      options.warmResource.generation,
      { pendingProposalId: proposalId },
      nowIso,
    )
    if (transitioned) {
      confirmedWarmResourceId = options.warmResource.resourceId
      warmExpiresAt = new Date(
        nowMs + DEFAULT_WARM_WORKTREE_TTL_MS,
      ).toISOString()
    }
  }

  const execution: ProposedPlanExecution = {
    ...preliminaryExecution,
    ...(confirmedWarmResourceId !== undefined
      ? { warmResourceId: confirmedWarmResourceId }
      : {}),
  }

  // Derive broker-verified `work.summary` exclusively from broker-computed facts.
  const work: GladePlanProposalV1['work'] = {
    summary:
      gitFacts.files && gitFacts.files.length > 0
        ? `${gitFacts.files.length} modified or created file(s) verified in isolated worktree.`
        : 'No worktree file changes detected; proposed action verified by local supervisor.',
    ...(gitFacts.diffstat !== undefined ? { diffstat: gitFacts.diffstat } : {}),
    ...(gitFacts.files !== undefined ? { files: gitFacts.files } : {}),
    ...(options.checkpoint !== undefined
      ? { checkpoint: options.checkpoint }
      : {}),
  }

  const preflight: PlanPreflightExpectation = {
    repo: options.definition.project,
    ...(options.branch !== undefined ? { branch: options.branch } : {}),
    ...(gitFacts.expectedHeadOid !== undefined
      ? { expectedHeadOid: gitFacts.expectedHeadOid }
      : {}),
    ...(options.checkpoint !== undefined
      ? { inputCheckpointSha256: options.checkpoint.sha256 }
      : {}),
    requiredTemplateDigest: options.definition.definitionDigest,
  }

  const effectsDigest = await computePlanEffectsDigest({
    work,
    access: candidate.access,
    enforcement,
    preflight,
    execution,
  })

  const draftProposal: GladePlanProposalV1 = {
    proposalId,
    machineId: options.machineId,
    project: options.definition.project,
    origin: {
      kind: 'automation',
      automationSlug: options.definition.slug,
      templateId: options.definition.templateId,
      runId: options.runId,
    },
    intent: candidate.intent,
    work,
    access: candidate.access,
    enforcement,
    preflight,
    effectsDigest,
    execution,
    createdAt: nowIso,
    expiresAt,
  }

  // Validate against strict `glade-plan.proposal@1` Standard Schema before storing.
  const validated = gladePlanProposalSchema['~standard'].validate(draftProposal)
  if (
    'issues' in validated &&
    validated.issues &&
    validated.issues.length > 0
  ) {
    throw new Error(
      `proposal-candidate.json failed glade-plan.proposal@1 validation: ${validated.issues.map((i) => i.message).join('; ')}`,
    )
  }
  const proposal = (validated as { readonly value: GladePlanProposalV1 }).value
  const proposalDigest = await computePlanProposalDigest(proposal)

  const stored: StoredLocalProposal = {
    version: 1,
    proposal,
    proposalDigest,
    ...(confirmedWarmResourceId !== undefined
      ? { warmResourceId: confirmedWarmResourceId }
      : {}),
    ...(warmExpiresAt !== undefined ? { warmExpiresAt } : {}),
    ...(options.repoDir !== undefined ? { repoDir: options.repoDir } : {}),
    ...(options.branch !== undefined ? { branch: options.branch } : {}),
    storedAt: nowIso,
  }

  const dir = planProposalsDir(options.rootDir)
  await writePrivateFileAtomic(
    join(dir, `${proposalId}.json`),
    `${JSON.stringify(stored, null, 2)}\n`,
  )
  const brokerNonce = options.nonceStore.mint(proposalId)

  // Mirror to Board best-effort after durable local commit so a transient Board
  // error never triggers warm worktree deletion in the caller's `finally` block.
  if (options.board) {
    await options.board
      .post(automationChannel(options.definition.slug), {
        text: formatPlanProposalBlock(proposal),
        id: planProposalIdempotencyKey({ runId: options.runId, proposalId }),
        noSync: true,
      })
      .catch(() => undefined)
  }

  return { stored, brokerNonce }
}

export async function loadStoredLocalProposal(
  rootDir: string,
  proposalId: string,
): Promise<StoredLocalProposal | null> {
  if (!/^[a-zA-Z0-9_-]+$/.test(proposalId)) return null
  try {
    const raw = await readFile(
      join(planProposalsDir(rootDir), `${proposalId}.json`),
      'utf8',
    )
    return JSON.parse(raw) as StoredLocalProposal
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

export async function listStoredLocalProposals(
  rootDir: string,
): Promise<readonly StoredLocalProposal[]> {
  let entries: string[]
  try {
    entries = await readdir(planProposalsDir(rootDir))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const out: StoredLocalProposal[] = []
  for (const name of entries.sort()) {
    if (!name.endsWith('.json')) continue
    const proposalId = name.slice(0, -'.json'.length)
    if (!/^[a-zA-Z0-9_-]+$/.test(proposalId)) continue
    try {
      const stored = await loadStoredLocalProposal(rootDir, proposalId)
      if (
        stored &&
        stored.proposal &&
        typeof stored.proposal.proposalId === 'string' &&
        stored.proposal.proposalId === proposalId &&
        typeof stored.proposalDigest === 'string'
      ) {
        out.push(stored)
      }
    } catch {
      // Skip malformed local proposal file rather than breaking inbox projection.
    }
  }
  return out
}

/**
 * Compute live warm-worktree vs. cold-checkpoint hydration state for a stored
 * `Proposed Plan` (excluded from `proposalDigest` per RFC 0011 §6).
 */
export async function computeProposalHydrationHint(options: {
  readonly rootDir: string
  readonly stored: StoredLocalProposal
  readonly nowMs?: number | undefined
}): Promise<ProposalHydrationHint> {
  const nowMs = options.nowMs ?? Date.now()
  const warmId = options.stored.warmResourceId
  if (warmId) {
    const manifest = await loadResourceManifest(options.rootDir, warmId)
    const warmExpiresMs = options.stored.warmExpiresAt
      ? Date.parse(options.stored.warmExpiresAt)
      : NaN
    const stillWarm =
      manifest !== null &&
      manifest.owner.leaseState === 'transfer_pending' &&
      manifest.owner.pendingProposalId === options.stored.proposal.proposalId &&
      (!Number.isFinite(warmExpiresMs) || nowMs < warmExpiresMs)
    if (stillWarm && manifest.ownedPath) {
      try {
        const st = await stat(manifest.ownedPath)
        if (st.isDirectory()) {
          return {
            mode: 'warm-worktree',
            warmResourceId: warmId,
            ...(options.stored.warmExpiresAt !== undefined
              ? { warmExpiresAt: options.stored.warmExpiresAt }
              : {}),
          }
        }
      } catch {
        // Warm worktree was reaped; fall through to cold checkpoint check.
      }
    }
  }

  if (options.stored.proposal.work.checkpoint) {
    return { mode: 'cold-checkpoint' }
  }
  return { mode: 'fresh' }
}

// ---------------------------------------------------------------------------
// Fresh preflight (`effects_changed` / `policy_denied`) & atomic execution claims
// ---------------------------------------------------------------------------

export type ProposalPreflightResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly errorCode: PlanExecutionRefusalCode
      readonly reason: string
    }

/**
 * Re-verify a `Proposed Plan` immediately before executing an approved decision:
 * checks constant-time `proposalDigest`, expiry (`proposal_expired`), local
 * policy ceilings (`policy_denied`), canonical `effectsDigest`, template digest,
 * checkpoint SHA-256, local `HEAD` OID, and remote `git ls-remote` ref
 * (`effects_changed` fail-closed on any drift or missing verification input).
 */
export async function verifyProposalPreflight(options: {
  readonly proposal: GladePlanProposalV1
  readonly expectedProposalDigest: string
  readonly targetsConfig?: TargetsConfig | undefined
  readonly currentTemplateDigest?: string | undefined
  readonly currentCheckpointSha256?: string | undefined
  readonly repoDir?: string | undefined
  /**
   * Verify remote `origin/<branch>` via `git ls-remote` when `preflight.branch`
   * is declared. Defaults to `true` (fail-closed); pass `false` explicitly for
   * strictly local-only repositories with no `origin` remote.
   */
  readonly checkRemote?: boolean | undefined
  readonly gitRunner?: GitCommandRunner | undefined
  readonly nowMs?: number | undefined
}): Promise<ProposalPreflightResult> {
  const nowMs = options.nowMs ?? Date.now()
  const actualProposalDigest = await computePlanProposalDigest(options.proposal)
  if (!verifyPlanDigest(actualProposalDigest, options.expectedProposalDigest)) {
    return {
      ok: false,
      errorCode: 'effects_changed',
      reason: 'Proposal digest does not match the approved targetDigest.',
    }
  }

  const expiresMs = Date.parse(options.proposal.expiresAt)
  if (!Number.isFinite(expiresMs) || nowMs > expiresMs) {
    return {
      ok: false,
      errorCode: 'proposal_expired',
      reason: `Proposal "${options.proposal.proposalId}" expired at ${options.proposal.expiresAt}.`,
    }
  }

  const policyViolation = checkProjectPolicyCeilings({
    project: options.proposal.project,
    enforcement: options.proposal.enforcement,
    execution: options.proposal.execution,
    targetsConfig: options.targetsConfig,
  })
  if (policyViolation) {
    return {
      ok: false,
      errorCode: 'policy_denied',
      reason: policyViolation,
    }
  }

  const recomputedEffects = await computePlanEffectsDigest({
    work: options.proposal.work,
    access: options.proposal.access,
    enforcement: options.proposal.enforcement,
    preflight: options.proposal.preflight,
    execution: options.proposal.execution,
  })
  if (!verifyPlanDigest(recomputedEffects, options.proposal.effectsDigest)) {
    return {
      ok: false,
      errorCode: 'effects_changed',
      reason: 'Recomputed effectsDigest drifted from proposal.effectsDigest.',
    }
  }

  if (options.proposal.preflight.requiredTemplateDigest) {
    if (
      !options.currentTemplateDigest ||
      !verifyPlanDigest(
        options.currentTemplateDigest,
        options.proposal.preflight.requiredTemplateDigest,
      )
    ) {
      return {
        ok: false,
        errorCode: 'effects_changed',
        reason: options.currentTemplateDigest
          ? 'Automation template definitionDigest changed since proposal was created.'
          : 'Cannot verify requiredTemplateDigest: currentTemplateDigest is missing.',
      }
    }
  }

  if (options.proposal.preflight.inputCheckpointSha256) {
    const actualCheckpointSha =
      options.currentCheckpointSha256 ??
      options.proposal.work.checkpoint?.sha256
    if (
      !actualCheckpointSha ||
      !verifyPlanDigest(
        actualCheckpointSha,
        options.proposal.preflight.inputCheckpointSha256,
      )
    ) {
      return {
        ok: false,
        errorCode: 'effects_changed',
        reason:
          'Checkpoint SHA-256 missing or drifted from preflight expectation.',
      }
    }
  }

  const expectedHead = options.proposal.preflight.expectedHeadOid
  if (expectedHead) {
    if (!options.repoDir) {
      return {
        ok: false,
        errorCode: 'effects_changed',
        reason: 'Cannot verify expectedHeadOid: repoDir is missing.',
      }
    }
    const gitRunner = options.gitRunner ?? defaultGitRunner
    const localHead = await gitRunner(['rev-parse', 'HEAD'], options.repoDir)
    if (localHead.code !== 0 || localHead.stdout.trim() !== expectedHead) {
      return {
        ok: false,
        errorCode: 'effects_changed',
        reason: `Local HEAD drifted (expected ${expectedHead}, got ${localHead.stdout.trim() || 'error'}).`,
      }
    }

    const shouldCheckRemote =
      options.checkRemote ?? Boolean(options.proposal.preflight.branch)
    if (shouldCheckRemote && options.proposal.preflight.branch) {
      const remoteRef = await gitRunner(
        [
          'ls-remote',
          'origin',
          `refs/heads/${options.proposal.preflight.branch}`,
        ],
        options.repoDir,
      )
      if (remoteRef.code !== 0) {
        return {
          ok: false,
          errorCode: 'effects_changed',
          reason: `Failed fresh remote preflight for origin/${options.proposal.preflight.branch}: ${remoteRef.stderr.trim() || 'git ls-remote failed'}.`,
        }
      }
      const remoteOid = remoteRef.stdout.trim().split(/\s+/)[0] ?? ''
      if (remoteOid !== expectedHead) {
        return {
          ok: false,
          errorCode: 'effects_changed',
          reason: `Remote origin/${options.proposal.preflight.branch} drifted (expected ${expectedHead}, got ${remoteOid || 'missing'}).`,
        }
      }
    }
  }

  return { ok: true }
}

export interface ExecutionClaimRecord {
  readonly proposalId: string
  readonly status: 'in_flight' | 'executed' | 'denied'
  readonly claimedAt: string
  readonly completedAt?: string | undefined
  readonly decisionMessageId?: string | undefined
}

export type ClaimProposalExecutionResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly httpStatus: 409
      readonly code:
        | 'proposal_already_executed'
        | 'proposal_in_flight'
        | 'proposal_already_denied'
      readonly errorCode: 'already_executed'
    }

function executionClaimFilePath(rootDir: string, proposalId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(proposalId)) {
    throw new Error(`Invalid proposalId "${proposalId}".`)
  }
  return join(planExecutionClaimsDir(rootDir), `${proposalId}.json`)
}

export async function loadProposalExecutionClaim(
  rootDir: string,
  proposalId: string,
): Promise<ExecutionClaimRecord | null> {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(proposalId)) return null
  try {
    const raw = await readFile(
      executionClaimFilePath(rootDir, proposalId),
      'utf8',
    )
    return JSON.parse(raw) as ExecutionClaimRecord
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

async function claimProposalFileAtomic(
  rootDir: string,
  proposalId: string,
  initialRecord: ExecutionClaimRecord,
): Promise<ClaimProposalExecutionResult> {
  const filePath = executionClaimFilePath(rootDir, proposalId)
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  try {
    const fh = await open(filePath, 'wx', 0o600)
    try {
      await fh.writeFile(`${JSON.stringify(initialRecord, null, 2)}\n`, 'utf8')
      await fh.sync()
    } finally {
      await fh.close()
    }
    if (process.platform !== 'win32') {
      await chmod(filePath, 0o600).catch(() => undefined)
    }
    return { ok: true }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw err
    }
    let existingStatus: 'in_flight' | 'executed' | 'denied' = 'executed'
    try {
      const raw = await readFile(filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<ExecutionClaimRecord>
      if (parsed.status === 'in_flight') {
        existingStatus = 'in_flight'
      } else if (parsed.status === 'denied') {
        existingStatus = 'denied'
      }
    } catch {
      // Fail closed as already executed if file cannot be read mid-transition.
    }
    return {
      ok: false,
      httpStatus: 409,
      code:
        existingStatus === 'in_flight'
          ? 'proposal_in_flight'
          : existingStatus === 'denied'
            ? 'proposal_already_denied'
            : 'proposal_already_executed',
      errorCode: 'already_executed',
    }
  }
}

/**
 * Atomic, OS-enforced (`O_CREAT | O_EXCL`, mode `0600`) per-proposal
 * at-most-once execution claim ledger keyed by `proposalId`.
 * Concurrent calls for the same `proposalId` are serialized by the kernel
 * filesystem and never race or overwrite other proposals.
 */
export async function claimProposalExecutionOnce(
  rootDir: string,
  proposalId: string,
  nowIso: string,
): Promise<ClaimProposalExecutionResult> {
  return claimProposalFileAtomic(rootDir, proposalId, {
    proposalId,
    status: 'in_flight',
    claimedAt: nowIso,
  })
}

/**
 * Atomically mark a proposal as locally denied using the exact same
 * `O_CREAT | O_EXCL` per-proposal claim file so concurrent `approve` and
 * `deny` requests can never both succeed.
 */
export async function denyProposalExecutionOnce(
  rootDir: string,
  proposalId: string,
  nowIso: string,
): Promise<ClaimProposalExecutionResult> {
  return claimProposalFileAtomic(rootDir, proposalId, {
    proposalId,
    status: 'denied',
    claimedAt: nowIso,
    completedAt: nowIso,
  })
}

export async function finalizeProposalExecutionClaim(
  rootDir: string,
  proposalId: string,
  nowIso: string,
  decisionMessageId?: string | undefined,
): Promise<void> {
  const filePath = executionClaimFilePath(rootDir, proposalId)
  let claimedAt = nowIso
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<ExecutionClaimRecord>
    if (typeof parsed.claimedAt === 'string') {
      claimedAt = parsed.claimedAt
    }
  } catch {
    // Initialize fresh if missing
  }
  const finalized: ExecutionClaimRecord = {
    proposalId,
    status: 'executed',
    claimedAt,
    completedAt: nowIso,
    ...(decisionMessageId !== undefined ? { decisionMessageId } : {}),
  }
  await writePrivateFileAtomic(
    filePath,
    `${JSON.stringify(finalized, null, 2)}\n`,
  )
}

// ---------------------------------------------------------------------------
// Scheduler watermark persistence (for macOS wake / restart missed_window)
// ---------------------------------------------------------------------------

interface SchedulerStateFile {
  readonly schema: 1
  readonly watermarks: Record<string, number>
}

export async function loadSchedulerWatermarks(
  rootDir: string,
): Promise<Record<string, number>> {
  const out: Record<string, number> = Object.create(null)
  try {
    const raw = await readFile(planSchedulerStatePath(rootDir), 'utf8')
    const parsed = JSON.parse(raw) as Partial<SchedulerStateFile>
    if (
      parsed.schema === 1 &&
      typeof parsed.watermarks === 'object' &&
      parsed.watermarks !== null &&
      !Array.isArray(parsed.watermarks)
    ) {
      for (const [slug, ms] of Object.entries(parsed.watermarks)) {
        if (typeof ms === 'number' && Number.isFinite(ms)) {
          out[slug] = ms
        }
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  return out
}

export async function saveSchedulerWatermark(
  rootDir: string,
  slug: string,
  evaluatedAtMs: number,
): Promise<void> {
  const watermarks = await loadSchedulerWatermarks(rootDir)
  watermarks[slug] = evaluatedAtMs
  await writePrivateFileAtomic(
    planSchedulerStatePath(rootDir),
    `${JSON.stringify({ schema: 1, watermarks }, null, 2)}\n`,
  )
}

// ---------------------------------------------------------------------------
// End-to-end automation run orchestrator
// ---------------------------------------------------------------------------

export interface AutomationAgentTurnInput {
  readonly runId: string
  readonly runDir: string
  readonly definition: NormalizedAutomationDefinition
  readonly effectivePolicy: EffectiveAutomationPolicy
  readonly harnessInvocation?: CompiledHarnessInvocation | undefined
  readonly browserBinding?: BrowserOriginAutomationBinding | undefined
  readonly workspaceDir?: string | undefined
  readonly loopBreaker: ToolCallLoopBreaker
  readonly signal?: AbortSignal | undefined
}

export interface AutomationAgentTurnOutput {
  readonly status: Exclude<PlanRunStatus, 'running' | 'skipped_overlap'>
  readonly summary: string
  readonly usage?: PlanRunUsage | undefined
  readonly errorMessage?: string | undefined
  readonly warmResource?:
    | {
        readonly resourceId: string
        readonly generation: number
      }
    | undefined
  readonly checkpoint?: GladePlanProposalV1['work']['checkpoint'] | undefined
  readonly baseOid?: string | undefined
  readonly branch?: string | undefined
}

export interface ExecuteAutomationRunOptions {
  readonly runId?: string | undefined
  readonly automation: DiscoveredAutomation
  readonly targetsConfig: TargetsConfig
  readonly rootDir: string
  readonly machineId: string
  readonly triggerKind: 'cron' | 'manual' | 'board'
  readonly triggerKey: string
  readonly scheduledAt?: string | undefined
  readonly missedWindowDisposition?: PlanMissedWindowDisposition | undefined
  readonly waive?: readonly string[] | undefined
  readonly surface?: 'cli-local' | 'workbench-local' | 'scheduler' | undefined
  readonly interactive?: boolean | undefined
  readonly board?: Board | null | undefined
  readonly nonceStore: LocalProposalNonceStore
  readonly repoDir?: string | undefined
  readonly workspaceDir?: string | undefined
  readonly prepareWorktree?:
    | (() => Promise<{
        readonly worktreeDir: string
        readonly baseOid?: string | undefined
        readonly dispose: () => Promise<void>
      }>)
    | undefined
  readonly agentExecutor: (
    input: AutomationAgentTurnInput,
  ) => Promise<AutomationAgentTurnOutput>
  readonly onStageChange?:
    | ((stage: 'pre-step' | 'agent' | 'post-step') => void)
    | undefined
  readonly onPreStepComplete?:
    | ((step: PlanRecentRunStepRecord) => void)
    | undefined
  readonly onPostStepComplete?:
    | ((step: PlanRecentRunStepRecord) => void)
    | undefined
  readonly onInputCoverage?:
    | ((coverage: PlanInputCoverageSummary) => void)
    | undefined
  readonly onTargetResolved?:
    | ((info: {
        readonly backend?: 'claude' | 'codex' | 'google' | undefined
        readonly model?: string | undefined
      }) => void)
    | undefined
  readonly gitRunner?: GitCommandRunner | undefined
  readonly signal?: AbortSignal | undefined
  readonly now?: (() => number) | undefined
}

export interface ExecuteAutomationRunResult {
  readonly runId: string
  readonly status: PlanRunStatus
  readonly skippedAgent: boolean
  readonly summary?: string | undefined
  readonly preSteps?: readonly PlanRecentRunStepRecord[] | undefined
  readonly postSteps?: readonly PlanRecentRunStepRecord[] | undefined
  readonly inputCoverage?: PlanInputCoverageSummary | undefined
  readonly boardUnreachable?: boolean | undefined
  readonly proposal?: IngestProposalResult | undefined
  readonly worktreeDisposedImmediately: boolean
  readonly authRequired?:
    | {
        readonly record: AuthRequiredStateRecord
        readonly shouldNotify: boolean
      }
    | undefined
  readonly error?: string | undefined
}

/**
 * Execute one approved automation run with full Slice 1b lifecycle guarantees:
 * digest approval check, `UsageGate`, local/Board overlap lock, `pre_steps` with
 * `sanitizedAutomationEnv()`, `host-narrowed`/`browser-origin` enforcement,
 * `proposal-candidate.json` broker verification, immediate worktree cleanup on
 * non-proposal runs vs. `transfer_pending` (`pendingProposalId`) on proposals,
 * and `auth_required` collapse/backoff.
 */
export async function executeAutomationRun(
  options: ExecuteAutomationRunOptions,
): Promise<ExecuteAutomationRunResult> {
  const now = options.now ?? (() => Date.now())
  const def = options.automation.definition
  const runId =
    options.runId ?? `run_${randomUUID().replace(/-/g, '').slice(0, 16)}`
  const startedMs = now()
  const startedIso = new Date(startedMs).toISOString()
  const channel = automationChannel(def.slug)

  // 1. Fail closed unless template is explicitly approved at its current digest.
  if (options.automation.approvalState !== 'approved') {
    throw new Error(
      `Automation "${def.slug}" is not approved at current definitionDigest (state=${options.automation.approvalState}).`,
    )
  }
  if (!options.automation.enabled && options.triggerKind === 'cron') {
    throw new Error(
      `Automation "${def.slug}" is paused; scheduled cron execution refused.`,
    )
  }

  const waivedInputs = [
    ...new Set((options.waive ?? []).map((s) => s.trim()).filter(Boolean)),
  ]
  if (waivedInputs.length > 0) {
    if (options.triggerKind !== 'manual') {
      throw new Error(
        `Run-scoped input waivers are only permitted on manual runs (got triggerKind="${options.triggerKind}").`,
      )
    }
    const declaredInputIds = new Set(def.inputs.map((inp) => inp.id))
    for (const waived of waivedInputs) {
      if (!declaredInputIds.has(waived)) {
        throw new Error(
          `Cannot waive unknown input "${waived}" for automation "${def.slug}".`,
        )
      }
    }
  }

  const effectivePolicy = resolveEffectiveAutomationPolicy(
    def,
    options.targetsConfig.plans,
  )

  // 2. Compile enforcement eagerly so invalid harness/grant pairings fail closed before locking.
  let harnessInvocation: CompiledHarnessInvocation | undefined
  let browserBinding: BrowserOriginAutomationBinding | undefined
  let resolvedBackend: 'claude' | 'codex' | 'google' | undefined
  let resolvedModel: string | undefined
  if (def.enforcement.tier === 'host-narrowed') {
    const colleagueName = def.enforcement.colleague
    const target = options.targetsConfig.targets.find(
      (t) => t.name === colleagueName,
    )
    if (!target) {
      throw new Error(
        `Automation "${def.slug}" references unknown colleague "${colleagueName}" in targets.toml.`,
      )
    }
    harnessInvocation = compileHostNarrowedHarnessArgs(
      def,
      target,
      effectivePolicy,
    )
    if (
      target.backend === 'claude' ||
      target.backend === 'codex' ||
      target.backend === 'google'
    ) {
      resolvedBackend = target.backend
    }
    const targetModel =
      'model' in target && typeof target.model === 'string'
        ? target.model.trim()
        : undefined
    if (targetModel) {
      resolvedModel = targetModel.slice(0, 128)
    }
    options.onTargetResolved?.({
      ...(resolvedBackend ? { backend: resolvedBackend } : {}),
      ...(resolvedModel ? { model: resolvedModel } : {}),
    })
  } else if (def.enforcement.tier === 'browser-origin') {
    browserBinding = validateBrowserOriginAutomation(
      def,
      options.targetsConfig,
      { interactive: options.interactive },
    )
  } else {
    throw new Error(
      `Enforcement tier "${def.enforcement.tier}" is scheduled for Slice 2 (scb-sandbox).`,
    )
  }

  const postRunFrame = async (frame: GladePlanRunV1) => {
    if (!options.board) return
    await options.board.post(channel, {
      text: formatPlanRunBlock(frame),
      id: planRunIdempotencyKey({ runId: frame.runId, phase: frame.phase }),
      noSync: true,
    })
  }

  // 3. Acquire overlap lock (`local` lockfile vs. `board` singleton lock task).
  let localLock: LocalAutomationLock | undefined
  let boardLock: BoardAutomationLock | undefined
  if (def.coordination === 'local') {
    const res = await acquireLocalAutomationLock(
      options.rootDir,
      def.slug,
      runId,
      startedIso,
    )
    if (!res.acquired) {
      await postRunFrame({
        runId,
        templateId: def.templateId,
        definitionDigest: def.definitionDigest,
        slug: def.slug,
        machineId: options.machineId,
        phase: 'completed',
        status: 'skipped_overlap',
        recordedAt: startedIso,
      })
      return {
        runId,
        status: 'skipped_overlap',
        skippedAgent: true,
        worktreeDisposedImmediately: false,
      }
    }
    localLock = res.lock
  } else {
    const res = await acquireBoardAutomationLock({
      board: options.board,
      rootDir: options.rootDir,
      slug: def.slug,
      runId,
      templateId: def.templateId,
      definitionDigest: def.definitionDigest,
      machineId: options.machineId,
      nowIso: startedIso,
    })
    if (res.status === 'overlap') {
      await postRunFrame({
        runId,
        templateId: def.templateId,
        definitionDigest: def.definitionDigest,
        slug: def.slug,
        machineId: options.machineId,
        phase: 'completed',
        status: 'skipped_overlap',
        recordedAt: startedIso,
      })
      return {
        runId,
        status: 'skipped_overlap',
        skippedAgent: true,
        worktreeDisposedImmediately: false,
      }
    }
    if (res.status === 'board_unreachable') {
      return {
        runId,
        status: 'failed',
        skippedAgent: true,
        boardUnreachable: true,
        worktreeDisposedImmediately: false,
        error: res.error,
      }
    }
    boardLock = res.lock
  }

  let preparedWorktree:
    | {
        readonly worktreeDir: string
        readonly baseOid?: string | undefined
        readonly dispose: () => Promise<void>
      }
    | undefined
  let worktreeDisposedImmediately = false
  let emittedProposal: IngestProposalResult | undefined
  let outcome: ExecuteAutomationRunResult | undefined
  let completedPreSteps: readonly PlanRecentRunStepRecord[] = []
  let completedPostSteps: readonly PlanRecentRunStepRecord[] = []
  let evaluatedInputCoverage: PlanInputCoverageSummary | undefined
  let degradedByInputs = false
  let measuredCostUsd: number | undefined
  let postedStarted = false
  let postedTerminal = false

  // Periodically renew the singleton Board overlap lease while the run executes.
  const leaseRenewTimer =
    boardLock && options.board
      ? setInterval(() => {
          void options
            .board!.tasks.held(boardLock!.claim.taskId, {
              epoch: boardLock!.claim.epoch,
              token: boardLock!.claim.token,
            })
            .renew(600)
            .catch(() => undefined)
        }, 200_000)
      : undefined
  leaseRenewTimer?.unref?.()

  try {
    // Emit trigger + started run frames.
    if (options.board) {
      const triggerFrame: GladePlanTriggerV1 = {
        runId,
        templateId: def.templateId,
        slug: def.slug,
        machineId: options.machineId,
        triggerKind: options.triggerKind,
        triggerKey: options.triggerKey,
        ...(options.scheduledAt !== undefined
          ? { scheduledAt: options.scheduledAt }
          : {}),
        ...(options.missedWindowDisposition !== undefined
          ? { missedWindowDisposition: options.missedWindowDisposition }
          : {}),
        ...(waivedInputs.length > 0 ? { waivedInputs } : {}),
        origin: {
          kind: 'automation',
          surface:
            options.surface ??
            (options.triggerKind === 'cron' ? 'scheduler' : 'cli-local'),
        },
        triggeredAt: startedIso,
      }
      await options.board.post(channel, {
        text: formatPlanTriggerBlock(triggerFrame),
        id: planTriggerIdempotencyKey({
          slug: def.slug,
          triggerKey: options.triggerKey,
        }),
        noSync: true,
      })
    }

    await postRunFrame({
      runId,
      templateId: def.templateId,
      definitionDigest: def.definitionDigest,
      slug: def.slug,
      machineId: options.machineId,
      phase: 'started',
      status: 'running',
      recordedAt: startedIso,
    })
    postedStarted = true

    // 4. Materialize isolated run dir + optional temporary worktree.
    const runDir = join(options.rootDir, 'runs', runId)
    await mkdir(runDir, { recursive: true, mode: 0o700 })
    if (options.prepareWorktree) {
      preparedWorktree = await options.prepareWorktree()
    }
    const effectiveCwd =
      preparedWorktree?.worktreeDir ?? options.workspaceDir ?? options.repoDir
    if (
      def.enforcement.tier === 'host-narrowed' &&
      (def.enforcement.workspaceMode === 'required' ||
        def.enforcement.workspaceMode === 'worktree') &&
      !effectiveCwd
    ) {
      throw new Error(
        `Automation "${def.slug}" requires workspaceMode="${def.enforcement.workspaceMode}" for project "${def.project}", but no local workspace or worktree directory was resolved.`,
      )
    }

    // 5. Run deterministic `pre_steps` with `sanitizedAutomationEnv()`.
    if (def.preSteps.length > 0) {
      options.onStageChange?.('pre-step')
      const preRes = await runAutomationPreSteps({
        runId,
        preSteps: def.preSteps,
        targetsConfig: options.targetsConfig,
        cwd: effectiveCwd,
        runDir,
        signal: options.signal,
        now,
        onStep: async (step) => {
          options.onPreStepComplete?.({
            stepId: step.stepId,
            exitCode: step.exitCode ?? 0,
            durationMs: step.durationMs,
            ...(step.skippedAgent ? { skippedAgent: true } : {}),
            summary: step.summary.slice(0, 512),
          })
          if (!options.board) return
          await options.board.post(channel, {
            text: formatPlanStepBlock(step),
            id: planStepIdempotencyKey({ runId, stepId: step.stepId }),
            noSync: true,
          })
        },
      })
      completedPreSteps = preRes.steps.map((step) => ({
        stepId: step.stepId,
        exitCode: step.exitCode ?? 0,
        durationMs: step.durationMs,
        ...(step.skippedAgent ? { skippedAgent: true } : {}),
        summary: step.summary.slice(0, 512),
      }))
      if (preRes.skipAgent) {
        const doneIso = new Date(now()).toISOString()
        await postRunFrame({
          runId,
          templateId: def.templateId,
          definitionDigest: def.definitionDigest,
          slug: def.slug,
          machineId: options.machineId,
          phase: 'completed',
          status: 'ok',
          recordedAt: doneIso,
        })
        postedTerminal = true
        await clearAuthRequiredForSlug(options.rootDir, def.slug)
        outcome = {
          runId,
          status: 'ok',
          skippedAgent: true,
          worktreeDisposedImmediately: false,
        }
      } else if (preRes.failed) {
        const doneIso = new Date(now()).toISOString()
        await postRunFrame({
          runId,
          templateId: def.templateId,
          definitionDigest: def.definitionDigest,
          slug: def.slug,
          machineId: options.machineId,
          phase: 'completed',
          status: 'failed',
          recordedAt: doneIso,
        })
        postedTerminal = true
        outcome = {
          runId,
          status: 'failed',
          skippedAgent: true,
          worktreeDisposedImmediately: false,
          error: preRes.failureReason,
        }
      }
    }

    // 5b. Evaluate declared `[[inputs]]` deterministically before invoking the LLM.
    if (!outcome && def.inputs.length > 0) {
      let covRes: EvaluateAutomationInputsResult | undefined
      try {
        covRes = await evaluateAutomationInputs({
          inputs: def.inputs,
          preSteps: def.preSteps,
          targetsConfig: options.targetsConfig,
          cwd: effectiveCwd,
          runDir,
          waivedInputs,
          signal: options.signal,
          nowMs: now(),
        })
      } catch (err) {
        if (options.signal?.aborted) {
          const abortIso = new Date(now()).toISOString()
          const abortMsg = 'Automation aborted during input evaluation.'
          await postRunFrame({
            runId,
            templateId: def.templateId,
            definitionDigest: def.definitionDigest,
            slug: def.slug,
            machineId: options.machineId,
            phase: 'completed',
            status: 'failed',
            recordedAt: abortIso,
          })
          postedTerminal = true
          outcome = {
            runId,
            status: 'failed',
            skippedAgent: true,
            worktreeDisposedImmediately: false,
            error: abortMsg,
          }
        } else {
          throw err
        }
      }
      if (covRes) {
        evaluatedInputCoverage = covRes.summary
        degradedByInputs = covRes.degradedByInputs
        options.onInputCoverage?.(covRes.summary)
      }

      if (covRes && covRes.blockingInputs.length > 0) {
        const gateMs = now()
        const gateIso = new Date(gateMs).toISOString()
        const blockedLabels = covRes.blockingInputs
          .map((e) => e.label ?? e.id)
          .join(', ')

        if (covRes.authBlockingInput) {
          const authInput = covRes.authBlockingInput
          const authScope = authInput.backingGrant
            ? `grant:${authInput.backingGrant}`
            : `input:${authInput.id}`
          const errorSummary =
            authInput.detail ??
            `Required input "${authInput.label ?? authInput.id}" requires re-authentication.`
          const authResult = await recordAuthRequiredFailure({
            rootDir: options.rootDir,
            automationSlug: def.slug,
            authScope,
            ...(authInput.reconnectUrl
              ? { reconnectUrl: authInput.reconnectUrl }
              : {}),
            ...(authInput.reconnectCommand
              ? { reconnectCommand: authInput.reconnectCommand }
              : {}),
            summary: errorSummary,
            nowMs: gateMs,
          })
          await postRunFrame({
            runId,
            templateId: def.templateId,
            definitionDigest: def.definitionDigest,
            slug: def.slug,
            machineId: options.machineId,
            phase: 'completed',
            status: 'auth_required',
            authScope,
            ...(authInput.reconnectUrl
              ? { reconnectUrl: authInput.reconnectUrl }
              : {}),
            ...(authInput.reconnectCommand
              ? { reconnectCommand: authInput.reconnectCommand }
              : {}),
            inputCoverage: covRes.summary,
            recordedAt: gateIso,
          })
          postedTerminal = true
          outcome = {
            runId,
            status: 'auth_required',
            skippedAgent: true,
            inputCoverage: covRes.summary,
            worktreeDisposedImmediately: false,
            authRequired: authResult,
            error: `Required input(s) blocked on authentication: ${blockedLabels}`,
          }
        } else {
          const failMsg = `Required input(s) unavailable before agent turn: ${blockedLabels}`
          await postRunFrame({
            runId,
            templateId: def.templateId,
            definitionDigest: def.definitionDigest,
            slug: def.slug,
            machineId: options.machineId,
            phase: 'completed',
            status: 'failed',
            inputCoverage: covRes.summary,
            recordedAt: gateIso,
          })
          postedTerminal = true
          outcome = {
            runId,
            status: 'failed',
            skippedAgent: true,
            inputCoverage: covRes.summary,
            worktreeDisposedImmediately: false,
            error: failMsg,
          }
        }
      }
    }

    // Short-circuit cleanly when `[agent]` is omitted (pure pre_steps automation).
    if (!outcome && !def.agent) {
      const doneIso = new Date(now()).toISOString()
      await postRunFrame({
        runId,
        templateId: def.templateId,
        definitionDigest: def.definitionDigest,
        slug: def.slug,
        machineId: options.machineId,
        phase: 'completed',
        status: 'ok',
        recordedAt: doneIso,
      })
      postedTerminal = true
      await clearAuthRequiredForSlug(options.rootDir, def.slug)
      outcome = {
        runId,
        status: 'ok',
        skippedAgent: true,
        worktreeDisposedImmediately: false,
      }
    }

    // 6. Check machine-level `UsageGate` before spending LLM tokens.
    if (!outcome) {
      const gate = await checkUsageGate({
        rootDir: options.rootDir,
        slug: def.slug,
        machinePlans: options.targetsConfig.plans,
        nowMs: now(),
      })
      if (!gate.allowed) {
        const doneIso = new Date(now()).toISOString()
        await postRunFrame({
          runId,
          templateId: def.templateId,
          definitionDigest: def.definitionDigest,
          slug: def.slug,
          machineId: options.machineId,
          phase: 'completed',
          status: 'degraded',
          recordedAt: doneIso,
        })
        postedTerminal = true
        outcome = {
          runId,
          status: 'degraded',
          skippedAgent: true,
          worktreeDisposedImmediately: false,
          error: gate.reason,
        }
      }
    }

    // 7. Execute bounded agent turn.
    if (!outcome) {
      options.onStageChange?.('agent')
      const loopBreaker = new ToolCallLoopBreaker(
        effectivePolicy.maxRepeatedToolCalls,
      )
      const turnStartedMs = now()
      const turnOut = await options.agentExecutor({
        runId,
        runDir,
        definition: def,
        effectivePolicy,
        harnessInvocation,
        browserBinding,
        workspaceDir: effectiveCwd,
        loopBreaker,
        signal: options.signal,
      })
      const turnFinishedMs = now()
      if (
        typeof turnOut.usage?.costUsd === 'number' &&
        Number.isFinite(turnOut.usage.costUsd) &&
        turnOut.usage.costUsd >= 0
      ) {
        measuredCostUsd = turnOut.usage.costUsd
      }

      if (options.board) {
        const agentStep: GladePlanStepV1 = {
          runId,
          stepId: 'agent-turn',
          kind: 'agent-turn',
          durationMs: Math.max(0, turnFinishedMs - turnStartedMs),
          summary: turnOut.summary.slice(0, 4096) || 'Agent turn finished.',
          completedAt: new Date(turnFinishedMs).toISOString(),
        }
        await options.board.post(channel, {
          text: formatPlanStepBlock(agentStep),
          id: planStepIdempotencyKey({ runId, stepId: 'agent-turn' }),
          noSync: true,
        })
      }

      if (turnOut.usage) {
        await recordUsageEntry({
          rootDir: options.rootDir,
          slug: def.slug,
          runId,
          usage: turnOut.usage,
          recordedAt: new Date(turnFinishedMs).toISOString(),
        })
      }

      // Detect auth_required wall (explicit or classified from error message).
      let finalStatus: PlanRunStatus = loopBreaker.tripped
        ? 'degraded'
        : turnOut.status
      let authResult:
        | {
            readonly record: AuthRequiredStateRecord
            readonly shouldNotify: boolean
          }
        | undefined

      const authCheck: AuthRequiredClassification =
        finalStatus === 'auth_required'
          ? {
              ...classifyAuthRequiredFailure('auth_required', def),
              isAuthRequired: true,
            }
          : turnOut.errorMessage
            ? classifyAuthRequiredFailure(turnOut.errorMessage, def)
            : { isAuthRequired: false }

      if (authCheck.isAuthRequired) {
        finalStatus = 'auth_required'
        authResult = await recordAuthRequiredFailure({
          rootDir: options.rootDir,
          automationSlug: def.slug,
          authScope: authCheck.authScope ?? `automation:${def.slug}`,
          reconnectCommand: authCheck.reconnectCommand,
          summary: turnOut.errorMessage ?? turnOut.summary,
          nowMs: turnFinishedMs,
        })
      } else if (finalStatus === 'ok') {
        await clearAuthRequiredForSlug(options.rootDir, def.slug)
      }

      // 8. Execute linear deterministic `[[post_steps]]` after the agent turn.
      let postStepError: string | undefined
      if (def.postSteps.length > 0) {
        options.onStageChange?.('post-step')
        const postRes = await runAutomationPostSteps({
          runId,
          postSteps: def.postSteps,
          agentStatus: finalStatus,
          targetsConfig: options.targetsConfig,
          cwd: effectiveCwd,
          runDir,
          signal: options.signal,
          now,
          onStep: async (step) => {
            options.onPostStepComplete?.({
              stepId: step.stepId,
              exitCode: step.exitCode ?? 0,
              durationMs: step.durationMs,
              summary: step.summary.slice(0, 512),
            })
            if (!options.board) return
            await options.board.post(channel, {
              text: formatPlanStepBlock(step),
              id: planStepIdempotencyKey({ runId, stepId: step.stepId }),
              noSync: true,
            })
          },
        })
        completedPostSteps = postRes.steps.map((step) => ({
          stepId: step.stepId,
          exitCode: step.exitCode ?? 0,
          durationMs: step.durationMs,
          summary: step.summary.slice(0, 512),
        }))
        if (postRes.failed) {
          finalStatus = 'failed'
          postStepError = postRes.failureReason
        }
      }

      if (finalStatus === 'ok' && degradedByInputs) {
        finalStatus = 'degraded'
      }

      // 8b. Ingest broker-verified `proposal-candidate.json` (if emitted).
      if (finalStatus === 'ok' || finalStatus === 'degraded') {
        const maybeProposal = await ingestProposalCandidate({
          runDir,
          rootDir: options.rootDir,
          definition: def,
          targetsConfig: options.targetsConfig,
          runId,
          machineId: options.machineId,
          worktreeDir: preparedWorktree?.worktreeDir,
          repoDir: options.repoDir,
          branch: turnOut.branch,
          baseOid: turnOut.baseOid ?? preparedWorktree?.baseOid,
          checkpoint: turnOut.checkpoint,
          warmResource: turnOut.warmResource,
          board: options.board,
          nonceStore: options.nonceStore,
          gitRunner: options.gitRunner,
          nowMs: turnFinishedMs,
        })
        if (maybeProposal) {
          emittedProposal = maybeProposal
        }
      }

      // 9. Emit terminal run frame.
      await postRunFrame({
        runId,
        templateId: def.templateId,
        definitionDigest: def.definitionDigest,
        slug: def.slug,
        machineId: options.machineId,
        phase: 'completed',
        status: finalStatus,
        ...(authResult?.record.authScope
          ? { authScope: authResult.record.authScope }
          : {}),
        ...(authResult?.record.reconnectUrl
          ? { reconnectUrl: authResult.record.reconnectUrl }
          : {}),
        ...(authResult?.record.reconnectCommand
          ? { reconnectCommand: authResult.record.reconnectCommand }
          : {}),
        ...(evaluatedInputCoverage !== undefined
          ? { inputCoverage: evaluatedInputCoverage }
          : {}),
        ...(turnOut.usage !== undefined ? { usage: turnOut.usage } : {}),
        recordedAt: new Date(now()).toISOString(),
      })
      postedTerminal = true

      const combinedError = postStepError ?? turnOut.errorMessage
      outcome = {
        runId,
        status: finalStatus,
        skippedAgent: false,
        ...(turnOut.summary.trim().length > 0
          ? { summary: turnOut.summary.slice(0, 2048) }
          : {}),
        ...(completedPreSteps.length > 0
          ? { preSteps: completedPreSteps }
          : {}),
        ...(completedPostSteps.length > 0
          ? { postSteps: completedPostSteps }
          : {}),
        ...(evaluatedInputCoverage !== undefined
          ? { inputCoverage: evaluatedInputCoverage }
          : {}),
        ...(emittedProposal !== undefined ? { proposal: emittedProposal } : {}),
        worktreeDisposedImmediately: false,
        ...(authResult !== undefined ? { authRequired: authResult } : {}),
        ...(combinedError !== undefined ? { error: combinedError } : {}),
      }
    }
  } catch (err) {
    // Ensure a started run never sticks in `running` forever on Board when an
    // unexpected error (e.g. malformed proposal-candidate.json or executor throw) occurs.
    const failedMs = now()
    const failedIso = new Date(failedMs).toISOString()
    if (postedStarted && !postedTerminal) {
      await postRunFrame({
        runId,
        templateId: def.templateId,
        definitionDigest: def.definitionDigest,
        slug: def.slug,
        machineId: options.machineId,
        phase: 'completed',
        status: 'failed',
        recordedAt: failedIso,
      }).catch(() => undefined)
      postedTerminal = true
    }
    await recordPlanLastRun(options.rootDir, {
      runId,
      slug: def.slug,
      triggerKind: options.triggerKind,
      status: 'failed',
      startedAt: startedIso,
      finishedAt: failedIso,
      durationMs: Math.max(0, failedMs - startedMs),
      skippedAgent: false,
      ...(completedPreSteps.length > 0 ? { preSteps: completedPreSteps } : {}),
      ...(completedPostSteps.length > 0
        ? { postSteps: completedPostSteps }
        : {}),
      ...(evaluatedInputCoverage !== undefined
        ? { inputCoverage: evaluatedInputCoverage }
        : {}),
      ...(resolvedBackend ? { backend: resolvedBackend } : {}),
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(measuredCostUsd !== undefined ? { costUsd: measuredCostUsd } : {}),
      error: err instanceof Error ? err.message : String(err),
    }).catch(() => undefined)
    throw err
  } finally {
    if (leaseRenewTimer) {
      clearInterval(leaseRenewTimer)
    }
    // Dispose temporary automation worktree immediately whenever NO Proposed Plan
    // retained a registered warm worktree resource manifest.
    if (preparedWorktree && !emittedProposal?.stored.warmResourceId) {
      await preparedWorktree.dispose().catch(() => undefined)
      worktreeDisposedImmediately = true
    }
    if (localLock) {
      await releaseLocalAutomationLock(localLock)
    }
    if (boardLock && options.board) {
      await releaseBoardAutomationLock(options.board, boardLock)
    }
  }

  const finalOutcome: ExecuteAutomationRunResult = {
    ...outcome!,
    ...(completedPreSteps.length > 0 && !outcome!.preSteps
      ? { preSteps: completedPreSteps }
      : {}),
    ...(completedPostSteps.length > 0 && !outcome!.postSteps
      ? { postSteps: completedPostSteps }
      : {}),
    ...(evaluatedInputCoverage !== undefined && !outcome!.inputCoverage
      ? { inputCoverage: evaluatedInputCoverage }
      : {}),
    worktreeDisposedImmediately,
  }
  const finishedMs = now()
  await recordPlanLastRun(options.rootDir, {
    runId: finalOutcome.runId,
    slug: def.slug,
    triggerKind: options.triggerKind,
    status: finalOutcome.status,
    startedAt: startedIso,
    finishedAt: new Date(finishedMs).toISOString(),
    durationMs: Math.max(0, finishedMs - startedMs),
    skippedAgent: finalOutcome.skippedAgent,
    ...(finalOutcome.summary !== undefined
      ? { summary: finalOutcome.summary }
      : {}),
    ...(finalOutcome.error !== undefined ? { error: finalOutcome.error } : {}),
    ...(finalOutcome.preSteps !== undefined
      ? { preSteps: finalOutcome.preSteps }
      : {}),
    ...(finalOutcome.postSteps !== undefined
      ? { postSteps: finalOutcome.postSteps }
      : {}),
    ...(finalOutcome.inputCoverage !== undefined
      ? { inputCoverage: finalOutcome.inputCoverage }
      : {}),
    ...(resolvedBackend ? { backend: resolvedBackend } : {}),
    ...(resolvedModel ? { model: resolvedModel } : {}),
    ...(measuredCostUsd !== undefined ? { costUsd: measuredCostUsd } : {}),
  }).catch(() => undefined)

  return finalOutcome
}

// ---------------------------------------------------------------------------
// Supervisor scheduler tick & wall-clock wake/sleep jump detector
// ---------------------------------------------------------------------------

export const DEFAULT_WAKE_JUMP_THRESHOLD_MS = 30_000

/**
 * Compares wall-clock elapsed time against monotonic clock elapsed time to
 * detect system sleep / macOS dark-wake jumps cleanly without native FFI.
 */
export class WallClockWakeDetector {
  #lastWallMs: number
  #lastMonoMs: number
  readonly #thresholdMs: number

  constructor(options?: {
    readonly thresholdMs?: number | undefined
    readonly wallNowMs?: number | undefined
    readonly monoNowMs?: number | undefined
  }) {
    this.#thresholdMs = options?.thresholdMs ?? DEFAULT_WAKE_JUMP_THRESHOLD_MS
    this.#lastWallMs = options?.wallNowMs ?? Date.now()
    this.#lastMonoMs = options?.monoNowMs ?? performance.now()
  }

  sample(
    wallNowMs: number = Date.now(),
    monoNowMs: number = performance.now(),
  ): { readonly woke: boolean; readonly sleepGapMs: number } {
    const wallDelta = wallNowMs - this.#lastWallMs
    const monoDelta = monoNowMs - this.#lastMonoMs
    this.#lastWallMs = wallNowMs
    this.#lastMonoMs = monoNowMs
    const gap = Math.max(0, wallDelta - Math.max(0, monoDelta))
    return {
      woke: gap >= this.#thresholdMs,
      sleepGapMs: gap,
    }
  }
}

export interface PlanSchedulerTickResult {
  readonly evaluated: number
  readonly fired: readonly {
    readonly slug: string
    readonly disposition: 'on-time' | 'coalesced-wake'
    readonly result: ExecuteAutomationRunResult
  }[]
  readonly skippedOutsideWindow: readonly {
    readonly slug: string
    readonly scheduledAt: string
    readonly missedCount: number
  }[]
  readonly errors: readonly string[]
}

/**
 * Evaluate all approved, enabled automations once at `nowMs`, enforcing IANA
 * DST rules and `missed_window` wake coalescing (at most one coalesced run).
 */
export async function runPlanSchedulerTick(options: {
  readonly automations: readonly DiscoveredAutomation[]
  readonly targetsConfig: TargetsConfig
  readonly rootDir: string
  readonly machineId: string
  readonly board?: Board | null | undefined
  readonly nonceStore: LocalProposalNonceStore
  readonly agentExecutor: (
    input: AutomationAgentTurnInput,
  ) => Promise<AutomationAgentTurnOutput>
  readonly resolveRepoDir?: (
    automation: DiscoveredAutomation,
  ) => string | undefined
  readonly prepareWorktreeFor?: (
    automation: DiscoveredAutomation,
    runId: string,
  ) => Promise<{
    readonly worktreeDir: string
    readonly baseOid?: string | undefined
    readonly dispose: () => Promise<void>
  }>
  readonly onRunStart?: (info: {
    readonly runId: string
    readonly automation: DiscoveredAutomation
    readonly triggerKind: 'cron'
    readonly startedAt: string
  }) => (() => void) | void
  readonly onRunStageChange?: (
    runId: string,
    stage: 'pre-step' | 'agent' | 'post-step',
  ) => void
  readonly onRunPreStepComplete?: (
    runId: string,
    step: PlanRecentRunStepRecord,
  ) => void
  readonly onRunPostStepComplete?: (
    runId: string,
    step: PlanRecentRunStepRecord,
  ) => void
  readonly onRunInputCoverage?: (
    runId: string,
    coverage: PlanInputCoverageSummary,
  ) => void
  readonly onRunTargetResolved?: (
    runId: string,
    info: {
      readonly backend?: 'claude' | 'codex' | 'google' | undefined
      readonly model?: string | undefined
    },
  ) => void
  readonly gitRunner?: GitCommandRunner | undefined
  readonly signal?: AbortSignal | undefined
  readonly nowMs?: number | undefined
}): Promise<PlanSchedulerTickResult> {
  const nowMs = options.nowMs ?? Date.now()
  const watermarks = await loadSchedulerWatermarks(options.rootDir)
  let evaluated = 0
  const fired: {
    readonly slug: string
    readonly disposition: 'on-time' | 'coalesced-wake'
    readonly result: ExecuteAutomationRunResult
  }[] = []
  const skippedOutsideWindow: {
    readonly slug: string
    readonly scheduledAt: string
    readonly missedCount: number
  }[] = []
  const errors: string[] = []

  for (const auto of options.automations) {
    if (auto.approvalState !== 'approved' || !auto.enabled) continue
    const def = auto.definition
    evaluated += 1

    const prevWatermark = Object.hasOwn(watermarks, def.slug)
      ? watermarks[def.slug]!
      : undefined
    if (prevWatermark === undefined) {
      // First observation of an enabled automation: anchor watermark to nowMs
      // so newly approved schedules wait for their next real cron tick.
      await saveSchedulerWatermark(options.rootDir, def.slug, nowMs)
      continue
    }

    let evalRes
    try {
      evalRes = evaluateMissedWindow({
        cron: def.schedule.cron,
        timeZone: def.schedule.timezone,
        lastEvaluatedAtMs: prevWatermark,
        nowMs,
        missedWindowMs: def.schedule.missedWindowMs ?? 0,
      })
    } catch (err) {
      errors.push(
        `Cron evaluation failed for "${def.slug}": ${err instanceof Error ? err.message : String(err)}`,
      )
      continue
    }

    const nextWatermark = Math.max(prevWatermark, nowMs)
    if (evalRes.action === 'none') {
      if (nextWatermark > prevWatermark) {
        await saveSchedulerWatermark(options.rootDir, def.slug, nextWatermark)
      }
      continue
    }

    const scheduledAt = new Date(evalRes.scheduledAtMs).toISOString()
    const triggerKey = `cron:${scheduledAt}`

    if (evalRes.action === 'skip') {
      await saveSchedulerWatermark(options.rootDir, def.slug, nextWatermark)
      if (options.board) {
        const skipRunId = `skip_${randomUUID().replace(/-/g, '').slice(0, 12)}`
        await options.board
          .post(automationChannel(def.slug), {
            text: formatPlanTriggerBlock({
              runId: skipRunId,
              templateId: def.templateId,
              slug: def.slug,
              machineId: options.machineId,
              triggerKind: 'cron',
              triggerKey,
              scheduledAt,
              missedWindowDisposition: 'skipped-outside-window',
              origin: { kind: 'automation', surface: 'scheduler' },
              triggeredAt: new Date(nowMs).toISOString(),
            }),
            id: planTriggerIdempotencyKey({ slug: def.slug, triggerKey }),
            noSync: true,
          })
          .catch(() => undefined)
      }
      skippedOutsideWindow.push({
        slug: def.slug,
        scheduledAt,
        missedCount: evalRes.missedCount,
      })
      continue
    }

    let releaseActiveRun: (() => void) | void = undefined
    try {
      const repoDir = options.resolveRepoDir?.(auto)
      const clockOffsetMs =
        options.nowMs !== undefined ? options.nowMs - Date.now() : 0
      const tickingNow = () => Date.now() + clockOffsetMs
      const runId = `run_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      const wantsWorktree =
        def.enforcement.tier === 'host-narrowed' &&
        def.enforcement.workspaceMode === 'worktree'
      releaseActiveRun = options.onRunStart?.({
        runId,
        automation: auto,
        triggerKind: 'cron',
        startedAt: new Date(tickingNow()).toISOString(),
      })
      const result = await executeAutomationRun({
        runId,
        automation: auto,
        targetsConfig: options.targetsConfig,
        rootDir: options.rootDir,
        machineId: options.machineId,
        triggerKind: 'cron',
        triggerKey,
        scheduledAt,
        missedWindowDisposition: evalRes.disposition,
        surface: 'scheduler',
        board: options.board,
        nonceStore: options.nonceStore,
        repoDir,
        ...(wantsWorktree && options.prepareWorktreeFor
          ? { prepareWorktree: () => options.prepareWorktreeFor!(auto, runId) }
          : {}),
        agentExecutor: options.agentExecutor,
        onStageChange: (stage) => options.onRunStageChange?.(runId, stage),
        onPreStepComplete: (step) =>
          options.onRunPreStepComplete?.(runId, step),
        onPostStepComplete: (step) =>
          options.onRunPostStepComplete?.(runId, step),
        onInputCoverage: (coverage) =>
          options.onRunInputCoverage?.(runId, coverage),
        onTargetResolved: (info) => options.onRunTargetResolved?.(runId, info),
        gitRunner: options.gitRunner,
        signal: options.signal,
        now: tickingNow,
      })
      // Keep the prior watermark when `coordination: 'board'` failed closed
      // due to transient offline wake so the tick can still fire inside `missed_window`.
      if (!result.boardUnreachable) {
        await saveSchedulerWatermark(options.rootDir, def.slug, nextWatermark)
      }
      fired.push({
        slug: def.slug,
        disposition: evalRes.disposition,
        result,
      })
    } catch (err) {
      await saveSchedulerWatermark(options.rootDir, def.slug, nextWatermark)
      errors.push(
        `Automation "${def.slug}" failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    } finally {
      if (typeof releaseActiveRun === 'function') {
        releaseActiveRun()
      }
    }
  }

  return { evaluated, fired, skippedOutsideWindow, errors }
}
