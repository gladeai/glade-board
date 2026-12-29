import { createHash, randomUUID } from 'node:crypto'
import type {
  BoardAttachment,
  BoardHandle,
  BoardThread,
} from '@gladeai/glade-board-protocol/board'
import {
  assertNotCanceling,
  decideConsumption,
  deriveDisposition,
  selectCurrentRound,
  continueInLinkedTask,
  continueOnThread,
  createAssignment,
  MAX_COLD_CONTEXT_DIGEST,
  readCollaborationThread,
  recordReviewAndSettle,
  settleConsumedThread,
  VERDICT_ATTACHMENT_MAX_BYTES,
  type AssignmentOrigin,
  type AssignmentReviewer,
  type CollaborationDiagnostic,
  type CollaborationThreadView,
  type GladeAssignmentV1,
  type GladeCheckpointRef,
  type GladePredecessorV1,
  type GladeReceiptConsumer,
  type GladeVerdictV1,
  type TargetConstraints,
  type TranscriptTaintV1,
} from '@gladeai/glade-board-protocol/collaboration'
import {
  cancelAsOwner,
  cancelRound,
  type CancelInput,
  type CancelResult,
  type OwnerCancelInput,
  type OwnerCancelResult,
} from './cancel.ts'
export type {
  CancelInput,
  CancelResult,
  OwnerCancelInput,
  OwnerCancelResult,
} from './cancel.ts'
import { runAgentDelegationDoctor, type DoctorReport } from './executor.ts'
import { createVercelBoardHandle, ensureCollaborationSchemas } from './index.ts'
import type { StaleMcpVersionNotice } from './install.ts'
import {
  connectBoardAtUrl,
  localBoardStatus,
  requireBoardUrl,
  type LocalBoardOptions,
  type LocalBoardStatus,
} from './local.ts'
import { mergeProjectPolicies, readBoardProjectPolicies } from './policies.ts'
import { readWorkerPresence, type WorkerPresenceRecord } from './presence.ts'
import {
  isMissingTargetsConfigError,
  loadTargetsConfig,
  resolveColleagueViaWorker,
  resolveProjectPolicy,
  resolveTargetsTomlPath,
  type AliasMapping,
  type DelegationTarget,
  type ProjectPolicy,
  type TargetsConfig,
} from './targets.ts'
import {
  listBoardThreads,
  projectChannelName,
  type BoardThreadSummary,
  type ListBoardThreadsOptions,
} from './threads.ts'
import { snapshotLocalWorktreeCheckpoint } from './worktree.ts'

export interface BoardCoordinatorOptions extends LocalBoardOptions {
  readonly configPath?: string | undefined
  readonly coordinatorProfile?: string | undefined
  readonly binaryPath?: string | undefined
}

export interface ColleagueDirectory {
  readonly boardStatus: LocalBoardStatus
  readonly configPath: string
  readonly targets: DelegationTarget[]
  readonly aliases: AliasMapping[]
  readonly projects: ProjectPolicy[]
  readonly boardPolicies: ProjectPolicy[]
  readonly doctor: DoctorReport | undefined
  readonly doctorError: string | undefined
  readonly workers: readonly WorkerPresenceRecord[]
  readonly activeOnProject?: readonly BoardThreadSummary[] | undefined
  readonly configError: string | undefined
  readonly remediation?: string | undefined
  readonly staleMcpVersion?: StaleMcpVersionNotice | undefined
}

export interface ThreadDirectory {
  readonly project: string | null
  readonly state: NonNullable<ListBoardThreadsOptions['state']>
  readonly count: number
  readonly threads: readonly BoardThreadSummary[]
  readonly inspectorUrl: string
}

export interface DelegateInput {
  readonly project: string
  readonly colleague: string
  readonly summary: string
  readonly workspace?: string | undefined
  readonly workspaceMode?: 'required' | 'none' | 'worktree' | undefined
  readonly revision?: string | undefined
  /**
   * Snapshot uncommitted local edits (and any unpushed local commits above
   * `origin`) into an inbound thin Git bundle checkpoint and attach it to the
   * assignment (`workspaceMode: "worktree"`).
   */
  readonly dirty?: boolean | undefined
  /**
   * When `dirty` is true, snapshot tracked file modifications only (skipping
   * untracked files). Defaults to false (all tracked + non-ignored untracked
   * files, refusing blocked secret paths).
   */
  readonly trackedOnly?: boolean | undefined
  /**
   * Local repository path to snapshot when `dirty` is true. Never stamped onto
   * the Board assignment's `project.workspace` so remote machines resolve their
   * own local checkout.
   */
  readonly dirtyRepoPath?: string | undefined
  readonly artifactRefs?: readonly string[] | undefined
  readonly host?: string | undefined
  readonly machine?: string | undefined
  readonly model?: string | undefined
  readonly account?: string | undefined
  /**
   * Who initiated this delegation (provenance: human vs. coordinator agent).
   */
  readonly origin?: AssignmentOrigin | undefined
  /**
   * Who is expected to judge the verdict (`'human'` surfaces in the user's
   * Needs-you Inbox; `'coordinator'` stays owned by the spawning agent).
   */
  readonly reviewer?: AssignmentReviewer | undefined
  /**
   * Optional factual taint provenance stamped by `glade-board mcp` when the
   * calling interactive lead has ingested a foreign session transcript.
   */
  readonly transcriptTaint?: TranscriptTaintV1 | undefined
  /**
   * Optional caller-stable idempotency ID (e.g. `assign-...` or a UI request ID).
   * Re-submitting with the same `assignmentId` is idempotent on the Board.
   */
  readonly assignmentId?: string | undefined
}

