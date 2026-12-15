import { spawn } from 'node:child_process'
import {
  access,
  mkdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import {
  checkTargetConstraints,
  type AttestedWorker,
} from '@gladeai/agent-plugins/collaboration'
import { defaultMachineId } from './presence.ts'
import { mergeProjectPolicies } from './policies.ts'
import { managedAgentDelegationPath } from './provision.ts'
import {
  loadTargetsConfig,
  resolveProjectPolicy,
  type DelegationTarget,
  type ProjectPolicy,
} from './targets.ts'
import type { DelegationExecutor, TurnExecutionResult } from './worker.ts'

export interface AgentDelegationExecutorOptions {
  readonly target: DelegationTarget
  readonly binaryPath: string
  readonly runsDir: string
  readonly configPath?: string | undefined
  readonly machineId?: string | undefined
  readonly accountPrincipal?: string | undefined
  readonly defaultWorkspace?: string | undefined
  readonly getBoardPolicies?:
    | (() => Promise<readonly ProjectPolicy[]> | readonly ProjectPolicy[])
    | undefined
  readonly onProviderDegraded?: (reason: string, remediation: string) => void
}

export interface DoctorUsageWindow {
  readonly label: string
  readonly usedPercent?: number | undefined
  readonly remainingPercent?: number | undefined
  readonly resetsAt?: string | undefined
  readonly resetsIn?: string | undefined
}

export interface DoctorTargetUsage {
  readonly source: string
  readonly windows: readonly DoctorUsageWindow[]
  readonly observedAt?: string | undefined
}

export interface DoctorTargetHealth {
  readonly name: string
  readonly backend: string
  readonly domain?: string | undefined
  readonly model?: string | undefined
  readonly ready: boolean
  readonly status: 'ready' | 'degraded' | 'unknown'
  readonly reason?: string | undefined
  readonly remediation?: string | undefined
  readonly usage?: DoctorTargetUsage | undefined
  readonly details?: Record<string, unknown> | undefined
}

export interface DoctorReport {
  readonly version: string
  readonly configPath?: string | undefined
  readonly configExists: boolean
  readonly configError?: string | undefined
  readonly targets: readonly DoctorTargetHealth[]
}

const STRIPPED_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
] as const

function sanitizedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of STRIPPED_ENV_KEYS) {
    delete env[key]
  }
  return env
}

export async function resolveAgentDelegationBinary(
  explicitPath?: string,
  rootDir?: string,
): Promise<string> {
  const candidates = [
    explicitPath,
    process.env.AGENT_DELEGATION_BIN,
    managedAgentDelegationPath(rootDir),
    'agent-delegation',
  ].filter((v): v is string => typeof v === 'string' && v.length > 0)

  for (const candidate of candidates) {
    if (candidate === 'agent-delegation') return candidate
    try {
      await access(candidate)
      return candidate
    } catch {
      // try next
    }
  }
  return 'agent-delegation'
}

interface ExecResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
}

function runSubprocess(
  command: string,
  args: readonly string[],
  opts: {
    readonly cwd?: string | undefined
    readonly env: NodeJS.ProcessEnv
    readonly signal?: AbortSignal | undefined
  },
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const isWinCmd =
      process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)
    const child = spawn(command, [...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(isWinCmd ? { shell: true } : {}),
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })

    const onAbort = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
    }
    if (opts.signal?.aborted) {
      onAbort()
    } else if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (err) => {
      opts.signal?.removeEventListener('abort', onAbort)
      reject(err)
    })
    child.on('close', (code, signal) => {
      opts.signal?.removeEventListener('abort', onAbort)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

/**
 * Run read-only `agent-delegation doctor --json` preflight checks before
 * advertising or claiming tasks.
 */
export async function runAgentDelegationDoctor(opts: {
  readonly binaryPath?: string | undefined
  readonly configPath?: string | undefined
  readonly targetName?: string | undefined
  readonly signal?: AbortSignal | undefined
}): Promise<DoctorReport> {
  const binaryPath = await resolveAgentDelegationBinary(opts.binaryPath)
  const args: string[] = []
  if (opts.configPath) args.push('--config', opts.configPath)
  args.push('doctor', '--json')
  if (opts.targetName) args.push('--target', opts.targetName)

  const res = await runSubprocess(binaryPath, args, {
    env: process.env,
    signal: opts.signal,
  })
  if (res.code !== 0) {
    throw new Error(
      `agent-delegation doctor failed (exit ${String(res.code)}): ${res.stderr.trim() || res.stdout.trim()}`,
    )
  }
  return JSON.parse(res.stdout) as DoctorReport
}

async function readTextIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

interface StructuredAhpConversationRef {
  readonly threadKey: string
  readonly assignmentRef: Record<string, unknown>
}

function parseAhpConversationRef(
  raw: string | undefined,
): StructuredAhpConversationRef | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<StructuredAhpConversationRef>
    if (
      typeof parsed.threadKey === 'string' &&
      parsed.threadKey.length > 0 &&
      typeof parsed.assignmentRef === 'object' &&
      parsed.assignmentRef !== null
    ) {
      return {
        threadKey: parsed.threadKey,
        assignmentRef: parsed.assignmentRef,
      }
    }
    return null
  } catch {
    return null
  }
}

