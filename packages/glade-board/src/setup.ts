import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Board } from '@vercel/board'
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml'
import {
  publishBoardProjectPolicy,
  readBoardProjectPolicies,
} from './policies.ts'
import {
  isMissingTargetsConfigError,
  matchesProjectPattern,
  resolveTargetsTomlPath,
  type BillingDomain,
  type ProjectPolicy,
  type PublishPolicy,
} from './targets.ts'
import { resolveGladeWorkerBinary } from './worker-bin.ts'

const execFileAsync = promisify(execFile)

/**
 * Parse a Git remote URL (SSH, HTTPS, or ssh://) into a normalized `org/repo`
 * project identifier. Returns `undefined` for non-`org/repo` remotes.
 */
export function parseGitRemoteProject(remoteUrl: string): string | undefined {
  const trimmed = remoteUrl.trim().replace(/\/+$/, '')
  if (!trimmed) return undefined
  let pathPart: string | undefined
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      pathPart = new URL(trimmed).pathname.replace(/^\/+/, '')
    } catch {
      return undefined
    }
  } else {
    // SCP-like syntax: git@github.com:org/repo.git
    const colon = trimmed.indexOf(':')
    if (colon !== -1 && !trimmed.slice(0, colon).includes('/')) {
      pathPart = trimmed.slice(colon + 1).replace(/^\/+/, '')
    }
  }
  if (!pathPart) return undefined
  const withoutGit = pathPart.replace(/\.git$/i, '')
  const segments = withoutGit.split('/').filter(Boolean)
  if (segments.length < 2) return undefined
  // Take the last two segments (handles nested GitLab groups or standard org/repo).
  return `${segments[segments.length - 2]!}/${segments[segments.length - 1]!}`
}

export interface DetectedGitProject {
  readonly repoRoot: string
  readonly project?: string | undefined
}

/**
 * Detect the enclosing Git repository root and `org/repo` identifier from
 * `origin` (falling back to the first configured remote) for `cwd`.
 */
export async function detectGitProject(
  cwd: string = process.cwd(),
): Promise<DetectedGitProject | null> {
  try {
    const { stdout: topRaw } = await execFileAsync(
      'git',
      ['rev-parse', '--show-toplevel'],
      { cwd, windowsHide: true },
    )
    const repoRoot = resolve(topRaw.trim())
    if (!repoRoot) return null
    let project: string | undefined
    try {
      const { stdout: urlRaw } = await execFileAsync(
        'git',
        ['remote', 'get-url', 'origin'],
        { cwd: repoRoot, windowsHide: true },
      )
      project = parseGitRemoteProject(urlRaw)
    } catch {
      // No `origin` remote; try the first available remote if any.
      try {
        const { stdout: remotesRaw } = await execFileAsync('git', ['remote'], {
          cwd: repoRoot,
          windowsHide: true,
        })
        const first = remotesRaw
          .split(/\r?\n/)
          .map((s) => s.trim())
          .find(Boolean)
        if (first) {
          const { stdout: urlRaw } = await execFileAsync(
            'git',
            ['remote', 'get-url', first],
            { cwd: repoRoot, windowsHide: true },
          )
          project = parseGitRemoteProject(urlRaw)
        }
      } catch {
        // Repo has no remotes; still return repoRoot.
      }
    }
    return { repoRoot, ...(project ? { project } : {}) }
  } catch {
    return null
  }
}

/**
 * Find the most specific matching billing policy for `pattern` in a list of
 * existing local or Board-synced project policies (exact match first, then
 * longest matching wildcard prefix).
 */
export function findMatchingProjectPolicy(
  policies: readonly ProjectPolicy[],
  pattern: string,
): ProjectPolicy | undefined {
  const exact = policies.find((p) => p.pattern === pattern)
  if (exact) return exact
  return policies
    .filter(
      (p) =>
        p.pattern.endsWith('*') && matchesProjectPattern(pattern, p.pattern),
    )
    .sort((a, b) => b.pattern.length - a.pattern.length)[0]
}

