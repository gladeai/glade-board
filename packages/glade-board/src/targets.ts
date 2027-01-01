import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type {
  BrowserDownloadPolicy,
  BrowserProfileTier,
  DesktopSurface,
} from '@gladeai/glade-board-protocol/desktop'
import {
  resolveGladeWorkerBinary,
  type ResolveGladeWorkerBinaryOptions,
} from './worker-bin.ts'

const execFileAsync = promisify(execFile)

export type TargetBackend = 'ahp' | 'claude' | 'google' | 'codex'
export type BillingDomain = 'work' | 'personal'

export interface SavedAssignmentTarget {
  readonly kind: 'saved_assignment'
  readonly name: string
  readonly backend: TargetBackend
  readonly domain?: BillingDomain | undefined
  readonly concurrency?: number | undefined
  readonly configPath: string
  readonly receiptPath: string
}

export interface TargetObserved {
  readonly model: string
  readonly reasoning?: string | undefined
  readonly at: string
  readonly bestFor?: readonly string[] | undefined
  readonly strengths?: readonly string[] | undefined
  readonly cautions?: readonly string[] | undefined
  readonly evidence?: readonly string[] | undefined
}

export type ObservationStatus =
  | 'current'
  | 'aging'
  | 'model_changed'
  | 'reasoning_changed'

export interface ColleagueTarget {
  readonly kind: 'colleague'
  readonly name: string
  readonly backend: TargetBackend
  readonly domain?: BillingDomain | undefined
  readonly concurrency?: number | undefined
  readonly model?: string | undefined
  readonly reasoning?: string | undefined
  readonly observed?: TargetObserved | undefined
  readonly observationStatus?: ObservationStatus | undefined
  readonly account?: string | undefined
  readonly authMethod?: string | undefined
  readonly codexHome?: string | undefined
  readonly projects?: readonly string[] | undefined
  readonly profile?: string | undefined
  readonly code?: string | undefined
  readonly userDataDir?: string | undefined
  readonly provider?: string | undefined
  readonly autoApprove?: 'default' | 'assisted' | 'autoApprove' | undefined
}

export type DelegationTarget = SavedAssignmentTarget | ColleagueTarget

export type PublishPolicy = 'never' | 'on-request'

export interface ProjectPolicy {
  readonly pattern: string
  readonly allowedDomains: readonly BillingDomain[]
  readonly preferDomain: BillingDomain
  readonly workspace?: string | undefined
  readonly publish?: PublishPolicy | undefined
  readonly repo?: string | undefined
  readonly defaultColleague?: string | undefined
  readonly allowedColleagues?: readonly string[] | undefined
}

export interface AliasMapping {
  readonly alias: string
  readonly work?: string | undefined
  readonly personal?: string | undefined
}

export interface BoardConnectionConfig {
  readonly name?: string | undefined
  readonly team?: string | undefined
  readonly url?: string | undefined
}

export interface SessionSharingConfig {
  readonly share: 'off' | 'summaries' | 'transcripts'
  readonly agentReads?: 'off' | 'summaries' | 'transcripts' | undefined
}

export type DesktopMode = 'off' | 'browser' | 'desktop'
export type DesktopConfirmationMode = 'local-only'

export interface DesktopProfileRule {
  readonly project: string
  readonly profile: string
}

export interface DesktopStandingGrant {
  readonly id: string
  readonly project: string
  readonly profile?: string | undefined
  readonly surface: DesktopSurface
  readonly profileTier: BrowserProfileTier
  readonly allowedOrigins: readonly string[]
  readonly handoffOrigins?: readonly string[] | undefined
  readonly downloadPolicy?: BrowserDownloadPolicy | undefined
  readonly ttlSeconds?: number | undefined
}

export interface DesktopConfig {
  readonly mode: DesktopMode
  readonly confirmation: DesktopConfirmationMode
  readonly defaultGrantTtlSeconds: number
  readonly profileRoot: string
  readonly extraDeniedOrigins: readonly string[]
  readonly profileRules: readonly DesktopProfileRule[]
  readonly standingGrants: readonly DesktopStandingGrant[]
}

export interface PlansUsageGateConfig {
  readonly maxTurnsPerRun?: number | undefined
  readonly maxBudgetUsdPerRun?: number | undefined
  readonly dailyBudgetUsdPerAutomation?: number | undefined
  readonly dailyBudgetUsdGlobal?: number | undefined
  readonly weeklyBudgetUsdGlobal?: number | undefined
  readonly maxTokensDailyGlobal?: number | undefined
  readonly maxRepeatedToolCalls?: number | undefined
}

export interface CredentialGrantConfig {
  readonly probe?: readonly string[] | undefined
  readonly reconnectUrl?: string | undefined
  readonly reconnectCommand?: string | undefined
  readonly preserveEnv?: readonly string[] | undefined
}

export interface CredentialBindingConfig {
  readonly grant?: string | undefined
  readonly probe?: readonly string[] | undefined
  readonly reconnectUrl?: string | undefined
  readonly reconnectCommand?: string | undefined
  readonly preserveEnv?: readonly string[] | undefined
}

