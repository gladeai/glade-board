import { execFile } from 'node:child_process'
import { readdir, readFile, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import {
  classifyTemplateApprovalTier,
  computePlanDefinitionDigest,
  isValidAutomationSlug,
  validatePlanAccessSpec,
  validatePlanEnforcementSpec,
  verifyPlanDigest,
  type AutomationCapabilities,
  type AutomationCoordination,
  type AutomationSource,
  type GladePlanTemplateV1,
  type PlanAccessSpec,
  type PlanConfirmationSurface,
  type PlanEnforcementSpec,
  type PlanTemplateApprovalReason,
  type PlanTemplateState,
} from '@gladeai/glade-board-protocol/plan'
import { parse as parseToml } from 'smol-toml'
import { resolveTargetsTomlPath, type TargetsConfig } from './targets.ts'
import {
  resolveGladeWorkerBinary,
  type ResolveGladeWorkerBinaryOptions,
} from './worker-bin.ts'

const execFileAsync = promisify(execFile)

const DEFAULT_HOST_NARROWED_NOTICE =
  'Same-user harness narrowing on the local host (not a hard OS sandbox or host L7 network firewall).'

const DURATION_RE = /^(\d+)(s|m|h|d)$/

export interface AutomationScheduleConfig {
  readonly cron: string
  readonly timezone: string
  readonly missedWindow: string
  readonly missedWindowMs: number | null
}

export interface AutomationPolicyConfig {
  readonly interactiveApproval: 'deny'
  readonly maxTurns?: number | undefined
  readonly maxBudgetUsd?: number | undefined
}

export interface AutomationInputConfig {
  readonly id: string
  readonly label?: string | undefined
  readonly onMissing: 'required' | 'optional'
  readonly needs?: readonly string[] | undefined
}

export interface AutomationPreStepConfig {
  readonly id: string
  readonly command: readonly string[]
  readonly credentials?: readonly string[] | undefined
  readonly coverageFile?: string | undefined
  readonly continueOnNonzero?: boolean | undefined
  readonly skipAgentIfExitZero?: boolean | undefined
  readonly timeoutMs?: number | undefined
}

export interface AutomationPostStepConfig {
  readonly id: string
  readonly command: readonly string[]
  readonly credentials?: readonly string[] | undefined
  readonly runIf: 'agent_ok' | 'always'
  readonly continueOnNonzero?: boolean | undefined
  readonly timeoutMs?: number | undefined
}

export interface AutomationAgentConfig {
  readonly promptFile?: string | undefined
  readonly promptText: string
  readonly canProposePlans: boolean
}

export interface NormalizedAutomationDefinition {
  readonly schema: 1
  readonly slug: string
  readonly title: string
  readonly project: string
  readonly source: AutomationSource
  readonly coordination: AutomationCoordination
  readonly filePath: string
  readonly repoRoot?: string | undefined
  readonly schedule: AutomationScheduleConfig
  readonly policy: AutomationPolicyConfig
  readonly enforcement: PlanEnforcementSpec
  readonly access: PlanAccessSpec
  readonly inputs: readonly AutomationInputConfig[]
  readonly preSteps: readonly AutomationPreStepConfig[]
  readonly postSteps: readonly AutomationPostStepConfig[]
  readonly agent?: AutomationAgentConfig | undefined
  readonly definitionDigest: string
  readonly templateId: string
}

export interface PlanApprovalRecord {
  readonly templateId: string
  readonly slug: string
  readonly source: AutomationSource
  readonly enabled: boolean
  readonly state: 'approved' | 'revoked'
  readonly approvedDigest: string
  readonly approvedAt: string
  readonly approvedBySurface: PlanConfirmationSurface
  readonly stateSeq: number
  readonly updatedAt: string
  readonly revokedBySurface?: PlanConfirmationSurface | undefined
}

export interface PlanApprovalsStore {
  readonly schema: 1
  readonly approvals: Readonly<Record<string, PlanApprovalRecord>>
}

export interface DiscoveredAutomation {
  readonly definition: NormalizedAutomationDefinition
  readonly approvalRecord?: PlanApprovalRecord | undefined
  readonly approvalState: PlanTemplateState
  readonly enabled: boolean
  readonly attentionTier?: 'pending-plan' | 'standing-discovered' | undefined
  readonly approvalReason?: PlanTemplateApprovalReason | undefined
  readonly previousApprovedDigest?: string | undefined
  readonly template: GladePlanTemplateV1
}

export interface AutomationDiscoveryDiagnostic {
  readonly filePath: string
  readonly source: AutomationSource
  readonly message: string
}

export interface AutomationDiscoveryResult {
  readonly automations: readonly DiscoveredAutomation[]
  readonly diagnostics: readonly AutomationDiscoveryDiagnostic[]
  readonly approvalsPath: string
}

export function resolveAutomationsDir(configPath?: string): string {
  return join(dirname(resolveTargetsTomlPath(configPath)), 'automations')
}

export function resolvePlanApprovalsPath(configPath?: string): string {
  return join(
    dirname(resolveTargetsTomlPath(configPath)),
    'plan-approvals.json',
  )
}

export function parseMissedWindowMs(raw: string): number | null {
  if (raw === 'skip') return null
  const m = DURATION_RE.exec(raw)
  if (!m) {
    throw new Error(
      `Invalid missed_window "${raw}": expected "skip" or <int>(s|m|h|d).`,
    )
  }
  const amount = Number.parseInt(m[1]!, 10)
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`Invalid missed_window "${raw}": duration must be > 0.`)
  }
  const unit = m[2]!
  const mult =
    unit === 's'
      ? 1000
      : unit === 'm'
        ? 60_000
        : unit === 'h'
          ? 3_600_000
          : 86_400_000
  return amount * mult
}

