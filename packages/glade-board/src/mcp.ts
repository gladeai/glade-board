import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { cancellationOrigin } from './cancel.ts'
import {
  CANONICAL_HOST_IDS,
  normalizeOriginHost,
  resolveDelegationProvenance,
  resolveInspectConsumer,
} from './provenance.ts'
import {
  MAX_CANCEL_REASON,
  MAX_TAINT_SOURCES,
  type TranscriptTaintV1,
} from '@gladeai/glade-board-protocol/collaboration'
import {
  MAX_SESSION_INSPECT_MAX_CHARS,
  MAX_SESSION_SEARCH_LIMIT,
  MAX_SESSION_SEARCH_MAX_AGE_HOURS,
  MAX_SESSION_SEARCH_QUERY_CHARS,
  MIN_SESSION_INSPECT_MAX_CHARS,
  SESSION_READER_PROFILE,
  validateSessionInspectOp,
  type InspectIncludeActivity,
  type ProviderDiagnostic,
  type SessionRef,
  type SessionRegistry,
  type SessionTranscriptRequesterV1,
  type TranscriptPage,
  type TranscriptTurn,
} from '@gladeai/glade-board-protocol/sessions'
import {
  createBoardCoordinator,
  type BoardCoordinatorOptions,
} from './coordinator.ts'
import { detectStaleMcpVersion, readRuntimeVersion } from './install.ts'
import { connectBoardAtUrl, localBoardStatus } from './local.ts'
import { defaultMachineId } from './presence.ts'
import {
  createBoardSessionBridge,
  createSessionRegistry,
  scrubSessionInspectPayload,
  scrubTranscriptPage,
  scrubWireSessionSummary,
} from './sessions/registry.ts'

export const MAX_MCP_TURN_CHARS = 4_000
export const MAX_MCP_RESPONSE_CHARS = 32_000

const MCP_SAFE_NATIVE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const MCP_SAFE_CODEX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export class McpSessionTaintTracker {
  private readonly sources: SessionRef[] = []
  private readonly seen = new Set<string>()
  private omitted = 0

  record(
    source: SessionRef,
    self?: {
      readonly machineId: string
      readonly host?: string | undefined
      readonly sessionId?: string | undefined
    },
  ): void {
    if (
      self?.host &&
      self.sessionId &&
      self.machineId === source.machineId &&
      self.host.toLowerCase() === source.host.toLowerCase() &&
      self.sessionId === source.nativeId
    ) {
      return
    }
    const key = `${source.machineId}:${source.host}:${source.nativeId}`
    if (this.seen.has(key)) return
    this.seen.add(key)
    if (this.sources.length < MAX_TAINT_SOURCES) {
      this.sources.push({
        machineId: source.machineId,
        host: source.host,
        nativeId: source.nativeId,
      })
    } else {
      this.omitted += 1
    }
  }

  snapshot(): TranscriptTaintV1 | undefined {
    if (this.sources.length === 0) return undefined
    return {
      ingestedForeignTranscript: true,
      sources: [...this.sources],
      ...(this.omitted > 0 ? { omittedSources: this.omitted } : {}),
    }
  }
}

export interface BoardMcpOptions extends BoardCoordinatorOptions {
  readonly sessionRegistry?: SessionRegistry | undefined
  readonly allowSessionTools?: boolean | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly cwd?: string | undefined
  readonly hasGladeWorkerAncestor?: boolean | undefined
  readonly taintTracker?: McpSessionTaintTracker | undefined
  readonly machineId?: string | undefined
}

export function isDelegatedWorkerEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return (
    env.GLADE_DELEGATED_WORKER === '1' ||
    env.GLADE_AUTOMATION_RUN === '1' ||
    Boolean(env.GLADE_DESKTOP_SHIM_SOCKET?.trim()) ||
    Boolean(env.GLADE_DESKTOP_BROKER_SOCKET?.trim())
  )
}

function normalizePathForFence(rawPath: string): string {
  let resolved: string
  try {
    resolved = realpathSync(rawPath)
  } catch {
    resolved = resolve(rawPath)
  }
  const normalized = resolved.replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function isDelegatedWorkerCwd(
  cwd: string = process.cwd(),
  env: Readonly<Record<string, string | undefined>> = process.env,
  rootDir?: string | undefined,
): boolean {
  const normCwd = normalizePathForFence(cwd)
  const lower = normCwd.toLowerCase()
  if (
    lower.includes('/glade-board/worktrees/') ||
    lower.endsWith('/glade-board/worktrees') ||
    lower.includes('/glade-board/runs/') ||
    lower.endsWith('/glade-board/runs') ||
    lower.includes('/gbw/') ||
    lower.endsWith('/gbw')
  ) {
    return true
  }
  const home = rootDir?.trim() || env.GLADE_BOARD_HOME?.trim()
  if (home) {
    const normHome = normalizePathForFence(home)
    for (const sub of ['worktrees', 'runs']) {
      const prefix = `${normHome}/${sub}`
      if (normCwd === prefix || normCwd.startsWith(`${prefix}/`)) {
        return true
      }
    }
  }
  return false
}

let cachedGladeWorkerAncestor: boolean | undefined

const GLADE_WORKER_COMM_RE = /(?:^|[/\\])glade-worker(?:\.exe)?$/i
const GLADE_BOARD_COMM_RE = /(?:^|[/\\])glade-board(?:\.exe)?$/i
const GLADE_WORKER_BIN_RE =
  /^"?(?:[^\s"]*[/\\])?glade-worker(?:\.exe)?"?(?:\s|$)/i
const GLADE_BOARD_WORKER_SUBCMD_RE =
  /^"?(?:[^\s"]*[/\\])?glade-board(?:\.exe)?"?\s+(?:codex|claude|google|ahp|action|worker)\b/i
const GLADE_BOARD_WORKER_ARG_RE =
  /(?:^|[/\\])glade-board(?:\.exe)?"?\s+(?:codex|claude|google|ahp|action|worker)\b/i

export function isDelegatedWorkerProcessLine(cmdLine: string): boolean {
  const trimmed = cmdLine.trim()
  if (!trimmed) return false
  return (
    GLADE_WORKER_BIN_RE.test(trimmed) ||
    GLADE_BOARD_WORKER_SUBCMD_RE.test(trimmed)
  )
}

function detectGladeWorkerAncestorProcess(): boolean {
  if (cachedGladeWorkerAncestor !== undefined) {
    return cachedGladeWorkerAncestor
  }
  if (process.platform === 'win32') {
    cachedGladeWorkerAncestor = false
    return false
  }
  try {
    let pid = process.ppid
    const visited = new Set<number>()
    for (let depth = 0; depth < 12 && pid > 1 && !visited.has(pid); depth++) {
      visited.add(pid)
      const out = execFileSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 250,
      }).trim()
      if (!out) break
      const m = out.match(/^(\d+)\s+(.+)$/)
      if (!m) break
      const nextPpid = Number(m[1])
      const comm = m[2]!.trim()
      if (GLADE_WORKER_COMM_RE.test(comm)) {
        cachedGladeWorkerAncestor = true
        return true
      }
      if (GLADE_BOARD_COMM_RE.test(comm)) {
        const args = execFileSync('ps', ['-o', 'args=', '-p', String(pid)], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 250,
        }).trim()
        if (GLADE_BOARD_WORKER_ARG_RE.test(args)) {
          cachedGladeWorkerAncestor = true
          return true
        }
      }
      pid = Number.isFinite(nextPpid) ? nextPpid : 0
    }
  } catch {
    // Best-effort OS process inspection: return false if unavailable.
  }
  cachedGladeWorkerAncestor = false
  return false
}

