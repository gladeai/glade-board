import { existsSync } from 'node:fs'
import { mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { AttestedWorker } from '@gladeai/glade-board-protocol/collaboration'
import type { VerifiedBackendAttestation } from '@gladeai/glade-board-protocol/desktop'
import { runAhpColleagueTurn, runAhpSavedAssignmentTurn } from './ahp-runner.ts'
import { resolveCheckpointChain } from './checkpoint-chain.ts'
import {
  CodexPredecessorReapedError,
  resolveCodexPredecessor,
  type CodexResume,
} from './codex-predecessor.ts'
import { runNativeProviderTurn } from './native-runner.ts'
import { mergeProjectPolicies } from './policies.ts'
import {
  formatAssignmentPrompt,
  isColdStartPredecessor,
  loadWarmWorktreeState,
  saveWarmWorktreeState,
  verifyColdStartPredecessor,
  verifyNativeWarmPredecessor,
} from './predecessor.ts'
import { defaultMachineId } from './presence.ts'
import { runSubprocess, sanitizedEnv } from './subprocess.ts'
import {
  classifyTargetDomain,
  loadTargetsConfig,
  resolveColleagueViaWorker,
  resolveProjectPolicy,
  type DelegationTarget,
  type DesktopConfirmationMode,
  type DesktopMode,
  type ProjectPolicy,
  type TargetsConfig,
} from './targets.ts'
import type {
  DelegationExecutor,
  TurnExecutionResult,
  WorktreeRetentionHandle,
} from './worker.ts'
import { resolveGladeWorkerBinary } from './worker-bin.ts'
import {
  checkpointPinRefForKey,
  exportWorktreeCheckpoint,
  materializeAttemptWorktree,
  unpinCheckpointRef,
  verifyWorktreeTree,
  type CheckpointChainHop,
  type MaterializedWorktree,
} from './worktree.ts'

export interface AgentDelegationExecutorOptions {
  readonly target: DelegationTarget
  readonly binaryPath: string
  readonly runsDir: string
  readonly gladeRootDir?: string | undefined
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

export interface DoctorDesktopHealth {
  readonly mode: DesktopMode | 'unknown'
  readonly confirmation: DesktopConfirmationMode
  readonly ready: boolean
  readonly status: 'disabled' | 'ready' | 'degraded'
  readonly backend?: VerifiedBackendAttestation | undefined
  readonly verifiedFeatures: readonly string[]
  readonly reason?: string | undefined
  readonly remediation?: string | undefined
  readonly details?: Record<string, unknown> | undefined
}

export interface DoctorReport {
  readonly version: string
  readonly configPath?: string | undefined
  readonly configExists: boolean
  readonly configError?: string | undefined
  readonly targets: readonly DoctorTargetHealth[]
  readonly desktop?: DoctorDesktopHealth | undefined
}

export async function resolveAgentDelegationBinary(
  explicitPath?: string,
  _rootDir?: string,
): Promise<string> {
  return resolveGladeWorkerBinary({ explicitPath })
}

/**
 * Run read-only `glade-worker doctor --json` preflight checks before
 * advertising or claiming tasks.
 */
export async function runAgentDelegationDoctor(opts: {
  readonly binaryPath?: string | undefined
  readonly configPath?: string | undefined
  readonly targetName?: string | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly signal?: AbortSignal | undefined
}): Promise<DoctorReport> {
  const binaryPath = await resolveGladeWorkerBinary({
    explicitPath: opts.binaryPath,
  })
  const args: string[] = []
  if (opts.configPath) args.push('--config', opts.configPath)
  args.push('doctor', '--json')
  if (opts.targetName) args.push('--target', opts.targetName)

  const res = await runSubprocess(binaryPath, args, {
    env: opts.env ?? process.env,
    signal: opts.signal,
  })
  if (res.code !== 0) {
    const abortReason =
      opts.signal?.aborted && opts.signal.reason instanceof Error
        ? opts.signal.reason.message
        : opts.signal?.aborted
          ? 'aborted'
          : undefined
    const statusLabel = res.signal
      ? `signal ${res.signal}`
      : `exit ${String(res.code)}`
    const detail =
      res.stderr.trim() || res.stdout.trim() || abortReason || 'no output'
    throw new Error(`glade-worker doctor failed (${statusLabel}): ${detail}`)
  }
  return JSON.parse(res.stdout) as DoctorReport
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
  readonly workspaceMode?: 'required' | 'none' | 'worktree' | undefined
  readonly scratchDir?: string | undefined
  readonly configPath?: string | undefined
  readonly localConfig?: TargetsConfig | undefined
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

  let localCfg = opts.localConfig
  if (!localCfg && opts.configPath) {
    try {
      localCfg = await loadTargetsConfig(opts.configPath)
    } catch {
      // ignore missing/unreadable targets.toml when called standalone
    }
  }

  if (localCfg) {
    const policy = resolveProjectPolicy(localCfg, opts.projectName)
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

/**
 * Create a fail-closed `DelegationExecutor` backed by the cross-platform
 * `glade-worker` executable (`claude`, `google`, `codex`, or `ahp` targets).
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

  // Keep a per-attempt local config snapshot from checkProjectPolicy so
  // workspace binding observes the exact same targets.toml as authorization.
  let lastAuthorizedConfig: TargetsConfig | undefined

  return {
    profile,
    attested,
    allowedProjects: target.kind === 'colleague' ? target.projects : undefined,
    async checkProjectPolicy(projectName: string) {
      lastAuthorizedConfig = undefined
      if (!configPath) return { allowed: true as const }
      let cfg: TargetsConfig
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

      const targetDomain = classifyTargetDomain(target)
      if (effectiveProjects.length === 0) {
        const hasTargetAllowlist =
          target.kind === 'colleague' &&
          Boolean(target.projects && target.projects.length > 0)
        if (hasTargetAllowlist || !targetDomain) {
          lastAuthorizedConfig = cfg
          return { allowed: true as const }
        }
        return {
          allowed: false as const,
          reason: `No [projects.*] policy is configured in worker targets.toml or Board policies for "${projectName}" (fail-closed). Run: glade-board project add "${projectName}" --allowed personal,work --prefer personal`,
        }
      }

      const resolved = await resolveColleagueViaWorker({
        configPath,
        project: projectName,
        colleague: target.name,
        boardPolicies,
      })
      if (!resolved.ok) {
        return {
          allowed: false as const,
          reason: resolved.message,
        }
      }
      lastAuthorizedConfig = cfg
      return { allowed: true as const }
    },
    async checkWorkspaceAvailability(assignment) {
      if (assignment.project.workspaceMode === 'none') {
        return { ok: true as const }
      }
      const res = await resolveWorkerWorkspace({
        projectName: assignment.project.name,
        assignmentWorkspace: assignment.project.workspace,
        workspaceMode: assignment.project.workspaceMode,
        configPath,
        localConfig: lastAuthorizedConfig,
        defaultWorkspace,
      })
      if (res.ok) return { ok: true as const }
      return {
        ok: false as const,
        reason: res.reason,
        remediation: res.remediation,
      }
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
      let nativeWarmResumeDir: string | undefined
      const isColdStart = isColdStartPredecessor(assignment)

      if (isColdStart) {
        const verified = await verifyColdStartPredecessor(request)
        if (!verified.ok) {
          return {
            kind: 'not_sent',
            outcome: 'failed',
            hasWrittenReply: false,
            summary: verified.summary,
            error: verified.code,
          }
        }
      }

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
          if (assignment.predecessor && !isColdStart) {
            codexResume = await resolveCodexPredecessor(request, root, attested)
          }
          const parent = join(root, safeAssignment)
          await mkdir(parent, { recursive: true, mode: 0o700 })
          if ((await realpath(parent)) !== parent)
            throw new Error('Codex attempt parent contains a symlink.')
          runDir = join(parent, safeAttempt)
          await mkdir(runDir, { mode: 0o700 })
        } catch (err) {
          const isReaped = err instanceof CodexPredecessorReapedError
          return {
            kind: 'not_sent',
            outcome: 'failed',
            hasWrittenReply: false,
            summary: err instanceof Error ? err.message : String(err),
            error: isReaped
              ? 'predecessor_resource_reaped'
              : 'unsafe_codex_run',
          }
        }
      } else {
        if (
          (target.backend === 'claude' || target.backend === 'google') &&
          assignment.predecessor &&
          !isColdStart
        ) {
          const verified = await verifyNativeWarmPredecessor(
            request,
            runsDir,
            attested,
            target.backend,
          )
          if (!verified.ok) {
            return {
              kind: 'not_sent',
              outcome: 'failed',
              hasWrittenReply: false,
              summary: verified.summary,
              error: verified.code,
            }
          }
          nativeWarmResumeDir = verified.resumeDir
        }
        await mkdir(runDir, { recursive: true, mode: 0o700 })
      }

      const taskFile = join(runDir, 'task.txt')
      const artifactLines = assignment.brief.artifactRefs?.length
        ? `\n\nReferenced artifacts:\n${assignment.brief.artifactRefs.map((r) => `- ${r}`).join('\n')}`
        : ''
      await writeFile(
        taskFile,
        formatAssignmentPrompt(assignment, artifactLines),
        { mode: 0o600 },
      )

      const env = sanitizedEnv()
      env.GLADE_DELEGATED_WORKER = '1'
      const localConfigSnapshot = lastAuthorizedConfig
      lastAuthorizedConfig = undefined
      const resolvedWs = await resolveWorkerWorkspace({
        projectName: assignment.project.name,
        assignmentWorkspace: assignment.project.workspace,
        workspaceMode: assignment.project.workspaceMode,
        scratchDir: join(runDir, 'scratch'),
        configPath,
        localConfig: localConfigSnapshot,
        defaultWorkspace,
      })
      if (!resolvedWs.ok) {
        return {
          kind: 'not_sent',
          outcome: 'failed',
          hasWrittenReply: false,
          summary: `${resolvedWs.reason} ${resolvedWs.remediation}`,
          error: 'workspace_not_found',
        }
      }

      let workspace = resolvedWs.workspace
      let materialized: MaterializedWorktree | undefined
      let reusedWarmWorktree = false
      const attemptKey = `${safeAssignment}-${safeAttempt}`
      const checkpointPinRef = checkpointPinRefForKey(attemptKey)
      if (assignment.project.workspaceMode === 'worktree') {
        if (assignment.predecessor && !isColdStart) {
          const priorWt = await loadWarmWorktreeState(
            runsDir,
            assignment.predecessor.conversationRef,
          )
          if (!priorWt || !existsSync(priorWt.worktreeDir)) {
            return {
              kind: 'not_sent',
              outcome: 'failed',
              hasWrittenReply: false,
              summary:
                'Warm predecessor worktree directory is no longer present on disk (reaped or expired). Re-run review with --cold to continue in a fresh worktree.',
              error: 'predecessor_resource_reaped',
            }
          }
          const expectedCommit =
            assignment.project.inputCheckpoint?.commitOid ?? priorWt.baseOid
          const expectedTree =
            assignment.project.inputCheckpoint?.treeOid ?? priorWt.treeOid
          try {
            const verified = await verifyWorktreeTree({
              bareDir: priorWt.bareDir,
              worktreeDir: priorWt.worktreeDir,
              expectedTreeOid: expectedTree,
              baseCommit: expectedCommit,
              signal,
            })
            if (!verified.matches) {
              return {
                kind: 'not_sent',
                outcome: 'failed',
                hasWrittenReply: false,
                summary: `Retained warm worktree drifted from expected checkpoint tree (expected ${verified.expectedTreeOid}, got ${verified.actualTreeOid}; fail-closed).`,
                error: 'worktree_drift_detected',
              }
            }
            materialized = {
              bareDir: priorWt.bareDir,
              worktreeDir: priorWt.worktreeDir,
              baseOid: expectedCommit,
              treeOid: verified.actualTreeOid,
              ...(priorWt.pinnedRef ? { pinnedRef: priorWt.pinnedRef } : {}),
            }
            reusedWarmWorktree = true
            workspace = materialized.worktreeDir
          } catch (err) {
            return {
              kind: 'not_sent',
              outcome: 'failed',
              hasWrittenReply: false,
              summary: `Failed to verify retained warm worktree: ${err instanceof Error ? err.message : String(err)}`,
              error: 'worktree_verify_failed',
            }
          }
        } else {
          try {
            let inputCheckpointChain: CheckpointChainHop[] | undefined
            if (assignment.project.inputCheckpoint) {
              if (!request.downloadAttachment) {
                throw new Error(
                  'BoardHandle does not support download(); cannot materialize inbound checkpoint.',
                )
              }
              const chain = await resolveCheckpointChain({
                target: assignment.project.inputCheckpoint,
                thread: request.thread,
                readThread: request.readThread,
              })
              inputCheckpointChain = []
              for (const hop of chain) {
                const bundleBytes = await request.downloadAttachment(
                  hop.attachmentId,
                )
                inputCheckpointChain.push({
                  bundleBytes,
                  sha256: hop.sha256,
                  commitOid: hop.commitOid,
                })
              }
            }
            materialized = await materializeAttemptWorktree({
              gladeRootDir: options.gladeRootDir ?? dirname(runsDir),
              projectName: assignment.project.name,
              sourceRepoPath: resolvedWs.workspace,
              attemptKey,
              revision: assignment.project.revision,
              inputCheckpointChain,
              pinRef: checkpointPinRef,
              signal,
            })
            workspace = materialized.worktreeDir
          } catch (err) {
            return {
              kind: 'not_sent',
              outcome: 'failed',
              hasWrittenReply: false,
              summary: `Failed to materialize isolated worktree: ${err instanceof Error ? err.message : String(err)}`,
              error: 'worktree_materialize_failed',
            }
          }
        }
      }

      const executeInWorkspace = async (
        desktopMcpPath: string | undefined,
      ): Promise<TurnExecutionResult> => {
        if (target.backend === 'ahp' && target.kind === 'colleague') {
          return runAhpColleagueTurn({
            target,
            binaryPath,
            runsDir,
            runDir,
            threadId,
            readThread: request.readThread,
            machine: attested.machine,
            safeThread,
            safeAssignment,
            assignment,
            artifactLines,
            workspace,
            desktopMcpPath,
            env,
            signal,
            onProviderDegraded: options.onProviderDegraded,
          })
        }

        if (target.backend === 'ahp' && target.kind === 'saved_assignment') {
          return runAhpSavedAssignmentTurn({
            target,
            binaryPath,
            configPath,
            taskFile,
            workspace,
            env,
            signal,
          })
        }

        if (
          target.backend === 'claude' ||
          target.backend === 'google' ||
          target.backend === 'codex'
        ) {
          return runNativeProviderTurn({
            target: target as DelegationTarget & {
              readonly backend: 'claude' | 'google' | 'codex'
            },
            binaryPath,
            runsDir,
            runDir,
            safeAssignment,
            safeAttempt,
            taskFile,
            assignment,
            workspace,
            workspaceSource: resolvedWs.source,
            codexResume,
            nativeWarmResumeDir,
            desktopMcpPath,
            env,
            signal,
          })
        }

        return {
          kind: 'not_sent',
          outcome: 'failed',
          hasWrittenReply: false,
          summary: `Unsupported target configuration for "${target.name}".`,
          error: `Backend "${target.backend}" with kind "${target.kind}" is not executable by this adapter.`,
        }
      }

      let desktopMcpPath: string | undefined
      let retainWorktreeOnThrow = false
      const makeWorktreeHandle = (
        retain: boolean,
        overrides?: {
          readonly baseOid?: string
          readonly treeOid?: string
          readonly pinnedRef?: string
        },
      ): WorktreeRetentionHandle | undefined => {
        if (!materialized) return undefined
        const pinnedRef = overrides?.pinnedRef ?? materialized.pinnedRef
        return {
          bareDir: materialized.bareDir,
          worktreeDir: materialized.worktreeDir,
          baseOid: overrides?.baseOid ?? materialized.baseOid,
          treeOid: overrides?.treeOid ?? materialized.treeOid,
          ...(pinnedRef ? { pinnedRef } : {}),
          retain,
        }
      }
      try {
        if (request.desktopMcp) {
          desktopMcpPath = join(runDir, 'desktop-mcp.json')
          await writeFile(
            desktopMcpPath,
            JSON.stringify(
              {
                serverName: request.desktopMcp.serverName,
                command: request.desktopMcp.command,
                args: [...request.desktopMcp.args],
                env: {
                  GLADE_DESKTOP_ATTEMPT_TOKEN: request.desktopMcp.attemptToken,
                  GLADE_DESKTOP_SHIM_SOCKET: request.desktopMcp.shimSocketPath,
                },
              },
              null,
              2,
            ) + '\n',
            { mode: 0o600 },
          )
        }
        const persistWorktreeForWarmFollowUp = async (
          handle: WorktreeRetentionHandle | undefined,
          conversationRef: string | undefined,
        ) => {
          if (!handle || !handle.retain) return
          const targetDirs: string[] = [runDir]
          if (conversationRef) {
            try {
              const parsed = JSON.parse(conversationRef) as {
                readonly threadKey?: unknown
              }
              if (
                typeof parsed.threadKey === 'string' &&
                parsed.threadKey.length > 0 &&
                !parsed.threadKey.includes('/') &&
                !parsed.threadKey.includes('\\') &&
                !parsed.threadKey.includes('..')
              ) {
                targetDirs.push(
                  join(
                    runsDir,
                    'threads',
                    parsed.threadKey,
                    'ahp-action-store',
                  ),
                )
              }
            } catch {
              // Non-AHP opaque conversationRef uses runDir directly.
            }
          }
          await saveWarmWorktreeState(targetDirs, {
            version: 1,
            bareDir: handle.bareDir,
            worktreeDir: handle.worktreeDir,
            baseOid: handle.baseOid,
            treeOid: handle.treeOid,
            ...(handle.pinnedRef ? { pinnedRef: handle.pinnedRef } : {}),
          })
        }
        const turnResult = await executeInWorkspace(desktopMcpPath)
        const activePinRef = materialized?.pinnedRef ?? checkpointPinRef
        if (
          materialized &&
          !signal.aborted &&
          turnResult.kind === 'terminal' &&
          turnResult.outcome === 'completed_turn'
        ) {
          try {
            const checkpointExport = await exportWorktreeCheckpoint({
              bareDir: materialized.bareDir,
              worktreeDir: materialized.worktreeDir,
              baseOid: materialized.baseOid,
              message: `glade-board checkpoint ${assignment.assignmentId} (${attemptId})`,
              pinRef: activePinRef,
              signal,
            })
            if (checkpointExport) {
              const worktree = makeWorktreeHandle(true, {
                baseOid: checkpointExport.commitOid,
                treeOid: checkpointExport.treeOid,
                pinnedRef: checkpointExport.pinnedRef ?? activePinRef,
              })
              await persistWorktreeForWarmFollowUp(
                worktree,
                turnResult.conversationRef,
              )
              return {
                ...turnResult,
                checkpointExport,
                worktree,
              }
            }
          } catch (err) {
            const worktree = makeWorktreeHandle(true)
            await persistWorktreeForWarmFollowUp(
              worktree,
              turnResult.conversationRef,
            )
            return {
              kind: 'terminal',
              outcome: 'failed',
              hasWrittenReply: turnResult.hasWrittenReply,
              summary: `Worker completed turn but checkpoint export was refused: ${err instanceof Error ? err.message : String(err)}`,
              conversationRef: turnResult.conversationRef,
              artifactRefs: turnResult.artifactRefs,
              worktree,
              error: 'checkpoint_export_failed',
            }
          }
        }
        const shouldRetain = reusedWarmWorktree
          ? true
          : turnResult.kind === 'terminal'
            ? true
            : turnResult.kind === 'uncertain'
              ? turnResult.retainWorktree !== false
              : false
        const worktree = makeWorktreeHandle(shouldRetain)
        if (turnResult.kind !== 'not_sent') {
          await persistWorktreeForWarmFollowUp(
            worktree,
            turnResult.conversationRef,
          )
        }
        return worktree ? { ...turnResult, worktree } : turnResult
      } catch (err) {
        if (
          reusedWarmWorktree ||
          (target.backend === 'ahp' &&
            target.kind === 'colleague' &&
            signal.aborted)
        ) {
          retainWorktreeOnThrow = true
        }
        if (materialized && !retainWorktreeOnThrow) {
          await rm(materialized.worktreeDir, {
            recursive: true,
            force: true,
            maxRetries: 10,
            retryDelay: 100,
          }).catch(() => undefined)
          if (materialized.pinnedRef) {
            await unpinCheckpointRef({
              bareDir: materialized.bareDir,
              refName: materialized.pinnedRef,
            }).catch(() => undefined)
          }
        }
        throw err
      } finally {
        // RFC 0009 retention barrier: only ephemeral per-attempt desktop MCP
        // control files are deleted in executeTurn()'s finally block. The
        // materialized worktree stays intact through upload and verdict/hold
        // publication in worker.ts (and warm retention thereafter).
        if (desktopMcpPath) {
          await rm(desktopMcpPath, { force: true }).catch(() => undefined)
        }
      }
    },
  }
}