function validateIanaTimezone(tz: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
  } catch {
    throw new Error(`Invalid IANA timezone "${tz}".`)
  }
}

function validateCronExpression(expr: string): string {
  const trimmed = expr.trim()
  const fields = trimmed.split(/\s+/)
  if (fields.length !== 5) {
    throw new Error(
      `Invalid cron expression "${expr}": expected 5 whitespace-separated fields (min hour dom mon dow).`,
    )
  }
  for (const field of fields) {
    if (!/^[0-9*,/-]+$/.test(field)) {
      throw new Error(`Invalid cron field "${field}" in expression "${expr}".`)
    }
  }
  return fields.join(' ')
}

function asTable(v: unknown, label: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new Error(`Expected TOML table for ${label}.`)
  }
  return v as Record<string, unknown>
}

function reqString(
  tbl: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const v = tbl[key]
  if (typeof v !== 'string' || v.trim().length === 0) {
    throw new Error(`${label}.${key} must be a non-empty string.`)
  }
  return v.trim()
}

function optString(
  tbl: Record<string, unknown>,
  key: string,
  label: string,
): string | undefined {
  const v = tbl[key]
  if (v === undefined) return undefined
  if (typeof v !== 'string' || v.trim().length === 0) {
    throw new Error(`${label}.${key} must be a non-empty string when set.`)
  }
  return v.trim()
}

function optStringArray(
  tbl: Record<string, unknown>,
  key: string,
  label: string,
): readonly string[] | undefined {
  const v = tbl[key]
  if (v === undefined) return undefined
  if (!Array.isArray(v)) {
    throw new Error(`${label}.${key} must be an array of strings.`)
  }
  const out: string[] = []
  for (const item of v) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error(`${label}.${key} entries must be non-empty strings.`)
    }
    out.push(item)
  }
  return out
}

function assertAllowedKeys(
  tbl: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(tbl)) {
    if (!allowed.has(key)) {
      throw new Error(`Unknown key "${key}" in ${label}.`)
    }
  }
}

function hasAsciiControl(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

async function assertContainedCoverageFile(
  coverageFile: string,
  stepId: string,
  repoRoot?: string | undefined,
): Promise<void> {
  if (hasAsciiControl(coverageFile) || coverageFile.includes('\\')) {
    throw new Error(
      `pre_step "${stepId}".coverage_file "${coverageFile}" contains forbidden characters.`,
    )
  }
  const isRunDirPath = coverageFile.startsWith('$GLADE_RUN_DIR/')
  const relCandidate = isRunDirPath
    ? coverageFile.slice('$GLADE_RUN_DIR/'.length)
    : coverageFile
  if (!relCandidate || isAbsolute(relCandidate)) {
    throw new Error(
      `pre_step "${stepId}".coverage_file "${coverageFile}" must be a contained relative path.`,
    )
  }
  const segments = relCandidate.split('/')
  if (segments.some((seg) => seg === '..')) {
    throw new Error(
      `pre_step "${stepId}".coverage_file "${coverageFile}" must not traverse outside its root.`,
    )
  }
  const syntheticRoot = resolve('/glade-coverage-root')
  const syntheticTarget = resolve(syntheticRoot, relCandidate)
  const syntheticRel = relative(syntheticRoot, syntheticTarget)
  if (
    !syntheticRel ||
    syntheticRel.startsWith('..') ||
    isAbsolute(syntheticRel)
  ) {
    throw new Error(
      `pre_step "${stepId}".coverage_file "${coverageFile}" escapes its root.`,
    )
  }
  // Walk up to the nearest existing ancestor under repoRoot so symlinked
  // directories (e.g. `scratch -> /tmp`) are caught even when the coverage file
  // has not been created yet.
  if (!isRunDirPath && repoRoot) {
    let realRoot: string
    try {
      realRoot = await realpath(repoRoot)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code === 'ENOENT') return
      throw err
    }
    let probePath = resolve(realRoot, relCandidate)
    while (true) {
      try {
        const realProbe = await realpath(probePath)
        const realRel = relative(realRoot, realProbe)
        if (realRel.startsWith('..') || isAbsolute(realRel)) {
          throw new Error(
            `pre_step "${stepId}".coverage_file "${coverageFile}" resolves outside "${repoRoot}".`,
          )
        }
        break
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code
        if (code !== 'ENOENT') {
          throw err
        }
        const parent = dirname(probePath)
        if (parent === probePath) break
        probePath = parent
      }
    }
  }
}

function assertDeclaredCredentialsSubset(
  handles: readonly string[] | undefined,
  allowed: ReadonlySet<string>,
  label: string,
): void {
  if (!handles) return
  for (const handle of handles) {
    if (!allowed.has(handle)) {
      throw new Error(
        `${label} references credential "${handle}" which is not declared in [access].credentials.`,
      )
    }
  }
}

async function readContainedPromptFile(
  rootDir: string,
  promptFile: string,
): Promise<string> {
  if (isAbsolute(promptFile)) {
    throw new Error(
      `agent.prompt_file "${promptFile}" must be a relative path inside "${rootDir}".`,
    )
  }
  const resolvedRoot = await realpath(rootDir)
  const candidate = resolve(resolvedRoot, promptFile)
  const rel = relative(resolvedRoot, candidate)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(
      `agent.prompt_file "${promptFile}" escapes root directory "${rootDir}".`,
    )
  }
  const realCandidate = await realpath(candidate)
  const realRel = relative(resolvedRoot, realCandidate)
  if (
    realRel.startsWith('..') ||
    isAbsolute(realRel) ||
    realCandidate === resolvedRoot
  ) {
    throw new Error(
      `agent.prompt_file "${promptFile}" resolves outside root directory "${rootDir}".`,
    )
  }
  return readFile(realCandidate, 'utf8')
}