export interface ProjectAddResolutionInput {
  readonly explicitPattern?: string | undefined
  readonly explicitWorkspace?: string | undefined
  readonly allowedFlag?: string | undefined
  readonly preferFlag?: string | undefined
  readonly personalFlag?: boolean | undefined
  readonly workFlag?: boolean | undefined
  readonly bothFlag?: boolean | undefined
  readonly detectedGit?: DetectedGitProject | null | undefined
  readonly localPolicies?: readonly ProjectPolicy[] | undefined
  readonly boardPolicies?: readonly ProjectPolicy[] | undefined
}

export type ProjectAddResolution =
  | {
      readonly ok: true
      readonly pattern: string
      readonly allowedDomains: readonly BillingDomain[]
      readonly preferDomain: BillingDomain
      readonly workspace?: string | undefined
      readonly billingSource: 'flags' | 'local' | 'board'
      /** True when the billing rule should be synced to `delegation/policies`. */
      readonly shouldSyncPolicy: boolean
    }
  | {
      readonly ok: false
      readonly needsDomainChoice?: boolean | undefined
      readonly pattern?: string | undefined
      readonly workspace?: string | undefined
      readonly message: string
    }

/**
 * Resolve `glade-board project add` inputs with minimal ceremony:
 * - Infers `pattern` (`org/repo`) and `workspace` from the enclosing Git repo
 *   when omitted.
 * - Accepts `--personal`, `--work`, or `--both` shorthand in addition to
 *   explicit `--allowed` / `--prefer`.
 * - When billing flags are omitted (e.g. connecting a repo on a second
 *   machine), inherits the matching Board-synced or local billing policy.
 */
export function resolveProjectAddArgs(
  input: ProjectAddResolutionInput,
): ProjectAddResolution {
  const pattern = input.explicitPattern ?? input.detectedGit?.project
  if (!pattern) {
    return {
      ok: false,
      message:
        'Could not detect an org/repo from Git origin. Run inside a Git checkout with a remote, or pass <org/repo> explicitly (for example: glade-board project add example/app --personal).',
    }
  }

  // Only default `workspace` to the detected repo root for concrete repo
  // entries (or when the user omitted the pattern while standing in that repo),
  // never attaching a single directory to an org-wide `org/*` wildcard.
  const workspace =
    input.explicitWorkspace ??
    (!pattern.endsWith('*') ? input.detectedGit?.repoRoot : undefined)

  const shorthandCount =
    (input.personalFlag ? 1 : 0) +
    (input.workFlag ? 1 : 0) +
    (input.bothFlag ? 1 : 0)
  if (shorthandCount > 1) {
    return {
      ok: false,
      message: 'Pass at most one of --personal, --work, or --both.',
    }
  }
  if (shorthandCount === 1 && input.allowedFlag !== undefined) {
    return {
      ok: false,
      message:
        'Combine either --personal/--work/--both or --allowed, not both.',
    }
  }

  let allowedDomains: readonly BillingDomain[] | undefined
  let preferDomain: BillingDomain | undefined
  let billingSource: 'flags' | 'local' | 'board' | undefined

  if (input.personalFlag) {
    allowedDomains = ['personal']
    preferDomain = 'personal'
    billingSource = 'flags'
  } else if (input.workFlag) {
    allowedDomains = ['work']
    preferDomain = 'work'
    billingSource = 'flags'
  } else if (input.bothFlag) {
    allowedDomains = ['personal', 'work']
    preferDomain = 'personal'
    billingSource = 'flags'
  } else if (input.allowedFlag !== undefined) {
    const rawTokens = input.allowedFlag
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0)
    const parsed = rawTokens.filter(
      (s): s is BillingDomain => s === 'work' || s === 'personal',
    )
    if (parsed.length === 0 || parsed.length !== rawTokens.length) {
      return {
        ok: false,
        message: `Invalid --allowed "${input.allowedFlag}": must be a comma-separated list of "work" and/or "personal".`,
      }
    }
    allowedDomains = parsed
    billingSource = 'flags'
  }

  if (input.preferFlag !== undefined) {
    if (input.preferFlag !== 'personal' && input.preferFlag !== 'work') {
      return {
        ok: false,
        message: `Invalid --prefer "${input.preferFlag}": must be "work" or "personal".`,
      }
    }
    preferDomain = input.preferFlag
  }

  if (!allowedDomains) {
    // Inherit from an already-synced Board policy first, or existing local policy.
    const fromBoard = findMatchingProjectPolicy(
      input.boardPolicies ?? [],
      pattern,
    )
    const fromLocal = findMatchingProjectPolicy(
      input.localPolicies ?? [],
      pattern,
    )
    const inherited = fromBoard ?? fromLocal
    if (inherited) {
      allowedDomains = inherited.allowedDomains
      preferDomain = preferDomain ?? inherited.preferDomain
      billingSource = fromBoard ? 'board' : 'local'
    } else if (preferDomain) {
      // `--prefer personal` alone is unambiguous enough to allow that domain.
      allowedDomains = [preferDomain]
      billingSource = 'flags'
    } else {
      return {
        ok: false,
        needsDomainChoice: true,
        pattern,
        ...(workspace ? { workspace } : {}),
        message: `No billing policy exists yet for "${pattern}". Pass --personal, --work, or --both (for example: glade-board project add --personal).`,
      }
    }
  }

  const finalPrefer = preferDomain ?? allowedDomains[0]!
  if (!allowedDomains.includes(finalPrefer)) {
    return {
      ok: false,
      message: `Invalid --prefer "${finalPrefer}": must be included in allowed domains (${allowedDomains.join(',')}).`,
    }
  }

  return {
    ok: true,
    pattern,
    allowedDomains,
    preferDomain: finalPrefer,
    ...(workspace ? { workspace } : {}),
    billingSource: billingSource!,
    shouldSyncPolicy: billingSource === 'flags',
  }
}

