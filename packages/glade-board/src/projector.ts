import type { MessageView } from '@vercel/board'

/**
 * Pure thread projection types matching `@vercel/board`'s `ThreadProjector`
 * contract (vercel/board#1086). Defined structurally here so this module builds
 * and tests cleanly even before `@vercel/board` publishes `#1086`.
 */
export type ProjectionTone = 'ok' | 'warn' | 'bad' | 'plain'

export interface ProjectedFact {
  readonly label: string
  readonly value: string
  readonly tone?: ProjectionTone
}

export interface ProjectedDiagnostic {
  readonly messageId: string
  readonly detail: string
  readonly tone?: 'warn' | 'bad'
}

export interface ThreadSection {
  readonly id: string
  readonly label: string
  readonly token?: string
  summary: string
  visible: MessageView[]
  notes: MessageView[]
  status: { readonly label: string; readonly tone: ProjectionTone } | null
}

export interface ThreadViewModel {
  readonly facts?: readonly ProjectedFact[]
  readonly diagnostics?: readonly ProjectedDiagnostic[]
  readonly sections: ThreadSection[]
  readonly ungrouped: MessageView[]
}

export interface ThreadProjectorInput {
  readonly root: MessageView
  readonly replies: readonly MessageView[]
}

export type ThreadProjector = (
  input: ThreadProjectorInput,
) => ThreadViewModel | null

interface RawBlock {
  readonly schema: string
  readonly version: number
  readonly data: Record<string, unknown>
}

function findBlock(
  msg: MessageView,
  schema: string,
): Record<string, unknown> | null {
  const blocks = (msg as { readonly blocks?: readonly RawBlock[] }).blocks
  if (!Array.isArray(blocks)) return null
  const found = blocks.find((b) => b.schema === schema)
  return found && typeof found.data === 'object' && found.data !== null
    ? found.data
    : null
}

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.trim() !== '' ? v : null
}

function shortId(id: string): string {
  const m = /^assign-([0-9a-f]{7,8})/i.exec(id)
  return m ? m[1]! : id.slice(0, 8)
}

function toneForDecision(decision: string): ProjectionTone {
  if (decision === 'accepted') return 'ok'
  if (decision === 'needs_followup') return 'warn'
  if (decision === 'rejected') return 'bad'
  return 'plain'
}

function toneForOutcome(outcome: string): ProjectionTone {
  if (outcome === 'completed_turn') return 'ok'
  if (outcome === 'interrupted') return 'warn'
  if (outcome === 'failed') return 'bad'
  return 'plain'
}

/**
 * Projects `glade.*@1` delegation threads into per-round collapsible sections,
 * folding `--no-sync` `glade.delivery@1` attestation/transport updates into
 * notes and surfacing colleague, model, project, status, and errors in header
 * facts/diagnostics.
 */