const TOP_KEYS = new Set([
  'schema',
  'slug',
  'project',
  'title',
  'coordination',
  'schedule',
  'policy',
  'enforcement',
  'access',
  'inputs',
  'pre_steps',
  'post_steps',
  'agent',
])
const INPUT_KEYS = new Set(['id', 'label', 'on_missing', 'needs'])
const SCHEDULE_KEYS = new Set(['cron', 'timezone', 'missed_window'])
const POLICY_KEYS = new Set([
  'interactive_approval',
  'max_turns',
  'max_budget_usd',
])
const HOST_NARROWED_TOML_KEYS = new Set([
  'tier',
  'colleague',
  'workspace_mode',
  'allowed_tools',
  'codex_sandbox',
  'narrowing_notice',
])
const BROWSER_ORIGIN_TOML_KEYS = new Set([
  'tier',
  'persona',
  'allowed_origins',
  'interactive_handoff',
])
const SCB_SANDBOX_TOML_KEYS = new Set([
  'tier',
  'runtime',
  'image_ref',
  'scb_grant_profiles',
  'required_capabilities',
])
const ACCESS_KEYS = new Set([
  'workspace',
  'network',
  'allowed_hosts',
  'credentials',
  'scopes',
])
const PRE_STEP_KEYS = new Set([
  'id',
  'command',
  'credentials',
  'coverage_file',
  'continue_on_nonzero',
  'skip_agent_if_exit_zero',
  'timeout_ms',
])
const POST_STEP_KEYS = new Set([
  'id',
  'command',
  'credentials',
  'run_if',
  'continue_on_nonzero',
  'timeout_ms',
])
const AGENT_KEYS = new Set(['prompt_file', 'prompt', 'can_propose_plans'])

export interface ParseAutomationTomlOptions {
  readonly source: AutomationSource
  readonly filePath: string
  readonly repoRoot?: string | undefined
  readonly readPromptFile?:
    | ((promptFile: string) => Promise<string>)
    | undefined
}

/**
 * Parse, normalize (`snake_case -> camelCase`), strictly validate, and compute
 * the canonical RFC 8785 JCS `definitionDigest` for an automation TOML file.
 */
