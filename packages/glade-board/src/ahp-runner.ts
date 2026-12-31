import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  CollaborationThreadView,
  GladeAssignmentV1,
} from '@gladeai/glade-board-protocol/collaboration'
import {
  formatAssignmentPrompt,
  isColdStartPredecessor,
} from './predecessor.ts'
import { resolveAbsoluteCliPath, runSubprocess } from './subprocess.ts'
import type { ColleagueTarget, SavedAssignmentTarget } from './targets.ts'
import type { TurnExecutionResult } from './worker.ts'

interface StructuredAhpConversationRef {
  readonly threadKey: string
  readonly assignmentRef: Record<string, unknown>
}

export function parseAhpConversationRef(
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

export function isProviderSetupGateError(message: string): boolean {
  return (
    message.includes('Configure, then return to this chat') ||
    message.includes(
      'Configure → Account & billing, then return to this chat',
    ) ||
    message.includes('Finish setting up')
  )
}

/**
 * Transient pre-prompt setup failures where VS Code's AHP host explicitly
 * closed before sending any prompt (confirmed by `status === 'not-dispatched'`).
 * Permanent refusals (HostRefused, ApprovalPolicyUnavailable, etc.) are NOT matched.
 */
export function isSafePrePromptAhpError(
  message: string,
  status?: string,
): boolean {
  if (status !== undefined && status !== 'not-dispatched') return false
  return (
    message.includes('No prompt was sent') &&
    (message.includes('organization settings did not load in time') ||
      message.includes('timed out waiting for the editor') ||
      message.includes('disconnect cleanup did not finish in time'))
  )
}

function defaultVsCodeProfileDir(): string {
  return process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'Code')
    : process.platform === 'win32'
      ? join(
          process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'),
          'Code',
        )
      : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'Code')
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

// Per-host-profile promise chain so concurrent `work-*` workers never stampede
// a single VS Code AHP editor instance with simultaneous `action launch` calls.
const ahpLaunchQueues = new Map<string, Promise<void>>()

async function withAhpLaunchLock<T>(
  key: string,
  signal: AbortSignal,
  fn: () => Promise<T>,
): Promise<T | null> {
  const prev = ahpLaunchQueues.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  const next = prev.then(() => gate)
  ahpLaunchQueues.set(key, next)
  await prev
  try {
    if (signal.aborted) return null
    return await fn()
  } finally {
    release()
    if (ahpLaunchQueues.get(key) === next) {
      ahpLaunchQueues.delete(key)
    }
  }
}

