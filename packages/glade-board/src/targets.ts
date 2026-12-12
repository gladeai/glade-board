import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export interface SavedAssignmentTarget {
  readonly kind: 'saved_assignment'
  readonly name: string
  readonly backend: 'ahp' | 'claude' | 'google'
  readonly configPath: string
  readonly receiptPath: string
}

export interface ColleagueTarget {
  readonly kind: 'colleague'
  readonly name: string
  readonly backend: 'ahp' | 'claude' | 'google'
  readonly model?: string | undefined
  readonly reasoning?: string | undefined
  readonly account?: string | undefined
  readonly projects?: readonly string[] | undefined
  readonly profile?: string | undefined
  readonly code?: string | undefined
  readonly userDataDir?: string | undefined
  readonly provider?: string | undefined
  readonly autoApprove?: 'default' | 'assisted' | 'autoApprove' | undefined
}

export type DelegationTarget = SavedAssignmentTarget | ColleagueTarget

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

function unquoteTomlString(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseInlineTable(raw: string): Record<string, string> {
  const inner = raw.trim().replace(/^\{/, '').replace(/\}$/, '').trim()
  const out: Record<string, string> = {}
  if (!inner) return out
  // Split on commas outside quotes
  const parts: string[] = []
  let current = ''
  let quote: string | null = null
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!
    if (quote) {
      current += ch
      if (ch === quote && inner[i - 1] !== '\\') quote = null
    } else if (ch === '"' || ch === "'") {
      quote = ch
      current += ch
    } else if (ch === ',') {
      parts.push(current)
      current = ''
    } else {
      current += ch
    }
  }
  if (current.trim()) parts.push(current)

  for (const part of parts) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const key = part.slice(0, eq).trim()
    const val = unquoteTomlString(part.slice(eq + 1))
    out[key] = val
  }
  return out
}

function parseStringArray(raw: string): string[] {
  const inner = raw.trim().replace(/^\[/, '').replace(/\]$/, '').trim()
  if (!inner) return []
  return inner
    .split(',')
    .map((s) => unquoteTomlString(s))
    .filter((s) => s.length > 0)
}

/**
 * Parse machine-local `~/.config/agent-delegation/targets.toml` cleanly,
 * preserving existing `assignment = { config, receipt }` saved-conversation
 * entries alongside new colleague target definitions (`[targets.<name>]`).
 */
export function parseTargetsToml(source: string): readonly DelegationTarget[] {
  const sections = new Map<string, Record<string, string>>()
  let currentTarget: string | null = null

  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const header = /^\[targets\.([A-Za-z0-9_-]+)\]$/.exec(line)
    if (header) {
      currentTarget = header[1]!
      if (!sections.has(currentTarget)) {
        sections.set(currentTarget, {})
      }
      continue
    }
    if (line.startsWith('[')) {
      currentTarget = null
      continue
    }
    if (!currentTarget) continue
    const eq = line.indexOf('=')
    if (eq === -1) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim()
    sections.get(currentTarget)![key] = value
  }

  const targets: DelegationTarget[] = []
  for (const [name, fields] of sections) {
    const backendRaw = fields.backend ? unquoteTomlString(fields.backend) : ''
    if (
      backendRaw !== 'ahp' &&
      backendRaw !== 'claude' &&
      backendRaw !== 'google'
    ) {
      continue
    }
    if (fields.assignment) {
      const inline = parseInlineTable(fields.assignment)
      if (inline.config && inline.receipt) {
        targets.push({
          kind: 'saved_assignment',
          name,
          backend: backendRaw,
          configPath: inline.config,
          receiptPath: inline.receipt,
        })
      }
      continue
    }
    const autoApproveRaw = fields.auto_approve
      ? unquoteTomlString(fields.auto_approve)
      : undefined
    targets.push({
      kind: 'colleague',
      name,
      backend: backendRaw,
      model: fields.model ? unquoteTomlString(fields.model) : undefined,
      reasoning: fields.reasoning
        ? unquoteTomlString(fields.reasoning)
        : undefined,
      account: fields.account ? unquoteTomlString(fields.account) : undefined,
      projects: fields.projects ? parseStringArray(fields.projects) : undefined,
      profile: fields.profile ? unquoteTomlString(fields.profile) : undefined,
      code: fields.code ? unquoteTomlString(fields.code) : undefined,
      userDataDir: fields.user_data_dir
        ? unquoteTomlString(fields.user_data_dir)
        : undefined,
      provider: fields.provider
        ? unquoteTomlString(fields.provider)
        : undefined,
      autoApprove:
        autoApproveRaw === 'default' ||
        autoApproveRaw === 'assisted' ||
        autoApproveRaw === 'autoApprove'
          ? autoApproveRaw
          : undefined,
    })
  }
  return targets
}

export async function loadTargetsToml(
  explicitPath?: string,
): Promise<readonly DelegationTarget[]> {
  const path = resolveTargetsTomlPath(explicitPath)
  const content = await readFile(path, 'utf8')
  return parseTargetsToml(content)
}