export async function parseAutomationToml(
  tomlText: string,
  opts: ParseAutomationTomlOptions,
): Promise<NormalizedAutomationDefinition> {
  const raw = parseToml(tomlText) as Record<string, unknown>
  assertAllowedKeys(raw, TOP_KEYS, 'automation TOML')

  if (raw.schema !== 1) {
    throw new Error(
      `Unsupported automation schema "${String(raw.schema)}" (expected 1).`,
    )
  }
  const slug = reqString(raw, 'slug', 'automation')
  if (!isValidAutomationSlug(slug)) {
    throw new Error(
      `Invalid automation slug "${slug}": must be lowercase ASCII kebab-case (1..64 chars).`,
    )
  }
  const expectedFile = `${slug}.toml`
  const baseName = opts.filePath.split(/[/\\]/).pop()
  if (baseName !== undefined && baseName !== expectedFile) {
    throw new Error(
      `Automation slug "${slug}" must match filename "${expectedFile}" (got "${baseName}").`,
    )
  }

  const project = reqString(raw, 'project', 'automation')
  const title = optString(raw, 'title', 'automation') ?? slug
  const rawCoord = optString(raw, 'coordination', 'automation')
  const coordination: AutomationCoordination =
    rawCoord === undefined
      ? opts.source === 'local'
        ? 'local'
        : 'board'
      : rawCoord === 'local' || rawCoord === 'board'
        ? rawCoord
        : (() => {
            throw new Error(
              `Invalid coordination "${rawCoord}" (expected "local" or "board").`,
            )
          })()

  // [schedule]
  const schedTbl = asTable(raw.schedule, '[schedule]')
  assertAllowedKeys(schedTbl, SCHEDULE_KEYS, '[schedule]')
  const cron = validateCronExpression(reqString(schedTbl, 'cron', '[schedule]'))
  const timezone = reqString(schedTbl, 'timezone', '[schedule]')
  validateIanaTimezone(timezone)
  const missedWindow =
    optString(schedTbl, 'missed_window', '[schedule]') ?? 'skip'
  const missedWindowMs = parseMissedWindowMs(missedWindow)
  const schedule: AutomationScheduleConfig = {
    cron,
    timezone,
    missedWindow,
    missedWindowMs,
  }

  // [policy]
  const policyTbl =
    raw.policy === undefined ? {} : asTable(raw.policy, '[policy]')
  assertAllowedKeys(policyTbl, POLICY_KEYS, '[policy]')
  const interactiveApproval =
    optString(policyTbl, 'interactive_approval', '[policy]') ?? 'deny'
  if (interactiveApproval !== 'deny') {
    throw new Error(
      `[policy].interactive_approval must be "deny" for unattended automations (got "${interactiveApproval}").`,
    )
  }
  let maxTurns: number | undefined
  if (policyTbl.max_turns !== undefined) {
    if (
      typeof policyTbl.max_turns !== 'number' ||
      !Number.isInteger(policyTbl.max_turns) ||
      policyTbl.max_turns < 1
    ) {
      throw new Error('[policy].max_turns must be a positive integer.')
    }
    maxTurns = policyTbl.max_turns
  }
  let maxBudgetUsd: number | undefined
  if (policyTbl.max_budget_usd !== undefined) {
    if (
      typeof policyTbl.max_budget_usd !== 'number' ||
      !Number.isFinite(policyTbl.max_budget_usd) ||
      policyTbl.max_budget_usd <= 0
    ) {
      throw new Error('[policy].max_budget_usd must be a positive number.')
    }
    maxBudgetUsd = policyTbl.max_budget_usd
  }
  const policy: AutomationPolicyConfig = {
    interactiveApproval: 'deny',
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    ...(maxBudgetUsd !== undefined ? { maxBudgetUsd } : {}),
  }

  // [enforcement]
  const enfTbl = asTable(raw.enforcement, '[enforcement]')
  const tier = reqString(enfTbl, 'tier', '[enforcement]')
  let normalizedEnforcementInput: unknown
  if (tier === 'host-narrowed') {
    assertAllowedKeys(
      enfTbl,
      HOST_NARROWED_TOML_KEYS,
      '[enforcement] (host-narrowed)',
    )
    normalizedEnforcementInput = {
      tier: 'host-narrowed',
      colleague: reqString(enfTbl, 'colleague', '[enforcement]'),
      workspaceMode:
        optString(enfTbl, 'workspace_mode', '[enforcement]') ?? 'worktree',
      ...(enfTbl.allowed_tools !== undefined
        ? {
            allowedTools: optStringArray(
              enfTbl,
              'allowed_tools',
              '[enforcement]',
            ),
          }
        : {}),
      ...(enfTbl.codex_sandbox !== undefined
        ? {
            codexSandbox: optString(enfTbl, 'codex_sandbox', '[enforcement]'),
          }
        : {}),
      narrowingNotice:
        optString(enfTbl, 'narrowing_notice', '[enforcement]') ??
        DEFAULT_HOST_NARROWED_NOTICE,
    }
  } else if (tier === 'browser-origin') {
    assertAllowedKeys(
      enfTbl,
      BROWSER_ORIGIN_TOML_KEYS,
      '[enforcement] (browser-origin)',
    )
    normalizedEnforcementInput = {
      tier: 'browser-origin',
      persona: reqString(enfTbl, 'persona', '[enforcement]'),
      allowedOrigins:
        optStringArray(enfTbl, 'allowed_origins', '[enforcement]') ?? [],
      interactiveHandoff:
        optString(enfTbl, 'interactive_handoff', '[enforcement]') ?? 'deny',
    }
  } else if (tier === 'scb-sandbox') {
    assertAllowedKeys(
      enfTbl,
      SCB_SANDBOX_TOML_KEYS,
      '[enforcement] (scb-sandbox)',
    )
    normalizedEnforcementInput = {
      tier: 'scb-sandbox',
      runtime: optString(enfTbl, 'runtime', '[enforcement]') ?? 'guest-sandbox',
      imageRef: reqString(enfTbl, 'image_ref', '[enforcement]'),
      scbGrantProfiles:
        optStringArray(enfTbl, 'scb_grant_profiles', '[enforcement]') ?? [],
      requiredCapabilities:
        optStringArray(enfTbl, 'required_capabilities', '[enforcement]') ?? [],
    }
  } else {
    throw new Error(
      `Invalid [enforcement].tier "${tier}" (expected "host-narrowed", "browser-origin", or "scb-sandbox").`,
    )
  }
  const enforcement = validatePlanEnforcementSpec(normalizedEnforcementInput)
  if (typeof enforcement === 'string') {
    throw new Error(`Invalid [enforcement]: ${enforcement}`)
  }

  // [access]
  const accTbl = asTable(raw.access, '[access]')
  assertAllowedKeys(accTbl, ACCESS_KEYS, '[access]')
  const normalizedAccessInput = {
    workspace: optString(accTbl, 'workspace', '[access]') ?? 'none',
    network: optString(accTbl, 'network', '[access]') ?? 'none',
    ...(accTbl.allowed_hosts !== undefined
      ? { allowedHosts: optStringArray(accTbl, 'allowed_hosts', '[access]') }
      : {}),
    credentials: optStringArray(accTbl, 'credentials', '[access]') ?? [],
    ...(accTbl.scopes !== undefined
      ? { scopes: optStringArray(accTbl, 'scopes', '[access]') }
      : {}),
  }
  const access = validatePlanAccessSpec(normalizedAccessInput)
  if (typeof access === 'string') {
    throw new Error(`Invalid [access]: ${access}`)
  }
  const allowedAccessCredentials = new Set(access.credentials)

  // [[inputs]]
  const inputs: AutomationInputConfig[] = []
  if (raw.inputs !== undefined) {
    if (!Array.isArray(raw.inputs)) {
      throw new Error('[[inputs]] must be an array of tables.')
    }
    const seenInputIds = new Set<string>()
    for (const item of raw.inputs) {
      const inp = asTable(item, '[[inputs]]')
      assertAllowedKeys(inp, INPUT_KEYS, '[[inputs]]')
      const id = reqString(inp, 'id', '[[inputs]]')
      if (seenInputIds.has(id)) {
        throw new Error(`Duplicate input id "${id}".`)
      }
      seenInputIds.add(id)
      const label = optString(inp, 'label', '[[inputs]]')
      const rawOnMissing =
        optString(inp, 'on_missing', '[[inputs]]') ?? 'required'
      if (rawOnMissing !== 'required' && rawOnMissing !== 'optional') {
        throw new Error(
          `input "${id}".on_missing must be "required" or "optional" (got "${rawOnMissing}").`,
        )
      }
      const needs = optStringArray(inp, 'needs', '[[inputs]]')
      assertDeclaredCredentialsSubset(
        needs,
        allowedAccessCredentials,
        `input "${id}".needs`,
      )
      inputs.push({
        id,
        ...(label !== undefined ? { label } : {}),
        onMissing: rawOnMissing,
        ...(needs !== undefined && needs.length > 0 ? { needs } : {}),
      })
    }
  }

  // [[pre_steps]]
  const preSteps: AutomationPreStepConfig[] = []
  const seenStepIds = new Set<string>()
  if (raw.pre_steps !== undefined) {
    if (!Array.isArray(raw.pre_steps)) {
      throw new Error('[[pre_steps]] must be an array of tables.')
    }
    for (const item of raw.pre_steps) {
      const st = asTable(item, '[[pre_steps]]')
      assertAllowedKeys(st, PRE_STEP_KEYS, '[[pre_steps]]')
      const id = reqString(st, 'id', '[[pre_steps]]')
      if (seenStepIds.has(id)) {
        throw new Error(`Duplicate step id "${id}".`)
      }
      seenStepIds.add(id)
      const command = optStringArray(st, 'command', '[[pre_steps]]')
      if (!command || command.length === 0) {
        throw new Error(
          `pre_step "${id}" requires a non-empty command argv array.`,
        )
      }
      const credentials = optStringArray(st, 'credentials', '[[pre_steps]]')
      assertDeclaredCredentialsSubset(
        credentials,
        allowedAccessCredentials,
        `pre_step "${id}".credentials`,
      )
      const coverageFile = optString(st, 'coverage_file', '[[pre_steps]]')
      if (coverageFile !== undefined) {
        await assertContainedCoverageFile(coverageFile, id, opts.repoRoot)
      }
      if (
        st.continue_on_nonzero !== undefined &&
        typeof st.continue_on_nonzero !== 'boolean'
      ) {
        throw new Error(
          `pre_step "${id}".continue_on_nonzero must be a boolean.`,
        )
      }
      if (
        st.skip_agent_if_exit_zero !== undefined &&
        typeof st.skip_agent_if_exit_zero !== 'boolean'
      ) {
        throw new Error(
          `pre_step "${id}".skip_agent_if_exit_zero must be a boolean.`,
        )
      }
      if (
        st.timeout_ms !== undefined &&
        (typeof st.timeout_ms !== 'number' ||
          !Number.isInteger(st.timeout_ms) ||
          st.timeout_ms < 1000)
      ) {
        throw new Error(
          `pre_step "${id}".timeout_ms must be an integer >= 1000.`,
        )
      }
      preSteps.push({
        id,
        command,
        ...(credentials !== undefined && credentials.length > 0
          ? { credentials }
          : {}),
        ...(coverageFile !== undefined ? { coverageFile } : {}),
        ...(st.continue_on_nonzero !== undefined
          ? { continueOnNonzero: st.continue_on_nonzero }
          : {}),
        ...(st.skip_agent_if_exit_zero !== undefined
          ? { skipAgentIfExitZero: st.skip_agent_if_exit_zero }
          : {}),
        ...(st.timeout_ms !== undefined ? { timeoutMs: st.timeout_ms } : {}),
      })
    }
  }

  // [[post_steps]]
  const postSteps: AutomationPostStepConfig[] = []
  if (raw.post_steps !== undefined) {
    if (!Array.isArray(raw.post_steps)) {
      throw new Error('[[post_steps]] must be an array of tables.')
    }
    for (const item of raw.post_steps) {
      const st = asTable(item, '[[post_steps]]')
      assertAllowedKeys(st, POST_STEP_KEYS, '[[post_steps]]')
      const id = reqString(st, 'id', '[[post_steps]]')
      if (seenStepIds.has(id)) {
        throw new Error(`Duplicate step id "${id}".`)
      }
      seenStepIds.add(id)
      const command = optStringArray(st, 'command', '[[post_steps]]')
      if (!command || command.length === 0) {
        throw new Error(
          `post_step "${id}" requires a non-empty command argv array.`,
        )
      }
      const credentials = optStringArray(st, 'credentials', '[[post_steps]]')
      assertDeclaredCredentialsSubset(
        credentials,
        allowedAccessCredentials,
        `post_step "${id}".credentials`,
      )
      const rawRunIf = optString(st, 'run_if', '[[post_steps]]') ?? 'agent_ok'
      if (rawRunIf !== 'agent_ok' && rawRunIf !== 'always') {
        throw new Error(
          `post_step "${id}".run_if must be "agent_ok" or "always" (got "${rawRunIf}").`,
        )
      }
      if (
        st.continue_on_nonzero !== undefined &&
        typeof st.continue_on_nonzero !== 'boolean'
      ) {
        throw new Error(
          `post_step "${id}".continue_on_nonzero must be a boolean.`,
        )
      }
      if (
        st.timeout_ms !== undefined &&
        (typeof st.timeout_ms !== 'number' ||
          !Number.isInteger(st.timeout_ms) ||
          st.timeout_ms < 1000)
      ) {
        throw new Error(
          `post_step "${id}".timeout_ms must be an integer >= 1000.`,
        )
      }
      postSteps.push({
        id,
        command,
        ...(credentials !== undefined && credentials.length > 0
          ? { credentials }
          : {}),
        runIf: rawRunIf,
        ...(st.continue_on_nonzero !== undefined
          ? { continueOnNonzero: st.continue_on_nonzero }
          : {}),
        ...(st.timeout_ms !== undefined ? { timeoutMs: st.timeout_ms } : {}),
      })
    }
  }

  // [agent]
  let agent: AutomationAgentConfig | undefined
  if (raw.agent !== undefined) {
    const agTbl = asTable(raw.agent, '[agent]')
    assertAllowedKeys(agTbl, AGENT_KEYS, '[agent]')
    const promptFile = optString(agTbl, 'prompt_file', '[agent]')
    const inlinePrompt = optString(agTbl, 'prompt', '[agent]')
    if (promptFile !== undefined && inlinePrompt !== undefined) {
      throw new Error(
        '[agent] must specify either prompt_file or prompt, not both.',
      )
    }
    if (promptFile === undefined && inlinePrompt === undefined) {
      throw new Error('[agent] requires either prompt_file or prompt.')
    }
    if (
      agTbl.can_propose_plans !== undefined &&
      typeof agTbl.can_propose_plans !== 'boolean'
    ) {
      throw new Error('[agent].can_propose_plans must be a boolean.')
    }
    const canProposePlans =
      typeof agTbl.can_propose_plans === 'boolean'
        ? agTbl.can_propose_plans
        : false
    let promptText: string
    if (promptFile !== undefined) {
      if (opts.readPromptFile) {
        promptText = await opts.readPromptFile(promptFile)
      } else {
        const rootDir =
          opts.source === 'repository'
            ? (opts.repoRoot ?? dirname(opts.filePath))
            : dirname(opts.filePath)
        promptText = await readContainedPromptFile(rootDir, promptFile)
      }
    } else {
      promptText = inlinePrompt!
    }
    agent = {
      ...(promptFile !== undefined ? { promptFile } : {}),
      promptText,
      canProposePlans,
    }
  }

  // Canonical JCS digest payload (excludes local `enabled` toggle; includes prompt bytes).
  const digestPayload: Record<string, unknown> = {
    schema: 1,
    slug,
    project,
    coordination,
    schedule: {
      cron: schedule.cron,
      timezone: schedule.timezone,
      missedWindow: schedule.missedWindow,
    },
    policy,
    ...(inputs.length > 0 ? { inputs } : {}),
    preSteps,
    ...(postSteps.length > 0 ? { postSteps } : {}),
    access,
    enforcement,
    ...(agent !== undefined
      ? {
          agent: {
            ...(agent.promptFile !== undefined
              ? { promptFile: agent.promptFile }
              : {}),
            promptText: agent.promptText,
            canProposePlans: agent.canProposePlans,
          },
        }
      : {}),
  }

  const definitionDigest = await computePlanDefinitionDigest(digestPayload)
  const templateId = `tpl:${opts.source}:${slug}`

  return {
    schema: 1,
    slug,
    title,
    project,
    source: opts.source,
    coordination,
    filePath: opts.filePath,
    ...(opts.repoRoot !== undefined ? { repoRoot: opts.repoRoot } : {}),
    schedule,
    policy,
    enforcement,
    access,
    inputs,
    preSteps,
    postSteps,
    ...(agent !== undefined ? { agent } : {}),
    definitionDigest,
    templateId,
  }
}