export type DelegateResult =
  | {
      readonly status: 'refused'
      readonly code: string
      readonly message: string
      readonly remediation: string
    }
  | {
      readonly threadId: string
      readonly assignmentId: string
      readonly channel: string
      readonly colleague: string
      readonly resolvedViaAlias: boolean
      readonly domain: string | undefined
      readonly inspectorUrl: string
      readonly inputCheckpoint?: GladeCheckpointRef | undefined
      readonly activeOnProject?: readonly BoardThreadSummary[] | undefined
    }

export interface ReviewInput {
  readonly threadId: string
  readonly verdictMessageId: string
  readonly decision: 'accepted' | 'rejected' | 'needs_followup'
  readonly notes: string
  readonly followUpSummary?: string | undefined
  /**
   * Optional caller-stable idempotency ID for Round N follow-up assignments.
   */
  readonly nextAssignmentId?: string | undefined
  /**
   * Optional provenance override for linked follow-up tasks (when omitted,
   * Round 2 inherits Round 1's label and sessionId).
   */
  readonly origin?: AssignmentOrigin | undefined
  /**
   * Optional reviewer override for linked follow-up tasks (e.g. `'human'` when
   * initiated by a human operator in Workbench).
   */
  readonly reviewer?: AssignmentReviewer | undefined
  /**
   * Optional factual taint provenance stamped by `glade-board mcp` when the
   * calling interactive lead has ingested a foreign session transcript.
   */
  readonly transcriptTaint?: TranscriptTaintV1 | undefined
  /**
   * When true, create a fresh cold-start continuation (`predecessor.mode: 'cold_start'`)
   * without resuming the prior host session or pinning the prior machine.
   */
  readonly cold?: boolean | undefined
  /**
   * Optional machine override for `needs_followup` continuations. Targeting a
   * different machine automatically selects `predecessor.mode: 'cold_start'`.
   */
  readonly machine?: string | undefined
  /**
   * Optional explicit prior-round summary digest for `cold_start` continuations
   * (<= 2,000 chars). Synthesized automatically from the reviewed verdict and
   * notes when omitted.
   */
  readonly coldContextDigest?: string | undefined
}

export type ReviewResult =
  | {
      readonly status: 'continued'
      readonly reviewMessageId: string
      readonly nextThreadId: string
      readonly nextAssignmentId: string
      readonly assignmentMessageId: string
    }
  | {
      readonly status: 'accepted' | 'rejected'
      readonly reviewMessageId: string
    }

export interface InspectThreadOptions {
  /** Return entire verified verdict bodies, overriding maxVerdictChars. */
  readonly full?: boolean | undefined
  /** Maximum characters per verdict body; defaults to 64,000. */
  readonly maxVerdictChars?: number | undefined
  /**
   * When true, write `glade.receipt@1` and settle an eligible
   * `reviewer: 'coordinator'` thread on read (RFC 0007). Defaults to false.
   */
  readonly settle?: boolean | undefined
  /**
   * When true, finish converging a thread that already carries a matching
   * `glade.receipt@1` even if `settle` is false (e.g. MCP `peek: true`).
   */
  readonly convergeExistingReceipt?: boolean | undefined
  readonly consumer?: GladeReceiptConsumer | undefined
}

export interface ThreadProgressSnapshot {
  readonly state: string
  readonly assignmentId?: string | undefined
  readonly attemptId?: string | undefined
  readonly machine?: string | undefined
  readonly transportState?: string | undefined
  readonly startedAt?: string | undefined
  readonly elapsedSeconds?: number | undefined
}

export interface InspectedThreadView extends CollaborationThreadView {
  readonly disposition: ReturnType<typeof deriveDisposition>
  readonly cancellationReason?: string | undefined
  readonly progress: ThreadProgressSnapshot
  readonly settledOnRead?: boolean | undefined
  readonly settlementSkipped?: 'host_mismatch' | 'session_mismatch' | undefined
}

export interface BoardCoordinator {
  discover(opts?: {
    readonly project?: string | undefined
  }): Promise<ColleagueDirectory>
  listThreads(query?: ListBoardThreadsOptions): Promise<ThreadDirectory>
  inspect(
    threadId: string,
    opts?: InspectThreadOptions,
  ): Promise<InspectedThreadView>
  delegate(input: DelegateInput): Promise<DelegateResult>
  cancel(input: CancelInput): Promise<CancelResult>
  cancelAsOwner(input: OwnerCancelInput): Promise<OwnerCancelResult>
  review(input: ReviewInput): Promise<ReviewResult>
}

