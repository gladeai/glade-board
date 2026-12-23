import type {
  AssignmentOrigin,
  AssignmentReviewer,
  GladeReceiptConsumer,
} from '@gladeai/glade-board-protocol/collaboration'

/**
 * Canonical host identifiers matching Glade Board session providers.
 * `"claude"` is accepted as a legacy alias and normalized to `"claude-code"`.
 */
export const CANONICAL_HOST_IDS = [
  'antigravity',
  'claude-code',
  'codex',
  'copilot',
  'vscode-copilot',
] as const

export type CanonicalHostId = (typeof CANONICAL_HOST_IDS)[number]

export interface DetectedHarness {
  readonly host: CanonicalHostId
  readonly sessionId?: string | undefined
  readonly matchedEnv: string
}

export interface DelegationProvenanceFlags {
  readonly reviewer?: string | undefined
  readonly originKind?: string | undefined
  readonly originHost?: string | undefined
  readonly originSessionId?: string | undefined
  readonly originLabel?: string | undefined
}

export interface DelegationProvenanceInput {
  readonly surface: 'cli' | 'mcp'
  readonly flags: DelegationProvenanceFlags
  readonly env: Readonly<Record<string, string | undefined>>
  readonly tty?:
    | {
        readonly stdin: boolean
        readonly stderr: boolean
      }
    | undefined
}

export type DelegationProvenanceResult =
  | {
      readonly ok: true
      readonly origin: AssignmentOrigin
      readonly reviewer: AssignmentReviewer
      readonly inferredFrom:
        | 'mcp'
        | 'env_kind'
        | 'flag_kind'
        | 'session'
        | 'harness_env'
        | 'tty'
    }
  | {
      readonly ok: false
      readonly exitCode: 2
      readonly code:
        | 'invalid_origin_kind'
        | 'invalid_reviewer'
        | 'conflicting_origin_kind'
        | 'missing_origin_label'
        | 'missing_non_tty_provenance'
      readonly message: string
      readonly remediation: string
    }

/**
 * Normalize an origin host string (trim, lowercase, alias `"claude"` ->
 * `"claude-code"`). Unknown custom host strings are preserved lowercased.
 */
export function normalizeOriginHost(
  raw: string | undefined,
): string | undefined {
  const trimmed = raw?.trim().toLowerCase()
  if (!trimmed) return undefined
  if (trimmed === 'claude') return 'claude-code'
  return trimmed
}

/** Normalize a single-line human-readable origin label (max 140 chars). */
export function normalizeOriginLabel(
  raw: string | undefined,
): string | undefined {
  if (typeof raw !== 'string') return undefined
  const normalized = raw.replace(/\s+/g, ' ').trim().slice(0, 140)
  return normalized.length > 0 ? normalized : undefined
}

function nonEmpty(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : undefined
}

/**
 * Detect known coding-agent harness environment variables (first match wins).
 */
export function detectHarnessFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): DetectedHarness | undefined {
  const agySession = nonEmpty(env.ANTIGRAVITY_CONVERSATION_ID)
  if (agySession || nonEmpty(env.ANTIGRAVITY_AGENT)) {
    return {
      host: 'antigravity',
      ...(agySession ? { sessionId: agySession } : {}),
      matchedEnv: agySession
        ? 'ANTIGRAVITY_CONVERSATION_ID'
        : 'ANTIGRAVITY_AGENT',
    }
  }
  if (nonEmpty(env.CLAUDECODE) || nonEmpty(env.CLAUDE_CODE_ENTRYPOINT)) {
    return {
      host: 'claude-code',
      matchedEnv: nonEmpty(env.CLAUDECODE)
        ? 'CLAUDECODE'
        : 'CLAUDE_CODE_ENTRYPOINT',
    }
  }
  const codexThread = nonEmpty(env.CODEX_THREAD_ID)
  if (codexThread) {
    return {
      host: 'codex',
      sessionId: codexThread,
      matchedEnv: 'CODEX_THREAD_ID',
    }
  }
  const copilotSession = nonEmpty(env.COPILOT_AGENT_SESSION_ID)
  if (env.AI_AGENT?.trim() === 'github_copilot_vscode_agent') {
    return {
      host: 'vscode-copilot',
      ...(copilotSession ? { sessionId: copilotSession } : {}),
      matchedEnv: 'AI_AGENT',
    }
  }
  if (
    nonEmpty(env.GITHUB_COPILOT_CLI) ||
    nonEmpty(env.COPILOT_CLI) ||
    copilotSession
  ) {
    return {
      host: 'copilot',
      ...(copilotSession ? { sessionId: copilotSession } : {}),
      matchedEnv: nonEmpty(env.GITHUB_COPILOT_CLI)
        ? 'GITHUB_COPILOT_CLI'
        : nonEmpty(env.COPILOT_CLI)
          ? 'COPILOT_CLI'
          : 'COPILOT_AGENT_SESSION_ID',
    }
  }
  return undefined
}