export interface DelegatedWorkerFenceResult {
  readonly fenced: boolean
  readonly signals: readonly ('env' | 'cwd' | 'ancestor')[]
}

export function detectDelegatedWorkerFence(
  options: Pick<
    BoardMcpOptions,
    'env' | 'cwd' | 'rootDir' | 'hasGladeWorkerAncestor'
  > = {},
): DelegatedWorkerFenceResult {
  const env = options.env ?? process.env
  const signals: ('env' | 'cwd' | 'ancestor')[] = []
  if (isDelegatedWorkerEnv(env)) {
    signals.push('env')
  }
  if (
    isDelegatedWorkerCwd(options.cwd ?? process.cwd(), env, options.rootDir)
  ) {
    signals.push('cwd')
  }
  const hasAncestor =
    options.hasGladeWorkerAncestor ?? detectGladeWorkerAncestorProcess()
  if (hasAncestor) {
    signals.push('ancestor')
  }
  return { fenced: signals.length > 0, signals }
}

function canExposeSessionTools(options: BoardMcpOptions): boolean {
  if (options.allowSessionTools !== undefined) {
    return options.allowSessionTools
  }
  return !detectDelegatedWorkerFence(options).fenced
}

interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id?: string | number | null | undefined
  readonly method: string
  readonly params?: Record<string, unknown> | undefined
}

const TOOL_DEFINITIONS = [
  {
    name: 'board_list_colleagues',
    description:
      'List configured delegation targets, role aliases, project policies, local doctor readiness, and live Board worker presence across machines (Mac + Windows). Optionally pass `project` to also see active delegations currently touching that project.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description:
            'Optional logical project name (e.g. gladeai/agent-plugins) to surface active/open delegations on that project',
        },
      },
    },
  },
  {
    name: 'board_list_threads',
    description:
      'List active, open, or recent Board delegation threads across machines (optionally filtered to one project) so any agent can see what other agents or machines are working on before editing or delegating.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description:
            'Optional logical project name (e.g. gladeai/agent-plugins) to filter threads for one repository',
        },
        state: {
          type: 'string',
          enum: [
            'active',
            'open',
            'recent',
            'completed',
            'failed',
            'canceled',
            'all',
          ],
          description:
            'Lifecycle filter: "active" (claimed/ready), "open" (default: active + awaiting_review), "recent" (open + recent completed/failed/canceled), "completed", "failed", "canceled", or "all"',
        },
        limit: {
          type: 'number',
          description:
            'Maximum number of threads to return (default 20, max 50)',
        },
      },
    },
  },
  {
    name: 'board_delegate',
    description:
      'Create a delegated assignment task on the Board (resolving short aliases against project domain policy, recording intent before dispatch) and return immediately so the caller can move on.',
    inputSchema: {
      type: 'object',
      required: ['project', 'colleague', 'summary', 'originLabel'],
      properties: {
        project: {
          type: 'string',
          description:
            'Logical project name (e.g. gladeai/agent-plugins, example-org/app)',
        },
        workspace: {
          type: 'string',
          description:
            'Optional workspace path for same-machine runs (omit for cross-machine runs so each worker uses its local checkout)',
        },
        workspaceMode: {
          type: 'string',
          enum: ['required', 'none', 'worktree'],
          description:
            'Workspace isolation mode: "required" (default) uses the worker\'s local checkout directly; "none" uses an empty scratch dir for workspace-independent reasoning; "worktree" materializes an isolated per-attempt Git worktree and exports changes as a thin Git bundle checkpoint attached to the Board verdict.',
        },
        revision: {
          type: 'string',
          description:
            'Optional Git commit OID to pin when workspaceMode is "worktree" (defaults to the worker checkout\'s HEAD).',
        },
        dirty: {
          type: 'boolean',
          description:
            'When true, snapshot uncommitted local edits (and any unpushed local commits above origin) as an inbound thin Git bundle checkpoint attached to the assignment (implies workspaceMode: "worktree").',
        },
        trackedOnly: {
          type: 'boolean',
          description:
            'When dirty is true, snapshot tracked modifications only and exclude untracked files (defaults to false).',
        },
        colleague: {
          type: 'string',
          description:
            'Target colleague profile name or alias (e.g. reviewer, work-reviewer, personal-claude, personal-gemini)',
        },
        summary: { type: 'string', description: 'Brief for the colleague' },
        artifactRefs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional repo-relative file paths or URLs to inspect',
        },
        host: { type: 'string' },
        machine: {
          type: 'string',
          description:
            'Optional target machine ID (e.g. mac:Yehudas-MacBook-Pro or win:YEHUDAKATZ4182) to pin execution to a specific machine',
        },
        model: { type: 'string' },
        account: { type: 'string' },
        reviewer: {
          type: 'string',
          enum: ['coordinator', 'human'],
          description:
            'Who is expected to judge the verdict. Defaults to "coordinator" for MCP agent callers (settling automatically when the parent inspects a completed_turn verdict via board_inspect); pass "human" when commissioning work specifically for the user to review in Workbench Inbox.',
        },
        originHost: {
          type: 'string',
          description: `Optional calling host identifier matching SessionRef.host (${CANONICAL_HOST_IDS.map((h) => `"${h}"`).join(', ')}; "claude" aliases to "claude-code"). Overridden by GLADE_ORIGIN_HOST when configured.`,
        },
        originSessionId: {
          type: 'string',
          description:
            'Optional calling conversation or thread ID matching SessionRef.nativeId (e.g. Antigravity Conversation ID or Codex thread ID). Pass whenever exposed in context so operator UIs can nest this delegation under its parent workstream.',
        },
        originLabel: {
          type: 'string',
          maxLength: 140,
          description:
            'Required concise single-line human-readable description (max 140 chars) of what the calling session is trying to accomplish or why it is delegating (e.g. "Drafting wycats/daily design doc").',
        },
      },
    },
  },
  {
    name: 'board_cancel',
    description:
      'Cancel a ready, blocked, or claimed assignment from its originating coordinator session (fences an active claim via Board cancel first, then records glade.cancel@1). Does not record a review. Retry with the same reason.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['threadId', 'assignmentId', 'reason'],
      properties: {
        threadId: { type: 'string' },
        assignmentId: { type: 'string' },
        reason: { type: 'string', minLength: 1, maxLength: MAX_CANCEL_REASON },
        originHost: {
          type: 'string',
          description: 'Required unless GLADE_ORIGIN_HOST is set.',
        },
        originSessionId: {
          type: 'string',
          description: 'Required unless bound by the host environment.',
        },
      },
    },
  },
  {
    name: 'board_inspect',
    description:
      'Inspect a Board delegation thread, returning task state, attested deliveries, immutable verdicts, receipts, reviews, cancellations, disposition, cancellation reason and diagnostics. Pass role="owner" if this session delegated the thread (harmless read while running; records glade.receipt@1 and settles to completed on the first read after a completed_turn verdict for reviewer="coordinator", unless blocked by a host or session mismatch). Pass role="observer" for bystanders, dashboards, or sibling agents inspecting someone else\'s thread.',
    inputSchema: {
      type: 'object',
      required: ['threadId', 'role'],
      properties: {
        threadId: { type: 'string' },
        full: {
          type: 'boolean',
          description:
            'Return complete verified verdict attachments (up to 2 MiB each).',
        },
        maxVerdictChars: {
          type: 'integer',
          minimum: 1,
          description:
            'Character budget per verdict (default 64000; full overrides).',
        },
        role: {
          type: 'string',
          enum: ['owner', 'observer'],
          description:
            'Factual caller relationship to this thread: "owner" if this session delegated the thread (safe on every poll while running; settles once a completed_turn verdict arrives), or "observer" if viewing another session\'s thread read-only.',
        },
        sessionId: {
          type: 'string',
          description:
            'Optional calling session identifier (SessionRef.nativeId) recorded on glade.receipt@1 for audit provenance and used to prevent accidental cross-session settlement.',
        },
      },
    },
  },
  {
    name: 'board_review',
    description:
      'Record an explicit review bound to a specific verdict message (accepted, rejected, or needs_followup with a Round 2 brief). Use for reviewer="human" delegations, failure triage, post-read audit rejections, or launching a Round 2 continuation. Note: needs_followup on an already completed/read-settled thread creates a linked follow-up task and returns nextThreadId to inspect for Round 2.',
    inputSchema: {
      type: 'object',
      required: ['threadId', 'verdictMessageId', 'decision', 'notes'],
      properties: {
        threadId: { type: 'string' },
        verdictMessageId: { type: 'string' },
        decision: {
          type: 'string',
          enum: ['accepted', 'rejected', 'needs_followup'],
        },
        notes: { type: 'string' },
        followUpSummary: {
          type: 'string',
          description: 'Required when decision is needs_followup',
        },
        cold: {
          type: 'boolean',
          description:
            'When true on needs_followup, start a fresh cold continuation (predecessor.mode: "cold_start") from inputCheckpoint + digest instead of resuming the prior host session or pinning the prior machine.',
        },
        machine: {
          type: 'string',
          description:
            'Optional machine override for needs_followup continuations (routing to a different machine automatically uses cold_start).',
        },
        originLabel: {
          type: 'string',
          description:
            'Optional provenance label override for linked Round 2 follow-ups (inherits Round 1 label when omitted).',
        },
        originSessionId: {
          type: 'string',
          description:
            'Optional calling session ID (SessionRef.nativeId) override for linked Round 2 follow-ups (inherits Round 1 sessionId when omitted).',
        },
      },
    },
  },
] as const

