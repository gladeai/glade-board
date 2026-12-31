import { DELEGATE_FLAG_SPECS, formatDelegateUsage } from './setup.ts'

export type CliHelpTopic =
  | 'setup'
  | 'update'
  | 'fleet'
  | 'fleet update'
  | 'fleet status'
  | 'up'
  | 'status'
  | 'logs'
  | 'stop'
  | 'init'
  | 'project'
  | 'project add'
  | 'targets'
  | 'worker'
  | 'delegate'
  | 'inspect'
  | 'cancel'
  | 'review'
  | 'unblock'
  | 'fetch'
  | 'publish'
  | 'handoff'
  | 'plan'
  | 'gc'
  | 'desktop-shim'
  | 'desktop-mcp'
  | 'mcp'

interface CommandHelpSpec {
  readonly usage: string | (() => string)
  readonly summary: string
  readonly options?: readonly string[]
  readonly valueFlags: ReadonlySet<string>
  readonly showInGlobalHelp?: boolean
}

const COMMON_CONTEXT_VALUE_FLAGS = ['--dir', '--config', '--binary'] as const

const DELEGATE_VALUE_FLAGS = new Set(
  DELEGATE_FLAG_SPECS.filter((spec) => spec.takesValue).map(
    (spec) => spec.flag,
  ),
)

const FLEET_UPDATE_VALUE_FLAGS = new Set([
  '--version',
  '--machine',
  '--timeout',
  '--dir',
  '--config',
])

const FLEET_STATUS_VALUE_FLAGS = new Set(['--dir', '--config'])

const PROJECT_ADD_VALUE_FLAGS = new Set([
  ...COMMON_CONTEXT_VALUE_FLAGS,
  '--allowed',
  '--prefer',
  '--workspace',
])