export const delegationProjector: ThreadProjector = ({ root, replies }) => {
  const rootAssign = findBlock(root, 'glade.assignment')
  if (!rootAssign) return null

  const projectObj = rootAssign.project as Record<string, unknown> | undefined
  const targetObj = rootAssign.target as Record<string, unknown> | undefined
  const predecessorObj = rootAssign.predecessor as
    | Record<string, unknown>
    | undefined
  const projectName = asString(projectObj?.name)
  const colleague = asString(targetObj?.profile)
  const predecessorThreadId = asString(predecessorObj?.threadId)
  const rootAssignId = asString(rootAssign.assignmentId) ?? 'round-1'

  const sections: ThreadSection[] = []
  const byAssign = new Map<string, ThreadSection>()
  const receiptSections = new Set<string>()
  const ungrouped: MessageView[] = []
  const diagnostics: ProjectedDiagnostic[] = []

  let roundNum = 1
  const makeRound = (assignmentId: string): ThreadSection => {
    const label =
      roundNum === 1 && predecessorThreadId ? 'follow-up' : `round ${roundNum}`
    const sec: ThreadSection = {
      id: `assign:${assignmentId}`,
      label,
      token: shortId(assignmentId),
      summary: '',
      visible: [],
      notes: [],
      status: null,
    }
    roundNum += 1
    sections.push(sec)
    byAssign.set(assignmentId, sec)
    return sec
  }

  let current = makeRound(rootAssignId)
  let latestModel: string | null = null
  let latestReasoning: string | null = null
  let latestOutcome: {
    readonly label: string
    readonly tone: ProjectionTone
  } | null = null

  for (const reply of replies) {
    const assign = findBlock(reply, 'glade.assignment')
    const delivery = findBlock(reply, 'glade.delivery')
    const verdict = findBlock(reply, 'glade.verdict')
    const receipt = findBlock(reply, 'glade.receipt')
    const review = findBlock(reply, 'glade.review')

    if (assign) {
      const nextId = asString(assign.assignmentId) ?? `round-${roundNum}`
      current = byAssign.get(nextId) ?? makeRound(nextId)
      current.visible.push(reply)
      continue
    }

    const refAssignId =
      asString(delivery?.assignmentId) ??
      asString(verdict?.assignmentId) ??
      asString(receipt?.assignmentId) ??
      asString(review?.assignmentId)
    const target = (refAssignId ? byAssign.get(refAssignId) : null) ?? current

    if (receipt) {
      receiptSections.add(target.id)
      if (reply.noSync) target.notes.push(reply)
      else target.visible.push(reply)
      continue
    }

    if (delivery) {
      const attested = delivery.attested as Record<string, unknown> | undefined
      const model = asString(attested?.model)
      if (model) latestModel = model.split('/').at(-1) ?? model
      const reasoning = asString(attested?.reasoning)
      if (reasoning) latestReasoning = reasoning
      if (reply.noSync) target.notes.push(reply)
      else target.visible.push(reply)
      continue
    }

    if (verdict) {
      target.visible.push(reply)
      const outcome = asString(verdict.outcome) ?? 'done'
      const tone = toneForOutcome(outcome)
      if (!target.status) {
        const label = outcome === 'completed_turn' ? 'awaiting review' : outcome
        target.status = { label, tone }
        latestOutcome = { label, tone }
      }
      if (outcome === 'failed' || outcome === 'interrupted') {
        const err =
          asString(verdict.error) ?? asString(verdict.summary) ?? outcome
        const shortErr = err.length > 96 ? `${err.slice(0, 95)}…` : err
        diagnostics.push({
          messageId: reply.id,
          detail: shortErr,
          tone: outcome === 'failed' ? 'bad' : 'warn',
        })
        target.summary = shortErr
      } else {
        const summary = asString(verdict.summary)
        if (summary) target.summary = summary.split('\n')[0]!.slice(0, 80)
      }
      continue
    }

    if (review) {
      target.visible.push(reply)
      const decision = asString(review.decision)
      if (decision) {
        const tone = toneForDecision(decision)
        const label = decision.replaceAll('_', ' ')
        target.status = { label, tone }
        latestOutcome = { label, tone }
        const notes = asString(review.notes)
        if (notes) target.summary = notes.slice(0, 80)
      }
      continue
    }

    if (reply.noSync) target.notes.push(reply)
    else target.visible.push(reply)
  }

  const nonEmptySections = sections.filter(
    (s) => s.visible.length > 0 || s.notes.length > 0,
  )
  if (nonEmptySections.length === 0) return null

  const lastSection = nonEmptySections.at(-1)
  if (
    lastSection &&
    receiptSections.has(lastSection.id) &&
    lastSection.status?.label === 'awaiting review'
  ) {
    const consumed = { label: 'consumed', tone: 'ok' as const }
    lastSection.status = consumed
    latestOutcome = consumed
  }

  const facts: ProjectedFact[] = []
  if (colleague) facts.push({ label: 'Colleague', value: colleague })
  if (latestModel) {
    facts.push({
      label: 'Model',
      value: latestReasoning
        ? `${latestModel} (${latestReasoning})`
        : latestModel,
    })
  }
  if (projectName) facts.push({ label: 'Project', value: projectName })
  if (predecessorThreadId) {
    facts.push({ label: 'Predecessor', value: predecessorThreadId })
  }
  if (latestOutcome) {
    facts.push({
      label: 'Status',
      value: latestOutcome.label,
      tone: latestOutcome.tone,
    })
  }

  return {
    facts,
    diagnostics,
    sections: nonEmptySections,
    ungrouped,
  }
}