export interface TargetsConfig {
  readonly board?: BoardConnectionConfig | undefined
  readonly sessions?: SessionSharingConfig | undefined
  readonly desktop?: DesktopConfig | undefined
  readonly plans?: PlansUsageGateConfig | undefined
  readonly grants?: Readonly<Record<string, CredentialGrantConfig>> | undefined
  readonly credentials?:
    | Readonly<Record<string, CredentialBindingConfig>>
    | undefined
  readonly targets: readonly DelegationTarget[]
  readonly aliases: readonly AliasMapping[]
  readonly projects: readonly ProjectPolicy[]
}

export type ResolvedColleagueSelection =
  | {
      readonly ok: true
      readonly targetName: string
      readonly resolvedViaAlias: boolean
      readonly domain?: BillingDomain | undefined
      readonly policy?: ProjectPolicy | undefined
    }
  | {
      readonly ok: false
      readonly code: 'unlisted_project' | 'domain_not_allowed' | 'unknown_alias'
      readonly message: string
      readonly remediation: string
    }

export interface LoadTargetsConfigOptions {
  readonly binaryPath?: string | undefined
  readonly binaryOptions?: ResolveGladeWorkerBinaryOptions | undefined
}

export function resolveTargetsTomlPath(explicitPath?: string): string {
  if (explicitPath) return explicitPath
  if (process.env.AGENT_DELEGATION_CONFIG) {
    return process.env.AGENT_DELEGATION_CONFIG
  }
  if (process.platform === 'win32') {
    return join(
      process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'),
      'agent-delegation',
      'targets.toml',
    )
  }
  return join(
    process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
    'agent-delegation',
    'targets.toml',
  )
}

function parseDomain(v: unknown): BillingDomain | undefined {
  return v === 'work' || v === 'personal' ? v : undefined
}

/**
 * Billing-domain classification for presentation and local worker checks.
 * Explicit `domain` always takes precedence over `work-` / `personal-` name
 * prefixes; authoritative colleague/alias policy resolution is delegated to
 * `glade-worker config resolve --json`.
 */
export function classifyTargetDomain(target: {
  readonly name: string
  readonly domain?: string | undefined
}): BillingDomain | undefined {
  const explicit = parseDomain(target.domain)
  if (explicit) return explicit
  if (target.name.startsWith('work-')) return 'work'
  if (target.name.startsWith('personal-')) return 'personal'
  return undefined
}

async function resolveAuthoritativeWorkerBinary(
  opts?: LoadTargetsConfigOptions,
): Promise<string> {
  try {
    return await resolveGladeWorkerBinary({
      ...opts?.binaryOptions,
      ...(opts?.binaryPath ? { explicitPath: opts.binaryPath } : {}),
    })
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(
      `glade-worker native binary is required as the authoritative targets.toml config/policy resolver: ${detail}`,
    )
  }
}

export function isMissingTargetsConfigError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as NodeJS.ErrnoException).code === 'ENOENT'
  )
}

function rethrowWorkerConfigError(err: unknown, action: string): never {
  const stderr =
    typeof (err as { readonly stderr?: unknown } | null)?.stderr === 'string'
      ? (err as { readonly stderr: string }).stderr.trim()
      : ''
  if (stderr.startsWith('ENOENT:')) {
    const enoent = new Error(stderr) as NodeJS.ErrnoException
    enoent.code = 'ENOENT'
    throw enoent
  }
  if (stderr.length > 0) {
    throw new Error(stderr)
  }
  const detail = err instanceof Error ? err.message : String(err)
  throw new Error(`glade-worker config ${action} failed: ${detail}`)
}

/**
 * Load and parse machine-local `targets.toml` strictly via the authoritative
 * `glade-worker config load --json` native CLI. Fails clearly if `glade-worker`
 * is unavailable rather than falling back to a divergent TS parser.
 */
export async function loadTargetsConfig(
  explicitPath?: string,
  opts?: LoadTargetsConfigOptions,
): Promise<TargetsConfig> {
  const path = resolveTargetsTomlPath(explicitPath)
  const workerBin = await resolveAuthoritativeWorkerBinary(opts)
  try {
    const { stdout } = await execFileAsync(
      workerBin,
      ['config', 'load', '--config', path, '--json'],
      { windowsHide: true },
    )
    return JSON.parse(stdout) as TargetsConfig
  } catch (err) {
    rethrowWorkerConfigError(err, 'load')
  }
}

/**
 * Resolve a colleague or domain-aware alias against `targets.toml` (+ optional
 * Board-synced policies) strictly via the authoritative
 * `glade-worker config resolve --json` native CLI.
 */