const APPROVAL_SHA256_RE = /^[0-9a-f]{64}$/
const APPROVAL_ISO_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/
const VALID_SURFACES = new Set<PlanConfirmationSurface>([
  'workbench-local',
  'inspector-local',
  'cli-local',
])

function validatePlanApprovalRecord(
  key: string,
  raw: unknown,
  path: string,
): PlanApprovalRecord {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error(`Malformed approval record "${key}" in ${path}.`)
  }
  const r = raw as Record<string, unknown>
  if (
    typeof r.templateId !== 'string' ||
    r.templateId.trim().length === 0 ||
    typeof r.slug !== 'string' ||
    r.slug !== key ||
    !isValidAutomationSlug(r.slug) ||
    (r.source !== 'local' && r.source !== 'repository') ||
    typeof r.enabled !== 'boolean' ||
    (r.state !== 'approved' && r.state !== 'revoked') ||
    typeof r.approvedDigest !== 'string' ||
    !APPROVAL_SHA256_RE.test(r.approvedDigest) ||
    typeof r.approvedAt !== 'string' ||
    !APPROVAL_ISO_RE.test(r.approvedAt) ||
    typeof r.approvedBySurface !== 'string' ||
    !VALID_SURFACES.has(r.approvedBySurface as PlanConfirmationSurface) ||
    typeof r.stateSeq !== 'number' ||
    !Number.isInteger(r.stateSeq) ||
    r.stateSeq < 1 ||
    typeof r.updatedAt !== 'string' ||
    !APPROVAL_ISO_RE.test(r.updatedAt)
  ) {
    throw new Error(`Invalid fields in approval record "${key}" in ${path}.`)
  }
  if (
    r.revokedBySurface !== undefined &&
    (typeof r.revokedBySurface !== 'string' ||
      !VALID_SURFACES.has(r.revokedBySurface as PlanConfirmationSurface))
  ) {
    throw new Error(
      `Invalid revokedBySurface in approval record "${key}" in ${path}.`,
    )
  }
  return {
    templateId: r.templateId,
    slug: r.slug,
    source: r.source,
    enabled: r.enabled,
    state: r.state,
    approvedDigest: r.approvedDigest,
    approvedAt: r.approvedAt,
    approvedBySurface: r.approvedBySurface as PlanConfirmationSurface,
    stateSeq: r.stateSeq,
    updatedAt: r.updatedAt,
    ...(r.revokedBySurface !== undefined
      ? { revokedBySurface: r.revokedBySurface as PlanConfirmationSurface }
      : {}),
  }
}