export interface ParsedDelegateArgs {
  readonly project?: string | undefined
  readonly colleague?: string | undefined
  readonly summary?: string | undefined
  readonly summaryFile?: string | undefined
}

export interface DelegateFlagSpec {
  readonly flag: string
  readonly takesValue: boolean
  readonly usage: string
}

export const DELEGATE_FLAG_SPECS: readonly DelegateFlagSpec[] = [
  { flag: '--project', takesValue: true, usage: '[--project <org/repo>]' },
  { flag: '--colleague', takesValue: true, usage: '[--colleague <name>]' },
  { flag: '--summary', takesValue: true, usage: '[--summary <text>]' },
  {
    flag: '--summary-file',
    takesValue: true,
    usage: '[--summary-file <path>]',
  },
  { flag: '--workspace', takesValue: true, usage: '[--workspace <path>]' },
  {
    flag: '--workspace-mode',
    takesValue: true,
    usage: '[--workspace-mode required|none|worktree]',
  },
  { flag: '--revision', takesValue: true, usage: '[--revision <oid>]' },
  { flag: '--dirty', takesValue: false, usage: '[--dirty]' },
  { flag: '--tracked-only', takesValue: false, usage: '[--tracked-only]' },
  { flag: '--repo', takesValue: true, usage: '[--repo <path>]' },
  { flag: '--machine', takesValue: true, usage: '[--machine <id>]' },
  { flag: '--host', takesValue: true, usage: '[--host <host>]' },
  { flag: '--model', takesValue: true, usage: '[--model <model>]' },
  { flag: '--account', takesValue: true, usage: '[--account <account>]' },
  {
    flag: '--assignment-id',
    takesValue: true,
    usage: '[--assignment-id <id>]',
  },
  {
    flag: '--reviewer',
    takesValue: true,
    usage: '[--reviewer human|coordinator]',
  },
  {
    flag: '--origin-kind',
    takesValue: true,
    usage: '[--origin-kind human|agent]',
  },
  { flag: '--origin-host', takesValue: true, usage: '[--origin-host <host>]' },
  {
    flag: '--origin-session',
    takesValue: true,
    usage: '[--origin-session <id>]',
  },
  {
    flag: '--origin-label',
    takesValue: true,
    usage: '[--origin-label <text>]',
  },
  { flag: '--dir', takesValue: true, usage: '[--dir <home>]' },
  { flag: '--config', takesValue: true, usage: '[--config <path>]' },
  { flag: '--binary', takesValue: true, usage: '[--binary <path>]' },
  { flag: '--json', takesValue: false, usage: '[--json]' },
] as const