export async function resolveColleagueViaWorker(opts: {
  readonly configPath?: string | undefined
  readonly project: string
  readonly colleague: string
  readonly boardPolicies?: readonly ProjectPolicy[] | undefined
  readonly binaryPath?: string | undefined
  readonly binaryOptions?: ResolveGladeWorkerBinaryOptions | undefined
}): Promise<ResolvedColleagueSelection> {
  const path = resolveTargetsTomlPath(opts.configPath)
  const workerBin = await resolveAuthoritativeWorkerBinary({
    binaryPath: opts.binaryPath,
    binaryOptions: opts.binaryOptions,
  })
  const args = [
    'config',
    'resolve',
    '--config',
    path,
    '--project',
    opts.project,
    '--colleague',
    opts.colleague,
    '--json',
  ]
  if (opts.boardPolicies && opts.boardPolicies.length > 0) {
    args.push('--board-policies-json', JSON.stringify(opts.boardPolicies))
  }
  try {
    const { stdout } = await execFileAsync(workerBin, args, {
      windowsHide: true,
    })
    return JSON.parse(stdout) as ResolvedColleagueSelection
  } catch (err) {
    rethrowWorkerConfigError(err, 'resolve')
  }
}

export interface AddDesktopStandingGrantResult {
  readonly path: string
  readonly id: string
  readonly project: string
  readonly profile?: string | undefined
  readonly allowedOrigins: readonly string[]
  readonly created: boolean
}

/**
 * Authoritatively persist canonical `browser-origin` allowed origins for a
 * project in `targets.toml` via `glade-worker config desktop-allow --json`.
 * Invoked only on explicit local human confirmation ("Approve & remember").
 */
export async function addDesktopStandingGrantViaWorker(opts: {
  readonly configPath?: string | undefined
  readonly project: string
  readonly origins: readonly string[]
  readonly profile?: string | undefined
  readonly id?: string | undefined
  readonly binaryPath?: string | undefined
  readonly binaryOptions?: ResolveGladeWorkerBinaryOptions | undefined
}): Promise<AddDesktopStandingGrantResult> {
  const path = resolveTargetsTomlPath(opts.configPath)
  const workerBin = await resolveAuthoritativeWorkerBinary({
    binaryPath: opts.binaryPath,
    binaryOptions: opts.binaryOptions,
  })
  const args = [
    'config',
    'desktop-allow',
    '--config',
    path,
    '--project',
    opts.project,
  ]
  for (const origin of opts.origins) {
    args.push('--origin', origin)
  }
  if (opts.profile && opts.profile.trim().length > 0) {
    args.push('--profile', opts.profile.trim())
  }
  if (opts.id && opts.id.trim().length > 0) {
    args.push('--id', opts.id.trim())
  }
  args.push('--json')
  try {
    const { stdout } = await execFileAsync(workerBin, args, {
      windowsHide: true,
    })
    return JSON.parse(stdout) as AddDesktopStandingGrantResult
  } catch (err) {
    rethrowWorkerConfigError(err, 'desktop-allow')
  }
}

export async function loadTargetsToml(
  explicitPath?: string,
  opts?: LoadTargetsConfigOptions,
): Promise<readonly DelegationTarget[]> {
  return (await loadTargetsConfig(explicitPath, opts)).targets
}

export function matchesProjectPattern(
  projectName: string,
  pattern: string,
): boolean {
  if (pattern === projectName) return true
  if (pattern.endsWith('*')) {
    const prefix = pattern.slice(0, -1)
    return projectName.startsWith(prefix)
  }
  return false
}

export function resolveProjectPolicy(
  config: TargetsConfig,
  projectName: string,
): ProjectPolicy | null {
  const exact = config.projects.find((p) => p.pattern === projectName)
  if (exact) return exact
  const globs = config.projects
    .filter(
      (p) =>
        p.pattern.endsWith('*') &&
        matchesProjectPattern(projectName, p.pattern),
    )
    .sort((a, b) => b.pattern.length - a.pattern.length)
  return globs[0] ?? null
}

/**
 * Resolve the most specific standing desktop grant matching `projectName`
 * (exact match beats wildcard `*`; longest wildcard prefix wins).
 */
export function resolveDesktopStandingGrant(
  desktop: DesktopConfig | undefined,
  projectName: string,
): DesktopStandingGrant | null {
  if (!desktop) return null
  const exact = desktop.standingGrants.find((g) => g.project === projectName)
  if (exact) return exact
  const globs = desktop.standingGrants
    .filter(
      (g) =>
        g.project.endsWith('*') &&
        matchesProjectPattern(projectName, g.project),
    )
    .sort((a, b) => b.project.length - a.project.length)
  return globs[0] ?? null
}

/**
 * Resolve the named browser persona for `projectName`: an explicit `profile`
 * on the matching standing grant takes precedence over the most specific
 * `[[desktop.profile_rules]]` entry; `null` signals per-project fallback.
 */
export function resolveDesktopPersona(
  desktop: DesktopConfig | undefined,
  projectName: string,
  standingGrant?: DesktopStandingGrant | null,
): string | null {
  if (!desktop) return null
  if (standingGrant?.profile) return standingGrant.profile
  const exact = desktop.profileRules.find((r) => r.project === projectName)
  if (exact) return exact.profile
  const globs = desktop.profileRules
    .filter(
      (r) =>
        r.project.endsWith('*') &&
        matchesProjectPattern(projectName, r.project),
    )
    .sort((a, b) => b.project.length - a.project.length)
  return globs[0]?.profile ?? null
}