/**
 * Resolve delegation caller provenance (`origin`) and default review mode
 * (`reviewer`) from evidence first, then derive reviewer from caller kind.
 *
 * Shared by both CLI (`glade-board delegate`) and MCP (`board_delegate`).
 */
export function resolveDelegationProvenance(
  input: DelegationProvenanceInput,
): DelegationProvenanceResult {
  const { surface, flags, env, tty } = input

  // Validate explicit --reviewer when provided.
  const reviewerRaw = nonEmpty(flags.reviewer)
  let explicitReviewer: AssignmentReviewer | undefined
  if (reviewerRaw !== undefined) {
    if (reviewerRaw !== 'coordinator' && reviewerRaw !== 'human') {
      return {
        ok: false,
        exitCode: 2,
        code: 'invalid_reviewer',
        message: `Invalid reviewer "${reviewerRaw}".`,
        remediation: 'Pass --reviewer coordinator or --reviewer human.',
      }
    }
    explicitReviewer = reviewerRaw
  }

  const detectedHarness = detectHarnessFromEnv(env)
  const flagSession = nonEmpty(flags.originSessionId)
  const envSession = nonEmpty(env.GLADE_ORIGIN_SESSION_ID)
  const hasExplicitSession = Boolean(flagSession || envSession)

  let originKind: 'agent' | 'human'
  let inferredFrom:
    | 'mcp'
    | 'env_kind'
    | 'flag_kind'
    | 'session'
    | 'harness_env'
    | 'tty'

  if (surface === 'mcp') {
    originKind = 'agent'
    inferredFrom = 'mcp'
  } else {
    const envKindRaw = nonEmpty(env.GLADE_ORIGIN_KIND)
    const flagKindRaw = nonEmpty(flags.originKind)

    if (envKindRaw !== undefined) {
      if (envKindRaw !== 'agent' && envKindRaw !== 'human') {
        return {
          ok: false,
          exitCode: 2,
          code: 'invalid_origin_kind',
          message: `Invalid GLADE_ORIGIN_KIND="${envKindRaw}".`,
          remediation: 'Set GLADE_ORIGIN_KIND to "agent" or "human".',
        }
      }
      originKind = envKindRaw
      inferredFrom = 'env_kind'
    } else if (flagKindRaw !== undefined) {
      if (flagKindRaw !== 'agent' && flagKindRaw !== 'human') {
        return {
          ok: false,
          exitCode: 2,
          code: 'invalid_origin_kind',
          message: `Invalid --origin-kind "${flagKindRaw}".`,
          remediation: 'Pass --origin-kind agent or --origin-kind human.',
        }
      }
      if (flagKindRaw === 'human' && (hasExplicitSession || detectedHarness)) {
        const evidence = hasExplicitSession
          ? '--origin-session / GLADE_ORIGIN_SESSION_ID'
          : detectedHarness!.matchedEnv
        return {
          ok: false,
          exitCode: 2,
          code: 'conflicting_origin_kind',
          message: `Refusing --origin-kind human because agent provenance evidence is present (${evidence}).`,
          remediation:
            'If an agent is commissioning work for human review, omit --origin-kind human and pass --reviewer human --origin-label "<brief intent>" instead.',
        }
      }
      originKind = flagKindRaw
      inferredFrom = 'flag_kind'
    } else if (hasExplicitSession) {
      originKind = 'agent'
      inferredFrom = 'session'
    } else if (detectedHarness) {
      originKind = 'agent'
      inferredFrom = 'harness_env'
    } else if (tty?.stdin && tty?.stderr) {
      originKind = 'human'
      inferredFrom = 'tty'
    } else {
      return {
        ok: false,
        exitCode: 2,
        code: 'missing_non_tty_provenance',
        message:
          'Refusing non-interactive glade-board delegate without explicit provenance.',
        remediation:
          'For scripts or human-commissioned cron jobs, pass: --origin-kind human --reviewer human\nFor agent or automated coordinators, pass: --origin-kind agent --origin-label "<brief intent>" [--reviewer coordinator|human]',
      }
    }
  }

  const reviewer: AssignmentReviewer =
    explicitReviewer ?? (originKind === 'agent' ? 'coordinator' : 'human')

  // Precedence parity across CLI & MCP:
  //   GLADE_ORIGIN_HOST beats --origin-host / args.originHost (normalized).
  //   --origin-session / args.originSessionId beats GLADE_ORIGIN_SESSION_ID.
  const host =
    normalizeOriginHost(env.GLADE_ORIGIN_HOST) ??
    normalizeOriginHost(flags.originHost) ??
    (originKind === 'agent' ? detectedHarness?.host : undefined)

  const sessionId =
    flagSession ??
    envSession ??
    (originKind === 'agent' ? detectedHarness?.sessionId : undefined)

  // Agents must supply an explicit per-delegation label (never inherited from
  // GLADE_ORIGIN_LABEL); humans may pass --origin-label or GLADE_ORIGIN_LABEL.
  const label =
    originKind === 'agent'
      ? normalizeOriginLabel(flags.originLabel)
      : (normalizeOriginLabel(flags.originLabel) ??
        normalizeOriginLabel(env.GLADE_ORIGIN_LABEL))

  if (originKind === 'agent' && !label) {
    return {
      ok: false,
      exitCode: 2,
      code: 'missing_origin_label',
      message:
        surface === 'mcp'
          ? 'originLabel is required on MCP board_delegate.'
          : '--origin-label is required when delegating as an agent.',
      remediation:
        surface === 'mcp'
          ? 'Pass a concise single-line originLabel (max 140 chars) describing what the calling session is trying to accomplish (for example, "Drafting wycats/daily design doc").'
          : 'Pass --origin-label "<brief intent>" (max 140 chars) describing what this agent session is accomplishing.',
    }
  }

  const origin: AssignmentOrigin = {
    kind: originKind,
    ...(host ? { host } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(label ? { label } : {}),
  }

  return {
    ok: true,
    origin,
    reviewer,
    inferredFrom,
  }
}

/**
 * Resolve the consumer identity for read-to-settle inspection (`--role owner`
 * on CLI or `role: "owner"` on MCP).
 */
export function resolveInspectConsumer(opts: {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly originHost?: string | undefined
  readonly sessionId?: string | undefined
}): GladeReceiptConsumer | undefined {
  const detected = detectHarnessFromEnv(opts.env)
  const host =
    normalizeOriginHost(opts.env.GLADE_ORIGIN_HOST) ??
    normalizeOriginHost(opts.originHost) ??
    detected?.host
  const sessionId =
    nonEmpty(opts.sessionId) ??
    nonEmpty(opts.env.GLADE_ORIGIN_SESSION_ID) ??
    detected?.sessionId
  if (!host && !sessionId) return undefined
  return {
    ...(host ? { host } : {}),
    ...(sessionId ? { sessionId } : {}),
  }
}