export async function runAhpColleagueTurn(opts: {
  readonly target: ColleagueTarget
  readonly binaryPath: string
  readonly runsDir: string
  readonly runDir: string
  readonly threadId?: string | undefined
  readonly readThread?:
    | ((threadId: string) => Promise<CollaborationThreadView>)
    | undefined
  readonly machine?: string | undefined
  readonly safeThread: string
  readonly safeAssignment: string
  readonly assignment: GladeAssignmentV1
  readonly artifactLines: string
  readonly workspace: string
  readonly desktopMcpPath?: string | undefined
  readonly desktopMcpServerName?: string | undefined
  readonly env: NodeJS.ProcessEnv
  readonly signal: AbortSignal
  readonly onProviderDegraded?:
    | ((reason: string, remediation: string) => void)
    | undefined
}): Promise<TurnExecutionResult> {
  const {
    target,
    binaryPath,
    runsDir,
    runDir,
    threadId,
    readThread,
    machine,
    safeThread,
    safeAssignment,
    assignment,
    artifactLines,
    workspace,
    desktopMcpPath,
    desktopMcpServerName,
    env,
    signal,
    onProviderDegraded,
  } = opts

  const isColdStart = isColdStartPredecessor(assignment)
  const hasPredecessor = assignment.predecessor !== undefined
  const prevRef = isColdStart
    ? null
    : parseAhpConversationRef(assignment.predecessor?.conversationRef)
  if (hasPredecessor && !isColdStart && prevRef === null) {
    return {
      kind: 'not_sent',
      outcome: 'failed',
      hasWrittenReply: false,
      summary:
        'Continuation requested with missing or malformed predecessor conversationRef (fail-closed).',
      error: 'missing_or_malformed_predecessor_ref',
    }
  }
  const isContinuation = !isColdStart && prevRef !== null
  if (
    isContinuation &&
    assignment.predecessor &&
    threadId &&
    assignment.predecessor.threadId !== threadId
  ) {
    const previous = assignment.predecessor
    if (!readThread) {
      return {
        kind: 'not_sent',
        outcome: 'failed',
        hasWrittenReply: false,
        summary:
          'Cross-thread AHP continuation requires readThread to verify predecessor thread (fail-closed).',
        error: 'missing_predecessor_reader',
      }
    }
    let predecessorThread: CollaborationThreadView
    try {
      predecessorThread = await readThread(previous.threadId)
    } catch (err) {
      return {
        kind: 'not_sent',
        outcome: 'failed',
        hasWrittenReply: false,
        summary: `Failed to read AHP predecessor thread "${previous.threadId}": ${err instanceof Error ? err.message : String(err)}`,
        error: 'predecessor_read_failed',
      }
    }
    const matchingVerdicts = predecessorThread.verdicts.filter(
      (v) => v.data.contributionId === previous.contributionId,
    )
    if (
      predecessorThread.threadId !== previous.threadId ||
      matchingVerdicts.length !== 1
    ) {
      return {
        kind: 'not_sent',
        outcome: 'failed',
        hasWrittenReply: false,
        summary:
          'Missing or ambiguous AHP predecessor verdict on linked thread (fail-closed).',
        error: 'invalid_predecessor_verdict',
      }
    }
    const verdict = matchingVerdicts[0]!
    const matchingAssignments = predecessorThread.assignments.filter(
      (a) => a.data.assignmentId === verdict.data.assignmentId,
    )
    const matchingDeliveries = predecessorThread.deliveries.filter(
      (d) =>
        d.data.assignmentId === verdict.data.assignmentId &&
        d.data.attemptId === verdict.data.attemptId &&
        d.data.transportState === 'answered' &&
        d.data.conversationRef === previous.conversationRef,
    )
    if (matchingAssignments.length !== 1 || matchingDeliveries.length !== 1) {
      return {
        kind: 'not_sent',
        outcome: 'failed',
        hasWrittenReply: false,
        summary:
          'Missing or ambiguous AHP predecessor assignment or answered delivery (fail-closed).',
        error: 'invalid_predecessor_delivery',
      }
    }
    const prior = matchingAssignments[0]!.data
    const delivery = matchingDeliveries[0]!.data
    const effectiveMachine = machine ?? delivery.attested.machine
    if (
      prior.project.name !== assignment.project.name ||
      prior.project.workspaceMode !== assignment.project.workspaceMode ||
      prior.project.workspace !== assignment.project.workspace ||
      prior.target.profile !== assignment.target.profile ||
      (effectiveMachine &&
        assignment.target.constraints.machine &&
        assignment.target.constraints.machine !== effectiveMachine) ||
      (delivery.attested.machine &&
        effectiveMachine &&
        delivery.attested.machine !== effectiveMachine)
    ) {
      return {
        kind: 'not_sent',
        outcome: 'failed',
        hasWrittenReply: false,
        summary:
          'AHP predecessor does not match project, workspace, profile, or pinned machine (fail-closed).',
        error: 'predecessor_mismatch',
      }
    }
    const hasBoundReview = predecessorThread.reviews.some(
      ({ data }) =>
        data.decision === 'needs_followup' &&
        data.verdictMessageId === verdict.messageId &&
        data.assignmentId === verdict.data.assignmentId &&
        data.contributionId === previous.contributionId &&
        data.successorAssignmentId === assignment.assignmentId,
    )
    if (!hasBoundReview) {
      return {
        kind: 'not_sent',
        outcome: 'failed',
        hasWrittenReply: false,
        summary:
          'Cross-thread AHP continuation requires a needs_followup review on the predecessor thread bound to this successorAssignmentId (fail-closed).',
        error: 'missing_successor_review',
      }
    }
  }
  // Per-thread action store keyed by opaque threadKey (never leaks host absolute paths).
  const threadKey = prevRef?.threadKey ?? safeThread
  const actionStore = join(runsDir, 'threads', threadKey, 'ahp-action-store')

  // If a warm continuation targets an AHP session that has already been
  // disposed locally (.disposed/<sha256(session)>.json), fail closed with a
  // typed error so the caller can explicitly retry with --cold.
  if (isContinuation && prevRef) {
    const opId =
      typeof prevRef.assignmentRef.operation === 'string'
        ? prevRef.assignmentRef.operation
        : undefined
    const opKey =
      typeof prevRef.assignmentRef.key === 'string'
        ? prevRef.assignmentRef.key
        : undefined
    if (opId && opKey) {
      try {
        const recRaw = await readFile(
          join(actionStore, opId, 'record.json'),
          'utf8',
        )
        const rec = JSON.parse(recRaw) as {
          readonly actions?: Readonly<
            Record<string, { readonly session?: unknown }>
          >
        }
        const sessionUri = rec.actions?.[opKey]?.session
        if (typeof sessionUri === 'string' && sessionUri.length > 0) {
          const digest = createHash('sha256').update(sessionUri).digest('hex')
          if (existsSync(join(actionStore, '.disposed', `${digest}.json`))) {
            return {
              kind: 'not_sent',
              outcome: 'failed',
              hasWrittenReply: false,
              summary:
                'Predecessor AHP host session was already disposed/reaped. Re-run review with --cold to continue in a fresh session.',
              error: 'predecessor_resource_reaped',
            }
          }
        }
      } catch {
        // Ignore missing/unreadable record here; native action launch will enforce fail-closed.
      }
    }
  }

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
  const statusReqPath = join(runDir, 'status-req.json')
  const promptText = formatAssignmentPrompt(assignment, artifactLines, {
    desktopMcpServerName:
      desktopMcpServerName ?? (desktopMcpPath ? 'glade-desktop' : undefined),
  })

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
    const codeBin = await resolveAbsoluteCliPath(target.code ?? 'code', env)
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
        kind: 'not_sent',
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
        kind: 'not_sent',
        outcome: 'failed',
        hasWrittenReply: false,
        summary: 'No live VS Code AHP editor instance found.',
        error: 'code agent ps returned no host instanceId.',
      }
    }

    const defaultProfileDir = defaultVsCodeProfileDir()
    const modelId = target.model
    if (!modelId) {
      return {
        kind: 'not_sent',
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
      ...(desktopMcpPath ? { desktopMcpConfig: desktopMcpPath } : {}),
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
      kind: 'not_sent',
      outcome: 'failed',
      hasWrittenReply: false,
      summary: 'AHP action prepare failed.',
      error: prepRes.stderr.trim() || prepRes.stdout.trim(),
    }
  }
  const launchLockKey = target.userDataDir ?? defaultVsCodeProfileDir()
  const maxPrePromptAttempts = 3
  let launchRes: Awaited<ReturnType<typeof runSubprocess>> | null = null
  for (let attempt = 1; attempt <= maxPrePromptAttempts; attempt += 1) {
    if (signal.aborted) {
      return {
        kind: 'not_sent',
        outcome: 'interrupted',
        hasWrittenReply: false,
        retryable: true,
        summary: 'AHP launch aborted before dispatch.',
      }
    }
    // Use a distinct retry stepId (never colliding with caller assignmentIds)
    // on proven-unsent retries because `not-dispatched` permanently closes the
    // prior action journal address.
    if (attempt > 1) {
      const retryStepId = `${safeAssignment}#preprompt-retry-${String(attempt)}`
      const retryOriginal = {
        ...original,
        reference: { runId: safeAssignment, stepId: retryStepId },
        submissionId: `${safeAssignment}#${String(attempt)}`,
        callId: `${safeAssignment}#${String(attempt)}`,
      }
      const retryPreparePath = join(runDir, `prepare-r${String(attempt)}.json`)
      const retryLaunchPath = join(runDir, `launch-r${String(attempt)}.json`)
      await writeFile(
        retryPreparePath,
        JSON.stringify({ original: retryOriginal, keys: [target.name] }) + '\n',
        { mode: 0o600 },
      )
      await writeFile(
        retryLaunchPath,
        JSON.stringify({ ...launchPayload, original: retryOriginal }) + '\n',
        { mode: 0o600 },
      )
      const retryPrep = await runSubprocess(
        binaryPath,
        ['action', 'prepare', actionStore, retryPreparePath],
        { cwd: workspace, env, signal },
      )
      if (retryPrep.code !== 0) {
        return {
          kind: 'not_sent',
          outcome: 'failed',
          hasWrittenReply: false,
          summary: 'AHP action prepare failed on retry.',
          error: retryPrep.stderr.trim() || retryPrep.stdout.trim(),
        }
      }
      launchRes = await withAhpLaunchLock(launchLockKey, signal, () =>
        runSubprocess(
          binaryPath,
          ['action', 'launch', actionStore, retryLaunchPath],
          { cwd: workspace, env, signal },
        ),
      )
    } else {
      launchRes = await withAhpLaunchLock(launchLockKey, signal, () =>
        runSubprocess(
          binaryPath,
          ['action', 'launch', actionStore, launchPath],
          { cwd: workspace, env, signal },
        ),
      )
    }
    if (!launchRes) {
      return {
        kind: 'not_sent',
        outcome: 'interrupted',
        hasWrittenReply: false,
        retryable: true,
        summary: 'AHP launch aborted while queued before dispatch.',
      }
    }
    if (signal.aborted) {
      return {
        kind: 'uncertain',
        outcome: 'interrupted',
        hasWrittenReply: false,
        summary: 'AHP launch aborted while in flight; delivery is uncertain.',
        retainWorktree: true,
      }
    }
    let parsedStatus: string | undefined
    let parsedReason = ''
    if (launchRes.code === 0 && launchRes.stdout.trim()) {
      try {
        const parsed = JSON.parse(launchRes.stdout) as {
          readonly status?: string
          readonly reason?: string
        }
        parsedStatus = parsed.status
        if (parsed.reason) parsedReason = parsed.reason
      } catch {
        // handled below
      }
    }
    if (
      launchRes.code === 0 &&
      parsedStatus === 'not-dispatched' &&
      isSafePrePromptAhpError(parsedReason, parsedStatus) &&
      attempt < maxPrePromptAttempts &&
      !signal.aborted
    ) {
      const delayMs = attempt * 3_000 + Math.floor(Math.random() * 500)
      await sleepWithAbort(delayMs, signal)
      continue
    }
    break
  }
  if (!launchRes) {
    return {
      kind: 'not_sent',
      outcome: 'interrupted',
      hasWrittenReply: false,
      retryable: true,
      summary: 'AHP launch aborted before dispatch.',
    }
  }
  if (launchRes.code !== 0) {
    const errText = launchRes.stderr.trim() || launchRes.stdout.trim()
    if (isProviderSetupGateError(errText)) {
      onProviderDegraded?.(
        'provider_unconfigured',
        "Run 'Vercel: Configure' in VS Code, then retry.",
      )
      return {
        kind: 'not_sent',
        outcome: 'failed',
        hasWrittenReply: false,
        summary: "Provider unconfigured: run 'Vercel: Configure' in VS Code.",
        error: errText,
      }
    }
    return {
      kind: 'uncertain',
      outcome: 'failed',
      hasWrittenReply: false,
      summary: 'AHP action launch failed with uncertain dispatch state.',
      error: errText,
      retainWorktree: true,
    }
  }

  let assignmentRef: Record<string, unknown> | undefined
  try {
    const launched = JSON.parse(launchRes.stdout) as {
      readonly status?: string
      readonly action?: Record<string, unknown>
      readonly assignment?: Record<string, unknown>
      readonly reason?: string
    }
    // `uncertain` means the detached owner is still running setup and may
    // still dispatch the prompt. NEVER turn this into a terminal `failed`
    // verdict; poll `action result` using the returned action reference.
    if (launched.status === 'uncertain' && launched.action) {
      assignmentRef = launched.action
    } else if (
      launched.status === 'not-dispatched' ||
      launched.status === 'rejected'
    ) {
      const reason =
        launched.reason ??
        `AHP action launch returned status "${launched.status}".`
      if (isProviderSetupGateError(reason)) {
        onProviderDegraded?.(
          'provider_unconfigured',
          "Run 'Vercel: Configure' in VS Code, then retry.",
        )
      }
      return {
        kind: 'not_sent',
        outcome: 'failed',
        hasWrittenReply: false,
        summary: reason,
        error: launched.reason,
      }
    } else if (launched.status !== 'accepted' || !launched.assignment) {
      const reason =
        launched.reason ??
        `AHP action launch returned status "${String(launched.status)}".`
      if (isProviderSetupGateError(reason)) {
        onProviderDegraded?.(
          'provider_unconfigured',
          "Run 'Vercel: Configure' in VS Code, then retry.",
        )
      }
      return {
        kind: 'uncertain',
        outcome: 'failed',
        hasWrittenReply: false,
        summary: reason,
        error: launched.reason,
        retainWorktree: true,
      }
    } else {
      assignmentRef = launched.assignment
    }
  } catch {
    return {
      kind: 'uncertain',
      outcome: 'failed',
      hasWrittenReply: false,
      summary: 'Failed to parse AHP action launch response.',
      error: launchRes.stdout.trim(),
      retainWorktree: true,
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
  await writeFile(
    statusReqPath,
    JSON.stringify({ action: assignmentRef }) + '\n',
    { mode: 0o600 },
  )

  return pollAhpAction({
    signal,
    conversationRef: serializedConversationRef,
    inactivityMs: Number(env.GLADE_AHP_INACTIVITY_MS),
    hardCapMs: Number(env.GLADE_AHP_HARD_CAP_MS),
    onProviderDegraded,
    async read(command, pollSignal) {
      const request = command === 'result' ? resultReqPath : statusReqPath
      const res = await runSubprocess(
        binaryPath,
        ['action', command, actionStore, request],
        { cwd: workspace, env, signal: pollSignal },
      )
      return res.code === 0 ? res.stdout : ''
    },
  })
}

export function parseAhpActionResult(
  stdout: string,
  serializedConversationRef: string,
  onProviderDegraded?: (reason: string, remediation: string) => void,
): Exclude<TurnExecutionResult, { kind: 'uncertain' }> | null {
  try {
    const parsed = JSON.parse(stdout) as {
      readonly status?: string
      readonly reason?: string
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
    if (parsed.status === 'not-dispatched' || parsed.status === 'rejected') {
      const reason =
        parsed.reason ??
        `AHP action ended before prompt dispatch with status "${parsed.status}".`
      if (isProviderSetupGateError(reason)) {
        onProviderDegraded?.(
          'provider_unconfigured',
          "Run 'Vercel: Configure' in VS Code, then retry.",
        )
      }
      return {
        kind: 'not_sent',
        outcome: 'failed',
        hasWrittenReply: false,
        summary: reason,
        error: reason,
      }
    }
    if (
      parsed.status === 'terminal' &&
      parsed.turn &&
      (parsed.turn.state === 'complete' ||
        parsed.turn.state === 'error' ||
        parsed.turn.state === 'cancelled')
    ) {
      const parts = parsed.turn.responseParts ?? []
      const completionStatus = parsed.completion?.status
      if (completionStatus === 'interrupted' || completionStatus === 'error') {
        const errPart = parts.find((p) => p.kind === 'error')
        const errMsg =
          errPart?.error?.message ??
          `AHP colleague turn ended with completion status "${completionStatus}".`
        return {
          kind: 'terminal',
          outcome:
            completionStatus === 'interrupted' ? 'interrupted' : 'failed',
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
              (p) => p.kind === 'markdown' && typeof p.content === 'string',
            )
            .map((p) => p.content!)
            .join('\n\n')
            .trim()
        return {
          kind: 'terminal',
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
        onProviderDegraded?.(
          'provider_unconfigured',
          "Run 'Vercel: Configure' in VS Code, then retry.",
        )
      }
      return {
        kind: 'terminal',
        outcome: 'failed',
        hasWrittenReply: false,
        summary: errMsg,
        conversationRef: serializedConversationRef,
        error: errMsg,
      }
    }
  } catch {
    // A malformed response is not terminal evidence.
  }
  return null
}

interface AhpStatus {
  submission?: { status?: string; delivery?: { state?: string } }
  owner?: {
    state?: string
    detail?: string | null
    updatedAt?: string | null
    resourceReads?: number
  }
  observation?: { turnId?: string | null; lastChangedAt?: string | null }
}

function parseStatus(stdout: string): AhpStatus | null {
  try {
    const status = JSON.parse(stdout) as AhpStatus
    return typeof status?.owner?.state === 'string' ? status : null
  } catch {
    return null
  }
}

function budgetMs(value: number | undefined, fallback: number): number {
  return value &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2_147_483_647
    ? value
    : fallback
}

export async function pollAhpAction(opts: {
  signal: AbortSignal
  conversationRef: string
  inactivityMs?: number
  hardCapMs?: number
  onProviderDegraded?:
    | ((reason: string, remediation: string) => void)
    | undefined
  read(command: 'result' | 'status', signal: AbortSignal): Promise<string>
}): Promise<TurnExecutionResult> {
  const { signal, conversationRef: serializedConversationRef } = opts
  const result = async (s: AbortSignal) =>
    parseAhpActionResult(
      await opts.read('result', s),
      serializedConversationRef,
      opts.onProviderDegraded,
    )
  const inactivityMs = budgetMs(opts.inactivityMs, 15 * 60_000)
  const start = Date.now()
  const hardDeadline = start + budgetMs(opts.hardCapMs, 60 * 60_000)
  let idleDeadline = start + inactivityMs
  const remaining = () => Math.min(idleDeadline, hardDeadline) - Date.now()
  const pollSignal = () =>
    AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, remaining()))])
  let previous: string | undefined
  let nextStatus = start
  while (!signal.aborted && remaining() > 0) {
    const outcome = await result(pollSignal())
    if (outcome) return outcome
    if (signal.aborted || remaining() <= 0) break
    if (Date.now() >= nextStatus) {
      const status = parseStatus(await opts.read('status', pollSignal()))
      nextStatus = Date.now() + Math.min(15_000, inactivityMs / 3)
      if (status?.owner?.state === 'needs-recovery') {
        // The owner may have published a result while releasing its lifetime lock.
        const final = await result(pollSignal())
        if (final) return final
        const detail =
          typeof status.owner.detail === 'string'
            ? status.owner.detail.trim()
            : ''
        return {
          kind: 'uncertain',
          outcome: 'interrupted',
          hasWrittenReply: false,
          summary: detail
            ? `AHP detached owner stopped before retaining a terminal result: ${detail}`
            : 'AHP detached owner stopped before retaining a terminal result (requires reconciliation).',
          conversationRef: serializedConversationRef,
          retainWorktree: true,
        }
      }
      if (status) {
        // Rust publishes updatedAt on owner heartbeat and lastChangedAt on a
        // new turn digest. observedAt alone advances even for identical samples.
        const progress = JSON.stringify([
          status.submission?.status,
          status.submission?.delivery?.state,
          status.owner?.state,
          status.owner?.updatedAt,
          status.owner?.resourceReads,
          status.observation?.turnId,
          status.observation?.lastChangedAt,
        ])
        if (
          previous !== undefined &&
          previous !== progress &&
          remaining() > 0
        ) {
          idleDeadline = Date.now() + inactivityMs
        }
        previous = progress
      }
    }
    if (remaining() > 0)
      await sleepWithAbort(
        Math.min(3000, Math.ceil(inactivityMs / 10), remaining()),
        signal,
      )
  }

  // Never remove the worktree under a live owner, even after caller abort.
  let ownerConfirmedStopped = false
  try {
    const cleanup = AbortSignal.timeout(5_000)
    const ownerState = parseStatus(await opts.read('status', cleanup))?.owner
      ?.state
    if (ownerState === 'stopped' || ownerState === 'needs-recovery') {
      ownerConfirmedStopped = true
      if (!signal.aborted) {
        const final = await result(cleanup)
        if (final) return final
      }
    }
  } catch {
    // Conservatively assume detached owner may still be running.
  }

  return {
    kind: 'uncertain',
    outcome: 'interrupted',
    hasWrittenReply: false,
    summary: signal.aborted
      ? ownerConfirmedStopped
        ? 'AHP colleague turn aborted after detached owner stopped without a retained terminal result.'
        : 'AHP colleague turn aborted while detached owner is still running; worktree retained for reconciliation.'
      : `AHP colleague turn reached the ${hardDeadline <= idleDeadline ? 'hard polling cap' : 'inactivity limit'}; detached owner may still finish (requires reconciliation).`,
    conversationRef: serializedConversationRef,
    retainWorktree: !signal.aborted || !ownerConfirmedStopped,
  }
}

