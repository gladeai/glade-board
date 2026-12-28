import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  CollaborationThreadView,
  GladeAssignmentV1,
} from '@gladeai/glade-board-protocol/collaboration'
import { runAhpColleagueTurn, runAhpSavedAssignmentTurn } from './ahp-runner.ts'
import type { CodexResume } from './codex-predecessor.ts'
import type { ActionRef } from './gc.ts'
import { runNativeProviderTurn } from './native-runner.ts'
import { runSubprocess } from './subprocess.ts'
import type { DelegationTarget } from './targets.ts'
import type { TurnExecutionResult } from './worker.ts'
import { resolveGladeWorkerBinary } from './worker-bin.ts'

export type LivenessState = 'alive' | 'stopped' | 'unverified'

export type DisposeSessionOutcome =
  | 'eligible'
  | 'disposed'
  | 'not_found'
  | 'still_active'
  | 'unsupported'
  | 'unverified'
  | 'partial_failure'

export interface DisposeSessionResult {
  readonly outcome: DisposeSessionOutcome
  readonly code?: string | undefined
  readonly detail?: string | undefined
}

export interface LocalResourceHandle {
  readonly backend: DelegationTarget['backend']
  readonly targetKind?: 'colleague' | 'saved_assignment' | undefined
  readonly nativeSessionId?: string | undefined
  readonly actionStore?: string | undefined
  readonly actionRef?: ActionRef | undefined
  readonly runDir: string
  readonly codexHome?: string | undefined
  readonly claudeDir?: string | undefined
}

export interface AdapterTurnContext {
  readonly target: DelegationTarget
  readonly binaryPath: string
  readonly configPath?: string | undefined
  readonly runsDir: string
  readonly runDir: string
  readonly threadId: string
  readonly readThread?:
    | ((threadId: string) => Promise<CollaborationThreadView>)
    | undefined
  readonly machine?: string | undefined
  readonly safeThread: string
  readonly safeAssignment: string
  readonly safeAttempt: string
  readonly taskFile: string
  readonly assignment: GladeAssignmentV1
  readonly artifactLines: string
  readonly workspace: string
  readonly workspaceSource:
    | 'project_policy'
    | 'assignment'
    | 'default'
    | 'scratch'
  readonly codexResume?: CodexResume | undefined
  readonly nativeWarmResumeDir?: string | undefined
  readonly desktopMcpPath?: string | undefined
  readonly desktopMcpServerName?: string | undefined
  readonly env: NodeJS.ProcessEnv
  readonly signal: AbortSignal
  readonly onProviderDegraded?:
    | ((reason: string, remediation: string) => void)
    | undefined
}

export interface AdapterLivenessOptions {
  readonly binaryPath?: string | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
}

export interface AdapterDisposeOptions {
  readonly dryRun: boolean
  readonly allowRestartedProfile?: boolean | undefined
  readonly binaryPath?: string | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
}

export type StopAttemptOutcome = 'stopped' | 'not_running' | 'unverified'

export interface ProviderBackendAdapter {
  readonly backend: DelegationTarget['backend']
  executeTurn(ctx: AdapterTurnContext): Promise<TurnExecutionResult>
  stopAttempt?(
    handle: LocalResourceHandle,
    opts?: AdapterLivenessOptions,
  ): Promise<StopAttemptOutcome>
  checkLiveness(
    handle: LocalResourceHandle,
    opts?: AdapterLivenessOptions,
  ): Promise<LivenessState>
  disposeHostSession(
    handle: LocalResourceHandle,
    opts: AdapterDisposeOptions,
  ): Promise<DisposeSessionResult>
}

async function readJsonFile(
  path: string,
): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(path, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as { readonly code?: unknown }).code
    return code === 'EPERM'
  }
}