async function resolveAbsoluteCliPath(
  cli: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  if (isAbsolute(cli)) return cli
  const lookupCmd = process.platform === 'win32' ? 'where' : 'which'
  try {
    const res = await runSubprocess(lookupCmd, [cli], { env })
    const first = res.stdout.trim().split(/\r?\n/)[0]?.trim()
    if (res.code === 0 && first && isAbsolute(first)) {
      return first
    }
  } catch {
    // fallback below
  }
  if (process.platform === 'darwin' && cli === 'code') {
    const macDefault =
      '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'
    try {
      await access(macDefault)
      return macDefault
    } catch {
      // ignore
    }
  }
  return cli
}

function isProviderSetupGateError(message: string): boolean {
  return (
    message.includes('Configure, then return to this chat') ||
    message.includes('Finish setting up')
  )
}

function buildAttestedWorker(
  target: DelegationTarget,
  accountPrincipal: string,
  machine: string,
): AttestedWorker {
  if (target.backend === 'claude') {
    return {
      host: 'claude',
      machine,
      accountPrincipal,
      model:
        target.kind === 'colleague' ? (target.model ?? 'claude') : 'claude',
      modelAttestation: 'per_turn',
      reasoning: target.kind === 'colleague' ? target.reasoning : undefined,
      capabilities: {
        streaming: true,
        steering: false,
        liveSkillServing: false,
      },
    }
  }
  if (target.backend === 'google') {
    return {
      host: 'google',
      machine,
      accountPrincipal,
      model:
        target.kind === 'colleague' ? (target.model ?? 'google') : 'google',
      modelAttestation: 'host_selected',
      reasoning: target.kind === 'colleague' ? target.reasoning : undefined,
      capabilities: {
        streaming: false,
        steering: false,
        liveSkillServing: false,
      },
    }
  }
  if (target.backend === 'codex') {
    return {
      host: 'codex',
      machine,
      accountPrincipal,
      model: target.kind === 'colleague' ? (target.model ?? 'codex') : 'codex',
      modelAttestation: 'catalog',
      reasoning: target.kind === 'colleague' ? target.reasoning : undefined,
      capabilities: {
        streaming: false,
        steering: false,
        liveSkillServing: false,
      },
    }
  }
  return {
    host: 'ahp',
    machine,
    accountPrincipal,
    model: target.kind === 'colleague' ? (target.model ?? 'ahp') : target.name,
    modelAttestation: 'catalog',
    reasoning: target.kind === 'colleague' ? target.reasoning : undefined,
    capabilities: {
      streaming: true,
      steering: false,
      liveSkillServing: true,
    },
  }
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await stat(dirPath)).isDirectory()
  } catch {
    return false
  }
}

export type WorkspaceResolution =
  | {
      readonly ok: true
      readonly workspace: string
      readonly source: 'project_policy' | 'assignment' | 'default' | 'scratch'
    }
  | {
      readonly ok: false
      readonly reason: string
      readonly remediation: string
    }

/**
 * Resolve the worker-side execution workspace for an assignment fail-closed:
 * 0. When `workspaceMode === 'none'`, bind to an isolated empty per-attempt
 *    scratch directory (`scratchDir`) so workspace-independent reasoning,
 *    questions, and design reviews run cleanly without requiring a local repo
 *    checkout or exposing `$HOME`.
 * 1. Prefer the worker machine's own `[projects.*].workspace` mapping for
 *    `projectName` (so cross-machine Mac <-> Windows runs bind to each machine's
 *    real local checkout).
 * 2. Otherwise, if the assignment supplied an explicit `assignmentWorkspace`,
 *    require that it exists on this machine — never silently fall back to `$HOME`.
 * 3. Otherwise use `defaultWorkspace` if it exists on disk.
 */
