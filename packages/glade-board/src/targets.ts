import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { parse as parseToml } from 'smol-toml'
import { findWorkerBinarySync } from './worker-bin.ts'

const execFileAsync = promisify(execFile)

export type TargetBackend = 'ahp' | 'claude' | 'google' | 'codex'
export type BillingDomain = 'work' | 'personal'

export interface SavedAssignmentTarget {
  readonly kind: 'saved_assignment'
  readonly name: string
  readonly backend: TargetBackend
  readonly domain?: BillingDomain | undefined
  readonly configPath: string
  readonly receiptPath: string
}

export interface ColleagueTarget {
  readonly kind: 'colleague'
  readonly name: string
  readonly backend: TargetBackend
  readonly domain?: BillingDomain | undefined
  readonly model?: string | undefined
  readonly reasoning?: string | undefined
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
}

export interface TargetsConfig {
  readonly board?: BoardConnectionConfig | undefined
  readonly sessions?: SessionSharingConfig | undefined
  readonly targets: readonly DelegationTarget[]
  readonly aliases: readonly AliasMapping[]
  readonly projects: readonly ProjectPolicy[]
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

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

function asStringArray(v: unknown): readonly string[] | undefined {
  if (!Array.isArray(v)) return undefined
  return v.filter((x): x is string => typeof x === 'string' && x.length > 0)
}

function parseDomain(v: unknown): BillingDomain | undefined {
  return v === 'work' || v === 'personal' ? v : undefined
}

/**
 * Single authoritative billing-domain classification shared by coordinator
 * routing, worker authorization, and CLI presentation.
 *
 * Explicit `domain` always takes precedence over `work-` / `personal-` name
 * prefixes so an explicitly personal target named `work-example` is classified
 * consistently everywhere.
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

function parseBackend(v: unknown): TargetBackend | undefined {
  return v === 'ahp' || v === 'claude' || v === 'google' || v === 'codex'
    ? v
    : undefined
}

/**
 * Parse full `targets.toml` configuration using a real TOML parser (`smol-toml`):
 * - `[targets.<name>]` (saved assignments and colleague targets, including `codex` & `domain`)
 * - `[aliases.<name>]` (`work = "..."`, `personal = "..."`)
 * - `[projects."<org/*|org/repo>"]` (`allowed_domains`, `prefer_domain`, `workspace`)
 *
 * Fails closed on malformed TOML or invalid empty `allowed_domains` policies.
 */
export function parseTargetsConfig(source: string): TargetsConfig {
  const doc = asRecord(parseToml(source)) ?? {}

  const boardTable = asRecord(doc.board)
  const name = asString(boardTable?.name)?.trim()
  const board: BoardConnectionConfig | undefined = boardTable
    ? {
        ...(name ? { name } : {}),
        team: asString(boardTable.team),
        url: asString(boardTable.url),
      }
    : undefined

  const targets: DelegationTarget[] = []
  const targetsTable = asRecord(doc.targets)
  if (targetsTable) {
    for (const [name, rawEntry] of Object.entries(targetsTable)) {
      const fields = asRecord(rawEntry)
      if (!fields) continue
      const backend = parseBackend(fields.backend)
      if (!backend) continue
      const domain = parseDomain(fields.domain)
      const assignment = asRecord(fields.assignment)
      if (assignment) {
        const configPath = asString(assignment.config)
        const receiptPath = asString(assignment.receipt)
        if (configPath && receiptPath) {
          targets.push({
            kind: 'saved_assignment',
            name,
            backend,
            ...(domain ? { domain } : {}),
            configPath,
            receiptPath,
          })
        }
        continue
      }
      const autoApproveRaw = asString(fields.auto_approve)
      targets.push({
        kind: 'colleague',
        name,
        backend,
        ...(domain ? { domain } : {}),
        model: asString(fields.model),
        reasoning: asString(fields.reasoning),
        account: asString(fields.account),
        ...(asString(fields.auth_method)
          ? { authMethod: asString(fields.auth_method) }
          : {}),
        ...(asString(fields.codex_home)
          ? { codexHome: asString(fields.codex_home) }
          : {}),
        projects: asStringArray(fields.projects),
        profile: asString(fields.profile),
        code: asString(fields.code),
        userDataDir: asString(fields.user_data_dir),
        provider: asString(fields.provider),
        autoApprove:
          autoApproveRaw === 'default' ||
          autoApproveRaw === 'assisted' ||
          autoApproveRaw === 'autoApprove'
            ? autoApproveRaw
            : undefined,
      })
    }
  }

  const aliases: AliasMapping[] = []
  const aliasesTable = asRecord(doc.aliases)
  if (aliasesTable) {
    for (const [alias, rawEntry] of Object.entries(aliasesTable)) {
      const fields = asRecord(rawEntry)
      if (!fields) continue
      aliases.push({
        alias,
        work: asString(fields.work),
        personal: asString(fields.personal),
      })
    }
  }

  const projects: ProjectPolicy[] = []
  const projectsTable = asRecord(doc.projects)
  if (projectsTable) {
    for (const [pattern, rawEntry] of Object.entries(projectsTable)) {
      const fields = asRecord(rawEntry)
      if (!fields) continue
      const rawAllowed = Array.isArray(fields.allowed_domains)
        ? fields.allowed_domains
        : undefined
      if (rawAllowed === undefined || rawAllowed.length === 0) {
        throw new Error(
          `Invalid [projects."${pattern}"]: allowed_domains must be a non-empty array of "work" and/or "personal".`,
        )
      }
      const allowedDomains = rawAllowed.filter(
        (d): d is BillingDomain => d === 'work' || d === 'personal',
      )
      if (allowedDomains.length !== rawAllowed.length) {
        throw new Error(
          `Invalid [projects."${pattern}"]: allowed_domains may only contain "work" or "personal".`,
        )
      }
      const preferDomain =
        parseDomain(fields.prefer_domain) ?? allowedDomains[0]!
      if (!allowedDomains.includes(preferDomain)) {
        throw new Error(
          `Invalid [projects."${pattern}"]: prefer_domain "${preferDomain}" must be included in allowed_domains.`,
        )
      }
      const rawPublish = asString(fields.publish)
      let publish: PublishPolicy | undefined
      if (rawPublish !== undefined) {
        if (rawPublish !== 'never' && rawPublish !== 'on-request') {
          throw new Error(
            `Invalid [projects."${pattern}"]: publish must be "never" or "on-request".`,
          )
        }
        publish = rawPublish
      }
      const repo = asString(fields.repo)
      const defaultColleague = asString(fields.default_colleague)
      const allowedColleagues = asStringArray(fields.allowed_colleagues)
      projects.push({
        pattern,
        allowedDomains,
        preferDomain,
        workspace: asString(fields.workspace),
        ...(publish ? { publish } : {}),
        ...(repo ? { repo } : {}),
        ...(defaultColleague ? { defaultColleague } : {}),
        ...(allowedColleagues ? { allowedColleagues } : {}),
      })
    }
  }

  const sessionsTable = asRecord(doc.sessions)
  let sessions: SessionSharingConfig | undefined
  if (sessionsTable) {
    const shareRaw = asString(sessionsTable.share) ?? 'off'
    if (
      shareRaw !== 'off' &&
      shareRaw !== 'summaries' &&
      shareRaw !== 'transcripts'
    ) {
      throw new Error(
        `Invalid [sessions].share "${shareRaw}": expected "off", "summaries", or "transcripts".`,
      )
    }
    sessions = { share: shareRaw }
  }

  return {
    ...(board && (board.name || board.team || board.url) ? { board } : {}),
    ...(sessions ? { sessions } : {}),
    targets,
    aliases,
    projects,
  }
}

/**
 * Parse machine-local `~/.config/agent-delegation/targets.toml` cleanly,
 * returning only the `[targets.*]` entries (backwards-compatible helper).
 */
export function parseTargetsToml(source: string): readonly DelegationTarget[] {
  return parseTargetsConfig(source).targets
}

/**
 * Load and parse machine-local `targets.toml` via the authoritative
 * `glade-worker config load --json` CLI when the native binary is available,
 * falling back to local TOML parsing when running before a native build.
 */
export async function loadTargetsConfig(
  explicitPath?: string,
): Promise<TargetsConfig> {
  const path = resolveTargetsTomlPath(explicitPath)
  const workerBin = findWorkerBinarySync()
  if (workerBin) {
    try {
      const { stdout } = await execFileAsync(
        workerBin,
        ['config', 'load', '--config', path, '--json'],
        { windowsHide: true },
      )
      return JSON.parse(stdout) as TargetsConfig
    } catch (err) {
      const stderr =
        typeof (err as { readonly stderr?: unknown }).stderr === 'string'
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
      // If executing the binary itself failed (e.g. missing/unexecutable), fall through.
    }
  }
  const content = await readFile(path, 'utf8')
  return parseTargetsConfig(content)
}

/**
 * Resolve a colleague/alias against `targets.toml` (+ optional Board-synced
 * policies) via the authoritative `glade-worker config resolve --json` CLI.
 */
export async function resolveColleagueViaWorker(opts: {
  readonly configPath?: string | undefined
  readonly project: string
  readonly colleague: string
  readonly boardPolicies?: readonly ProjectPolicy[] | undefined
}): Promise<ResolvedColleagueSelection> {
  const path = resolveTargetsTomlPath(opts.configPath)
  const workerBin = findWorkerBinarySync()
  if (workerBin) {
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
      const stderr =
        typeof (err as { readonly stderr?: unknown }).stderr === 'string'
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
    }
  }
  const cfg = await loadTargetsConfig(path)
  const mergedProjects = opts.boardPolicies?.length
    ? [
        ...opts.boardPolicies.filter(
          (bp) => !cfg.projects.some((lp) => lp.pattern === bp.pattern),
        ),
        ...cfg.projects,
      ]
    : cfg.projects
  return resolveColleagueForProject(
    { ...cfg, projects: mergedProjects },
    opts.project,
    opts.colleague,
  )
}