const DELEGATE_VALUE_FLAGS = new Set(
  DELEGATE_FLAG_SPECS.filter((s) => s.takesValue).map((s) => s.flag),
)

const DELEGATE_BOOLEAN_FLAGS = new Set(
  DELEGATE_FLAG_SPECS.filter((s) => !s.takesValue).map((s) => s.flag),
)

/** Render canonical `glade-board delegate` usage from the single flag spec. */
export function formatDelegateUsage(): string {
  const flagList = DELEGATE_FLAG_SPECS.map((s) => s.usage).join(' ')
  return `glade-board delegate [<target> "<summary>"] ${flagList}`
}

/**
 * Parse `glade-board delegate` arguments, supporting both explicit flags and
 * concise positional shorthand (`glade-board delegate <target> "<summary>"`).
 * Rejects unknown `--*` flags fail-closed so typos like `--reviwer` cannot
 * silently alter review or provenance defaults.
 */
export function parseDelegateCliArgs(
  subArgs: readonly string[],
  detectedProject?: string | undefined,
): ParsedDelegateArgs {
  const positionals: string[] = []
  let project: string | undefined
  let colleague: string | undefined
  let summary: string | undefined
  let summaryFile: string | undefined

  for (let i = 0; i < subArgs.length; i += 1) {
    const arg = subArgs[i]!
    if (DELEGATE_VALUE_FLAGS.has(arg)) {
      const next = subArgs[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`Flag "${arg}" requires a value.`)
      }
      if (arg === '--project') project = next
      else if (arg === '--colleague') colleague = next
      else if (arg === '--summary') summary = next
      else if (arg === '--summary-file') summaryFile = next
      i += 1
      continue
    }
    if (DELEGATE_BOOLEAN_FLAGS.has(arg)) continue
    if (arg.startsWith('--')) {
      throw new Error(
        `Unknown flag "${arg}" for "glade-board delegate". Usage: ${formatDelegateUsage()}`,
      )
    }
    positionals.push(arg)
  }

  if (!colleague && positionals.length > 0) {
    colleague = positionals.shift()
  }
  if (!summary && !summaryFile && positionals.length > 0) {
    summary = positionals.join(' ')
  }

  return {
    project: project ?? detectedProject,
    colleague,
    summary,
    summaryFile,
  }
}

async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const tmpPath = `${path}.tmp-${process.pid}-${randomUUID()}`
  await writeFile(tmpPath, content, { mode: 0o600 })
  await rename(tmpPath, path)
}

// Keep sample rules local: their presence enables fail-closed resolution for
// unlisted projects, including explicit target names, on a fresh machine.
const starterWorkPattern = 'example-work/*'
const starterOssPattern = 'example-oss/*'

export async function seedBoardProjectPolicies(
  board: Board,
  projects: readonly ProjectPolicy[],
): Promise<void> {
  const candidates = projects.filter(
    (p) => p.pattern !== starterWorkPattern && p.pattern !== starterOssPattern,
  )
  if (!candidates.length) return
  const existing = new Set(
    (await readBoardProjectPolicies(board)).map((p) => p.pattern),
  )
  for (const { pattern, allowedDomains, preferDomain } of candidates) {
    if (!existing.has(pattern)) {
      await publishBoardProjectPolicy(board, {
        pattern,
        allowedDomains,
        preferDomain,
      })
    }
  }
}