const COMMAND_HELP_SPECS: Readonly<Record<CliHelpTopic, CommandHelpSpec>> = {
  setup: {
    usage:
      'setup [--name <label>] [--team <slug>] [--local] [--no-service] [--config <path>]',
    summary:
      'One-command machine setup: verify managed glade-board install, save [board] team, register schemas, and install login service',
    valueFlags: new Set([...COMMON_CONTEXT_VALUE_FLAGS, '--name', '--team']),
    showInGlobalHelp: true,
  },
  update: {
    usage:
      'update [--version <x.y.z>] [--allow-downgrade] [--no-service] [--dir <home>]',
    summary:
      'Install the latest (or a specific) self-contained GitHub Release into the managed install and restart the login service onto it',
    valueFlags: new Set([
      ...COMMON_CONTEXT_VALUE_FLAGS,
      '--version',
      '--release-base-url',
    ]),
    showInGlobalHelp: true,
  },
  fleet: {
    usage:
      'fleet update [--version <x.y.z>] [--machine <id>...] [--wait] [--timeout <sec>] [--json] [--config <path>]\n  glade-board fleet status <threadId> [--json] [--config <path>]',
    summary:
      'Coordinate owner-authenticated fleet updates and inspect per-machine rollout status on the Board',
    options: [
      'Subcommands:',
      '  update    Post an owner-authenticated fleet update directive and optionally watch rollout',
      '  status    Show per-machine rollout status for a fleet update thread',
    ],
    valueFlags: new Set(['--dir', '--config']),
    showInGlobalHelp: false,
  },
  'fleet update': {
    usage:
      'fleet update [--version <x.y.z>] [--machine <id>...] [--wait] [--timeout <sec>] [--json] [--config <path>]',
    summary:
      'Post an owner-authenticated fleet update directive on the Board and optionally watch per-machine rollout status',
    options: [
      'Options:',
      '  --version <x.y.z>  Target glade-board version (defaults to latest GitHub Release)',
      '  --machine <id>     Restrict rollout to specific machine ID(s) (repeatable)',
      '  --wait             Wait for machines to restart and report presence on the target version',
      '  --timeout <sec>    Maximum seconds to wait with --wait (default: 120)',
      '  --json             Print machine-readable JSON output',
      '  --dir <home>       Managed glade-board home directory override',
      '  --config <path>    Path to targets.toml',
      '  -h, --help         Show this help message',
    ],
    valueFlags: FLEET_UPDATE_VALUE_FLAGS,
    showInGlobalHelp: true,
  },
  'fleet status': {
    usage: 'fleet status <threadId> [--json] [--config <path>]',
    summary: 'Show per-machine rollout status for a fleet update thread',
    options: [
      'Options:',
      '  --json             Print machine-readable JSON output',
      '  --dir <home>       Managed glade-board home directory override',
      '  --config <path>    Path to targets.toml',
      '  -h, --help         Show this help message',
    ],
    valueFlags: FLEET_STATUS_VALUE_FLAGS,
    showInGlobalHelp: true,
  },
  up: {
    usage:
      'up [--port <port>] [--dir <home>] [--tailscale <host>] [--remote] [--with-workers] [--config <path>]',
    summary:
      'Start local Board (or connect to BOARD_URL with --remote) and optionally supervise workers',
    valueFlags: new Set([
      ...COMMON_CONTEXT_VALUE_FLAGS,
      '--port',
      '--tailscale',
      '--channel',
    ]),
    showInGlobalHelp: true,
  },
  status: {
    usage: 'status [--dir <home>] [--config <path>]',
    summary:
      'Show Board status, local doctor health, and live Board worker presence',
    valueFlags: new Set(COMMON_CONTEXT_VALUE_FLAGS),
    showInGlobalHelp: true,
  },
  logs: {
    usage: 'logs [--dir <home>] [--lines <n>]',
    summary: 'Print recent Board and supervisor logs',
    valueFlags: new Set([...COMMON_CONTEXT_VALUE_FLAGS, '--lines']),
    showInGlobalHelp: true,
  },
  stop: {
    usage: 'stop [--dir <home>]',
    summary: 'Stop the managed local Board cleanly',
    valueFlags: new Set(COMMON_CONTEXT_VALUE_FLAGS),
    showInGlobalHelp: true,
  },
  init: {
    usage: 'init [--config <path>] [--force]',
    summary:
      'Scaffold targets.toml with work/personal targets, aliases, and starter org policies',
    valueFlags: new Set(COMMON_CONTEXT_VALUE_FLAGS),
    showInGlobalHelp: true,
  },
  project: {
    usage:
      'project add [<org/*|org/repo>] [--personal | --work | --both | --allowed <domains> --prefer <domain>] [--workspace <path>] [--config <path>]',
    summary:
      'Register the current Git repo (or pattern) in targets.toml; inherits synced Board billing rules on additional machines',
    valueFlags: PROJECT_ADD_VALUE_FLAGS,
    showInGlobalHelp: false,
  },
  'project add': {
    usage:
      'project add [<org/*|org/repo>] [--personal | --work | --both | --allowed <domains> --prefer <domain>] [--workspace <path>] [--config <path>]',
    summary:
      'Register the current Git repo (or pattern) in targets.toml; inherits synced Board billing rules on additional machines',
    valueFlags: PROJECT_ADD_VALUE_FLAGS,
    showInGlobalHelp: true,
  },
  targets: {
    usage: 'targets [--config <path>]',
    summary:
      'List configured targets, aliases, and project policies from targets.toml',
    valueFlags: new Set(COMMON_CONTEXT_VALUE_FLAGS),
    showInGlobalHelp: true,
  },
  worker: {
    usage: 'worker --target <name> [--channel <ch>] [--binary <path>]',
    summary:
      'Watch the Board and execute tasks for a target (gates on doctor before claiming)',
    valueFlags: new Set([
      ...COMMON_CONTEXT_VALUE_FLAGS,
      '--target',
      '--channel',
    ]),
    showInGlobalHelp: true,
  },
  delegate: {
    usage: () => formatDelegateUsage().replace(/^glade-board /, ''),
    summary:
      'Create a delegated assignment on the Board from the CLI (infers --project from Git origin; resolves provenance from env/flags/TTY; --dirty attaches uncommitted edits as a thin Git bundle)',
    valueFlags: DELEGATE_VALUE_FLAGS,
    showInGlobalHelp: true,
  },
  inspect: {
    usage:
      'inspect [<threadId>] [--role owner|observer] [--json | --port <port> --host <host>]',
    summary:
      'Inspect a delegation thread in the terminal (--role owner settles completed coordinator-reviewed verdicts), or serve the projected web inspector UI when no threadId is given',
    valueFlags: new Set([
      ...COMMON_CONTEXT_VALUE_FLAGS,
      '--port',
      '--host',
      '--role',
      '--origin-host',
      '--origin-session',
    ]),
    showInGlobalHelp: true,
  },
  cancel: {
    usage:
      'cancel <threadId> (--assignment-id <id> | --owner) --reason <text> [--json]',
    summary:
      'Cancel an outstanding or claimed delegation from its originating coordinator session or as the authenticated Board owner (--owner)',
    valueFlags: new Set([
      ...COMMON_CONTEXT_VALUE_FLAGS,
      '--assignment-id',
      '--reason',
    ]),
    showInGlobalHelp: true,
  },
  review: {
    usage:
      'review <threadId> --verdict <msgId> --decision accepted|rejected|needs_followup --notes <text> [--followup <text>] [--cold] [--machine <id>] [--next-assignment-id <id>] [--json]',
    summary: 'Record an independent coordinator review on a Board verdict',
    valueFlags: new Set([
      ...COMMON_CONTEXT_VALUE_FLAGS,
      '--verdict',
      '--decision',
      '--notes',
      '--followup',
      '--machine',
      '--next-assignment-id',
    ]),
    showInGlobalHelp: true,
  },
  unblock: {
    usage: 'unblock <threadId> [--dir <home>] [--config <path>]',
    summary:
      'Unblock a held Board delegation task (e.g. after resolving a missing_workspace hold)',
    valueFlags: new Set(COMMON_CONTEXT_VALUE_FLAGS),
    showInGlobalHelp: true,
  },
  fetch: {
    usage: 'fetch <threadId> [--round <n>] [--ref <name>] [--repo <path>]',
    summary:
      'Download and import a Board worktree checkpoint into refs/glade/<thread>/r<n>',
    valueFlags: new Set([
      ...COMMON_CONTEXT_VALUE_FLAGS,
      '--round',
      '--ref',
      '--repo',
    ]),
    showInGlobalHelp: true,
  },
  publish: {
    usage: 'publish <threadId> [--branch <name>] [--pr] [--repo <path>]',
    summary:
      'Explicitly push a fetched Board checkpoint to origin (and optionally open a PR)',
    valueFlags: new Set([
      ...COMMON_CONTEXT_VALUE_FLAGS,
      '--round',
      '--branch',
      '--repo',
    ]),
    showInGlobalHelp: true,
  },
  handoff: {
    usage: 'handoff list|approve|deny|resume|revoke [...]',
    summary:
      'Inspect active desktop grants and confirm, resume, or revoke local browser handoffs over the mode-0600 broker socket',
    valueFlags: new Set([
      ...COMMON_CONTEXT_VALUE_FLAGS,
      '--add-origin',
      '--reason',
    ]),
    showInGlobalHelp: true,
  },
  plan: {
    usage: 'plan list|inspect|approve|deny|revoke|pause|resume|run [...]',
    summary:
      'Inspect local automations and Proposed Plans, confirm or revoke templates/proposals, toggle schedules, or trigger manual runs over the mode-0600 broker socket',
    options: [
      'Subcommands:',
      '  list [--json]                                  List automations, pending Proposed Plans, active runs, and auth_required items',
      '  inspect <slug-or-proposalId> [--json]          Inspect full digest, Work/Access/Enforcement, and fenced prompt',
      '  approve <slug-or-proposalId> [--notes <text>]  Locally approve a PlanTemplate digest or single-use Proposed Plan',
      '  deny <slug-or-proposalId> [--notes <text>]     Locally deny a PlanTemplate or single-use Proposed Plan',
      '  revoke <slug> [--notes <text>]                 Revoke standing local approval for an automation',
      '  pause <slug>                                   Pause an already-approved automation without changing its digest',
      '  resume <slug>                                  Resume a paused approved automation',
      '  run <slug> [--interactive] [--wait]            Trigger an explicit local manual run for an approved automation',
    ],
    valueFlags: new Set([...COMMON_CONTEXT_VALUE_FLAGS, '--socket', '--notes']),
    showInGlobalHelp: true,
  },
  gc: {
    usage:
      'gc [--apply] [--dead-cwd-only] [--older-than <dur>] [--allow-restarted-profile] [--limit <n>] [--json]',
    summary:
      'Conservative, AHP-only host-session garbage collector (dry-run by default; requires --apply to dispose; preserves runs/ transcripts)',
    options: [
      'Options:',
      '  --apply                    Dispose eligible AHP host sessions (default: dry-run)',
      '  --dead-cwd-only            Only consider sessions whose recorded workspace directory no longer exists',
      '  --older-than <duration>    Only consider stores older than <duration> (e.g. 60m, 24h, 7d)',
      '  --allow-restarted-profile  Allow unenrolled stores whose VS Code instanceId restarted on the exact same CLI and profile',
      '  --limit <n>                Cap the number of eligible/disposed sessions processed in one run',
      '  --json                     Print machine-readable JSON report',
      '  --dir <home>               Managed glade-board home directory override',
      '  --config <path>            Path to targets.toml',
      '  --binary <path>            Explicit path to glade-worker binary',
      '  -h, --help                 Show this help message',
    ],
    valueFlags: new Set([
      ...COMMON_CONTEXT_VALUE_FLAGS,
      '--older-than',
      '--limit',
    ]),
    showInGlobalHelp: true,
  },
  'desktop-shim': {
    usage: 'desktop-shim',
    summary:
      'Internal stdio MCP shim bridging delegated workers to the local desktop broker',
    valueFlags: new Set(),
    showInGlobalHelp: false,
  },
  'desktop-mcp': {
    usage:
      'desktop-mcp [--project <org/repo>] [--origin-host <host>] [--origin-session <id>] [--origin-label <text>] [--dir <home>] [--standalone]',
    summary:
      'Run the stdio MCP server for direct interactive lead-chat browser sessions (native Rust edge backed by the local supervisor)',
    options: [
      'Options:',
      '  --project <org/repo>   Project identifier for policy/persona lookup (defaults to Git origin or cwd)',
      '  --origin-host <host>   Calling harness host ID (auto-detected from env / MCP clientInfo)',
      '  --origin-session <id>  Calling chat/session ID for Workbench lineage attachment',
      '  --origin-label <text>  Optional short label shown in local confirmation UIs',
      '  --dir <home>           Managed glade-board home directory override',
      '  --standalone           Run the legacy Node stdio server instead of the native Rust edge',
      '  -h, --help             Show this help message',
    ],
    valueFlags: new Set([
      '--dir',
      '--project',
      '--origin-host',
      '--origin-session',
      '--origin-label',
    ]),
    showInGlobalHelp: true,
  },
  mcp: {
    usage: 'mcp [--dir <home>] [--config <path>] [--standalone]',
    summary:
      'Run the stdio MCP server for Board delegation callers (native Rust edge backed by the local supervisor)',
    options: [
      'Options:',
      '  --dir <home>      Managed glade-board home directory override',
      '  --config <path>   Path to targets.toml',
      '  --standalone      Run standalone in-process Node MCP server without the local supervisor',
      '  -h, --help        Show this help message',
    ],
    valueFlags: new Set(COMMON_CONTEXT_VALUE_FLAGS),
    showInGlobalHelp: true,
  },
}