export async function loadTargetsToml(
  explicitPath?: string,
): Promise<readonly DelegationTarget[]> {
  return (await loadTargetsConfig(explicitPath)).targets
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

export function resolveColleagueForProject(
  config: TargetsConfig,
  projectName: string,
  requestedColleague: string,
): ResolvedColleagueSelection {
  const hasProjectPolicies = config.projects.length > 0
  const policy = resolveProjectPolicy(config, projectName)
  const suggestedOrg = projectName.includes('/')
    ? `${projectName.split('/')[0]}/*`
    : projectName

  if (hasProjectPolicies && !policy) {
    return {
      ok: false,
      code: 'unlisted_project',
      message: `Project "${projectName}" is not listed in targets.toml [projects.*] policy (fail-closed).`,
      remediation: `Ask the user whether "${projectName}" is work or personal/OSS, then run: glade-board project add "${suggestedOrg}" --allowed personal,work --prefer personal (or --allowed work --prefer work)`,
    }
  }

  const aliasEntry = config.aliases.find((a) => a.alias === requestedColleague)
  if (aliasEntry) {
    // Domain-aware aliases must NEVER silently guess "work" when no project
    // policy exists (including when targets.toml has zero [projects.*] entries).
    if (!policy) {
      return {
        ok: false,
        code: 'unlisted_project',
        message: `Cannot resolve domain-aware alias "${requestedColleague}" for unclassified project "${projectName}" because no [projects.*] policy matches (fail-closed).`,
        remediation: `Classify "${projectName}" first with: glade-board project add "${suggestedOrg}" --allowed personal,work --prefer personal (or --allowed work --prefer work), or pass an explicit target name.`,
      }
    }
    const preferred = policy.preferDomain
    const candidate =
      aliasEntry[preferred] ??
      (policy.allowedDomains.includes('work') ? aliasEntry.work : undefined) ??
      (policy.allowedDomains.includes('personal')
        ? aliasEntry.personal
        : undefined)
    if (!candidate) {
      return {
        ok: false,
        code: 'unknown_alias',
        message: `Alias "${requestedColleague}" has no target mapped for allowed domains (${policy.allowedDomains.join(', ')}).`,
        remediation: `Add a mapping under [aliases.${requestedColleague}] in targets.toml or pass an explicit target name.`,
      }
    }
    const domain: BillingDomain =
      candidate === aliasEntry.personal ? 'personal' : 'work'
    if (!policy.allowedDomains.includes(domain)) {
      return {
        ok: false,
        code: 'domain_not_allowed',
        message: `Target "${candidate}" (${domain}) is not authorized for project "${projectName}" (allowed: ${policy.allowedDomains.join(', ')}).`,
        remediation: `Use a target in an allowed domain (${policy.allowedDomains.join(', ')}) or update policy with: glade-board project add "${policy.pattern}" --allowed ${[...policy.allowedDomains, domain].join(',')} --prefer ${policy.preferDomain}`,
      }
    }
    return {
      ok: true,
      targetName: candidate,
      resolvedViaAlias: true,
      domain,
      policy,
    }
  }

  const direct = config.targets.find((t) => t.name === requestedColleague)
  const inferredDomain = classifyTargetDomain({
    name: requestedColleague,
    domain: direct?.domain,
  })

  if (
    policy &&
    inferredDomain &&
    !policy.allowedDomains.includes(inferredDomain)
  ) {
    return {
      ok: false,
      code: 'domain_not_allowed',
      message: `Target "${requestedColleague}" (domain "${inferredDomain}") is not authorized for project "${projectName}" (allowed: ${policy.allowedDomains.join(', ')}).`,
      remediation: `Pick a target in ${policy.allowedDomains.join('/')} or update policy via: glade-board project add "${projectName}" --allowed ${[...policy.allowedDomains, inferredDomain].join(',')} --prefer ${policy.preferDomain}`,
    }
  }

  return {
    ok: true,
    targetName: requestedColleague,
    resolvedViaAlias: false,
    domain: inferredDomain,
    policy: policy ?? undefined,
  }
}