const SESSION_TOOL_DEFINITIONS = [
  {
    name: 'session_list',
    description:
      'List recent local and remote top-level agent sessions across harnesses (VS Code Copilot, Antigravity, Codex, Claude Code, Copilot CLI) and machines (Mac + Windows). When available, ending reports activity, last turn outcome, pending prompt, blocker, and evidence. Read-only; available to owner interactive lead sessions only.',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description:
            'Optional repository slug or substring filter (e.g. "gladeai/glade-board" or "workbench").',
        },
        host: {
          type: 'string',
          description: `Optional canonical host filter (${CANONICAL_HOST_IDS.map((h) => `"${h}"`).join(', ')}).`,
        },
        machine: {
          type: 'string',
          description:
            'Optional machine ID prefix or substring filter (e.g. "mac:", "win:").',
        },
        status: {
          type: 'string',
          enum: ['running', 'awaiting_input', 'idle', 'failed'],
          description: 'Optional session status filter.',
        },
        localOnly: {
          type: 'boolean',
          description:
            'When true, list local machine sessions only without querying remote Board session presence (default false).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description:
            'Maximum number of sessions to return (default 25, max 100).',
        },
        maxAgeHours: {
          type: 'number',
          minimum: 1,
          description: 'Maximum session age in hours (default 72 = 3 days).',
        },
      },
    },
  },
  {
    name: 'session_read',
    description:
      'Inspect a local or remote session discovered via session_list (over RFC 0012 sessions/rpc). A bare call (host, nativeId) defaults to orient mode: compact stats, landmarks (prompts, editedFiles, errors, checkpoints, refs, sidecars, binary asset metadata), recent tail turns with one-line tool rollups, and lazy handles. Follow up with turns ("42" or "42..55"), before (backward cursor), or handle (dereference an opaque h:... token with optional offsetChars). Read-only; owner interactive lead sessions only.',
    inputSchema: {
      type: 'object',
      required: ['host', 'nativeId'],
      properties: {
        host: {
          type: 'string',
          description: `Canonical session host (${CANONICAL_HOST_IDS.map((h) => `"${h}"`).join(', ')}).`,
        },
        nativeId: {
          type: 'string',
          description: 'Native conversation or session ID from session_list.',
        },
        machineId: {
          type: 'string',
          description:
            'Optional target machineId from session_list (defaults to the local machine).',
        },
        turns: {
          type: 'string',
          description:
            'Optional 1-based conversational turn index or inclusive range ("42" or "42..55", max span 100). Mutually exclusive with before and handle.',
        },
        before: {
          type: 'string',
          description:
            'Optional backward pagination cursor (e.g. "turn:42") from a previous session_read response. Mutually exclusive with turns and handle.',
        },
        handle: {
          type: 'string',
          description:
            'Optional opaque lazy handle ("h:turn:...", "h:tool:...", "h:step:...", or "h:sidecar:...") returned by a prior session_read or session_search call. Mutually exclusive with turns and before.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description:
            'Optional turn count for orient tail (default 4) or before page (default 20). Cannot be combined with turns or handle.',
        },
        offsetChars: {
          type: 'integer',
          minimum: 0,
          description:
            'Optional character offset into a dereferenced handle (valid only with handle).',
        },
        includeActivity: {
          type: 'string',
          enum: ['summary', 'full', 'none'],
          description:
            'Tool activity verbosity on orient tail and turn slices: "summary" (default, deterministic one-line tool rollups), "full" (scrubbed structured tool activity), or "none" (conversational turns only).',
        },
        maxChars: {
          type: 'integer',
          minimum: MIN_SESSION_INSPECT_MAX_CHARS,
          maximum: MAX_SESSION_INSPECT_MAX_CHARS,
          description:
            'Hard character budget on the serialized response (default 16000, range 4000..32000).',
        },
      },
    },
  },
  {
    name: 'session_search',
    description:
      'Search scrubbed transcript content on a single machine (defaults to the local machine; pass machineId to target one remote peer — never fans out fleet-wide). Literal case-insensitive match by default; pass regex: true for linear-time Rust regex search. Read-only; owner interactive lead sessions only.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_SESSION_SEARCH_QUERY_CHARS,
          description: 'Required search pattern (max 256 characters).',
        },
        regex: {
          type: 'boolean',
          description:
            'When true, interpret query as a linear-time regular expression (default false).',
        },
        machineId: {
          type: 'string',
          description:
            'Optional single target machineId (defaults to the local machine).',
        },
        host: {
          type: 'string',
          description: `Optional canonical host filter (${CANONICAL_HOST_IDS.map((h) => `"${h}"`).join(', ')}).`,
        },
        nativeId: {
          type: 'string',
          description:
            'Optional session ID filter to search within one session (pass host as well if ambiguous across harnesses).',
        },
        scope: {
          type: 'string',
          enum: ['prose', 'tools', 'errors', 'all'],
          description:
            'Which scrubbed transcript fields to search: "prose" (default), "tools", "errors", or "all".',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SESSION_SEARCH_LIMIT,
          description: 'Maximum number of hits to return (default 15, max 50).',
        },
        maxAgeHours: {
          type: 'number',
          minimum: 1,
          maximum: MAX_SESSION_SEARCH_MAX_AGE_HOURS,
          description:
            'Maximum session age in hours when nativeId is omitted (default 72, max 8760).',
        },
        maxChars: {
          type: 'integer',
          minimum: MIN_SESSION_INSPECT_MAX_CHARS,
          maximum: MAX_SESSION_INSPECT_MAX_CHARS,
          description:
            'Hard character budget on the serialized response (default 16000, range 4000..32000).',
        },
      },
    },
  },
] as const