export function starterTargetsToml(): string {
  return `# Machine-local agent-delegation & glade-board configuration
# Generated by \`glade-board init\`. Edit freely or update rules with:
#   glade-board project add <org/*|org/repo> --allowed <domains> --prefer <domain> [--workspace <path>]

# --- Work targets (prefer editor AHP host) ---
[targets.work-reviewer]
backend = "ahp"
domain = "work"
model = "provider/frontier-model"
reasoning = "high"
provider = "copilotcli"

# --- Personal targets ---
[targets.personal-claude]
backend = "claude"
domain = "personal"
model = "claude-opus-4-6"

[targets.personal-gemini]
backend = "google"
domain = "personal"
model = "gemini-2.5-pro"

[targets.personal-codex]
backend = "codex"
domain = "personal"
model = "gpt-5.3-codex"

# --- Role aliases (resolved via each project's prefer_domain) ---
[aliases.reviewer]
work = "work-reviewer"
personal = "personal-claude"

# --- Project domain policies (fail-closed for unlisted repos) ---
[projects."${starterWorkPattern}"]
allowed_domains = ["work"]
prefer_domain = "work"

[projects."${starterOssPattern}"]
allowed_domains = ["personal", "work"]
prefer_domain = "personal"
`
}

async function runWorkerConfig(
  args: readonly string[],
): Promise<string | null> {
  let workerBin: string
  try {
    workerBin = await resolveGladeWorkerBinary()
  } catch (err) {
    // Explicit override failures (broken GLADE_WORKER_BIN / AGENT_DELEGATION_BIN)
    // must fail closed rather than silently dropping to the TS fallback writer.
    if (
      process.env.GLADE_WORKER_BIN?.trim() ||
      process.env.AGENT_DELEGATION_BIN?.trim()
    ) {
      throw err
    }
    return null
  }
  try {
    const { stdout } = await execFileAsync(workerBin, ['config', ...args], {
      windowsHide: true,
    })
    return stdout
  } catch (err) {
    const stderr =
      typeof (err as { readonly stderr?: unknown }).stderr === 'string'
        ? (err as { readonly stderr: string }).stderr.trim()
        : ''
    if (stderr.length > 0) {
      throw new Error(stderr)
    }
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`glade-worker config ${args[0] ?? ''} failed: ${detail}`)
  }
}

export async function initTargetsToml(opts: {
  readonly configPath?: string | undefined
  readonly force?: boolean | undefined
}): Promise<{ readonly path: string; readonly created: boolean }> {
  const path = resolveTargetsTomlPath(opts.configPath)
  const workerOut = await runWorkerConfig([
    'init',
    '--config',
    path,
    ...(opts.force ? ['--force'] : []),
    '--json',
  ])
  if (workerOut !== null) {
    return JSON.parse(workerOut) as {
      readonly path: string
      readonly created: boolean
    }
  }
  if (!opts.force) {
    try {
      await readFile(path, 'utf8')
      return { path, created: false }
    } catch (err) {
      if (!isMissingTargetsConfigError(err)) {
        throw err
      }
    }
  }
  await writeAtomic(path, starterTargetsToml())
  return { path, created: true }
}