const GLOBAL_HELP_TOPICS: readonly CliHelpTopic[] = [
  'setup',
  'update',
  'fleet update',
  'fleet status',
  'up',
  'status',
  'logs',
  'stop',
  'init',
  'project add',
  'targets',
  'worker',
  'delegate',
  'inspect',
  'cancel',
  'review',
  'unblock',
  'fetch',
  'publish',
  'handoff',
  'plan',
  'gc',
  'desktop-mcp',
  'mcp',
]

function resolveUsage(spec: CommandHelpSpec): string {
  return typeof spec.usage === 'function' ? spec.usage() : spec.usage
}

function isHelpTopic(value: string): value is CliHelpTopic {
  return Object.prototype.hasOwnProperty.call(COMMAND_HELP_SPECS, value)
}

/**
 * Detect `--help` or `-h` in flag positions without mistaking values passed
 * after value-taking flags (such as `--reason -h`) or arguments after `--`.
 */
export function hasHelpFlag(
  args: readonly string[],
  valueFlags: ReadonlySet<string> = new Set(),
): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    if (arg === '--') return false
    if (arg === '--help' || arg === '-h') return true
    if (valueFlags.has(arg)) {
      const next = args[i + 1]
      // `flagValue()` rejects `--*` values, so `--flag --help` is unambiguously
      // a help request rather than a flag value.
      if (next !== undefined && next !== '--help') {
        i += 1
      }
    }
  }
  return false
}