export function listBoardMcpTools(options: BoardMcpOptions = {}) {
  return canExposeSessionTools(options)
    ? [...TOOL_DEFINITIONS, ...SESSION_TOOL_DEFINITIONS]
    : [...TOOL_DEFINITIONS]
}

function clipText(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false }
  const suffix = '… [truncated]'
  const keep = Math.max(0, maxChars - suffix.length)
  return { text: `${text.slice(0, keep)}${suffix}`, truncated: true }
}

function capMcpTranscriptTurn(
  turn: TranscriptTurn,
  maxTurnChars: number,
): { readonly turn: TranscriptTurn; readonly truncated: boolean } {
  let truncated = false
  const clippedText = clipText(turn.text, maxTurnChars)
  if (clippedText.truncated) truncated = true

  // Shared turn-wide budget for structured secondary fields (`segments`, `work`, `question`).
  let remaining = maxTurnChars
  const consume = (
    text: string,
    perFieldCap: number,
  ): { readonly text: string; readonly kept: boolean } => {
    const budget = Math.min(remaining, perFieldCap)
    if (budget <= 0) {
      if (text.length > 0) truncated = true
      return { text: '', kept: false }
    }
    const res = clipText(text, budget)
    if (res.truncated) truncated = true
    remaining = Math.max(0, remaining - res.text.length)
    return { text: res.text, kept: true }
  }

  let segments = turn.segments
  if (segments) {
    const cappedSegments: NonNullable<TranscriptTurn['segments']>[number][] = []
    for (const seg of segments) {
      if (remaining <= 0) {
        truncated = true
        break
      }
      const quoteRes =
        seg.quote !== undefined
          ? consume(seg.quote, Math.min(1000, maxTurnChars))
          : undefined
      const textRes = consume(seg.text, maxTurnChars)
      cappedSegments.push(
        quoteRes && quoteRes.kept
          ? { quote: quoteRes.text, text: textRes.text }
          : { text: textRes.text },
      )
    }
    segments = cappedSegments
  }

  let work = turn.work
  if (work) {
    const headline = consume(work.headline, 240)
    const steps: NonNullable<TranscriptTurn['work']>['steps'][number][] = []
    for (const step of work.steps) {
      if (remaining <= 0) {
        truncated = true
        break
      }
      const label = consume(step.label, 240)
      if (step.detail !== undefined && remaining > 0) {
        const d = consume(step.detail, 400)
        steps.push({ ...step, label: label.text, detail: d.text })
      } else {
        if (step.detail !== undefined && step.detail.length > 0) {
          truncated = true
        }
        const { detail: _omittedDetail, ...restStep } = step
        steps.push({ ...restStep, label: label.text })
      }
    }
    let checklist = work.checklist
    if (checklist) {
      const cappedChecklist: NonNullable<
        NonNullable<TranscriptTurn['work']>['checklist']
      >[number][] = []
      for (const item of checklist) {
        if (remaining <= 0) {
          truncated = true
          break
        }
        const title = consume(item.title, 240)
        cappedChecklist.push({ ...item, title: title.text })
      }
      checklist = cappedChecklist
    }
    work = {
      ...work,
      headline: headline.text,
      steps,
      ...(checklist ? { checklist } : {}),
    }
  }

  let question = turn.question
  if (question) {
    const cappedItems: NonNullable<
      TranscriptTurn['question']
    >['items'][number][] = []
    for (const item of question.items) {
      if (remaining <= 0) {
        truncated = true
        break
      }
      const q = consume(item.question, 1000)
      const options: string[] = []
      for (const opt of item.options) {
        if (remaining <= 0) {
          truncated = true
          break
        }
        const clippedOpt = consume(opt, 240)
        options.push(clippedOpt.text)
      }
      let answer: string | undefined
      if (item.answer !== undefined) {
        if (remaining > 0) {
          answer = consume(item.answer, 1000).text
        } else if (item.answer.length > 0) {
          truncated = true
        }
      }
      cappedItems.push({
        ...item,
        question: q.text,
        options,
        ...(answer !== undefined ? { answer } : {}),
      })
    }
    question = { ...question, items: cappedItems }
  }

  return {
    turn: {
      ...turn,
      text: clippedText.text,
      ...(segments ? { segments } : {}),
      ...(work ? { work } : {}),
      ...(question ? { question } : {}),
    },
    truncated,
  }
}

export function hardenMcpTranscriptPage(
  page: TranscriptPage,
  includeActivity: boolean,
): {
  readonly status: 'ok'
  readonly untrusted: true
  readonly source: SessionRef
  readonly includeActivity: boolean
  readonly truncated: boolean
  readonly turns: readonly TranscriptTurn[]
  readonly totalTurns?: number | undefined
  readonly hasMore: boolean
  readonly nextCursor?: string | undefined
  readonly updatedAt: string
} {
  const scrubbed = scrubTranscriptPage(page)
  const filteredTurns = includeActivity
    ? scrubbed.turns
    : scrubbed.turns
        .filter((t) => t.role !== 'work' && t.role !== 'activity')
        .map((t) => {
          const { work: _w, meta: _m, ...rest } = t
          return rest
        })

  let truncated = Boolean(scrubbed.truncated)
  const cappedTurns: TranscriptTurn[] = filteredTurns.map((t) => {
    const res = capMcpTranscriptTurn(t, MAX_MCP_TURN_CHARS)
    if (res.truncated) truncated = true
    return res.turn
  })

  // Enforce MAX_MCP_RESPONSE_CHARS across serialized turns (drop oldest first, keep newest).
  const kept = [...cappedTurns]
  let droppedOlderTurns = false
  while (
    kept.length > 1 &&
    JSON.stringify(kept).length > MAX_MCP_RESPONSE_CHARS
  ) {
    kept.shift()
    droppedOlderTurns = true
    truncated = true
  }
  if (
    kept.length === 1 &&
    JSON.stringify(kept).length > MAX_MCP_RESPONSE_CHARS
  ) {
    const newest = kept[0]!
    const clipped = clipText(
      newest.text,
      Math.floor(MAX_MCP_RESPONSE_CHARS / 2),
    )
    kept[0] = {
      id: newest.id,
      role: newest.role,
      author: newest.author,
      at: newest.at,
      text: clipped.text,
    }
    truncated = true
  }

  // If older turns were shifted out to fit MAX_MCP_RESPONSE_CHARS, scrubbed.nextCursor
  // points before the pre-drop oldest turn and would silently skip those dropped turns.
  // Mark hasMore = true and omit the stale cursor so callers re-read with a smaller limit.
  const hasMore = droppedOlderTurns ? true : scrubbed.hasMore
  const nextCursor = droppedOlderTurns ? undefined : scrubbed.nextCursor

  return {
    status: 'ok',
    untrusted: true,
    source: {
      machineId: scrubbed.ref.machineId,
      host: scrubbed.ref.host,
      nativeId: scrubbed.ref.nativeId,
    },
    includeActivity,
    truncated,
    turns: kept,
    ...(scrubbed.totalTurns !== undefined
      ? { totalTurns: scrubbed.totalTurns }
      : {}),
    hasMore,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    updatedAt: scrubbed.updatedAt,
  }
}