export async function resolveWorkerWorkspace(opts: {
  readonly projectName: string
  readonly assignmentWorkspace?: string | undefined
  readonly workspaceMode?: 'required' | 'none' | undefined
  readonly scratchDir?: string | undefined
  readonly configPath?: string | undefined
  readonly defaultWorkspace?: string | undefined
}): Promise<WorkspaceResolution> {
  if (opts.workspaceMode === 'none') {
    if (!opts.scratchDir) {
      return {
        ok: false,
        reason:
          'Workspace-independent execution requested (workspaceMode="none") without a scratch directory.',
        remediation:
          'Provide a per-attempt scratchDir to resolveWorkerWorkspace.',
      }
    }
    await mkdir(opts.scratchDir, { recursive: true, mode: 0o700 })
    return {
      ok: true,
      workspace: opts.scratchDir,
      source: 'scratch',
    }
  }
  if (opts.configPath) {
    try {
      const cfg = await loadTargetsConfig(opts.configPath)
      const policy = resolveProjectPolicy(cfg, opts.projectName)
      if (policy?.workspace) {
        if (await isExistingDirectory(policy.workspace)) {
          return {
            ok: true,
            workspace: policy.workspace,
            source: 'project_policy',
          }
        }
        return {
          ok: false,
          reason: `Configured local workspace "${policy.workspace}" for project "${opts.projectName}" does not exist on this machine.`,
          remediation: `Check out "${opts.projectName}" at "${policy.workspace}" or update [projects."${policy.pattern}"].workspace in targets.toml.`,
        }
      }
    } catch {
      // ignore missing/unreadable targets.toml here and fall through
    }
  }

  if (opts.assignmentWorkspace) {
    if (await isExistingDirectory(opts.assignmentWorkspace)) {
      return {
        ok: true,
        workspace: opts.assignmentWorkspace,
        source: 'assignment',
      }
    }
    return {
      ok: false,
      reason: `Workspace "${opts.assignmentWorkspace}" for project "${opts.projectName}" does not exist on this worker machine (refusing to fall back to home directory).`,
      remediation: `Configure a local checkout path on this worker with: glade-board project add "${opts.projectName}" --allowed personal,work --prefer personal --workspace <local-path>`,
    }
  }

  if (
    opts.defaultWorkspace &&
    (await isExistingDirectory(opts.defaultWorkspace))
  ) {
    return { ok: true, workspace: opts.defaultWorkspace, source: 'default' }
  }

  return {
    ok: false,
    reason: `No valid local workspace is configured for project "${opts.projectName}" on this worker machine.`,
    remediation: `Configure a local checkout path on this worker with: glade-board project add "${opts.projectName}" --allowed personal,work --prefer personal --workspace <local-path>`,
  }
}

type TurnRequest = Parameters<DelegationExecutor['executeTurn']>[0]

interface CodexResume {
  readonly directory: string
  readonly reviewedFailure: boolean
}