function parseWorkerDisposeResult(
  stdout: string,
  stderr: string,
  exitCode: number | null,
): DisposeSessionResult {
  const trimmed = stdout.trim()
  if (trimmed.length > 0) {
    try {
      const parsed = JSON.parse(trimmed) as {
        readonly outcome?: unknown
        readonly code?: unknown
        readonly detail?: unknown
      }
      if (
        parsed.outcome === 'eligible' ||
        parsed.outcome === 'disposed' ||
        parsed.outcome === 'not_found' ||
        parsed.outcome === 'still_active' ||
        parsed.outcome === 'unsupported' ||
        parsed.outcome === 'unverified' ||
        parsed.outcome === 'partial_failure'
      ) {
        return {
          outcome: parsed.outcome,
          ...(typeof parsed.code === 'string' ? { code: parsed.code } : {}),
          ...(typeof parsed.detail === 'string'
            ? { detail: parsed.detail }
            : {}),
        }
      }
    } catch {
      // Fall through to partial_failure below.
    }
  }
  return {
    outcome: 'partial_failure',
    code: 'worker_dispose_failed',
    detail:
      stderr.trim() ||
      trimmed ||
      `glade-worker dispose exited with code ${String(exitCode)}`,
  }
}

const ACTIVE_AHP_SKIP_CODES = new Set([
  'active_turn',
  'owner_running',
  'active_clients_present',
  'pending_input',
  'reservation_busy',
])