function resolveMcpRequester(
  localMachineId: string,
  env: Readonly<Record<string, string | undefined>>,
): SessionTranscriptRequesterV1 {
  const rawHost = normalizeOriginHost(env.GLADE_ORIGIN_HOST)
  const host = rawHost ? rawHost.slice(0, 64) : undefined
  const trimmedMachine = localMachineId.trim().slice(0, 128)
  const machineId = trimmedMachine || 'local'
  const rawSession = env.GLADE_ORIGIN_SESSION_ID?.trim()
  const sessionId = rawSession ? rawSession.slice(0, 128) : undefined
  return {
    kind: 'agent',
    machineId,
    ...(host ? { host } : {}),
    ...(sessionId ? { sessionId } : {}),
  }
}

async function resolveMcpSessionRegistry(
  options: BoardMcpOptions,
  localOnly: boolean,
): Promise<{
  readonly registry: SessionRegistry
  readonly localMachineId: string
  readonly diagnostics: ProviderDiagnostic[]
}> {
  const localMachineId = options.machineId ?? defaultMachineId()
  if (options.sessionRegistry) {
    return {
      registry: options.sessionRegistry,
      localMachineId,
      diagnostics: [],
    }
  }

  const env = options.env ?? process.env
  const diagnostics: ProviderDiagnostic[] = []
  let remoteBridge: ReturnType<typeof createBoardSessionBridge> | undefined
  if (!localOnly) {
    try {
      const status = await localBoardStatus({
        rootDir: options.rootDir,
        configPath: options.configPath,
        binaryPath: options.binaryPath,
      })
      if (status.running) {
        const { raw } = connectBoardAtUrl(status.url)
        remoteBridge = createBoardSessionBridge(raw, {
          requestProfile: SESSION_READER_PROFILE,
          requestedBy: resolveMcpRequester(localMachineId, env),
        })
      } else if (status.error) {
        diagnostics.push({
          source: 'remote:board',
          code: 'unavailable',
          message: status.error,
        })
      }
    } catch (err) {
      diagnostics.push({
        source: 'remote:board',
        code: 'unavailable',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const registry = createSessionRegistry({
    machineId: localMachineId,
    gladeBoardHome: options.rootDir,
    workerBinaryPath: options.binaryPath,
    remoteBridge,
  })
  return { registry, localMachineId, diagnostics }
}

export async function handleBoardMcpToolCall(
  name: string,
  args: Record<string, unknown>,
  options: BoardMcpOptions = {},
): Promise<unknown> {
  const env = options.env ?? process.env

  if (
    name === 'session_list' ||
    name === 'session_read' ||
    name === 'session_search'
  ) {
    if (!canExposeSessionTools(options)) {
      return {
        status: 'refused',
        code: 'delegated_worker_fenced',
        message:
          'Read-only session tools are restricted to owner interactive leads and are disabled inside delegated worker runs.',
      }
    }

    if (name === 'session_list') {
      const localOnly = args.localOnly === true
      const limit =
        typeof args.limit === 'number' && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(100, Math.floor(args.limit)))
          : 25
      const maxAgeMs =
        typeof args.maxAgeHours === 'number' &&
        Number.isFinite(args.maxAgeHours) &&
        args.maxAgeHours > 0
          ? Math.floor(args.maxAgeHours * 3_600_000)
          : undefined
      const projectFilter =
        typeof args.project === 'string' && args.project.trim().length > 0
          ? args.project.trim().toLowerCase()
          : undefined
      const hostFilter =
        typeof args.host === 'string' && args.host.trim().length > 0
          ? normalizeOriginHost(args.host)
          : undefined
      const machineFilter =
        typeof args.machine === 'string' && args.machine.trim().length > 0
          ? args.machine.trim().toLowerCase()
          : undefined
      const statusFilter =
        args.status === 'running' ||
        args.status === 'awaiting_input' ||
        args.status === 'idle' ||
        args.status === 'failed'
          ? args.status
          : undefined

      const {
        registry,
        localMachineId,
        diagnostics: bridgeDiags,
      } = await resolveMcpSessionRegistry(options, localOnly)
      // Non-interactive runs can occupy the entire first page even without user filters.
      const fetchLimit = Math.max(limit * 4, 80)
      const listed = await registry.listSessions({
        limit: fetchLimit,
        ...(maxAgeMs !== undefined ? { maxAgeMs } : {}),
      })
      const filtered = listed.sessions
        .filter((s) => {
          if (s.nonInteractive === true) return false
          if (hostFilter && s.ref.host.toLowerCase() !== hostFilter) {
            return false
          }
          if (
            machineFilter &&
            !s.ref.machineId.toLowerCase().includes(machineFilter)
          ) {
            return false
          }
          if (projectFilter) {
            const proj = (s.project ?? '').toLowerCase()
            const matchesProjects = (s.projects ?? []).some((p) =>
              p.toLowerCase().includes(projectFilter),
            )
            const cwd = (s.local?.cwd ?? '').toLowerCase()
            const matchesWorkspacePaths = (s.local?.workspacePaths ?? []).some(
              (p) => p.toLowerCase().includes(projectFilter),
            )
            if (
              !proj.includes(projectFilter) &&
              !matchesProjects &&
              !cwd.includes(projectFilter) &&
              !matchesWorkspacePaths
            ) {
              return false
            }
          }
          return true
        })
        // Match paths locally, then filter by the legacy status projected from ending.
        .map((s) => scrubWireSessionSummary(s))
        .filter((s) => !statusFilter || s.status === statusFilter)
        .slice(0, limit)
      return {
        localMachineId,
        count: filtered.length,
        sessions: filtered,
        diagnostics: [...bridgeDiags, ...listed.diagnostics],
      }
    }

    const localMachineId = options.machineId ?? defaultMachineId()
    const selfIdentity = {
      machineId: localMachineId,
      host: normalizeOriginHost(env.GLADE_ORIGIN_HOST),
      sessionId: env.GLADE_ORIGIN_SESSION_ID?.trim() || undefined,
    }

    if (name === 'session_search') {
      const requestedMachineId =
        typeof args.machineId === 'string' && args.machineId.trim().length > 0
          ? args.machineId.trim()
          : undefined
      let host: string | undefined
      if (args.host !== undefined) {
        if (typeof args.host !== 'string' || args.host.trim().length === 0) {
          return {
            status: 'refused',
            code: 'invalid_arguments',
            message: 'session_search "host" must be a non-empty string.',
          }
        }
        host = normalizeOriginHost(args.host)
        if (!host) {
          return {
            status: 'refused',
            code: 'invalid_arguments',
            message: 'session_search received an unknown host.',
          }
        }
      }
      let nativeId: string | undefined
      if (args.nativeId !== undefined) {
        if (
          typeof args.nativeId !== 'string' ||
          args.nativeId.trim().length === 0
        ) {
          return {
            status: 'refused',
            code: 'invalid_arguments',
            message: 'session_search "nativeId" must be a non-empty string.',
          }
        }
        nativeId = args.nativeId.trim()
        const idRe =
          host === undefined || host === 'codex'
            ? MCP_SAFE_CODEX_ID_RE
            : MCP_SAFE_NATIVE_ID_RE
        if (!idRe.test(nativeId)) {
          return {
            status: 'refused',
            code: 'invalid_arguments',
            message: 'session_search received an invalid nativeId.',
          }
        }
      }
      const validated = validateSessionInspectOp({
        kind: 'search',
        query: args.query,
        ...(args.regex !== undefined ? { regex: args.regex } : {}),
        ...(host ? { host } : {}),
        ...(nativeId ? { nativeId } : {}),
        ...(args.scope !== undefined ? { scope: args.scope } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.maxAgeHours !== undefined
          ? { maxAgeHours: args.maxAgeHours }
          : {}),
        ...(args.maxChars !== undefined ? { maxChars: args.maxChars } : {}),
      })
      if (typeof validated === 'string' || validated.kind !== 'search') {
        return {
          status: 'refused',
          code: 'invalid_arguments',
          message:
            typeof validated === 'string'
              ? validated
              : 'Invalid session_search arguments.',
        }
      }

      const targetMachineId = requestedMachineId ?? localMachineId
      const localOnly = targetMachineId === localMachineId
      const { registry } = await resolveMcpSessionRegistry(options, localOnly)
      if (!registry.searchSessions) {
        return {
          status: 'error',
          code: 'read_failed',
          message: 'Session search is not supported by this session registry.',
        }
      }
      const res = await registry.searchSessions({
        query: validated.query,
        regex: validated.regex === true,
        machineId: targetMachineId,
        ...(validated.host ? { host: validated.host } : {}),
        ...(validated.nativeId ? { nativeId: validated.nativeId } : {}),
        ...(validated.scope ? { scope: validated.scope } : {}),
        ...(validated.limit !== undefined ? { limit: validated.limit } : {}),
        ...(validated.maxAgeHours !== undefined
          ? { maxAgeHours: validated.maxAgeHours }
          : {}),
        ...(validated.maxChars !== undefined
          ? { maxChars: validated.maxChars }
          : {}),
      })
      if (res.status === 'ok') {
        for (const hit of res.hits) {
          if (
            hit.source.machineId !== targetMachineId ||
            (host !== undefined && hit.source.host !== host) ||
            (nativeId !== undefined && hit.source.nativeId !== nativeId)
          ) {
            return {
              status: 'error',
              code: 'read_failed',
              message: 'Search hit violated target source constraints.',
            }
          }
        }
        const scrubbed = scrubSessionInspectPayload(res)
        for (const hit of scrubbed.hits) {
          options.taintTracker?.record(hit.source, selfIdentity)
        }
        return scrubbed
      }
      return formatInspectFailure(res, 'session_search')
    }

    // session_read (RFC 0012)
    if ('after' in args && args.after !== undefined) {
      return {
        status: 'refused',
        code: 'invalid_arguments',
        message:
          'The "after" forward cursor is not supported by session_read; use "turns" or "before".',
      }
    }
    const host =
      typeof args.host === 'string' ? normalizeOriginHost(args.host) : undefined
    const nativeId =
      typeof args.nativeId === 'string' ? args.nativeId.trim() : ''
    const idRe = host === 'codex' ? MCP_SAFE_CODEX_ID_RE : MCP_SAFE_NATIVE_ID_RE
    if (!host || !nativeId || !idRe.test(nativeId)) {
      return {
        status: 'refused',
        code: 'invalid_arguments',
        message: 'session_read requires a valid host and nativeId.',
      }
    }
    const requestedMachineId =
      typeof args.machineId === 'string' && args.machineId.trim().length > 0
        ? args.machineId.trim()
        : undefined
    const modeCount =
      (args.turns !== undefined ? 1 : 0) +
      (args.before !== undefined ? 1 : 0) +
      (args.handle !== undefined ? 1 : 0)
    if (modeCount > 1) {
      return {
        status: 'refused',
        code: 'invalid_arguments',
        message:
          'session_read accepts at most one of "turns", "before", or "handle".',
      }
    }
    if (args.offsetChars !== undefined && args.handle === undefined) {
      return {
        status: 'refused',
        code: 'invalid_arguments',
        message:
          'session_read "offsetChars" is only valid when reading a "handle".',
      }
    }
    if (
      args.limit !== undefined &&
      (args.turns !== undefined || args.handle !== undefined)
    ) {
      return {
        status: 'refused',
        code: 'invalid_arguments',
        message:
          'session_read "limit" cannot be combined with "turns" or "handle".',
      }
    }

    // Transitional alias for legacy RFC 0010 boolean includeActivity callers:
    // true -> 'full', false -> 'none', omitted -> 'summary'.
    let includeActivity: InspectIncludeActivity | undefined
    if (args.includeActivity !== undefined) {
      includeActivity =
        typeof args.includeActivity === 'boolean'
          ? args.includeActivity
            ? 'full'
            : 'none'
          : (args.includeActivity as InspectIncludeActivity)
    }

    const rawOp =
      args.handle !== undefined
        ? {
            kind: 'handle',
            host,
            nativeId,
            handle:
              typeof args.handle === 'string'
                ? args.handle.trim()
                : args.handle,
            ...(args.offsetChars !== undefined
              ? { offsetChars: args.offsetChars }
              : {}),
            ...(args.maxChars !== undefined ? { maxChars: args.maxChars } : {}),
          }
        : args.turns !== undefined
          ? {
              kind: 'turns',
              host,
              nativeId,
              turns: args.turns,
              ...(includeActivity !== undefined ? { includeActivity } : {}),
              ...(args.maxChars !== undefined
                ? { maxChars: args.maxChars }
                : {}),
            }
          : args.before !== undefined
            ? {
                kind: 'page',
                host,
                nativeId,
                before:
                  typeof args.before === 'string'
                    ? args.before.trim()
                    : args.before,
                ...(args.limit !== undefined ? { limit: args.limit } : {}),
                ...(includeActivity !== undefined ? { includeActivity } : {}),
                ...(args.maxChars !== undefined
                  ? { maxChars: args.maxChars }
                  : {}),
              }
            : {
                kind: 'orient',
                host,
                nativeId,
                ...(args.limit !== undefined ? { limit: args.limit } : {}),
                ...(includeActivity !== undefined ? { includeActivity } : {}),
                ...(args.maxChars !== undefined
                  ? { maxChars: args.maxChars }
                  : {}),
              }
    const validated = validateSessionInspectOp(rawOp)
    if (typeof validated === 'string' || validated.kind === 'search') {
      return {
        status: 'refused',
        code: 'invalid_arguments',
        message:
          typeof validated === 'string'
            ? validated
            : 'Invalid session_read arguments.',
      }
    }

    const targetMachineId = requestedMachineId ?? localMachineId
    const localOnly = targetMachineId === localMachineId
    const { registry } = await resolveMcpSessionRegistry(options, localOnly)

    if (registry.inspectSession) {
      const res = await registry.inspectSession(
        { machineId: targetMachineId, host, nativeId },
        validated.kind === 'orient'
          ? {
              ...(validated.limit !== undefined
                ? { limit: validated.limit }
                : {}),
              ...(validated.includeActivity !== undefined
                ? { includeActivity: validated.includeActivity }
                : {}),
              ...(validated.maxChars !== undefined
                ? { maxChars: validated.maxChars }
                : {}),
            }
          : validated.kind === 'turns'
            ? {
                turns: validated.turns,
                ...(validated.includeActivity !== undefined
                  ? { includeActivity: validated.includeActivity }
                  : {}),
                ...(validated.maxChars !== undefined
                  ? { maxChars: validated.maxChars }
                  : {}),
              }
            : validated.kind === 'page'
              ? {
                  before: validated.before,
                  ...(validated.limit !== undefined
                    ? { limit: validated.limit }
                    : {}),
                  ...(validated.includeActivity !== undefined
                    ? { includeActivity: validated.includeActivity }
                    : {}),
                  ...(validated.maxChars !== undefined
                    ? { maxChars: validated.maxChars }
                    : {}),
                }
              : {
                  handle: validated.handle,
                  ...(validated.offsetChars !== undefined
                    ? { offsetChars: validated.offsetChars }
                    : {}),
                  ...(validated.maxChars !== undefined
                    ? { maxChars: validated.maxChars }
                    : {}),
                },
      )
      if (res.status === 'ok') {
        const scrubbed = scrubSessionInspectPayload(res)
        options.taintTracker?.record(scrubbed.source, selfIdentity)
        return scrubbed
      }
      return formatInspectFailure(res, 'session_read')
    }

    // Fallback for legacy custom SessionRegistry test doubles that only implement readTranscript.
    if (validated.kind === 'turns' || validated.kind === 'handle') {
      return {
        status: 'error',
        code: 'read_failed',
        message:
          'Session inspection is not supported by this session registry.',
      }
    }
    const legacyIncludeActivity = validated.includeActivity === 'full'
    const res = await registry.readTranscript(
      { machineId: targetMachineId, host, nativeId },
      {
        limit: validated.limit ?? 20,
        ...(validated.kind === 'page' ? { before: validated.before } : {}),
        includeActivity: legacyIncludeActivity,
      },
    )
    if (res.status === 'ok') {
      const envelope = hardenMcpTranscriptPage(res.page, legacyIncludeActivity)
      options.taintTracker?.record(envelope.source, selfIdentity)
      return envelope
    }
    if (res.status === 'not_found') {
      return {
        status: 'not_found',
        code: 'not_found',
        message: 'Session not found or excluded from session reads.',
      }
    }
    if (res.status === 'offline') {
      return {
        status: 'offline',
        code: 'offline',
        message: res.reason,
      }
    }
    if (res.status === 'refused') {
      const code =
        res.reason === 'agent_reads_disabled' || res.reason === 'rate_limited'
          ? res.reason
          : 'refused'
      return {
        status: 'refused',
        code,
        message:
          code === 'agent_reads_disabled'
            ? 'Remote agent reads are disabled on the target machine (set [sessions].agent_reads = "transcripts" in targets.toml to opt in).'
            : code === 'rate_limited'
              ? 'Target machine rate-limited agent session_read requests; retry shortly.'
              : res.reason,
      }
    }
    return {
      status: 'error',
      code:
        res.reason === 'invalid_cursor' || res.reason === 'too_large'
          ? res.reason
          : 'read_failed',
      message: 'Failed to read session transcript.',
    }
  }

  const coordinator = createBoardCoordinator(options)

  switch (name) {
    case 'board_list_colleagues': {
      const project =
        typeof args.project === 'string' && args.project.trim().length > 0
          ? args.project.trim()
          : undefined
      const [directory, staleMcpVersion] = await Promise.all([
        coordinator.discover({ project }),
        detectStaleMcpVersion({ rootDir: options.rootDir }),
      ])
      return staleMcpVersion ? { ...directory, staleMcpVersion } : directory
    }

    case 'board_list_threads': {
      const project =
        typeof args.project === 'string' && args.project.trim().length > 0
          ? args.project.trim()
          : undefined
      const stateArg =
        typeof args.state === 'string' ? args.state.trim() : undefined
      const state =
        stateArg === 'active' ||
        stateArg === 'open' ||
        stateArg === 'recent' ||
        stateArg === 'completed' ||
        stateArg === 'failed' ||
        stateArg === 'canceled' ||
        stateArg === 'all'
          ? stateArg
          : 'open'
      const limit =
        typeof args.limit === 'number' && Number.isFinite(args.limit)
          ? args.limit
          : 20
      return coordinator.listThreads({ project, state, limit })
    }

    case 'board_delegate': {
      const workspaceMode =
        args.workspaceMode === 'none' ||
        args.workspaceMode === 'required' ||
        args.workspaceMode === 'worktree'
          ? args.workspaceMode
          : undefined
      const provenance = resolveDelegationProvenance({
        surface: 'mcp',
        flags: {
          reviewer:
            typeof args.reviewer === 'string' ? args.reviewer : undefined,
          originHost:
            typeof args.originHost === 'string' ? args.originHost : undefined,
          originSessionId:
            typeof args.originSessionId === 'string'
              ? args.originSessionId
              : undefined,
          originLabel:
            typeof args.originLabel === 'string' ? args.originLabel : undefined,
        },
        env: process.env,
      })
      if (!provenance.ok) {
        return {
          status: 'refused',
          code: provenance.code,
          message: provenance.message,
          remediation: provenance.remediation,
        }
      }
      const transcriptTaint = options.taintTracker?.snapshot()
      return coordinator.delegate({
        project: String(args.project ?? ''),
        colleague: String(args.colleague ?? ''),
        summary: String(args.summary ?? ''),
        origin: provenance.origin,
        reviewer: provenance.reviewer,
        ...(transcriptTaint ? { transcriptTaint } : {}),
        workspace:
          typeof args.workspace === 'string' ? args.workspace : undefined,
        workspaceMode,
        revision: typeof args.revision === 'string' ? args.revision : undefined,
        dirty: args.dirty === true ? true : undefined,
        trackedOnly: args.trackedOnly === true ? true : undefined,
        artifactRefs: Array.isArray(args.artifactRefs)
          ? args.artifactRefs.map(String)
          : undefined,
        host: typeof args.host === 'string' ? args.host : undefined,
        machine: typeof args.machine === 'string' ? args.machine : undefined,
        model: typeof args.model === 'string' ? args.model : undefined,
        account: typeof args.account === 'string' ? args.account : undefined,
        assignmentId:
          typeof args.assignmentId === 'string' ? args.assignmentId : undefined,
      })
    }

    case 'board_cancel': {
      if (
        'force' in args ||
        typeof args.threadId !== 'string' ||
        typeof args.assignmentId !== 'string' ||
        typeof args.reason !== 'string'
      )
        throw new Error(
          'board_cancel requires threadId, assignmentId and reason; force is not supported.',
        )
      return coordinator.cancel({
        threadId: args.threadId,
        assignmentId: args.assignmentId,
        reason: args.reason,
        ...cancellationOrigin(args),
      })
    }

    case 'board_inspect': {
      const role = args.role
      if (role !== 'owner' && role !== 'observer') {
        return {
          status: 'refused',
          code: 'invalid_role',
          message:
            'role ("owner" | "observer") is required on MCP board_inspect.',
          remediation:
            'Pass role="owner" if this session delegated the thread, or role="observer" if inspecting another session\'s thread read-only.',
        }
      }
      const consumer = resolveInspectConsumer({
        env: process.env,
        sessionId:
          typeof args.sessionId === 'string' ? args.sessionId : undefined,
      })
      return coordinator.inspect(String(args.threadId ?? ''), {
        settle: role === 'owner',
        full: args.full === true,
        maxVerdictChars:
          typeof args.maxVerdictChars === 'number'
            ? args.maxVerdictChars
            : undefined,
        convergeExistingReceipt: true,
        ...(consumer ? { consumer } : {}),
      })
    }

    case 'board_review': {
      const originHost = normalizeOriginHost(process.env.GLADE_ORIGIN_HOST)
      const originLabel =
        typeof args.originLabel === 'string' && args.originLabel.trim()
          ? args.originLabel.replace(/\s+/g, ' ').trim().slice(0, 140)
          : undefined
      const originSessionId =
        typeof args.originSessionId === 'string' && args.originSessionId.trim()
          ? args.originSessionId.trim()
          : process.env.GLADE_ORIGIN_SESSION_ID?.trim() || undefined
      const transcriptTaint = options.taintTracker?.snapshot()
      return coordinator.review({
        threadId: String(args.threadId ?? ''),
        verdictMessageId: String(args.verdictMessageId ?? ''),
        decision: String(args.decision ?? '') as
          | 'accepted'
          | 'rejected'
          | 'needs_followup',
        notes: String(args.notes ?? ''),
        ...(transcriptTaint ? { transcriptTaint } : {}),
        followUpSummary:
          typeof args.followUpSummary === 'string'
            ? args.followUpSummary
            : undefined,
        cold: args.cold === true ? true : undefined,
        machine:
          typeof args.machine === 'string' && args.machine.trim()
            ? args.machine.trim()
            : undefined,
        nextAssignmentId:
          typeof args.nextAssignmentId === 'string'
            ? args.nextAssignmentId
            : undefined,
        ...(originHost || originLabel || originSessionId
          ? {
              origin: {
                kind: 'agent',
                ...(originHost ? { host: originHost } : {}),
                ...(originSessionId ? { sessionId: originSessionId } : {}),
                ...(originLabel ? { label: originLabel } : {}),
              },
            }
          : {}),
      })
    }

    default:
      throw new Error(`Unknown tool "${name}".`)
  }
}

function formatInspectFailure(
  res: {
    readonly status: 'not_found' | 'refused' | 'offline' | 'error'
    readonly code: string
    readonly message?: string | undefined
  },
  toolName: 'session_read' | 'session_search',
): {
  readonly status: 'not_found' | 'refused' | 'offline' | 'error'
  readonly code: string
  readonly message: string
} {
  if (res.status === 'not_found') {
    return {
      status: 'not_found',
      code: 'not_found',
      message: 'Session or handle not found or excluded from session reads.',
    }
  }
  if (res.status === 'offline') {
    return {
      status: 'offline',
      code: 'offline',
      message: res.message ?? 'Remote machine is offline or did not respond.',
    }
  }
  if (res.status === 'refused') {
    const code =
      res.code === 'agent_reads_disabled' ||
      res.code === 'rate_limited' ||
      res.code === 'invalid_arguments'
        ? res.code
        : 'refused'
    return {
      status: 'refused',
      code,
      message:
        code === 'agent_reads_disabled'
          ? 'Remote agent reads are disabled on the target machine (set [sessions].agent_reads = "transcripts" in targets.toml to opt in).'
          : code === 'rate_limited'
            ? `Target machine rate-limited agent ${toolName} requests; retry shortly.`
            : (res.message ?? `Target machine refused ${toolName} request.`),
    }
  }
  return {
    status: 'error',
    code: 'read_failed',
    message:
      toolName === 'session_search'
        ? 'Failed to search sessions.'
        : 'Failed to inspect session.',
  }
}

/**
 * Serialize MCP tool results for stdio JSON-RPC delivery.
 * RFC 0012 session_read and session_search payloads use compact JSON to avoid
 * the ~21-38% pretty-print byte overhead that pushes 16,000-char responses
 * over MCP host inline spill cliffs.
 */
export function serializeMcpToolResult(
  toolName: string,
  result: unknown,
): string {
  if (toolName === 'session_read' || toolName === 'session_search') {
    return JSON.stringify(result)
  }
  return JSON.stringify(result, null, 2)
}

/**
 * Run a minimal stdio JSON-RPC 2.0 MCP server exposing the Board delegation
 * and read-only session inspection tools to Antigravity, Codex, VS Code, or
 * any MCP host.
 */
export async function runBoardMcpServer(
  options: BoardMcpOptions = {},
): Promise<void> {
  const effectiveOptions: BoardMcpOptions = {
    ...options,
    taintTracker: options.taintTracker ?? new McpSessionTaintTracker(),
  }
  const serverVersion = (await readRuntimeVersion()) ?? '0.7.0'
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const send = (payload: Record<string, unknown>) => {
    process.stdout.write(`${JSON.stringify(payload)}\n`)
  }

  for await (const line of rl) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let req: JsonRpcRequest
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest
    } catch {
      continue
    }
    if (req.id === undefined || req.id === null) {
      continue
    }
    try {
      if (req.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: {
              name: '@gladeai/glade-board',
              version: serverVersion,
            },
          },
        })
      } else if (req.method === 'tools/list') {
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: { tools: listBoardMcpTools(effectiveOptions) },
        })
      } else if (req.method === 'tools/call') {
        const params = req.params ?? {}
        const toolName = String(params.name ?? '')
        const toolArgs =
          typeof params.arguments === 'object' && params.arguments !== null
            ? (params.arguments as Record<string, unknown>)
            : {}
        const result = await handleBoardMcpToolCall(
          toolName,
          toolArgs,
          effectiveOptions,
        )
        send({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            content: [
              {
                type: 'text',
                text: serializeMcpToolResult(toolName, result),
              },
            ],
          },
        })
      } else {
        send({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        })
      }
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id: req.id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        },
      })
    }
  }
}