export async function setBoardConnection(opts: {
  readonly configPath?: string | undefined
  readonly name?: string | undefined
  readonly team?: string | undefined
  readonly url?: string | undefined
}): Promise<string> {
  const path = resolveTargetsTomlPath(opts.configPath)
  const workerArgs: string[] = ['set-board', '--config', path, '--json']
  if (opts.name !== undefined) workerArgs.push('--name', opts.name)
  if (opts.team !== undefined) workerArgs.push('--team', opts.team)
  if (opts.url !== undefined) workerArgs.push('--url', opts.url)
  const workerOut = await runWorkerConfig(workerArgs)
  if (workerOut !== null) {
    return (JSON.parse(workerOut) as { readonly path: string }).path
  }
  let raw = ''
  try {
    raw = await readFile(path, 'utf8')
  } catch (err) {
    if (!isMissingTargetsConfigError(err)) {
      throw err
    }
    raw = starterTargetsToml()
  }
  const parsed = parseToml(raw) as Record<string, unknown>
  const existing = parsed.board
  const board: Record<string, unknown> =
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...existing }
      : {}
  // A name-only update keeps the endpoint. Supplying a new connection
  // replaces the old team/URL pair as before.
  if (opts.team || opts.url || opts.name === undefined) {
    delete board.team
    delete board.url
    if (opts.team) board.team = opts.team
    if (opts.url) board.url = opts.url
  }
  if (opts.name !== undefined) board.name = opts.name
  if (Object.keys(board).length > 0) {
    parsed.board = board
  } else {
    delete parsed.board
  }
  await writeAtomic(path, `${stringifyToml(parsed)}\n`)
  return path
}

export interface AlignmentResult {
  readonly changed: boolean
  readonly renames: readonly { readonly from: string; readonly to: string }[]
  readonly addedAliases: readonly string[]
}

/**
 * Automatically normalize legacy or machine-drifted personal target names
 * (e.g. a lone `claude` target named `fable` → `personal-claude`, or a `google`
 * target named `personal-neon` → `personal-gemini`) and ensure standard role
 * aliases (`[aliases.claude]`, `[aliases.fable]`, `[aliases.neon]`,
 * `[aliases.astra]`) exist so Mac and Windows share one colleague vocabulary
 * without manual TOML editing.
 */
export async function alignTargetsToml(opts: {
  readonly configPath?: string | undefined
}): Promise<AlignmentResult> {
  const path = resolveTargetsTomlPath(opts.configPath)
  const workerOut = await runWorkerConfig(['align', '--config', path, '--json'])
  if (workerOut !== null) {
    return JSON.parse(workerOut) as AlignmentResult
  }
  let raw = ''
  try {
    raw = await readFile(path, 'utf8')
  } catch {
    return { changed: false, renames: [], addedAliases: [] }
  }

  const parsed = parseToml(raw) as Record<string, unknown>
  const targets =
    typeof parsed.targets === 'object' &&
    parsed.targets !== null &&
    !Array.isArray(parsed.targets)
      ? ({ ...(parsed.targets as Record<string, unknown>) } as Record<
          string,
          Record<string, unknown>
        >)
      : {}

  const renames: { readonly from: string; readonly to: string }[] = []

  const maybeRename = (
    backend: string,
    canonicalName: string,
    domain: 'personal' | 'work',
  ) => {
    if (targets[canonicalName]) return
    const candidates = Object.entries(targets).filter(
      ([name, entry]) =>
        entry?.backend === backend &&
        !name.startsWith('work-') &&
        name !== canonicalName,
    )
    if (candidates.length === 1) {
      const [oldName, entry] = candidates[0]!
      delete targets[oldName]
      targets[canonicalName] = { ...entry, domain: entry.domain ?? domain }
      renames.push({ from: oldName, to: canonicalName })
    }
  }

  maybeRename('claude', 'personal-claude', 'personal')
  maybeRename('google', 'personal-gemini', 'personal')
  maybeRename('codex', 'personal-astra', 'personal')

  const aliases =
    typeof parsed.aliases === 'object' &&
    parsed.aliases !== null &&
    !Array.isArray(parsed.aliases)
      ? ({ ...(parsed.aliases as Record<string, unknown>) } as Record<
          string,
          Record<string, unknown>
        >)
      : {}

  const defaultAliases: Record<string, { work: string; personal: string }> = {
    astra: { work: 'work-astra', personal: 'personal-astra' },
    neon: { work: 'work-neon', personal: 'personal-gemini' },
    fable: { work: 'work-fable', personal: 'personal-claude' },
    claude: { work: 'work-fable', personal: 'personal-claude' },
  }

  const addedAliases: string[] = []
  for (const [alias, mapping] of Object.entries(defaultAliases)) {
    if (!aliases[alias]) {
      aliases[alias] = mapping
      addedAliases.push(alias)
    }
  }

  const changed = renames.length > 0 || addedAliases.length > 0
  if (changed) {
    parsed.targets = targets
    parsed.aliases = aliases
    await writeAtomic(path, `${stringifyToml(parsed)}\n`)
  }
  return { changed, renames, addedAliases }
}