export async function runAhpSavedAssignmentTurn(opts: {
  readonly target: SavedAssignmentTarget
  readonly binaryPath: string
  readonly configPath?: string | undefined
  readonly taskFile: string
  readonly workspace: string
  readonly env: NodeJS.ProcessEnv
  readonly signal: AbortSignal
}): Promise<TurnExecutionResult> {
  const { target, binaryPath, configPath, taskFile, workspace, env, signal } =
    opts
  if (signal.aborted) {
    return {
      kind: 'not_sent',
      outcome: 'interrupted',
      hasWrittenReply: false,
      retryable: true,
      summary: 'AHP turn aborted before submission.',
    }
  }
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
      kind: 'uncertain',
      outcome: 'interrupted',
      hasWrittenReply: false,
      summary: 'AHP turn interrupted.',
      error: res.stderr.trim() || 'Interrupted',
      retainWorktree: true,
    }
  }
  if (res.code !== 0) {
    return {
      kind: 'terminal',
      outcome: 'failed',
      hasWrittenReply: false,
      summary: `glade-worker exited with code ${String(res.code)}.`,
      error: res.stderr.trim() || res.stdout.trim(),
    }
  }
  const reply = res.stdout.trim()
  return {
    kind: 'terminal',
    outcome: 'completed_turn',
    hasWrittenReply: reply.length > 0,
    summary: reply || 'AHP turn completed without written stdout.',
    conversationRef: target.receiptPath,
  }
}