export function formatGlobalHelp(): string {
  const lines = [
    'glade-board — manage the singleton local Board, workers, and delegation MCP',
    '',
    'Commands:',
  ]
  for (const topic of GLOBAL_HELP_TOPICS) {
    const spec = COMMAND_HELP_SPECS[topic]
    const usage = resolveUsage(spec)
    if (usage.length <= 62) {
      lines.push(`  ${usage.padEnd(64)}${spec.summary}`)
    } else {
      lines.push(`  ${usage}`)
      lines.push(`  ${' '.repeat(64)}${spec.summary}`)
    }
  }
  lines.push('')
  lines.push('Run `glade-board <command> --help` for command-specific usage.')
  return lines.join('\n')
}

export function formatCommandHelp(topic: CliHelpTopic): string {
  const spec = COMMAND_HELP_SPECS[topic]
  const usage = resolveUsage(spec)
  const sections = [`Usage:\n  glade-board ${usage}`, spec.summary]
  if (spec.options && spec.options.length > 0) {
    sections.push(spec.options.join('\n'))
  }
  return sections.join('\n\n')
}

export type CliHelpResolution =
  | { readonly kind: 'help'; readonly text: string }
  | {
      readonly kind: 'unknown_help_topic'
      readonly topic: string
      readonly fallback: string
    }
  | { readonly kind: 'none' }