export async function loadPlanApprovalsStore(
  configPath?: string,
): Promise<PlanApprovalsStore> {
  const path = resolvePlanApprovalsPath(configPath)
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { schema: 1, approvals: Object.create(null) }
    }
    throw err
  }
  const parsed = JSON.parse(raw) as unknown
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    (parsed as { schema?: unknown }).schema !== 1 ||
    typeof (parsed as { approvals?: unknown }).approvals !== 'object' ||
    (parsed as { approvals?: unknown }).approvals === null ||
    Array.isArray((parsed as { approvals?: unknown }).approvals)
  ) {
    throw new Error(`Malformed plan-approvals.json at ${path}.`)
  }
  const rawApprovals = (parsed as { approvals: Record<string, unknown> })
    .approvals
  const approvals: Record<string, PlanApprovalRecord> = Object.create(null)
  for (const [key, val] of Object.entries(rawApprovals)) {
    approvals[key] = validatePlanApprovalRecord(key, val, path)
  }
  return { schema: 1, approvals }
}

async function listTomlFiles(dir: string): Promise<readonly string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter((e) => e.isFile() && e.name.endsWith('.toml'))
      .map((e) => join(dir, e.name))
      .sort()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return []
    }
    throw err
  }
}

function buildEditHintPath(def: NormalizedAutomationDefinition): string {
  if (def.source === 'repository' && def.repoRoot) {
    const rel = relative(def.repoRoot, def.filePath)
    return rel.split(sep).join('/')
  }
  return def.filePath
}

