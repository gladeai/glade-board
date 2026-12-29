import { existsSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import type {
  AttestedWorker,
  CollaborationThreadView,
  GladeAssignmentV1,
} from '@gladeai/glade-board-protocol/collaboration'
import type { DelegationExecutor } from './worker.ts'

export type PredecessorTurnRequest = Parameters<
  DelegationExecutor['executeTurn']
>[0]

export interface PredecessorCheckFailure {
  readonly ok: false
  readonly code:
    | 'contradictory_cold_start_ref'
    | 'missing_or_malformed_predecessor_ref'
    | 'missing_predecessor_reader'
    | 'predecessor_read_failed'
    | 'invalid_predecessor_verdict'
    | 'invalid_predecessor_delivery'
    | 'predecessor_mismatch'
    | 'missing_successor_review'
    | 'predecessor_resource_reaped'
  readonly summary: string
}

export type ColdStartVerificationResult =
  | { readonly ok: true }
  | PredecessorCheckFailure

export type NativeWarmVerificationResult =
  | { readonly ok: true; readonly resumeDir: string }
  | PredecessorCheckFailure

export function isColdStartPredecessor(assignment: GladeAssignmentV1): boolean {
  return assignment.predecessor?.mode === 'cold_start'
}

export interface FormatAssignmentPromptOptions {
  readonly desktopMcpServerName?: string | undefined
}

/**
 * Format the prompt delivered to a colleague runner. When `predecessor.mode === 'cold_start'`,
 * prepends an explicit cold-continuation header and any coordinator-supplied
 * `coldContextDigest` ahead of `assignment.brief.summary`. When a per-attempt
 * desktop MCP server is attached, appends concise guidance directing browser
 * verification through `glade-desktop` rather than raw Chrome/Playwright or
 * OS-level GUI automation.
 */
export function formatAssignmentPrompt(
  assignment: GladeAssignmentV1,
  artifactLines: string,
  options?: FormatAssignmentPromptOptions,
): string {
  const desktopGuidance = options?.desktopMcpServerName
    ? `\n\n[Browser access: The \`${options.desktopMcpServerName}\` MCP server is attached for this attempt. If this task needs browser inspection, interaction, or screenshots, call \`desktop_request(kind: "expand", addOrigins: [...], reason: "...")\` first, use its \`browser_*\` tools, and call \`desktop_cancel({ scope: "grant" })\` when done. Do not launch Chrome, Chromium, or Playwright directly from the shell or use OS-level GUI automation.]`
    : ''
  const base = `${assignment.brief.summary}${artifactLines}${desktopGuidance}\n`
  if (!isColdStartPredecessor(assignment) || !assignment.predecessor) {
    return base
  }
  const pred = assignment.predecessor
  const sections = [
    `[Cold continuation of prior round thread=${pred.threadId} contribution=${pred.contributionId} — fresh session without live native harness history]`,
  ]
  const digest = pred.coldContextDigest?.trim()
  if (digest) {
    sections.push(`Prior round digest:\n${digest}`)
  }
  sections.push(
    `Follow-up brief:\n${assignment.brief.summary}${artifactLines}${desktopGuidance}`,
  )
  return `${sections.join('\n\n')}\n`
}

async function loadPredecessorThread(
  request: PredecessorTurnRequest,
  predecessorThreadId: string,
): Promise<
  | { readonly ok: true; readonly view: CollaborationThreadView }
  | PredecessorCheckFailure
> {
  if (predecessorThreadId === request.threadId) {
    if (request.thread && request.thread.threadId === predecessorThreadId) {
      return { ok: true, view: request.thread }
    }
    if (!request.readThread) {
      return {
        ok: false,
        code: 'missing_predecessor_reader',
        summary:
          'Continuation requires thread context or readThread to verify predecessor lineage (fail-closed).',
      }
    }
  } else if (!request.readThread) {
    return {
      ok: false,
      code: 'missing_predecessor_reader',
      summary:
        'Cross-thread continuation requires readThread to verify predecessor thread (fail-closed).',
    }
  }

  try {
    const view = await request.readThread!(predecessorThreadId)
    if (view.threadId !== predecessorThreadId) {
      return {
        ok: false,
        code: 'invalid_predecessor_verdict',
        summary: `Predecessor thread ID mismatch: expected "${predecessorThreadId}", got "${view.threadId}" (fail-closed).`,
      }
    }
    return { ok: true, view }
  } catch (err) {
    return {
      ok: false,
      code: 'predecessor_read_failed',
      summary: `Failed to read predecessor thread "${predecessorThreadId}": ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

/**
 * Verify an explicit `predecessor.mode === 'cold_start'` assignment against
 * immutable Board lineage across all four backends (both linked-thread and
 * in-thread continuations). Intentionally relaxes `machine`, local
 * `project.workspace`, and `accountPrincipal` while enforcing matching
 * `project.name`, `project.workspaceMode`, `target.profile`, and bound
 * `needs_followup` review.
 */
export async function verifyColdStartPredecessor(
  request: PredecessorTurnRequest,
): Promise<ColdStartVerificationResult> {
  const { threadId, assignment } = request
  const previous = assignment.predecessor
  if (!previous || previous.mode !== 'cold_start') {
    return {
      ok: false,
      code: 'contradictory_cold_start_ref',
      summary: 'Expected predecessor.mode === "cold_start" (fail-closed).',
    }
  }
  if (
    typeof previous.conversationRef === 'string' &&
    previous.conversationRef.trim().length > 0
  ) {
    return {
      ok: false,
      code: 'contradictory_cold_start_ref',
      summary:
        'Contradictory cold-start assignment: mode "cold_start" must not carry a conversationRef (fail-closed).',
    }
  }

  const loaded = await loadPredecessorThread(request, previous.threadId)
  if (!loaded.ok) return loaded
  const predecessorThread = loaded.view

  const matchingVerdicts = predecessorThread.verdicts.filter(
    (v) => v.data.contributionId === previous.contributionId,
  )
  if (matchingVerdicts.length !== 1) {
    return {
      ok: false,
      code: 'invalid_predecessor_verdict',
      summary:
        'Missing or ambiguous predecessor verdict for cold continuation (fail-closed).',
    }
  }
  const verdict = matchingVerdicts[0]!
  if (
    !verdict.data.hasWrittenReply ||
    (verdict.data.outcome !== 'completed_turn' &&
      verdict.data.outcome !== 'failed')
  ) {
    return {
      ok: false,
      code: 'invalid_predecessor_verdict',
      summary:
        'Cold continuation requires a predecessor verdict with a written reply (fail-closed).',
    }
  }

  const matchingAssignments = predecessorThread.assignments.filter(
    (a) => a.data.assignmentId === verdict.data.assignmentId,
  )
  if (matchingAssignments.length !== 1) {
    return {
      ok: false,
      code: 'invalid_predecessor_verdict',
      summary:
        'Missing or ambiguous predecessor assignment for cold continuation (fail-closed).',
    }
  }
  const prior = matchingAssignments[0]!.data
  if (
    prior.assignmentId === assignment.assignmentId ||
    prior.project.name !== assignment.project.name ||
    prior.project.workspaceMode !== assignment.project.workspaceMode ||
    prior.target.profile !== assignment.target.profile
  ) {
    return {
      ok: false,
      code: 'predecessor_mismatch',
      summary:
        'Cold continuation predecessor does not match project, workspaceMode, or target profile (fail-closed).',
    }
  }

  const isCrossThread = previous.threadId !== threadId
  const hasBoundReview = predecessorThread.reviews.some(
    ({ data }) =>
      data.decision === 'needs_followup' &&
      data.verdictMessageId === verdict.messageId &&
      data.assignmentId === verdict.data.assignmentId &&
      data.contributionId === previous.contributionId &&
      (!isCrossThread ||
        data.successorAssignmentId === assignment.assignmentId),
  )
  if (!hasBoundReview) {
    return {
      ok: false,
      code: 'missing_successor_review',
      summary:
        'Cold continuation requires a needs_followup review bound to the predecessor verdict (fail-closed).',
    }
  }

  return { ok: true }
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel !== '' && !rel.startsWith('..') && rel !== '.'
}

/**
 * Verify a warm (`mode !== 'cold_start'`) native predecessor for `claude` or
 * `google` against Board lineage and local run-dir existence so malformed or
 * missing `conversationRef` NEVER silently degrades into a cold start.
 */
export async function verifyNativeWarmPredecessor(
  request: PredecessorTurnRequest,
  runsDir: string,
  worker: AttestedWorker,
  backend: 'claude' | 'google',
): Promise<NativeWarmVerificationResult> {
  const { threadId, assignment } = request
  const previous = assignment.predecessor
  if (!previous) {
    return {
      ok: false,
      code: 'missing_or_malformed_predecessor_ref',
      summary: `${backend} continuation requires a predecessor reference.`,
    }
  }

  const rawRef = previous.conversationRef?.trim()
  if (!rawRef) {
    return {
      ok: false,
      code: 'missing_or_malformed_predecessor_ref',
      summary: `${backend} warm continuation requested with missing predecessor conversationRef (fail-closed). Pass --cold for an explicit cold start.`,
    }
  }

  let resumeDir: string
  if (rawRef.startsWith('glade-run-v1:')) {
    const match = /^glade-run-v1:([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)$/.exec(
      rawRef,
    )
    if (!match) {
      return {
        ok: false,
        code: 'missing_or_malformed_predecessor_ref',
        summary: `${backend} warm continuation has malformed glade-run-v1 conversationRef (fail-closed).`,
      }
    }
    const [, prevAssign, prevAttempt] = match
    if (prevAssign === assignment.assignmentId) {
      return {
        ok: false,
        code: 'predecessor_mismatch',
        summary: `${backend} continuation cannot reference its own assignmentId.`,
      }
    }
    resumeDir = join(runsDir, prevAssign!, prevAttempt!, 'runner')
  } else {
    // Legacy local-path refs are allowed only if they stay inside runsDir.
    resumeDir = rawRef
  }

  if (
    assignment.target.constraints.machine &&
    worker.machine &&
    assignment.target.constraints.machine !== worker.machine
  ) {
    return {
      ok: false,
      code: 'predecessor_mismatch',
      summary: `${backend} warm continuation is pinned to machine "${assignment.target.constraints.machine}" (current machine "${worker.machine}").`,
    }
  }

  const loaded = await loadPredecessorThread(request, previous.threadId)
  if (!loaded.ok) return loaded
  const predecessorThread = loaded.view

  const matchingVerdicts = predecessorThread.verdicts.filter(
    (v) => v.data.contributionId === previous.contributionId,
  )
  if (matchingVerdicts.length !== 1) {
    return {
      ok: false,
      code: 'invalid_predecessor_verdict',
      summary: `Missing or ambiguous ${backend} predecessor verdict (fail-closed).`,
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
      ok: false,
      code: 'invalid_predecessor_delivery',
      summary: `Missing or ambiguous ${backend} predecessor assignment or answered delivery (fail-closed).`,
    }
  }
  const prior = matchingAssignments[0]!.data
  const delivery = matchingDeliveries[0]!.data
  if (
    !verdict.data.hasWrittenReply ||
    (verdict.data.outcome !== 'completed_turn' &&
      verdict.data.outcome !== 'failed') ||
    prior.project.name !== assignment.project.name ||
    prior.project.workspaceMode !== assignment.project.workspaceMode ||
    prior.project.workspace !== assignment.project.workspace ||
    prior.target.profile !== assignment.target.profile ||
    (delivery.attested.machine &&
      worker.machine &&
      delivery.attested.machine !== worker.machine)
  ) {
    return {
      ok: false,
      code: 'predecessor_mismatch',
      summary: `${backend} warm predecessor does not match project, workspace, profile, or machine (fail-closed).`,
    }
  }

  const isCrossThread = previous.threadId !== threadId
  const reviewedFailure = verdict.data.outcome === 'failed'
  if (isCrossThread || reviewedFailure) {
    const hasBoundReview = predecessorThread.reviews.some(
      ({ data }) =>
        data.decision === 'needs_followup' &&
        data.verdictMessageId === verdict.messageId &&
        data.assignmentId === verdict.data.assignmentId &&
        data.contributionId === previous.contributionId &&
        (!isCrossThread ||
          data.successorAssignmentId === assignment.assignmentId),
    )
    if (!hasBoundReview) {
      return {
        ok: false,
        code: 'missing_successor_review',
        summary: `${backend} continuation requires a bound needs_followup review on the predecessor verdict (fail-closed).`,
      }
    }
  }

  if (!existsSync(resumeDir)) {
    return {
      ok: false,
      code: 'predecessor_resource_reaped',
      summary: `${backend} warm predecessor run directory is no longer present on disk (reaped or expired). Re-run review with --cold to continue in a fresh session.`,
    }
  }

  const realRuns = await realpath(runsDir).catch(() => runsDir)
  const realResume = await realpath(resumeDir).catch(() => null)
  if (!realResume || !isPathInside(realRuns, realResume)) {
    return {
      ok: false,
      code: 'missing_or_malformed_predecessor_ref',
      summary: `${backend} warm predecessor directory escapes the local runs root (fail-closed).`,
    }
  }

  return { ok: true, resumeDir: realResume }
}

// --- Warm worktree retention sidecar (used for Round 2 warm worktree reuse) ---

export interface PersistedWorktreeState {
  readonly version: 1
  readonly bareDir: string
  readonly worktreeDir: string
  readonly baseOid: string
  readonly treeOid: string
  /** Local-only snapshot from a refused export, never a portable checkpoint. */
  readonly failedExportTreeOid?: string | undefined
  readonly pinnedRef?: string | undefined
}

const WORKTREE_STATE_FILE = 'worktree-state.json'

export async function saveWarmWorktreeState(
  dirs: readonly string[],
  state: PersistedWorktreeState,
): Promise<void> {
  const payload = JSON.stringify(state, null, 2) + '\n'
  for (const dir of dirs) {
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await writeFile(join(dir, WORKTREE_STATE_FILE), payload, { mode: 0o600 })
    } catch {
      // Best-effort sidecar write; failure leaves warm lookup fail-closed.
    }
  }
}

export async function loadWarmWorktreeState(
  runsDir: string,
  conversationRef: string | undefined,
): Promise<PersistedWorktreeState | null> {
  if (!conversationRef) return null

  const candidatePaths: string[] = []
  if (conversationRef.startsWith('glade-run-v1:')) {
    const match = /^glade-run-v1:([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_-]+)$/.exec(
      conversationRef,
    )
    if (match) {
      candidatePaths.push(
        join(runsDir, match[1]!, match[2]!, WORKTREE_STATE_FILE),
      )
    }
  } else {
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
        candidatePaths.push(
          join(runsDir, 'threads', parsed.threadKey, WORKTREE_STATE_FILE),
        )
      }
    } catch {
      // Not an AHP structured conversationRef.
    }
  }

  for (const filePath of candidatePaths) {
    try {
      const raw = await readFile(filePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedWorktreeState>
      if (
        parsed.version === 1 &&
        typeof parsed.bareDir === 'string' &&
        typeof parsed.worktreeDir === 'string' &&
        typeof parsed.baseOid === 'string' &&
        typeof parsed.treeOid === 'string'
      ) {
        return {
          version: 1,
          bareDir: parsed.bareDir,
          worktreeDir: parsed.worktreeDir,
          baseOid: parsed.baseOid,
          treeOid: parsed.treeOid,
          ...(typeof parsed.failedExportTreeOid === 'string'
            ? { failedExportTreeOid: parsed.failedExportTreeOid }
            : {}),
          ...(typeof parsed.pinnedRef === 'string'
            ? { pinnedRef: parsed.pinnedRef }
            : {}),
        }
      }
    } catch {
      // Try next candidate.
    }
  }
  return null
}