async function resolveCodexPredecessor(
  request: TurnRequest,
  runsRoot: string,
  worker: AttestedWorker,
): Promise<CodexResume> {
  const { thread, threadId, assignment } = request
  const previous = assignment.predecessor
  const match = /^glade-run-v1:([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)$/.exec(
    previous?.conversationRef ?? '',
  )
  if (!match || match[0] !== previous?.conversationRef) {
    throw new Error(
      'Expected an opaque glade-run-v1 assignment/attempt reference.',
    )
  }
  const [, assignmentId, attemptId] = match
  if (
    !thread ||
    thread.threadId !== threadId ||
    previous.threadId !== threadId ||
    assignmentId === assignment.assignmentId ||
    !worker.machine ||
    assignment.target.constraints.machine !== worker.machine
  ) {
    throw new Error(
      'Codex continuation requires the original Board thread and pinned machine.',
    )
  }

  const assignments = thread.assignments.filter(
    (a) => a.data.assignmentId === assignmentId,
  )
  const verdicts = thread.verdicts.filter(
    (v) =>
      v.data.assignmentId === assignmentId && v.data.attemptId === attemptId,
  )
  const deliveries = thread.deliveries.filter(
    (d) =>
      d.data.assignmentId === assignmentId &&
      d.data.attemptId === attemptId &&
      d.data.transportState === 'answered',
  )
  if (
    assignments.length !== 1 ||
    verdicts.length !== 1 ||
    deliveries.length !== 1
  ) {
    throw new Error(
      'Missing or ambiguous Codex predecessor assignment, verdict, or delivery.',
    )
  }
  const prior = assignments[0]!.data
  const verdict = verdicts[0]!
  const delivery = deliveries[0]!.data
  if (
    !verdict.data.hasWrittenReply ||
    (verdict.data.outcome !== 'completed_turn' &&
      verdict.data.outcome !== 'failed') ||
    verdict.data.contributionId !== previous.contributionId ||
    delivery.conversationRef !== previous.conversationRef ||
    prior.project.name !== assignment.project.name ||
    prior.project.workspaceMode !== assignment.project.workspaceMode ||
    prior.project.workspace !== assignment.project.workspace ||
    prior.target.profile !== assignment.target.profile
  ) {
    throw new Error(
      'Codex predecessor does not match the completed Board contribution, project, and profile.',
    )
  }
  const reviewedFailure = verdict.data.outcome === 'failed'
  if (
    reviewedFailure &&
    !thread.reviews.some(
      ({ data }) =>
        data.decision === 'needs_followup' &&
        data.verdictMessageId === verdict.messageId &&
        data.assignmentId === assignmentId &&
        data.contributionId === previous.contributionId,
    )
  ) {
    throw new Error(
      'Continuing a failed Codex contribution requires a needs_followup review of that verdict.',
    )
  }
  const original = delivery.attested
  if (
    original.machine !== worker.machine ||
    original.host !== worker.host ||
    original.accountPrincipal !== worker.accountPrincipal ||
    original.model !== worker.model ||
    original.reasoning !== worker.reasoning ||
    !checkTargetConstraints(assignment.target.constraints, worker).ok
  ) {
    throw new Error(
      'Codex worker does not match predecessor attestation or target constraints.',
    )
  }
  const dir = join(runsRoot, prior.assignmentId, delivery.attemptId, 'runner')
  if ((await realpath(dir)) !== dir)
    throw new Error('Codex predecessor directory contains a symlink.')
  return { directory: dir, reviewedFailure }
}

/**
 * Create a fail-closed `DelegationExecutor` backed by the cross-platform
 * `agent-delegation` executable (`claude`, `google`, `codex`, or `ahp` targets).
 */
export function createAgentDelegationExecutor(
  options: AgentDelegationExecutorOptions,
): DelegationExecutor {
  const { target, binaryPath, runsDir, configPath, defaultWorkspace } = options
  const accountPrincipal =
    options.accountPrincipal ??
    (target.kind === 'colleague' && target.account
      ? target.account
      : (process.env.USER ?? process.env.USERNAME ?? 'local'))
  const profile =
    target.kind === 'colleague' && target.profile ? target.profile : target.name
  const machine = options.machineId ?? defaultMachineId()
  const attested = buildAttestedWorker(target, accountPrincipal, machine)

  return {
    profile,
    attested,
    allowedProjects: target.kind === 'colleague' ? target.projects : undefined,
    async checkProjectPolicy(projectName: string) {
      if (!configPath) return { allowed: true as const }
      let cfg: Awaited<ReturnType<typeof loadTargetsConfig>>
      try {
        cfg = await loadTargetsConfig(configPath)
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code
        if (code === 'ENOENT') {
          return {
            allowed: false as const,
            reason: `Worker targets.toml (${configPath}) is missing; refusing to authorize project "${projectName}" (fail-closed).`,
          }
        }
        return {
          allowed: false as const,
          reason: `Failed to parse worker targets.toml (${configPath}): ${err instanceof Error ? err.message : String(err)} (fail-closed).`,
        }
      }

      const boardPolicies = options.getBoardPolicies
        ? await options.getBoardPolicies()
        : []
      const effectiveProjects = mergeProjectPolicies(
        cfg.projects,
        boardPolicies,
      )
      const effectiveCfg = { ...cfg, projects: effectiveProjects }

      if (effectiveProjects.length === 0) {
        // Explicit per-target `projects = [...]` allowlist still works when
        // no [projects.*] domain policies exist; otherwise fail closed when
        // the target has a billing domain (`work` / `personal`) so an
        // unconfigured worker cannot bypass billing isolation.
        const hasTargetAllowlist =
          target.kind === 'colleague' &&
          Boolean(target.projects && target.projects.length > 0)
        const targetDomain =
          target.domain ??
          (target.name.startsWith('personal-')
            ? 'personal'
            : target.name.startsWith('work-')
              ? 'work'
              : undefined)
        if (hasTargetAllowlist || !targetDomain) {
          return { allowed: true as const }
        }
        return {
          allowed: false as const,
          reason: `No [projects.*] policy is configured in worker targets.toml or Board policies for "${projectName}" (fail-closed). Run: glade-board project add "${projectName}" --allowed personal,work --prefer personal`,
        }
      }

      const policy = resolveProjectPolicy(effectiveCfg, projectName)
      if (!policy) {
        return {
          allowed: false as const,
          reason: `Project "${projectName}" is not listed in worker targets.toml [projects.*] policy (fail-closed).`,
        }
      }
      const targetDomain =
        target.domain ??
        (target.name.startsWith('personal-')
          ? 'personal'
          : target.name.startsWith('work-')
            ? 'work'
            : undefined)
      if (targetDomain && !policy.allowedDomains.includes(targetDomain)) {
        return {
          allowed: false as const,
          reason: `Worker target "${target.name}" (${targetDomain}) is not allowed for project "${projectName}" (allowed: ${policy.allowedDomains.join(', ')}).`,
        }
      }
      return { allowed: true as const }
    },
    async executeTurn(request): Promise<TurnExecutionResult> {
      const { threadId, assignment, attemptId, signal } = request
      const safeThread = threadId.replace(/[^a-zA-Z0-9_-]/g, '_')
      const safeAssignment = assignment.assignmentId.replace(
        /[^a-zA-Z0-9_-]/g,
        '_',
      )
      const safeAttempt = attemptId.replace(/[^a-zA-Z0-9_-]/g, '_')
      let runDir = join(runsDir, safeAssignment, safeAttempt)
      let codexResume: CodexResume | undefined
      if (target.backend === 'codex') {
        try {
          if (
            safeAssignment !== assignment.assignmentId ||
            !safeAssignment ||
            safeAttempt !== attemptId ||
            !safeAttempt
          ) {
            throw new Error('Unsafe Codex assignment or attempt ID.')
          }
          await mkdir(runsDir, { recursive: true, mode: 0o700 })
          const root = await realpath(runsDir)
          if (assignment.predecessor) {
            codexResume = await resolveCodexPredecessor(request, root, attested)
          }
          const parent = join(root, safeAssignment)
          await mkdir(parent, { recursive: true, mode: 0o700 })
          if ((await realpath(parent)) !== parent)
            throw new Error('Codex attempt parent contains a symlink.')
          runDir = join(parent, safeAttempt)
          await mkdir(runDir, { mode: 0o700 })
        } catch (err) {
          return {
            outcome: 'failed',
            hasWrittenReply: false,
            summary: err instanceof Error ? err.message : String(err),
            error: 'unsafe_codex_run',
          }
        }
      } else {
        await mkdir(runDir, { recursive: true, mode: 0o700 })
      }

      const taskFile = join(runDir, 'task.txt')
      const artifactLines = assignment.brief.artifactRefs?.length
        ? `\n\nReferenced artifacts:\n${assignment.brief.artifactRefs.map((r) => `- ${r}`).join('\n')}`
        : ''
      await writeFile(
        taskFile,
        `${assignment.brief.summary}${artifactLines}\n`,
        { mode: 0o600 },
      )

      const env = sanitizedEnv()
      const resolvedWs = await resolveWorkerWorkspace({
        projectName: assignment.project.name,
        assignmentWorkspace: assignment.project.workspace,
        workspaceMode: assignment.project.workspaceMode,
        scratchDir: join(runDir, 'scratch'),
        configPath,
        defaultWorkspace,
      })
      if (!resolvedWs.ok) {
        return {
          outcome: 'failed',
          hasWrittenReply: false,
          summary: `${resolvedWs.reason} ${resolvedWs.remediation}`,
          error: 'workspace_not_found',
        }
      }
      const workspace = resolvedWs.workspace

      if (target.backend === 'ahp' && target.kind === 'colleague') {
        const hasPredecessor = assignment.predecessor !== undefined
        const prevRef = parseAhpConversationRef(
          assignment.predecessor?.conversationRef,
        )
        if (hasPredecessor && prevRef === null) {
          return {
            outcome: 'failed',
            hasWrittenReply: false,
            summary:
              'Continuation requested with missing or malformed predecessor conversationRef (fail-closed).',
            error: 'missing_or_malformed_predecessor_ref',
          }
        }
        const isContinuation = prevRef !== null
        // Per-thread action store keyed by opaque threadKey (never leaks host absolute paths).
        const threadKey = prevRef?.threadKey ?? safeThread
        const actionStore = join(
          runsDir,
          'threads',
          threadKey,
          'ahp-action-store',
        )
        await mkdir(actionStore, { recursive: true, mode: 0o700 })

        // Address the native action journal by assignmentId alone (not attemptId)
        // so crash recovery reconciles against the exact existing dispatch.
        const original = {
          reference: { runId: safeAssignment, stepId: safeAssignment },
          submissionId: safeAssignment,
          callId: safeAssignment,
          recordedInput: { [target.name]: assignment.brief.summary },
        }
        const preparePath = join(runDir, 'prepare.json')
        const launchPath = join(runDir, 'launch.json')
        const resultReqPath = join(runDir, 'result-req.json')
        const promptText = `${assignment.brief.summary}${artifactLines}\n`

        let launchPayload: Record<string, unknown>

        if (isContinuation) {
          // action-wire.md: continuation uses kind: "continue", omits config,
          // and passes predecessor structured assignmentRef in the same store.
          launchPayload = {
            original,
            key: target.name,
            kind: 'continue',
            target: target.name,
            predecessor: prevRef.assignmentRef,
            prompt: promptText,
          }
        } else {
          const codeBin = await resolveAbsoluteCliPath(
            target.code ?? 'code',
            env,
          )
          const psArgs = ['agent', 'ps', '--all', '--json']
          if (target.userDataDir) {
            psArgs.push('--user-data-dir', target.userDataDir)
          }
          const psRes = await runSubprocess(codeBin, psArgs, {
            cwd: workspace,
            env,
            signal,
          })
          if (psRes.code !== 0) {
            return {
              outcome: 'failed',
              hasWrittenReply: false,
              summary: 'Failed to discover live VS Code AHP host.',
              error: psRes.stderr.trim() || psRes.stdout.trim(),
            }
          }
          let instanceId: string | undefined
          try {
            const hosts = JSON.parse(psRes.stdout) as {
              readonly host?: { readonly instanceId?: string }
            }[]
            instanceId = hosts[0]?.host?.instanceId
          } catch {
            instanceId = undefined
          }
          if (!instanceId) {
            return {
              outcome: 'failed',
              hasWrittenReply: false,
              summary: 'No live VS Code AHP editor instance found.',
              error: 'code agent ps returned no host instanceId.',
            }
          }

          const defaultProfileDir =
            process.platform === 'darwin'
              ? join(homedir(), 'Library', 'Application Support', 'Code')
              : process.platform === 'win32'
                ? join(
                    process.env.APPDATA ??
                      join(homedir(), 'AppData', 'Roaming'),
                    'Code',
                  )
                : join(
                    process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'),
                    'Code',
                  )
          const modelId = target.model
          if (!modelId) {
            return {
              outcome: 'failed',
              hasWrittenReply: false,
              summary: `AHP colleague target "${target.name}" is missing an explicit model ID.`,
              error: 'missing_explicit_model',
            }
          }
          const routePath = join(runDir, 'route.json')
          const route = {
            cli: codeBin,
            profile: target.userDataDir ?? defaultProfileDir,
            instanceId,
            workspace: workspace ?? process.cwd(),
            provider: target.provider ?? 'copilotcli',
            model: {
              id: modelId,
              ...(target.reasoning ? { thinkingLevel: target.reasoning } : {}),
            },
            sessionPolicy: {
              isolation: 'folder',
              mode: 'interactive',
              autoApprove: target.autoApprove ?? 'default',
            },
          }
          await writeFile(routePath, JSON.stringify(route, null, 2) + '\n', {
            mode: 0o600,
          })
          launchPayload = {
            original,
            key: target.name,
            kind: 'start',
            target: target.name,
            config: routePath,
            prompt: promptText,
          }
        }

        await writeFile(
          preparePath,
          JSON.stringify({ original, keys: [target.name] }) + '\n',
          { mode: 0o600 },
        )
        await writeFile(launchPath, JSON.stringify(launchPayload) + '\n', {
          mode: 0o600,
        })
        await writeFile(
          resultReqPath,
          JSON.stringify({ original, key: target.name }) + '\n',
          { mode: 0o600 },
        )

        const prepRes = await runSubprocess(
          binaryPath,
          ['action', 'prepare', actionStore, preparePath],
          { cwd: workspace, env, signal },
        )
        if (prepRes.code !== 0) {
          return {
            outcome: 'failed',
            hasWrittenReply: false,
            summary: 'AHP action prepare failed.',
            error: prepRes.stderr.trim() || prepRes.stdout.trim(),
          }
        }
        const launchRes = await runSubprocess(
          binaryPath,
          ['action', 'launch', actionStore, launchPath],
          { cwd: workspace, env, signal },
        )
        if (launchRes.code !== 0) {
          const errText = launchRes.stderr.trim() || launchRes.stdout.trim()
          if (isProviderSetupGateError(errText)) {
            options.onProviderDegraded?.(
              'provider_unconfigured',
              "Run 'Vercel: Configure' in VS Code, then retry.",
            )
          }
          return {
            outcome: 'failed',
            hasWrittenReply: false,
            summary: isProviderSetupGateError(errText)
              ? "Provider unconfigured: run 'Vercel: Configure' in VS Code."
              : 'AHP action launch failed.',
            error: errText,
          }
        }

        let assignmentRef: Record<string, unknown> | undefined
        try {
          const launched = JSON.parse(launchRes.stdout) as {
            readonly status?: string
            readonly assignment?: Record<string, unknown>
            readonly reason?: string
          }
          if (launched.status !== 'accepted' || !launched.assignment) {
            const reason =
              launched.reason ??
              `AHP action launch returned status "${String(launched.status)}".`
            if (isProviderSetupGateError(reason)) {
              options.onProviderDegraded?.(
                'provider_unconfigured',
                "Run 'Vercel: Configure' in VS Code, then retry.",
              )
            }
            return {
              outcome: 'failed',
              hasWrittenReply: false,
              summary: reason,
              error: launched.reason,
            }
          }
          assignmentRef = launched.assignment
        } catch {
          return {
            outcome: 'failed',
            hasWrittenReply: false,
            summary: 'Failed to parse AHP action launch response.',
            error: launchRes.stdout.trim(),
          }
        }

        const serializedConversationRef = JSON.stringify({
          threadKey,
          assignmentRef,
        } satisfies StructuredAhpConversationRef)

        await writeFile(
          resultReqPath,
          JSON.stringify({ assignment: assignmentRef }) + '\n',
          { mode: 0o600 },
        )

        // Wait for exact terminal result via `action result`
        const deadline = Date.now() + 15 * 60_000
        while (!signal.aborted && Date.now() < deadline) {
          const checkRes = await runSubprocess(
            binaryPath,
            ['action', 'result', actionStore, resultReqPath],
            { cwd: workspace, env, signal },
          )
          if (checkRes.code === 0 && checkRes.stdout.trim()) {
            try {
              const parsed = JSON.parse(checkRes.stdout) as {
                readonly status?: string
                readonly completion?: {
                  readonly status?: string
                  readonly answerText?: string
                }
                readonly turn?: {
                  readonly state?: string
                  readonly responseParts?: readonly {
                    readonly kind?: string
                    readonly content?: string
                    readonly error?: { readonly message?: string }
                  }[]
                }
              }
              if (parsed.status === 'terminal' && parsed.turn) {
                const parts = parsed.turn.responseParts ?? []
                const completionStatus = parsed.completion?.status
                if (
                  completionStatus === 'interrupted' ||
                  completionStatus === 'error'
                ) {
                  const errPart = parts.find((p) => p.kind === 'error')
                  const errMsg =
                    errPart?.error?.message ??
                    `AHP colleague turn ended with completion status "${completionStatus}".`
                  return {
                    outcome:
                      completionStatus === 'interrupted'
                        ? 'interrupted'
                        : 'failed',
                    hasWrittenReply: false,
                    summary: errMsg,
                    conversationRef: serializedConversationRef,
                    error: errMsg,
                  }
                }
                if (parsed.turn.state === 'complete') {
                  const reply =
                    parsed.completion?.answerText?.trim() ||
                    parts
                      .filter(
                        (p) =>
                          p.kind === 'markdown' &&
                          typeof p.content === 'string',
                      )
                      .map((p) => p.content!)
                      .join('\n\n')
                      .trim()
                  return {
                    outcome: 'completed_turn',
                    hasWrittenReply: reply.length > 0,
                    summary: reply || 'AHP colleague turn completed.',
                    conversationRef: serializedConversationRef,
                  }
                }
                const errPart = parts.find((p) => p.kind === 'error')
                const errMsg =
                  errPart?.error?.message ??
                  `AHP colleague turn ended in state "${String(parsed.turn.state)}".`
                if (isProviderSetupGateError(errMsg)) {
                  options.onProviderDegraded?.(
                    'provider_unconfigured',
                    "Run 'Vercel: Configure' in VS Code, then retry.",
                  )
                }
                return {
                  outcome: 'failed',
                  hasWrittenReply: false,
                  summary: errMsg,
                  conversationRef: serializedConversationRef,
                  error: errMsg,
                }
              }
            } catch {
              // keep waiting
            }
          }
          await new Promise((r) => setTimeout(r, 3000))
        }

        return {
          outcome: 'interrupted',
          hasWrittenReply: false,
          summary:
            'AHP colleague turn interrupted or timed out waiting for result.',
          conversationRef: serializedConversationRef,
        }
      }

      if (target.backend === 'ahp' && target.kind === 'saved_assignment') {
        const cliArgs: string[] = []
        if (configPath) cliArgs.push('--config', configPath)
        cliArgs.push('--target', target.name, 'submit', taskFile)
        const res = await runSubprocess(binaryPath, cliArgs, {
          cwd: workspace,
          env,
          signal,
        })
        if (signal.aborted) {
          return {
            outcome: 'interrupted',
            hasWrittenReply: false,
            summary: 'AHP turn interrupted.',
            error: res.stderr.trim() || 'Interrupted',
          }
        }
        if (res.code !== 0) {
          return {
            outcome: 'failed',
            hasWrittenReply: false,
            summary: `agent-delegation exited with code ${String(res.code)}.`,
            error: res.stderr.trim() || res.stdout.trim(),
          }
        }
        const reply = res.stdout.trim()
        return {
          outcome: 'completed_turn',
          hasWrittenReply: reply.length > 0,
          summary: reply || 'AHP turn completed without written stdout.',
          conversationRef: target.receiptPath,
        }
      }

      if (
        target.backend === 'claude' ||
        target.backend === 'google' ||
        target.backend === 'codex'
      ) {
        const subRunDir = join(runDir, 'runner')
        const opaqueRunRef = `glade-run-v1:${safeAssignment}/${safeAttempt}`
        const resolveResumeDir = (ref: string | undefined): string | null => {
          if (!ref) return null
          if (ref.startsWith('glade-run-v1:')) {
            const rel = ref.slice('glade-run-v1:'.length)
            const [prevAssign, prevAttempt] = rel.split('/')
            if (!prevAssign || !prevAttempt) return null
            return join(runsDir, prevAssign, prevAttempt, 'runner')
          }
          // Backwards compatibility for legacy local-path refs on the same machine.
          return ref
        }
        const cliArgs: string[] = [target.backend, 'run']
        const resumeDir =
          target.backend === 'codex'
            ? codexResume?.directory
            : resolveResumeDir(assignment.predecessor?.conversationRef)
        if (resumeDir) {
          cliArgs.push('--resume-from', resumeDir)
          if (codexResume?.reviewedFailure)
            cliArgs.push('--reviewed-tool-failure')
          if (codexResume && resolvedWs.source === 'scratch') {
            cliArgs.push('--fresh-scratch')
          }
        }
        if (target.backend === 'codex' || !resumeDir) {
          if (target.kind === 'colleague' && target.model) {
            cliArgs.push('--model', target.model)
          }
          if (
            target.backend === 'codex' &&
            target.kind === 'colleague' &&
            target.codexHome
          ) {
            cliArgs.push('--codex-home', target.codexHome)
          }
          if (workspace) {
            cliArgs.push('--cwd', workspace)
          }
        }
        cliArgs.push('--task', taskFile, '--run-dir', subRunDir)

        const res = await runSubprocess(binaryPath, cliArgs, {
          cwd: workspace,
          env,
          signal,
        })
        if (codexResume && (signal.aborted || res.code !== 0)) {
          const detail =
            res.stderr.trim() ||
            `agent-delegation exited with code ${String(res.code)}.`
          return {
            outcome: signal.aborted ? 'interrupted' : 'failed',
            hasWrittenReply: false,
            summary: `Codex continuation did not complete: ${detail}`,
            error: detail,
          }
        }
        const finalText = (
          await readTextIfExists(join(subRunDir, 'final.txt'))
        )?.trim()

        if (signal.aborted) {
          return {
            outcome: 'interrupted',
            hasWrittenReply: Boolean(finalText && finalText.length > 0),
            summary: finalText ?? 'Turn interrupted.',
            conversationRef: opaqueRunRef,
            error: res.stderr.trim() || 'Interrupted',
          }
        }
        if (res.code !== 0) {
          return {
            outcome: 'failed',
            hasWrittenReply: Boolean(finalText && finalText.length > 0),
            summary:
              finalText ??
              `agent-delegation ${target.backend} exited with code ${String(res.code)}.`,
            conversationRef: opaqueRunRef,
            error: res.stderr.trim() || res.stdout.trim(),
          }
        }
        return {
          outcome: 'completed_turn',
          hasWrittenReply: Boolean(finalText && finalText.length > 0),
          summary:
            finalText ||
            res.stdout.trim() ||
            'Turn completed with empty final.txt.',
          conversationRef: opaqueRunRef,
        }
      }

      return {
        outcome: 'failed',
        hasWrittenReply: false,
        summary: `Unsupported target configuration for "${target.name}".`,
        error: `Backend "${target.backend}" with kind "${target.kind}" is not executable by this adapter.`,
      }
    },
  }
}