export async function discoverAutomations(opts: {
  readonly configPath?: string | undefined
  readonly targetsConfig?: TargetsConfig | undefined
  readonly machineId: string
  readonly nowIso?: string | undefined
}): Promise<AutomationDiscoveryResult> {
  const approvalsPath = resolvePlanApprovalsPath(opts.configPath)
  const approvalsStore = await loadPlanApprovalsStore(opts.configPath)
  const localDir = resolveAutomationsDir(opts.configPath)
  const nowIso = opts.nowIso ?? new Date().toISOString()

  const candidates: Array<{
    readonly filePath: string
    readonly source: AutomationSource
    readonly repoRoot?: string | undefined
  }> = []

  for (const filePath of await listTomlFiles(localDir)) {
    candidates.push({ filePath, source: 'local' })
  }

  const automations: DiscoveredAutomation[] = []
  const diagnostics: AutomationDiscoveryDiagnostic[] = []
  const seenWorkspaces = new Set<string>()
  for (const policy of opts.targetsConfig?.projects ?? []) {
    if (!policy.workspace) continue
    const normalizedRoot = resolve(policy.workspace)
    if (seenWorkspaces.has(normalizedRoot)) continue
    seenWorkspaces.add(normalizedRoot)
    const repoAutoDir = join(normalizedRoot, '.glade', 'automations')
    let realRoot: string
    let realAutoDir: string
    try {
      realRoot = await realpath(normalizedRoot)
      realAutoDir = await realpath(repoAutoDir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
      diagnostics.push({
        filePath: repoAutoDir,
        source: 'repository',
        message: err instanceof Error ? err.message : String(err),
      })
      continue
    }
    const relAuto = relative(realRoot, realAutoDir)
    if (
      relAuto.startsWith('..') ||
      isAbsolute(relAuto) ||
      realAutoDir === realRoot
    ) {
      diagnostics.push({
        filePath: repoAutoDir,
        source: 'repository',
        message: `Repository automations directory "${repoAutoDir}" resolves outside workspace root "${normalizedRoot}".`,
      })
      continue
    }
    for (const filePath of await listTomlFiles(realAutoDir)) {
      candidates.push({
        filePath,
        source: 'repository',
        repoRoot: realRoot,
      })
    }
  }

  const seenSlugs = new Set<string>()

  for (const candidate of candidates) {
    try {
      const tomlText = await readFile(candidate.filePath, 'utf8')
      const definition = await parseAutomationToml(tomlText, {
        source: candidate.source,
        filePath: candidate.filePath,
        repoRoot: candidate.repoRoot,
      })
      if (seenSlugs.has(definition.slug)) {
        diagnostics.push({
          filePath: candidate.filePath,
          source: candidate.source,
          message: `Duplicate automation slug "${definition.slug}" ignored (already loaded).`,
        })
        continue
      }
      seenSlugs.add(definition.slug)

      const rawRecord = Object.hasOwn(approvalsStore.approvals, definition.slug)
        ? approvalsStore.approvals[definition.slug]
        : undefined
      const record =
        rawRecord !== undefined &&
        rawRecord.source === definition.source &&
        rawRecord.templateId === definition.templateId
          ? rawRecord
          : undefined
      const digestMatches =
        record !== undefined &&
        verifyPlanDigest(record.approvedDigest, definition.definitionDigest)
      const approvalState: PlanTemplateState =
        record === undefined
          ? 'pending'
          : record.state === 'approved' && digestMatches
            ? 'approved'
            : record.state === 'revoked' && digestMatches
              ? 'revoked'
              : 'pending'
      const enabled = approvalState === 'approved' ? record!.enabled : false

      const tierInfo =
        approvalState === 'pending'
          ? classifyTemplateApprovalTier({
              source: definition.source,
              hasPriorApproval: record !== undefined,
              enabled: record?.enabled ?? false,
              previousState: record?.state,
            })
          : undefined

      const capabilities: AutomationCapabilities = {
        canRunNow: approvalState === 'approved',
        canToggleEnabled: approvalState === 'approved',
        canApproveLocally: true,
        canEditScheduleInUi: false,
        editHintPath: buildEditHintPath(definition),
      }

      const stateSeq =
        approvalState === 'pending'
          ? (record?.stateSeq ?? 0) + 1
          : (record?.stateSeq ?? 1)

      const template: GladePlanTemplateV1 = {
        templateId: definition.templateId,
        machineId: opts.machineId,
        slug: definition.slug,
        title: definition.title,
        project: definition.project,
        source: definition.source,
        coordination: definition.coordination,
        enabled,
        state: approvalState,
        stateSeq,
        definitionDigest: definition.definitionDigest,
        scheduleSummary: `${definition.schedule.cron} (${definition.schedule.timezone})`,
        access: definition.access,
        enforcement: definition.enforcement,
        capabilities,
        updatedAt: record?.updatedAt ?? nowIso,
      }

      automations.push({
        definition,
        ...(record !== undefined ? { approvalRecord: record } : {}),
        approvalState,
        enabled,
        ...(tierInfo !== undefined
          ? {
              attentionTier: tierInfo.tier,
              approvalReason: tierInfo.approvalReason,
            }
          : {}),
        ...(approvalState === 'pending' && record !== undefined
          ? { previousApprovedDigest: record.approvedDigest }
          : {}),
        template,
      })
    } catch (err) {
      diagnostics.push({
        filePath: candidate.filePath,
        source: candidate.source,
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  return { automations, diagnostics, approvalsPath }
}

// ---------------------------------------------------------------------------
// Authoritative local approval mutations via `glade-worker config plan-*`
// ---------------------------------------------------------------------------

export interface PlanApprovalMutationResult {
  readonly path: string
  readonly record: PlanApprovalRecord
}

async function resolveWorkerBin(opts: {
  readonly binaryPath?: string | undefined
  readonly binaryOptions?: ResolveGladeWorkerBinaryOptions | undefined
}): Promise<string> {
  if (opts.binaryPath) return opts.binaryPath
  const resolved = await resolveGladeWorkerBinary(opts.binaryOptions)
  if (!resolved) {
    throw new Error(
      'Unable to locate glade-worker binary required for authoritative plan-approvals.json mutation.',
    )
  }
  return resolved
}

function rethrowPlanConfigError(err: unknown, subcommand: string): never {
  const e = err as { stderr?: string; message?: string }
  const detail = e.stderr?.trim() || e.message || String(err)
  throw new Error(`glade-worker config ${subcommand} failed: ${detail}`)
}

export async function approvePlanTemplateViaWorker(opts: {
  readonly configPath?: string | undefined
  readonly templateId: string
  readonly slug: string
  readonly source: AutomationSource
  readonly digest: string
  readonly surface: PlanConfirmationSurface
  readonly enabled?: boolean | undefined
  readonly binaryPath?: string | undefined
  readonly binaryOptions?: ResolveGladeWorkerBinaryOptions | undefined
}): Promise<PlanApprovalMutationResult> {
  const path = resolveTargetsTomlPath(opts.configPath)
  const workerBin = await resolveWorkerBin(opts)
  const args = [
    'config',
    'plan-approve',
    '--config',
    path,
    '--template-id',
    opts.templateId,
    '--slug',
    opts.slug,
    '--source',
    opts.source,
    '--digest',
    opts.digest,
    '--surface',
    opts.surface,
  ]
  if (opts.enabled !== undefined) {
    args.push('--enabled', opts.enabled ? 'true' : 'false')
  }
  args.push('--json')
  try {
    const { stdout } = await execFileAsync(workerBin, args, {
      windowsHide: true,
    })
    return JSON.parse(stdout) as PlanApprovalMutationResult
  } catch (err) {
    rethrowPlanConfigError(err, 'plan-approve')
  }
}

export async function togglePlanAutomationViaWorker(opts: {
  readonly configPath?: string | undefined
  readonly slug: string
  readonly enabled: boolean
  readonly binaryPath?: string | undefined
  readonly binaryOptions?: ResolveGladeWorkerBinaryOptions | undefined
}): Promise<PlanApprovalMutationResult> {
  const path = resolveTargetsTomlPath(opts.configPath)
  const workerBin = await resolveWorkerBin(opts)
  const args = [
    'config',
    'plan-toggle',
    '--config',
    path,
    '--slug',
    opts.slug,
    '--enabled',
    opts.enabled ? 'true' : 'false',
    '--json',
  ]
  try {
    const { stdout } = await execFileAsync(workerBin, args, {
      windowsHide: true,
    })
    return JSON.parse(stdout) as PlanApprovalMutationResult
  } catch (err) {
    rethrowPlanConfigError(err, 'plan-toggle')
  }
}

export async function revokePlanTemplateViaWorker(opts: {
  readonly configPath?: string | undefined
  readonly slug: string
  readonly surface: PlanConfirmationSurface
  readonly binaryPath?: string | undefined
  readonly binaryOptions?: ResolveGladeWorkerBinaryOptions | undefined
}): Promise<PlanApprovalMutationResult> {
  const path = resolveTargetsTomlPath(opts.configPath)
  const workerBin = await resolveWorkerBin(opts)
  const args = [
    'config',
    'plan-revoke',
    '--config',
    path,
    '--slug',
    opts.slug,
    '--surface',
    opts.surface,
    '--json',
  ]
  try {
    const { stdout } = await execFileAsync(workerBin, args, {
      windowsHide: true,
    })
    return JSON.parse(stdout) as PlanApprovalMutationResult
  } catch (err) {
    rethrowPlanConfigError(err, 'plan-revoke')
  }
}