const ahpAdapter: ProviderBackendAdapter = {
  backend: 'ahp',
  async executeTurn(ctx): Promise<TurnExecutionResult> {
    if (ctx.target.backend !== 'ahp') {
      return {
        kind: 'not_sent',
        outcome: 'failed',
        hasWrittenReply: false,
        summary: `AHP adapter received non-AHP backend "${ctx.target.backend}".`,
        error: 'adapter_backend_mismatch',
      }
    }
    if (ctx.target.kind === 'saved_assignment') {
      return runAhpSavedAssignmentTurn({
        target: ctx.target,
        binaryPath: ctx.binaryPath,
        configPath: ctx.configPath,
        taskFile: ctx.taskFile,
        workspace: ctx.workspace,
        env: ctx.env,
        signal: ctx.signal,
      })
    }
    return runAhpColleagueTurn({
      target: ctx.target,
      binaryPath: ctx.binaryPath,
      runsDir: ctx.runsDir,
      runDir: ctx.runDir,
      threadId: ctx.threadId,
      readThread: ctx.readThread,
      machine: ctx.machine,
      safeThread: ctx.safeThread,
      safeAssignment: ctx.safeAssignment,
      assignment: ctx.assignment,
      artifactLines: ctx.artifactLines,
      workspace: ctx.workspace,
      desktopMcpPath: ctx.desktopMcpPath,
      desktopMcpServerName: ctx.desktopMcpServerName,
      env: ctx.env,
      signal: ctx.signal,
      onProviderDegraded: ctx.onProviderDegraded,
    })
  },

  async checkLiveness(handle, opts): Promise<LivenessState> {
    if (!handle.actionStore || !handle.actionRef) {
      return 'unverified'
    }
    const binaryPath = await resolveGladeWorkerBinary({
      explicitPath: opts?.binaryPath,
    })
    const dir = await mkdtemp(join(tmpdir(), 'glade-ahp-status-'))
    try {
      const reqPath = join(dir, 'status-req.json')
      await writeFile(reqPath, JSON.stringify({ action: handle.actionRef }), {
        mode: 0o600,
      })
      const res = await runSubprocess(
        binaryPath,
        ['action', 'status', handle.actionStore, reqPath],
        { env: opts?.env ?? process.env },
      )
      if (res.code !== 0 || !res.stdout.trim()) return 'unverified'
      const parsed = JSON.parse(res.stdout) as {
        readonly owner?: { readonly state?: unknown }
      }
      const state = parsed.owner?.state
      if (state === 'running') return 'alive'
      if (
        state === 'stopped' ||
        state === 'needs-recovery' ||
        state === 'not-managed'
      ) {
        return 'stopped'
      }
      return 'unverified'
    } catch {
      return 'unverified'
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  },

  async stopAttempt(handle, opts): Promise<StopAttemptOutcome> {
    if (
      handle.targetKind === 'saved_assignment' ||
      !handle.actionStore ||
      !handle.actionRef
    ) {
      return 'unverified'
    }
    const binaryPath = await resolveGladeWorkerBinary({
      explicitPath: opts?.binaryPath,
    })
    const dir = await mkdtemp(join(tmpdir(), 'glade-ahp-stop-'))
    try {
      const reqPath = join(dir, 'stop-req.json')
      await writeFile(
        reqPath,
        JSON.stringify({ action: handle.actionRef, graceMs: 3_000 }),
        { mode: 0o600 },
      )
      const res = await runSubprocess(
        binaryPath,
        ['action', 'stop', handle.actionStore, reqPath],
        { env: opts?.env ?? process.env },
      )
      if (res.code !== 0 || !res.stdout.trim()) return 'unverified'
      const parsed = JSON.parse(res.stdout) as { readonly status?: unknown }
      if (parsed.status === 'stopped') return 'stopped'
      if (parsed.status === 'not-running') return 'not_running'
      return 'unverified'
    } catch {
      return 'unverified'
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  },

  async disposeHostSession(handle, opts): Promise<DisposeSessionResult> {
    if (handle.targetKind === 'saved_assignment') {
      return {
        outcome: 'unsupported',
        code: 'saved_assignment_excluded',
        detail:
          'Saved assignments are excluded from automated host-session disposal.',
      }
    }
    if (!handle.actionStore || !handle.actionRef) {
      return {
        outcome: 'unverified',
        code: 'missing_action_provenance',
        detail:
          'Missing local actionStore or actionRef for AHP session disposal.',
      }
    }
    const binaryPath = await resolveGladeWorkerBinary({
      explicitPath: opts.binaryPath,
    })
    const dir = await mkdtemp(join(tmpdir(), 'glade-ahp-dispose-'))
    try {
      const reqPath = join(dir, 'dispose-req.json')
      await writeFile(
        reqPath,
        JSON.stringify({
          action: handle.actionRef,
          dryRun: opts.dryRun,
          allowRestartedProfile: opts.allowRestartedProfile === true,
        }),
        { mode: 0o600 },
      )
      const res = await runSubprocess(
        binaryPath,
        ['action', 'dispose', handle.actionStore, reqPath],
        { env: opts.env ?? process.env },
      )
      const trimmed = res.stdout.trim()
      if (!trimmed) {
        return {
          outcome: 'partial_failure',
          code: 'worker_dispose_failed',
          detail:
            res.stderr.trim() ||
            `glade-worker action dispose exited with code ${String(res.code)}`,
        }
      }
      const parsed = JSON.parse(trimmed) as {
        readonly status?: unknown
        readonly code?: unknown
        readonly reason?: unknown
      }
      const code = typeof parsed.code === 'string' ? parsed.code : undefined
      const detail =
        typeof parsed.reason === 'string' ? parsed.reason : undefined
      if (parsed.status === 'eligible') {
        return {
          outcome: 'eligible',
          ...(code ? { code } : {}),
          ...(detail ? { detail } : {}),
        }
      }
      if (
        parsed.status === 'disposed' ||
        parsed.status === 'already-disposed'
      ) {
        return {
          outcome: 'disposed',
          ...(parsed.status === 'already-disposed'
            ? { code: 'already_disposed' }
            : code
              ? { code }
              : {}),
          ...(detail ? { detail } : {}),
        }
      }
      if (parsed.status === 'not-found') {
        return {
          outcome: 'not_found',
          ...(code ? { code } : {}),
          ...(detail ? { detail } : {}),
        }
      }
      if (parsed.status === 'skipped') {
        if (code === 'saved_assignment_excluded') {
          return {
            outcome: 'unsupported',
            code,
            ...(detail ? { detail } : {}),
          }
        }
        if (code && ACTIVE_AHP_SKIP_CODES.has(code)) {
          return {
            outcome: 'still_active',
            code,
            ...(detail ? { detail } : {}),
          }
        }
        return {
          outcome: 'unverified',
          ...(code ? { code } : {}),
          ...(detail ? { detail } : {}),
        }
      }
      return {
        outcome: 'partial_failure',
        code: 'unexpected_action_dispose_reply',
        detail: trimmed,
      }
    } catch (err) {
      return {
        outcome: 'partial_failure',
        code: 'worker_dispose_failed',
        detail: err instanceof Error ? err.message : String(err),
      }
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  },
}

const claudeAdapter: ProviderBackendAdapter = {
  backend: 'claude',
  async executeTurn(ctx): Promise<TurnExecutionResult> {
    const { target } = ctx
    if (target.backend !== 'claude') {
      return {
        kind: 'not_sent',
        outcome: 'failed',
        hasWrittenReply: false,
        summary: `Claude adapter received backend "${target.backend}".`,
        error: 'adapter_backend_mismatch',
      }
    }
    return runNativeProviderTurn({
      target: { ...target, backend: 'claude' },
      binaryPath: ctx.binaryPath,
      runsDir: ctx.runsDir,
      runDir: ctx.runDir,
      safeAssignment: ctx.safeAssignment,
      safeAttempt: ctx.safeAttempt,
      taskFile: ctx.taskFile,
      assignment: ctx.assignment,
      workspace: ctx.workspace,
      workspaceSource: ctx.workspaceSource,
      nativeWarmResumeDir: ctx.nativeWarmResumeDir,
      desktopMcpPath: ctx.desktopMcpPath,
      env: ctx.env,
      signal: ctx.signal,
    })
  },

  async checkLiveness(handle, opts): Promise<LivenessState> {
    if (!existsSync(join(handle.runDir, 'intent.json'))) {
      return 'unverified'
    }
    if (existsSync(join(handle.runDir, 'completion.json'))) {
      return 'stopped'
    }
    const binaryPath = await resolveGladeWorkerBinary({
      explicitPath: opts?.binaryPath,
    })
    const res = await runSubprocess(
      binaryPath,
      ['claude', 'status', '--run-dir', handle.runDir],
      { env: opts?.env ?? process.env },
    )
    const trimmed = res.stdout.trim()
    if (!trimmed) return 'unverified'
    try {
      const parsed = JSON.parse(trimmed) as { readonly liveness?: unknown }
      if (parsed.liveness === 'active') return 'alive'
      if (parsed.liveness === 'terminal' || parsed.liveness === 'owner-dead') {
        return 'stopped'
      }
      return 'unverified'
    } catch {
      return 'unverified'
    }
  },

  async disposeHostSession(handle, opts): Promise<DisposeSessionResult> {
    const completion = await readJsonFile(
      join(handle.runDir, 'completion.json'),
    )
    const intent = await readJsonFile(join(handle.runDir, 'intent.json'))
    const sessionId =
      handle.nativeSessionId ??
      (typeof completion?.sessionId === 'string'
        ? completion.sessionId
        : undefined) ??
      (typeof intent?.sessionId === 'string' ? intent.sessionId : undefined)
    if (!sessionId) {
      return {
        outcome: 'unverified',
        code: 'missing_session_id',
        detail: 'Missing local Claude sessionId provenance.',
      }
    }
    const binaryPath = await resolveGladeWorkerBinary({
      explicitPath: opts.binaryPath,
    })
    const args = [
      'claude',
      'dispose',
      '--run-dir',
      handle.runDir,
      '--session-id',
      sessionId,
      opts.dryRun ? '--dry-run' : '--apply',
    ]
    if (handle.claudeDir) {
      args.push('--claude-dir', handle.claudeDir)
    }
    const res = await runSubprocess(binaryPath, args, {
      env: opts.env ?? process.env,
    })
    return parseWorkerDisposeResult(res.stdout, res.stderr, res.code)
  },
}

const codexAdapter: ProviderBackendAdapter = {
  backend: 'codex',
  async executeTurn(ctx): Promise<TurnExecutionResult> {
    const { target } = ctx
    if (target.backend !== 'codex') {
      return {
        kind: 'not_sent',
        outcome: 'failed',
        hasWrittenReply: false,
        summary: `Codex adapter received backend "${target.backend}".`,
        error: 'adapter_backend_mismatch',
      }
    }
    return runNativeProviderTurn({
      target: { ...target, backend: 'codex' },
      binaryPath: ctx.binaryPath,
      runsDir: ctx.runsDir,
      runDir: ctx.runDir,
      safeAssignment: ctx.safeAssignment,
      safeAttempt: ctx.safeAttempt,
      taskFile: ctx.taskFile,
      assignment: ctx.assignment,
      workspace: ctx.workspace,
      workspaceSource: ctx.workspaceSource,
      codexResume: ctx.codexResume,
      desktopMcpPath: ctx.desktopMcpPath,
      env: ctx.env,
      signal: ctx.signal,
    })
  },

  async checkLiveness(handle): Promise<LivenessState> {
    if (existsSync(join(handle.runDir, 'completion.json'))) {
      return 'stopped'
    }
    return 'unverified'
  },

  async disposeHostSession(handle, opts): Promise<DisposeSessionResult> {
    const completion = await readJsonFile(
      join(handle.runDir, 'completion.json'),
    )
    const threadId =
      handle.nativeSessionId ??
      (typeof completion?.threadId === 'string'
        ? completion.threadId
        : undefined)
    if (!threadId) {
      return {
        outcome: 'unverified',
        code: 'missing_thread_id',
        detail: 'Missing local Codex threadId provenance.',
      }
    }
    const binaryPath = await resolveGladeWorkerBinary({
      explicitPath: opts.binaryPath,
    })
    const args = [
      'codex',
      'dispose',
      '--run-dir',
      handle.runDir,
      '--thread-id',
      threadId,
      opts.dryRun ? '--dry-run' : '--apply',
    ]
    if (handle.codexHome) {
      args.push('--codex-home', handle.codexHome)
    }
    const res = await runSubprocess(binaryPath, args, {
      env: opts.env ?? process.env,
    })
    return parseWorkerDisposeResult(res.stdout, res.stderr, res.code)
  },
}

const googleAdapter: ProviderBackendAdapter = {
  backend: 'google',
  async executeTurn(ctx): Promise<TurnExecutionResult> {
    const { target } = ctx
    if (target.backend !== 'google') {
      return {
        kind: 'not_sent',
        outcome: 'failed',
        hasWrittenReply: false,
        summary: `Google adapter received backend "${target.backend}".`,
        error: 'adapter_backend_mismatch',
      }
    }
    return runNativeProviderTurn({
      target: { ...target, backend: 'google' },
      binaryPath: ctx.binaryPath,
      runsDir: ctx.runsDir,
      runDir: ctx.runDir,
      safeAssignment: ctx.safeAssignment,
      safeAttempt: ctx.safeAttempt,
      taskFile: ctx.taskFile,
      assignment: ctx.assignment,
      workspace: ctx.workspace,
      workspaceSource: ctx.workspaceSource,
      nativeWarmResumeDir: ctx.nativeWarmResumeDir,
      desktopMcpPath: ctx.desktopMcpPath,
      env: ctx.env,
      signal: ctx.signal,
    })
  },

  async checkLiveness(handle): Promise<LivenessState> {
    const intent = await readJsonFile(join(handle.runDir, 'intent.json'))
    const lineage =
      typeof intent?.lineage === 'string' ? intent.lineage : undefined
    if (lineage) {
      const owner = await readJsonFile(join(lineage, 'owner.json'))
      if (typeof owner?.pid === 'number' && isPidAlive(owner.pid)) {
        return 'alive'
      }
    }
    if (existsSync(join(handle.runDir, 'completion.json'))) {
      return 'stopped'
    }
    return 'unverified'
  },

  async disposeHostSession(handle, opts): Promise<DisposeSessionResult> {
    const completion = await readJsonFile(
      join(handle.runDir, 'completion.json'),
    )
    const conversationId =
      handle.nativeSessionId ??
      (typeof completion?.conversationId === 'string'
        ? completion.conversationId
        : undefined)
    if (!conversationId) {
      return {
        outcome: 'unverified',
        code: 'missing_conversation_id',
        detail: 'Missing local Google conversationId provenance.',
      }
    }
    const binaryPath = await resolveGladeWorkerBinary({
      explicitPath: opts.binaryPath,
    })
    const args = [
      'google',
      'dispose',
      '--run-dir',
      handle.runDir,
      '--conversation-id',
      conversationId,
      opts.dryRun ? '--dry-run' : '--apply',
    ]
    const res = await runSubprocess(binaryPath, args, {
      env: opts.env ?? process.env,
    })
    return parseWorkerDisposeResult(res.stdout, res.stderr, res.code)
  },
}

/**
 * Compile-time-exhaustive backend registry covering every `DelegationTarget['backend']`.
 * Adding a new backend to `TargetBackend` fails `tsc` until `executeTurn`,
 * `checkLiveness`, and `disposeHostSession` are implemented here.
 */
export const PROVIDER_ADAPTERS = {
  ahp: ahpAdapter,
  claude: claudeAdapter,
  codex: codexAdapter,
  google: googleAdapter,
} satisfies Record<DelegationTarget['backend'], ProviderBackendAdapter>