async function inspectVerdicts(
  board: BoardHandle,
  thread: BoardThread,
  verdicts: CollaborationThreadView['verdicts'],
  limit: number,
  diagnostics: CollaborationDiagnostic[],
): Promise<CollaborationThreadView['verdicts']> {
  const messages = new Map(
    [thread.root, ...thread.replies].map((msg) => [msg.id, msg]),
  )
  const inspected = []
  for (const verdict of verdicts) {
    const ref = verdict.data.verdictAttachment
    let body = verdict.body
    if (ref) {
      // Only follow a reference to a Markdown attachment on this very message.
      const attachment = messages
        .get(verdict.messageId)
        ?.attachments?.find((a) => a.id === ref.id)
      try {
        if (
          !board.download ||
          !attachment ||
          ref.name !== 'verdict.md' ||
          attachment.name !== ref.name ||
          attachment.contentType !== 'text/markdown' ||
          attachment.size !== ref.size ||
          ref.size > VERDICT_ATTACHMENT_MAX_BYTES
        ) {
          throw new Error('Attachment unavailable or invalid.')
        }
        const bytes = await board.download(ref.id)
        if (
          bytes.byteLength !== ref.size ||
          createHash('sha256').update(bytes).digest('hex') !== ref.sha256
        ) {
          throw new Error('Attachment integrity mismatch.')
        }
        const text = new TextDecoder('utf-8', {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes)
        if (text.length !== ref.totalChars)
          throw new Error('Character count mismatch.')
        body = text
      } catch {
        diagnostics.push({
          messageId: verdict.messageId,
          code: 'verdict_attachment_error',
          detail:
            'Could not download or verify verdict.md (size, SHA-256, UTF-8); showing inline preview.',
        })
      }
    }
    if (body && body.length > limit) {
      const note =
        '\n\n*(truncated; inspect with full: true for the entire verdict)*'
      const suffix = limit > note.length ? note : ''
      body =
        body.slice(0, limit - suffix.length).replace(/[\uD800-\uDBFF]$/, '') +
        suffix
    }
    inspected.push(body === verdict.body ? verdict : { ...verdict, body })
  }
  return inspected
}

async function connectBoard(options: BoardCoordinatorOptions) {
  const url = await requireBoardUrl(options)
  const { raw, inspectorUrl } = connectBoardAtUrl(url)
  return {
    url,
    inspectorUrl,
    raw,
    handle: createVercelBoardHandle(raw),
  }
}

/**
 * Create a typed coordinator service shared by the MCP server, CLI, and
 * workbench front-ends. Enforces target alias resolution, Board + local org
 * billing policy precedence, fail-closed missing-config guards, caller-stable
 * assignment idempotency, and predecessor/machine pinning on continuations.
 */
export function createBoardCoordinator(
  options: BoardCoordinatorOptions = {},
): BoardCoordinator {
  return {
    async discover(opts = {}): Promise<ColleagueDirectory> {
      const boardStatus = await localBoardStatus(options)
      const configPath = resolveTargetsTomlPath(options.configPath)
      let config: TargetsConfig = { targets: [], aliases: [], projects: [] }
      let configError: string | undefined
      let configMissing = false
      try {
        config = await loadTargetsConfig(configPath, {
          binaryPath: options.binaryPath,
        })
      } catch (err) {
        configMissing = isMissingTargetsConfigError(err)
        configError = err instanceof Error ? err.message : String(err)
      }

      let doctor: DoctorReport | undefined
      let doctorError: string | undefined
      try {
        doctor = await runAgentDelegationDoctor({
          binaryPath: options.binaryPath,
          configPath,
        })
      } catch (err) {
        doctorError = err instanceof Error ? err.message : String(err)
      }

      let workers: readonly WorkerPresenceRecord[] = []
      let boardPolicies: readonly ProjectPolicy[] = []
      let activeOnProject: readonly BoardThreadSummary[] = []
      const projectFilter = opts.project?.trim() || undefined

      if (boardStatus.running) {
        try {
          const { raw } = connectBoardAtUrl(boardStatus.url)
          ;[workers, boardPolicies, activeOnProject] = await Promise.all([
            readWorkerPresence(raw),
            readBoardProjectPolicies(raw),
            projectFilter
              ? listBoardThreads(raw, {
                  project: projectFilter,
                  state: 'open',
                  limit: 10,
                }).catch(() => [])
              : Promise.resolve([]),
          ])
        } catch {
          workers = []
          boardPolicies = []
          activeOnProject = []
        }
      }

      const mergedProjects = mergeProjectPolicies(
        config.projects,
        boardPolicies,
      )

      return {
        boardStatus,
        configPath,
        targets: [...config.targets],
        aliases: [...config.aliases],
        projects: [...mergedProjects],
        boardPolicies: [...boardPolicies],
        doctor,
        doctorError,
        workers,
        ...(projectFilter ? { activeOnProject } : {}),
        configError,
        ...(configMissing
          ? {
              remediation:
                'Initialize glade-board in one command: glade-board setup',
            }
          : {}),
      }
    },

    async listThreads(
      query: ListBoardThreadsOptions = {},
    ): Promise<ThreadDirectory> {
      const project = query.project?.trim() || undefined
      const state = query.state ?? 'open'
      const limit =
        typeof query.limit === 'number' && Number.isFinite(query.limit)
          ? query.limit
          : 20
      const { raw, inspectorUrl } = await connectBoard(options)
      const threads = await listBoardThreads(raw, { project, state, limit })
      return {
        project: project ?? null,
        state,
        count: threads.length,
        threads,
        inspectorUrl,
      }
    },

    async inspect(
      threadIdRaw: string,
      inspectOpts: InspectThreadOptions = {},
    ): Promise<InspectedThreadView> {
      const threadId = threadIdRaw.trim()
      if (!threadId) throw new Error('threadId is required.')
      const verdictLimit = inspectOpts.full
        ? VERDICT_ATTACHMENT_MAX_BYTES
        : (inspectOpts.maxVerdictChars ?? 64_000)
      if (!Number.isSafeInteger(verdictLimit) || verdictLimit < 1) {
        throw new Error('maxVerdictChars must be a positive integer.')
      }
      const { handle, raw } = await connectBoard(options)
      let thread = await handle.readThread(threadId)
      let view = readCollaborationThread(thread)
      let settledOnRead: boolean | undefined
      let settlementSkipped: 'host_mismatch' | 'session_mismatch' | undefined
      const extraDiagnostics: CollaborationDiagnostic[] = []

      const initial = selectCurrentRound(view)
      const initialAssignment = initial.assignment?.data
      const initialVerdict = initial.verdict
      const consumption = decideConsumption(initial)
      const coordinatorProfile = options.coordinatorProfile ?? 'coordinator'
      const originHost = initialAssignment?.origin?.host?.trim().toLowerCase()
      const callerHost = inspectOpts.consumer?.host?.trim().toLowerCase()
      const hostMismatch = Boolean(
        originHost && callerHost && originHost !== callerHost,
      )

      const originSid = initialAssignment?.origin?.sessionId?.trim()
      const callerSid = inspectOpts.consumer?.sessionId?.trim()
      const sessionMismatch = Boolean(
        originSid && callerSid && originSid !== callerSid,
      )

      if (inspectOpts.settle && consumption === 'record') {
        if (hostMismatch) settlementSkipped = 'host_mismatch'
        else if (sessionMismatch) settlementSkipped = 'session_mismatch'
      }
      const shouldWriteAndSettle =
        inspectOpts.settle &&
        !hostMismatch &&
        !sessionMismatch &&
        consumption !== 'ineligible'
      const shouldConvergeExisting =
        inspectOpts.convergeExistingReceipt && consumption === 'converge'

      if (
        (shouldWriteAndSettle || shouldConvergeExisting) &&
        initialAssignment &&
        initialVerdict
      ) {
        const consumer: GladeReceiptConsumer | undefined =
          inspectOpts.consumer?.host || inspectOpts.consumer?.sessionId
            ? {
                ...(inspectOpts.consumer.host
                  ? { host: inspectOpts.consumer.host }
                  : {}),
                ...(inspectOpts.consumer.sessionId
                  ? { sessionId: inspectOpts.consumer.sessionId }
                  : {}),
              }
            : undefined
        const runSettle = () =>
          settleConsumedThread(
            handle,
            threadId,
            {
              assignmentId: initialAssignment.assignmentId,
              verdictMessageId: initialVerdict.messageId,
              ...(shouldWriteAndSettle
                ? {
                    receipt: {
                      assignmentId: initialAssignment.assignmentId,
                      verdictMessageId: initialVerdict.messageId,
                      consumedAt: new Date().toISOString(),
                      ...(consumer ? { consumer } : {}),
                    },
                  }
                : {}),
            },
            { coordinatorProfile },
          )
        try {
          const settled = await runSettle()
          thread = settled.thread
          view = readCollaborationThread(thread)
          settledOnRead = settled.settled
        } catch (err) {
          // One-shot lazy schema registration + retry for upgraded hosted Boards
          // where glade.receipt@1 has not yet been registered.
          let retried = false
          if (shouldWriteAndSettle) {
            try {
              await ensureCollaborationSchemas(raw)
              const settled = await runSettle()
              thread = settled.thread
              view = readCollaborationThread(thread)
              settledOnRead = settled.settled
              retried = true
            } catch {
              // Fall through to non-fatal diagnostic below.
            }
          }
          if (!retried) {
            settledOnRead = false
            extraDiagnostics.push({
              messageId: initialVerdict.messageId,
              code: 'settlement_error',
              detail: `Read-to-settle failed (returning thread unread): ${err instanceof Error ? err.message : String(err)}`,
            })
          }
        }
      }

      const current = selectCurrentRound(view)
      const disposition = deriveDisposition(current)
      const { cancellationReason } = current
      if (disposition === 'cancellation_pending')
        extraDiagnostics.push({
          messageId:
            current.cancellation?.messageId ??
            current.assignment?.messageId ??
            threadId,
          code: 'cancellation_pending',
          detail:
            'Cancellation pending; retry with the same assignment and reason to confirm Board cancellation.',
        })
      const latestAssignment = current.assignment?.data
      const machine = latestAssignment?.target.constraints.machine
      if (view.taskState?.state === 'ready' && machine) {
        const worker = (await readWorkerPresence(raw)).find(
          (w) => w.machineId === machine && w.status === 'draining',
        )
        if (worker) {
          const count = worker.activeTasks?.length ?? 0
          extraDiagnostics.push({
            messageId: current.assignment?.messageId ?? threadId,
            code: 'machine_draining',
            detail: `${machine} is draining for ${worker.boardVersion ?? 'unknown'} -> ${worker.targetVersion ?? 'unknown'}, waiting on ${String(count)} active task${count === 1 ? '' : 's'}. This delegation is queued.`,
          })
        }
      }
      const latestDelivery = current.deliveries.at(-1)?.data
      const startedDelivery = current.deliveries.findLast(
        (d) =>
          d.data.attemptId === latestDelivery?.attemptId &&
          d.data.transportState === 'started',
      )?.data
      const startedMs = startedDelivery
        ? Date.parse(startedDelivery.observedAt)
        : Number.NaN
      const isRunning =
        view.taskState?.state === 'claimed' &&
        latestDelivery?.transportState === 'started'
      const elapsedSeconds =
        isRunning && Number.isFinite(startedMs)
          ? Math.max(0, Math.floor((Date.now() - startedMs) / 1000))
          : undefined
      return {
        ...view,
        disposition,
        ...(cancellationReason ? { cancellationReason } : {}),
        verdicts: await inspectVerdicts(
          handle,
          thread,
          view.verdicts,
          verdictLimit,
          extraDiagnostics,
        ),
        ...(extraDiagnostics.length > 0
          ? { diagnostics: [...view.diagnostics, ...extraDiagnostics] }
          : {}),
        ...(settledOnRead !== undefined ? { settledOnRead } : {}),
        ...(settlementSkipped ? { settlementSkipped } : {}),
        progress: {
          state: view.taskState?.state ?? 'unknown',
          ...(latestAssignment
            ? { assignmentId: latestAssignment.assignmentId }
            : {}),
          ...(latestDelivery
            ? {
                attemptId: latestDelivery.attemptId,
                machine: latestDelivery.attested.machine,
                transportState: latestDelivery.transportState,
              }
            : {}),
          ...(startedDelivery ? { startedAt: startedDelivery.observedAt } : {}),
          ...(elapsedSeconds !== undefined ? { elapsedSeconds } : {}),
        },
      }
    },

    async delegate(input: DelegateInput): Promise<DelegateResult> {
      const project = input.project.trim()
      const requestedColleague = input.colleague.trim()
      const summary = input.summary.trim()
      if (!project || !requestedColleague || !summary) {
        throw new Error('project, colleague, and summary are required.')
      }

      const configPath = resolveTargetsTomlPath(options.configPath)
      let localConfig: TargetsConfig | null = null
      let missingLocalConfig = false

      try {
        localConfig = await loadTargetsConfig(configPath, {
          binaryPath: options.binaryPath,
        })
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code
        if (code !== 'ENOENT') {
          return {
            status: 'refused',
            code: 'invalid_config',
            message: `Failed to load targets.toml (${configPath}): ${err instanceof Error ? err.message : String(err)}`,
            remediation:
              'Fix the syntax or policy error in targets.toml (or re-initialize with glade-board init --force) before delegating.',
          }
        }
        missingLocalConfig = true
      }

      const { handle, raw, inspectorUrl } = await connectBoard(options)

      let resolvedColleague = requestedColleague
      let resolvedViaAlias = false
      let resolvedDomain: string | undefined

      if (localConfig) {
        const boardPolicies = await readBoardProjectPolicies(raw).catch(
          () => [],
        )
        const selection = await resolveColleagueViaWorker({
          configPath,
          project,
          colleague: requestedColleague,
          boardPolicies,
          binaryPath: options.binaryPath,
        })
        if (!selection.ok) {
          return {
            status: 'refused',
            code: selection.code,
            message: selection.message,
            remediation: selection.remediation,
          }
        }
        resolvedColleague = selection.targetName
        resolvedViaAlias = selection.resolvedViaAlias
        resolvedDomain = selection.domain
      }

      if (!/^[a-zA-Z0-9._-]+$/.test(resolvedColleague)) {
        return {
          status: 'refused',
          code: 'unknown_colleague',
          message: `Invalid colleague target name "${resolvedColleague}". Target names may only contain letters, numbers, ".", "_", and "-".`,
          remediation:
            'Pass a colleague target profile name or alias (e.g. personal-claude, work-astra), not a repository slug or free-form label. Call board_list_colleagues to inspect available targets.',
        }
      }

      // When local targets.toml is absent (pure remote caller), or when the
      // requested explicit target is not in local targets.toml (e.g. typo or
      // remote-only target), validate against live Board worker presence
      // (fail-closed whenever live presence is published).
      const isLocalTarget = Boolean(
        localConfig?.targets.some((t) => t.name === resolvedColleague),
      )
      if (missingLocalConfig || !isLocalTarget) {
        const liveWorkers = await readWorkerPresence(raw).catch(() => [])
        const knownTargets = new Set(
          liveWorkers.flatMap((w) => w.targets.map((t) => t.name)),
        )
        if (knownTargets.size > 0 && !knownTargets.has(resolvedColleague)) {
          if (missingLocalConfig) {
            return {
              status: 'refused',
              code: 'unknown_alias',
              message: `No local targets.toml found and "${resolvedColleague}" does not match any live Board worker target (refusing to forward an unresolved alias).`,
              remediation: `Pass an explicit live target name (${[...knownTargets].sort().join(', ')}) or initialize local config with: glade-board setup`,
            }
          }
          const available = [
            ...new Set([
              ...(localConfig?.targets.map((t) => t.name) ?? []),
              ...knownTargets,
            ]),
          ].sort()
          return {
            status: 'refused',
            code: 'unknown_colleague',
            message: `Colleague "${resolvedColleague}" is not defined in local targets.toml and does not match any live Board worker target.`,
            remediation: `Pass a configured or live target name (${available.join(', ')}) or add [targets.${resolvedColleague}] to targets.toml.`,
          }
        }
      }

      if (
        input.dirty &&
        input.workspaceMode &&
        input.workspaceMode !== 'worktree'
      ) {
        return {
          status: 'refused',
          code: 'invalid_workspace_mode',
          message: `--dirty requires workspaceMode "worktree" (got "${input.workspaceMode}").`,
          remediation:
            'Omit --workspace-mode (it defaults to "worktree" with --dirty) or pass --workspace-mode worktree.',
        }
      }

      const assignmentId =
        input.assignmentId?.trim() || `assign-${randomUUID()}`
      let effectiveWorkspaceMode = input.workspaceMode
      let effectiveRevision = input.revision?.trim() || undefined
      let inputCheckpoint: GladeCheckpointRef | undefined
      let assignmentAttachments: BoardAttachment[] | undefined

      if (input.dirty) {
        effectiveWorkspaceMode = 'worktree'
        const localPolicy = localConfig
          ? resolveProjectPolicy(localConfig, project)
          : undefined
        const repoToSnapshot =
          input.dirtyRepoPath?.trim() ||
          input.workspace?.trim() ||
          localPolicy?.workspace ||
          process.cwd()

        let snapshot: Awaited<
          ReturnType<typeof snapshotLocalWorktreeCheckpoint>
        >
        try {
          snapshot = await snapshotLocalWorktreeCheckpoint({
            repoPath: repoToSnapshot,
            baseCommit: effectiveRevision,
            trackedOnly: input.trackedOnly,
            message: `glade-board inbound checkpoint (${assignmentId})`,
            binaryPath: options.binaryPath,
          })
        } catch (err) {
          return {
            status: 'refused',
            code: 'dirty_snapshot_failed',
            message:
              err instanceof Error
                ? err.message
                : `Failed to snapshot local repository: ${String(err)}`,
            remediation:
              'Ensure the target directory is a Git repository, remove any blocked secret files from the diff, and keep changes under the 4 MB v1 checkpoint bundle limit.',
          }
        }

        if (snapshot.changed && snapshot.checkpoint) {
          if (!handle.upload) {
            return {
              status: 'refused',
              code: 'upload_unavailable',
              message:
                'BoardHandle does not support upload(); cannot attach --dirty inbound checkpoint.',
              remediation:
                'Connect to a Board backend with attachment storage enabled, or push your branch and delegate with --revision instead.',
            }
          }
          const cp = snapshot.checkpoint
          const uploaded = await handle.upload({
            name: `input-${assignmentId}.bundle`,
            contentType: 'application/octet-stream',
            data: cp.bundleBytes,
          })
          assignmentAttachments = [uploaded]
          effectiveRevision = cp.baseOid
          inputCheckpoint = {
            attachmentId: uploaded.id,
            baseOid: cp.baseOid,
            commitOid: cp.commitOid,
            treeOid: cp.treeOid,
            sha256: cp.sha256,
            files: [...cp.files],
            diffstat: cp.diffstat,
          }
        } else {
          effectiveRevision = effectiveRevision ?? snapshot.headOid
        }
      }

      const promptHash = `sha256:${createHash('sha256').update(summary).digest('hex')}`
      const assignment: GladeAssignmentV1 = {
        assignmentId,
        ...(input.origin ? { origin: input.origin } : {}),
        ...(input.reviewer ? { reviewer: input.reviewer } : {}),
        ...(input.transcriptTaint
          ? { transcriptTaint: input.transcriptTaint }
          : {}),
        project: {
          name: project,
          // Never stamp the caller's machine-local [projects.*].workspace onto
          // the Board assignment; only forward an explicit workspace argument
          // so remote workers resolve their own local checkout.
          ...(input.workspace?.trim()
            ? { workspace: input.workspace.trim() }
            : {}),
          ...(effectiveWorkspaceMode
            ? { workspaceMode: effectiveWorkspaceMode }
            : {}),
          ...(effectiveRevision ? { revision: effectiveRevision } : {}),
          ...(inputCheckpoint ? { inputCheckpoint } : {}),
        },
        target: {
          profile: resolvedColleague,
          constraints: {
            host: input.host,
            machine: input.machine,
            model: input.model,
            account: input.account,
          },
        },
        guidance: { artifactDigest: 'local', revision: 'v1' },
        brief: {
          promptHash,
          summary,
          artifactRefs: input.artifactRefs
            ? [...input.artifactRefs]
            : undefined,
        },
        reviewPolicy: 'independent_review',
      }
      const channel = projectChannelName(project)
      // Surface other active threads on the same project so callers immediately
      // notice concurrent work from another agent or machine.
      const priorActive = await listBoardThreads(raw, {
        project,
        state: 'active',
        limit: 10,
      }).catch(() => [])
      const createOpts =
        assignment.target.constraints.machine || assignmentAttachments
          ? {
              ...(assignment.target.constraints.machine
                ? {
                    labels: {
                      'glade.machine': assignment.target.constraints.machine,
                    },
                  }
                : {}),
              ...(assignmentAttachments
                ? { attachments: assignmentAttachments }
                : {}),
            }
          : undefined
      const msg = await createAssignment(
        handle,
        channel,
        assignment,
        createOpts,
      )
      const activeOnProject = priorActive.filter((t) => t.threadId !== msg.id)
      return {
        threadId: msg.id,
        assignmentId,
        channel,
        colleague: resolvedColleague,
        resolvedViaAlias,
        domain: resolvedDomain,
        inspectorUrl,
        ...(inputCheckpoint ? { inputCheckpoint } : {}),
        ...(activeOnProject.length > 0 ? { activeOnProject } : {}),
      }
    },

    async cancel(input: CancelInput): Promise<CancelResult> {
      const { handle, raw } = await connectBoard(options)
      const me = await raw.me()
      if (!me.principal || !me.actor || me.profile)
        throw new Error('Cancellation requires an authenticated Board owner.')
      await ensureCollaborationSchemas(raw)
      return cancelRound(
        handle,
        { principal: me.principal, actor: me.actor },
        input,
      )
    },

    async cancelAsOwner(input: OwnerCancelInput): Promise<OwnerCancelResult> {
      const { handle, raw } = await connectBoard(options)
      const me = await raw.me()
      if (!me.principal || !me.actor || me.profile)
        throw new Error('Cancellation requires an authenticated Board owner.')
      await ensureCollaborationSchemas(raw)
      return cancelAsOwner(handle, input)
    },

    async review(input: ReviewInput): Promise<ReviewResult> {
      const threadId = input.threadId.trim()
      const verdictMessageId = input.verdictMessageId.trim()
      const { decision, notes } = input
      if (!threadId || !verdictMessageId) {
        throw new Error('threadId and verdictMessageId are required.')
      }
      const { handle } = await connectBoard(options)
      let thread = await handle.readThread(threadId)
      let view = readCollaborationThread(thread)
      assertNotCanceling(view)
      const verdict = view.verdicts.find(
        (v) => v.messageId === verdictMessageId,
      )
      if (!verdict) {
        throw new Error(
          `Verdict message "${verdictMessageId}" not found on thread "${threadId}".`,
        )
      }

      if (decision === 'needs_followup') {
        const followUpSummary = (input.followUpSummary ?? '').trim()
        if (!followUpSummary) {
          throw new Error(
            'followUpSummary is required when decision is "needs_followup".',
          )
        }
        const reviewedAssignment = view.assignments.find(
          (a) => a.data.assignmentId === verdict.data.assignmentId,
        )?.data
        if (!reviewedAssignment) {
          throw new Error(
            `Assignment "${verdict.data.assignmentId}" for verdict "${verdictMessageId}" not found on thread "${threadId}".`,
          )
        }
        const nextPromptHash = `sha256:${createHash('sha256').update(followUpSummary).digest('hex')}`
        // Derive a stable successor assignmentId from the reviewed verdict +
        // follow-up prompt so retrying `needs_followup` after a lost response
        // deduplicates cleanly instead of creating duplicate rounds.
        const stableSuffix = createHash('sha256')
          .update(`${verdictMessageId}:${nextPromptHash}`)
          .digest('hex')
          .slice(0, 16)
        const nextId =
          input.nextAssignmentId?.trim() || `assign-followup-${stableSuffix}`
        const coordinatorProfile = options.coordinatorProfile ?? 'coordinator'

        // Recover a stuck partial read-settlement in `ready` before branching.
        if (
          view.taskState?.state === 'ready' &&
          view.receipts.some(
            (r) =>
              r.data.assignmentId === verdict.data.assignmentId &&
              r.data.verdictMessageId === verdictMessageId,
          )
        ) {
          const settled = await settleConsumedThread(
            handle,
            threadId,
            {
              assignmentId: verdict.data.assignmentId,
              verdictMessageId,
            },
            { coordinatorProfile },
          )
          thread = settled.thread
          view = readCollaborationThread(thread)
        }

        const currentState = view.taskState?.state
        const reviewedDelivery = [...view.deliveries]
          .reverse()
          .find(
            (d) =>
              d.data.assignmentId === verdict.data.assignmentId &&
              d.data.attemptId === verdict.data.attemptId &&
              d.data.conversationRef !== undefined,
          )?.data
        const pinnedMachine =
          reviewedDelivery?.attested.machine ??
          reviewedAssignment.target.constraints.machine
        const requestedMachine = input.machine?.trim() || undefined
        const useColdStart =
          input.cold === true ||
          Boolean(requestedMachine && requestedMachine !== pinnedMachine)
        const effectiveMachine = useColdStart ? requestedMachine : pinnedMachine

        const buildColdContextDigest = (
          priorVerdict: GladeVerdictV1,
          reviewNotes: string,
        ): string => {
          const explicit = input.coldContextDigest?.trim()
          if (explicit) {
            return explicit.length <= MAX_COLD_CONTEXT_DIGEST
              ? explicit
              : `${explicit.slice(0, MAX_COLD_CONTEXT_DIGEST - 3)}...`
          }
          const clip = (text: string, limit: number) =>
            text.length <= limit ? text : `${text.slice(0, limit - 3)}...`
          const parts: string[] = [
            `Prior verdict (${priorVerdict.outcome}): ${clip(priorVerdict.summary.trim(), 900)}`,
          ]
          if (priorVerdict.checkpoint) {
            const cp = priorVerdict.checkpoint
            parts.push(
              `Checkpoint ${cp.commitOid.slice(0, 12)} (${String(cp.files.length)} file(s): ${cp.files.slice(0, 12).join(', ')})`,
            )
          }
          if (reviewNotes.trim()) {
            parts.push(`Reviewer notes: ${clip(reviewNotes.trim(), 450)}`)
          }
          const joined = parts.join('\n')
          return joined.length <= MAX_COLD_CONTEXT_DIGEST
            ? joined
            : `${joined.slice(0, MAX_COLD_CONTEXT_DIGEST - 3)}...`
        }

        const buildNextConstraints = (): TargetConstraints => {
          const base = { ...reviewedAssignment.target.constraints }
          if (effectiveMachine) {
            return { ...base, machine: effectiveMachine }
          }
          const { machine: _droppedMachine, ...withoutMachine } = base
          return withoutMachine
        }

        const buildNextPredecessor = (): GladePredecessorV1 =>
          useColdStart
            ? {
                threadId,
                contributionId: verdict.data.contributionId,
                mode: 'cold_start',
                coldContextDigest: buildColdContextDigest(verdict.data, notes),
              }
            : {
                threadId,
                contributionId: verdict.data.contributionId,
                conversationRef: reviewedDelivery?.conversationRef,
              }

        if (currentState === 'completed') {
          const priorOrigin = reviewedAssignment.origin
          const callerOrigin = input.origin
          const effectiveHost = callerOrigin?.host ?? priorOrigin?.host
          const sameHost =
            !effectiveHost ||
            !priorOrigin?.host ||
            effectiveHost.toLowerCase() === priorOrigin.host.toLowerCase()
          const inheritedSessionId = sameHost
            ? priorOrigin?.sessionId
            : undefined
          const effectiveSessionId =
            callerOrigin?.sessionId ?? inheritedSessionId
          const mergedOrigin: AssignmentOrigin | undefined =
            callerOrigin || priorOrigin
              ? {
                  kind:
                    callerOrigin?.kind === 'human'
                      ? 'human'
                      : (priorOrigin?.kind ?? callerOrigin?.kind ?? 'agent'),
                  ...(effectiveHost ? { host: effectiveHost } : {}),
                  ...(effectiveSessionId
                    ? { sessionId: effectiveSessionId }
                    : {}),
                  ...(callerOrigin?.label || priorOrigin?.label
                    ? { label: callerOrigin?.label ?? priorOrigin?.label }
                    : {}),
                }
              : undefined
          const mergedReviewer: AssignmentReviewer | undefined =
            input.reviewer === 'human' || callerOrigin?.kind === 'human'
              ? 'human'
              : (input.reviewer ?? reviewedAssignment.reviewer)

          const result = await continueInLinkedTask(
            handle,
            threadId,
            {
              assignmentId: verdict.data.assignmentId,
              contributionId: verdict.data.contributionId,
              verdictMessageId,
              decision: 'needs_followup',
              notes,
              successorAssignmentId: nextId,
              ...(input.transcriptTaint
                ? { transcriptTaint: input.transcriptTaint }
                : {}),
            },
            {
              ...reviewedAssignment,
              assignmentId: nextId,
              ...(mergedOrigin ? { origin: mergedOrigin } : {}),
              ...(mergedReviewer ? { reviewer: mergedReviewer } : {}),
              ...(input.transcriptTaint
                ? { transcriptTaint: input.transcriptTaint }
                : {}),
              project: {
                ...reviewedAssignment.project,
                ...(reviewedAssignment.project.workspaceMode === 'worktree' &&
                verdict.data.checkpoint
                  ? { inputCheckpoint: verdict.data.checkpoint }
                  : {}),
              },
              target: {
                ...reviewedAssignment.target,
                constraints: buildNextConstraints(),
              },
              brief: { promptHash: nextPromptHash, summary: followUpSummary },
              predecessor: buildNextPredecessor(),
            },
            {
              channel:
                thread.root.channel ||
                projectChannelName(reviewedAssignment.project.name),
              ...(effectiveMachine
                ? { labels: { 'glade.machine': effectiveMachine } }
                : {}),
            },
          )
          return {
            status: 'continued',
            reviewMessageId: result.reviewMessage.id,
            nextThreadId: result.nextThreadId,
            nextAssignmentId: nextId,
            assignmentMessageId: result.assignmentMessage.id,
          }
        }

        if (currentState !== 'blocked') {
          throw new Error(
            `Cannot request follow-up on thread "${threadId}" while task is in state "${currentState ?? 'unknown'}".`,
          )
        }

        const existingSuccessor = view.assignments.find(
          (a) => a.data.assignmentId === nextId,
        )
        const existingReview = view.reviews.find(
          (r) =>
            r.data.verdictMessageId === verdictMessageId &&
            r.data.decision === 'needs_followup',
        )
        if (existingSuccessor && existingReview) {
          // Ensure any interrupted assign/unblock transition completes on retry
          // before reporting `continued`.
          await handle.tasks.assign(
            threadId,
            existingSuccessor.data.target.profile,
          )
          const latest = await handle.readThread(threadId)
          assertNotCanceling(readCollaborationThread(latest))
          if (latest.task?.state === 'blocked') {
            await handle.tasks.unblock(threadId)
          }
          return {
            status: 'continued',
            reviewMessageId: existingReview.messageId,
            nextThreadId: threadId,
            nextAssignmentId: nextId,
            assignmentMessageId: existingSuccessor.messageId,
          }
        }

        const result = await continueOnThread(
          handle,
          threadId,
          {
            assignmentId: verdict.data.assignmentId,
            contributionId: verdict.data.contributionId,
            verdictMessageId,
            decision: 'needs_followup',
            notes,
            successorAssignmentId: nextId,
            ...(input.transcriptTaint
              ? { transcriptTaint: input.transcriptTaint }
              : {}),
          },
          {
            ...reviewedAssignment,
            assignmentId: nextId,
            ...(input.transcriptTaint
              ? { transcriptTaint: input.transcriptTaint }
              : {}),
            project: {
              ...reviewedAssignment.project,
              ...(reviewedAssignment.project.workspaceMode === 'worktree' &&
              verdict.data.checkpoint
                ? { inputCheckpoint: verdict.data.checkpoint }
                : {}),
            },
            target: {
              ...reviewedAssignment.target,
              constraints: buildNextConstraints(),
            },
            brief: { promptHash: nextPromptHash, summary: followUpSummary },
            predecessor: buildNextPredecessor(),
          },
        )
        return {
          status: 'continued',
          reviewMessageId: result.reviewMessage.id,
          nextThreadId: threadId,
          nextAssignmentId: nextId,
          assignmentMessageId: result.assignmentMessage.id,
        }
      }

      const reviewMsg = await recordReviewAndSettle(
        handle,
        threadId,
        {
          assignmentId: verdict.data.assignmentId,
          contributionId: verdict.data.contributionId,
          verdictMessageId,
          decision,
          notes,
          ...(input.transcriptTaint
            ? { transcriptTaint: input.transcriptTaint }
            : {}),
        },
        { coordinatorProfile: options.coordinatorProfile ?? 'coordinator' },
      )
      return {
        status: decision,
        reviewMessageId: reviewMsg.id,
      }
    },
  }
}