export function resolveCliHelp(args: readonly string[]): CliHelpResolution {
  const command = args[0]
  if (!command || command === '--help' || command === '-h') {
    return { kind: 'help', text: formatGlobalHelp() }
  }

  if (command === 'help') {
    const topicTokens = args
      .slice(1)
      .filter((t) => t !== '--help' && t !== '-h')
    if (topicTokens.length === 0) {
      return { kind: 'help', text: formatGlobalHelp() }
    }
    const twoWord =
      topicTokens.length >= 2 ? `${topicTokens[0]} ${topicTokens[1]}` : ''
    if (twoWord && isHelpTopic(twoWord)) {
      return { kind: 'help', text: formatCommandHelp(twoWord) }
    }
    const oneWord = topicTokens[0]!
    if (topicTokens.length === 1 && isHelpTopic(oneWord)) {
      return { kind: 'help', text: formatCommandHelp(oneWord) }
    }
    return {
      kind: 'unknown_help_topic',
      topic: topicTokens.join(' '),
      fallback: formatGlobalHelp(),
    }
  }

  if (command === 'fleet') {
    const sub = args[1]
    if (sub === '--help' || sub === '-h') {
      return { kind: 'help', text: formatCommandHelp('fleet') }
    }
    if (sub === 'help') {
      const target = args[2]
      if (!target) {
        return { kind: 'help', text: formatCommandHelp('fleet') }
      }
      const nested = `fleet ${target}`
      if (isHelpTopic(nested)) {
        return { kind: 'help', text: formatCommandHelp(nested) }
      }
      return {
        kind: 'unknown_help_topic',
        topic: nested,
        fallback: formatCommandHelp('fleet'),
      }
    }
    if (sub === 'update' || sub === 'status') {
      const topic: CliHelpTopic =
        sub === 'update' ? 'fleet update' : 'fleet status'
      if (hasHelpFlag(args.slice(2), COMMAND_HELP_SPECS[topic].valueFlags)) {
        return { kind: 'help', text: formatCommandHelp(topic) }
      }
      return { kind: 'none' }
    }
    if (hasHelpFlag(args.slice(1), COMMAND_HELP_SPECS.fleet.valueFlags)) {
      return { kind: 'help', text: formatCommandHelp('fleet') }
    }
    return { kind: 'none' }
  }

  if (command === 'project') {
    const sub = args[1]
    if (sub === '--help' || sub === '-h') {
      return { kind: 'help', text: formatCommandHelp('project') }
    }
    if (sub === 'help') {
      const target = args[2]
      if (!target || target === 'add') {
        return { kind: 'help', text: formatCommandHelp('project add') }
      }
      return {
        kind: 'unknown_help_topic',
        topic: `project ${target}`,
        fallback: formatCommandHelp('project'),
      }
    }
    if (
      sub === 'add' &&
      hasHelpFlag(args.slice(2), COMMAND_HELP_SPECS['project add'].valueFlags)
    ) {
      return { kind: 'help', text: formatCommandHelp('project add') }
    }
    if (hasHelpFlag(args.slice(1), COMMAND_HELP_SPECS.project.valueFlags)) {
      return { kind: 'help', text: formatCommandHelp('project') }
    }
    return { kind: 'none' }
  }

  if (isHelpTopic(command)) {
    if (hasHelpFlag(args.slice(1), COMMAND_HELP_SPECS[command].valueFlags)) {
      return { kind: 'help', text: formatCommandHelp(command) }
    }
  }

  return { kind: 'none' }
}