export async function addProjectPolicy(opts: {
  readonly configPath?: string | undefined
  readonly pattern: string
  readonly allowedDomains: readonly BillingDomain[]
  readonly preferDomain: BillingDomain
  readonly workspace?: string | undefined
  readonly repo?: string | undefined
  readonly publish?: PublishPolicy | undefined
  readonly defaultColleague?: string | undefined
  readonly allowedColleagues?: readonly string[] | undefined
}): Promise<string> {
  const path = resolveTargetsTomlPath(opts.configPath)
  const workerArgs: string[] = [
    'project-add',
    '--config',
    path,
    '--name',
    opts.pattern,
    '--allowed',
    opts.allowedDomains.join(','),
    '--prefer',
    opts.preferDomain,
    '--json',
  ]
  if (opts.workspace !== undefined) {
    workerArgs.push('--workspace', opts.workspace)
  }
  if (opts.repo !== undefined) {
    workerArgs.push('--repo', opts.repo)
  }
  if (opts.publish !== undefined) {
    workerArgs.push('--publish', opts.publish)
  }
  if (opts.defaultColleague !== undefined) {
    workerArgs.push('--default-colleague', opts.defaultColleague)
  }
  if (opts.allowedColleagues) {
    for (const c of opts.allowedColleagues) {
      workerArgs.push('--allowed-colleague', c)
    }
  }
  const workerOut = await runWorkerConfig(workerArgs)
  if (workerOut !== null) {
    return (JSON.parse(workerOut) as { readonly path: string }).path
  }
  let raw = ''
  try {
    raw = await readFile(path, 'utf8')
  } catch (err) {
    if (!isMissingTargetsConfigError(err)) {
      throw err
    }
    raw = starterTargetsToml()
  }

  const parsed = parseToml(raw) as Record<string, unknown>
  const projects =
    typeof parsed.projects === 'object' &&
    parsed.projects !== null &&
    !Array.isArray(parsed.projects)
      ? ({ ...(parsed.projects as Record<string, unknown>) } as Record<
          string,
          unknown
        >)
      : {}

  const existing =
    typeof projects[opts.pattern] === 'object' &&
    projects[opts.pattern] !== null &&
    !Array.isArray(projects[opts.pattern])
      ? (projects[opts.pattern] as Record<string, unknown>)
      : {}

  const nextEntry: Record<string, unknown> = {
    ...existing,
    allowed_domains: [...opts.allowedDomains],
    prefer_domain: opts.preferDomain,
  }
  if (opts.workspace !== undefined) {
    nextEntry.workspace = opts.workspace
  }
  if (opts.repo !== undefined) {
    nextEntry.repo = opts.repo
  }
  if (opts.publish !== undefined) {
    nextEntry.publish = opts.publish
  }
  if (opts.defaultColleague !== undefined) {
    nextEntry.default_colleague = opts.defaultColleague
  }
  if (opts.allowedColleagues && opts.allowedColleagues.length > 0) {
    nextEntry.allowed_colleagues = [...opts.allowedColleagues]
  }
  projects[opts.pattern] = nextEntry
  parsed.projects = projects

  await writeAtomic(path, `${stringifyToml(parsed)}\n`)
  return path
}