export type ParsedFleetArgs =
  | { readonly subcommand: 'help'; readonly text: string }
  | {
      readonly subcommand: 'update'
      readonly requestedVersion?: string
      readonly targetMachines: readonly string[]
      readonly wait: boolean
      readonly timeoutMs: number
      readonly json: boolean
    }
  | {
      readonly subcommand: 'status'
      readonly threadId: string
      readonly json: boolean
    }

function takeRequiredFlagValue(
  args: readonly string[],
  index: number,
  flag: string,
): string {
  const next = args[index + 1]
  if (next === undefined || next.startsWith('--')) {
    throw new Error(`Flag "${flag}" requires a value.`)
  }
  return next
}

/**
 * Strictly parse `glade-board fleet <update|status>` arguments before touching
 * the Board so `--help`, typos like `--dry-run` or `--machines`, and invalid
 * timeouts fail closed instead of triggering a live fleet rollout.
 */
export function parseFleetCliArgs(subArgs: readonly string[]): ParsedFleetArgs {
  const sub = subArgs[0]
  if (!sub) {
    throw new Error(formatCommandHelp('fleet'))
  }
  if (sub === '--help' || sub === '-h') {
    return { subcommand: 'help', text: formatCommandHelp('fleet') }
  }
  if (sub === 'help') {
    const target = subArgs[1]
    if (!target) {
      return { subcommand: 'help', text: formatCommandHelp('fleet') }
    }
    if (target === 'update') {
      return { subcommand: 'help', text: formatCommandHelp('fleet update') }
    }
    if (target === 'status') {
      return { subcommand: 'help', text: formatCommandHelp('fleet status') }
    }
    throw new Error(
      `Unknown fleet subcommand "${target}".\n\n${formatCommandHelp('fleet')}`,
    )
  }

  const rest = subArgs.slice(1)

  if (sub === 'update') {
    if (hasHelpFlag(rest, FLEET_UPDATE_VALUE_FLAGS)) {
      return { subcommand: 'help', text: formatCommandHelp('fleet update') }
    }
    let requestedVersion: string | undefined
    const targetMachines: string[] = []
    let wait = false
    let timeoutMs = 120 * 1000
    let json = false

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!
      switch (arg) {
        case '--version': {
          const val = takeRequiredFlagValue(rest, i, '--version').trim()
          if (!val) {
            throw new Error('Flag "--version" requires a non-empty value.')
          }
          requestedVersion = val
          i += 1
          break
        }
        case '--machine': {
          const val = takeRequiredFlagValue(rest, i, '--machine').trim()
          if (!val) {
            throw new Error('Flag "--machine" requires a non-empty value.')
          }
          targetMachines.push(val)
          i += 1
          break
        }
        case '--timeout': {
          const raw = takeRequiredFlagValue(rest, i, '--timeout')
          const seconds = Number(raw)
          if (!Number.isFinite(seconds) || seconds <= 0) {
            throw new Error(
              `Invalid --timeout "${raw}": expected a positive number of seconds.`,
            )
          }
          timeoutMs = seconds * 1000
          i += 1
          break
        }
        case '--dir':
        case '--config': {
          takeRequiredFlagValue(rest, i, arg)
          i += 1
          break
        }
        case '--wait': {
          wait = true
          break
        }
        case '--json': {
          json = true
          break
        }
        default: {
          if (arg.startsWith('-')) {
            throw new Error(
              `Unknown flag "${arg}" for "glade-board fleet update".\n\n${formatCommandHelp('fleet update')}`,
            )
          }
          throw new Error(
            `Unexpected argument "${arg}" for "glade-board fleet update".\n\n${formatCommandHelp('fleet update')}`,
          )
        }
      }
    }

    return {
      subcommand: 'update',
      ...(requestedVersion !== undefined ? { requestedVersion } : {}),
      targetMachines,
      wait,
      timeoutMs,
      json,
    }
  }

  if (sub === 'status') {
    if (hasHelpFlag(rest, FLEET_STATUS_VALUE_FLAGS)) {
      return { subcommand: 'help', text: formatCommandHelp('fleet status') }
    }
    let threadId: string | undefined
    let json = false

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!
      switch (arg) {
        case '--dir':
        case '--config': {
          takeRequiredFlagValue(rest, i, arg)
          i += 1
          break
        }
        case '--json': {
          json = true
          break
        }
        default: {
          if (arg.startsWith('-')) {
            throw new Error(
              `Unknown flag "${arg}" for "glade-board fleet status".\n\n${formatCommandHelp('fleet status')}`,
            )
          }
          if (threadId !== undefined) {
            throw new Error(
              `Unexpected argument "${arg}" for "glade-board fleet status".\n\n${formatCommandHelp('fleet status')}`,
            )
          }
          threadId = arg
          break
        }
      }
    }

    if (!threadId) {
      throw new Error(
        `Missing required <threadId>.\n\n${formatCommandHelp('fleet status')}`,
      )
    }

    return { subcommand: 'status', threadId, json }
  }

  throw new Error(
    `Unknown fleet subcommand "${sub}".\n\n${formatCommandHelp('fleet')}`,
  )
}
