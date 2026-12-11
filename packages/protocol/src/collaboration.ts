import type { StandardSchemaV1 } from '@standard-schema/spec'
import {
  formatBoardBlock,
  type BoardBlock,
  type BoardHandle,
  type BoardMessage,
  type BoardThread,
} from './board.ts'

export const GLADE_ASSIGNMENT_SCHEMA = 'glade.assignment@1' as const
export const GLADE_DELIVERY_SCHEMA = 'glade.delivery@1' as const
export const GLADE_VERDICT_SCHEMA = 'glade.verdict@1' as const
export const GLADE_REVIEW_SCHEMA = 'glade.review@1' as const
export const GLADE_STEER_SCHEMA = 'glade.steer@1' as const

export interface TargetConstraints {
  readonly host?: string | undefined
  readonly model?: string | undefined
  readonly reasoning?: string | undefined
  readonly account?: string | undefined
}

export interface GladeAssignmentV1 {
  readonly assignmentId: string
  readonly project: {
    readonly name: string
    readonly workspace?: string | undefined
  }
  readonly target: {
    readonly profile: string
    readonly constraints: TargetConstraints
  }
  readonly guidance: {
    readonly artifactDigest: string
    readonly revision: string
    readonly requiredSkills?: readonly string[] | undefined
  }
  readonly brief: {
    readonly promptHash: string
    readonly summary: string
    readonly artifactRefs?: readonly string[] | undefined
  }
  readonly predecessor?:
    | {
        readonly threadId: string
        readonly contributionId: string
        readonly conversationRef?: string | undefined
      }
    | undefined
  readonly reviewPolicy: 'independent_review' | 'auto_complete'
}

export type TransportState =
  | 'started'
  | 'not_sent'
  | 'sent_unanswered'
  | 'answered'

export type ModelAttestation = 'per_turn' | 'catalog' | 'host_selected'

export interface AttestedWorker {
  readonly host: string
  readonly accountPrincipal: string
  readonly model: string
  readonly modelAttestation: ModelAttestation
  readonly reasoning?: string | undefined
  readonly capabilities: {
    readonly streaming: boolean
    readonly steering: boolean
    readonly liveSkillServing: boolean
  }
}

export interface GladeDeliveryV1 {
  readonly assignmentId: string
  readonly attemptId: string
  readonly transportState: TransportState
  readonly attested: AttestedWorker
  readonly conversationRef?: string | undefined
  readonly observedAt: string
  readonly lastChangedAt?: string | undefined
}

export type VerdictOutcome =
  | 'completed_turn'
  | 'interrupted'
  | 'failed'
  | 'constraint_mismatch'

export interface GladeVerdictV1 {
  readonly assignmentId: string
  readonly attemptId: string
  readonly contributionId: string
  readonly outcome: VerdictOutcome
  readonly hasWrittenReply: boolean
  readonly summary: string
  readonly artifactRefs?: readonly string[] | undefined
  readonly error?: string | undefined
}

export type ReviewDecision = 'accepted' | 'rejected' | 'needs_followup'

export interface GladeReviewV1 {
  readonly assignmentId: string
  readonly contributionId: string
  readonly verdictMessageId: string
  readonly decision: ReviewDecision
  readonly notes: string
}

export interface GladeSteerV1 {
  readonly steerId: string
  readonly payloadHash: string
  readonly message: string
}

// --- Lightweight Standard Schema v1 validators (zero external deps) --------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === 'string'
}

function isOptionalStringArray(
  value: unknown,
): value is readonly string[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) && value.every((item) => typeof item === 'string'))
  )
}

function makeStandardSchema<T>(
  validate: (value: unknown) => readonly string[],
): StandardSchemaV1<unknown, T> {
  return {
    '~standard': {
      version: 1,
      vendor: '@gladeai/agent-plugins',
      validate(value: unknown) {
        const errors = validate(value)
        if (errors.length === 0) {
          return { value: value as T }
        }
        return {
          issues: errors.map((message) => ({ message })),
        }
      },
    },
  }
}

export const gladeAssignmentV1Schema: StandardSchemaV1<
  unknown,
  GladeAssignmentV1
> = makeStandardSchema<GladeAssignmentV1>((value) => {
  const errors: string[] = []
  if (!isRecord(value)) return ['Expected an object for glade.assignment@1.']
  if (!isNonEmptyString(value.assignmentId)) {
    errors.push('assignmentId must be a non-empty string.')
  }
  if (!isRecord(value.project) || !isNonEmptyString(value.project.name)) {
    errors.push('project.name must be a non-empty string.')
  } else if (!isOptionalString(value.project.workspace)) {
    errors.push('project.workspace must be a string when present.')
  }
  if (!isRecord(value.target) || !isNonEmptyString(value.target.profile)) {
    errors.push('target.profile must be a non-empty string.')
  } else if (!isRecord(value.target.constraints)) {
    errors.push('target.constraints must be an object.')
  } else {
    const c = value.target.constraints
    for (const key of ['host', 'model', 'reasoning', 'account'] as const) {
      if (!isOptionalString(c[key])) {
        errors.push(`target.constraints.${key} must be a string when present.`)
      }
    }
  }
  if (
    !isRecord(value.guidance) ||
    !isNonEmptyString(value.guidance.artifactDigest) ||
    !isNonEmptyString(value.guidance.revision) ||
    !isOptionalStringArray(value.guidance.requiredSkills)
  ) {
    errors.push(
      'guidance must include non-empty artifactDigest and revision strings.',
    )
  }
  if (
    !isRecord(value.brief) ||
    !isNonEmptyString(value.brief.promptHash) ||
    !isNonEmptyString(value.brief.summary) ||
    !isOptionalStringArray(value.brief.artifactRefs)
  ) {
    errors.push('brief must include non-empty promptHash and summary strings.')
  }
  if (value.predecessor !== undefined) {
    if (
      !isRecord(value.predecessor) ||
      !isNonEmptyString(value.predecessor.threadId) ||
      !isNonEmptyString(value.predecessor.contributionId) ||
      !isOptionalString(value.predecessor.conversationRef)
    ) {
      errors.push(
        'predecessor must include non-empty threadId and contributionId.',
      )
    }
  }
  if (
    value.reviewPolicy !== 'independent_review' &&
    value.reviewPolicy !== 'auto_complete'
  ) {
    errors.push('reviewPolicy must be "independent_review" or "auto_complete".')
  }
  return errors
})

const TRANSPORT_STATES: ReadonlySet<string> = new Set<TransportState>([
  'started',
  'not_sent',
  'sent_unanswered',
  'answered',
])

const MODEL_ATTESTATIONS: ReadonlySet<string> = new Set<ModelAttestation>([
  'per_turn',
  'catalog',
  'host_selected',
])

export const gladeDeliveryV1Schema: StandardSchemaV1<unknown, GladeDeliveryV1> =
  makeStandardSchema<GladeDeliveryV1>((value) => {
    const errors: string[] = []
    if (!isRecord(value)) return ['Expected an object for glade.delivery@1.']
    if (!isNonEmptyString(value.assignmentId)) {
      errors.push('assignmentId must be a non-empty string.')
    }
    if (!isNonEmptyString(value.attemptId)) {
      errors.push('attemptId must be a non-empty string.')
    }
    if (
      typeof value.transportState !== 'string' ||
      !TRANSPORT_STATES.has(value.transportState)
    ) {
      errors.push('transportState must be a valid 4-state transport value.')
    }
    if (!isRecord(value.attested)) {
      errors.push('attested must be an object.')
    } else {
      const a = value.attested
      if (!isNonEmptyString(a.host)) errors.push('attested.host is required.')
      if (!isNonEmptyString(a.accountPrincipal)) {
        errors.push('attested.accountPrincipal is required.')
      }
      if (!isNonEmptyString(a.model)) errors.push('attested.model is required.')
      if (
        typeof a.modelAttestation !== 'string' ||
        !MODEL_ATTESTATIONS.has(a.modelAttestation)
      ) {
        errors.push('attested.modelAttestation must be valid.')
      }
      if (
        !isRecord(a.capabilities) ||
        typeof a.capabilities.streaming !== 'boolean' ||
        typeof a.capabilities.steering !== 'boolean' ||
        typeof a.capabilities.liveSkillServing !== 'boolean'
      ) {
        errors.push('attested.capabilities must declare boolean flags.')
      }
    }
    if (!isNonEmptyString(value.observedAt)) {
      errors.push('observedAt must be a non-empty ISO timestamp.')
    }
    if (!isOptionalString(value.lastChangedAt)) {
      errors.push('lastChangedAt must be a string when present.')
    }
    if (!isOptionalString(value.conversationRef)) {
      errors.push('conversationRef must be a string when present.')
    }
    return errors
  })

const VERDICT_OUTCOMES: ReadonlySet<string> = new Set<VerdictOutcome>([
  'completed_turn',
  'interrupted',
  'failed',
  'constraint_mismatch',
])

export const gladeVerdictV1Schema: StandardSchemaV1<unknown, GladeVerdictV1> =
  makeStandardSchema<GladeVerdictV1>((value) => {
    const errors: string[] = []
    if (!isRecord(value)) return ['Expected an object for glade.verdict@1.']
    if (!isNonEmptyString(value.assignmentId)) {
      errors.push('assignmentId must be a non-empty string.')
    }
    if (!isNonEmptyString(value.attemptId)) {
      errors.push('attemptId must be a non-empty string.')
    }
    if (!isNonEmptyString(value.contributionId)) {
      errors.push('contributionId must be a non-empty string.')
    }
    if (
      typeof value.outcome !== 'string' ||
      !VERDICT_OUTCOMES.has(value.outcome)
    ) {
      errors.push('outcome must be a valid verdict outcome.')
    }
    if (typeof value.hasWrittenReply !== 'boolean') {
      errors.push('hasWrittenReply must be a boolean.')
    }
    if (typeof value.summary !== 'string') {
      errors.push('summary must be a string.')
    }
    if (!isOptionalStringArray(value.artifactRefs)) {
      errors.push('artifactRefs must be a string array when present.')
    }
    if (!isOptionalString(value.error)) {
      errors.push('error must be a string when present.')
    }
    return errors
  })

const REVIEW_DECISIONS: ReadonlySet<string> = new Set<ReviewDecision>([
  'accepted',
  'rejected',
  'needs_followup',
])

export const gladeReviewV1Schema: StandardSchemaV1<unknown, GladeReviewV1> =
  makeStandardSchema<GladeReviewV1>((value) => {
    const errors: string[] = []
    if (!isRecord(value)) return ['Expected an object for glade.review@1.']
    if (!isNonEmptyString(value.assignmentId)) {
      errors.push('assignmentId must be a non-empty string.')
    }
    if (!isNonEmptyString(value.contributionId)) {
      errors.push('contributionId must be a non-empty string.')
    }
    if (!isNonEmptyString(value.verdictMessageId)) {
      errors.push('verdictMessageId must be a non-empty string.')
    }
    if (
      typeof value.decision !== 'string' ||
      !REVIEW_DECISIONS.has(value.decision)
    ) {
      errors.push(
        'decision must be "accepted", "rejected", or "needs_followup".',
      )
    }
    if (typeof value.notes !== 'string') {
      errors.push('notes must be a string.')
    }
    return errors
  })

export const gladeSteerV1Schema: StandardSchemaV1<unknown, GladeSteerV1> =
  makeStandardSchema<GladeSteerV1>((value) => {
    const errors: string[] = []
    if (!isRecord(value)) return ['Expected an object for glade.steer@1.']
    if (!isNonEmptyString(value.steerId)) {
      errors.push('steerId must be a non-empty string.')
    }
    if (!isNonEmptyString(value.payloadHash)) {
      errors.push('payloadHash must be a non-empty string.')
    }
    if (!isNonEmptyString(value.message)) {
      errors.push('message must be a non-empty string.')
    }
    return errors
  })

// --- Board JSON Schemas for registration -----------------------------------

export interface BoardSchemaRegistration {
  readonly schema: `${string}@${number}`
  readonly description: string
  readonly jsonSchema: Readonly<Record<string, unknown>>
}

export const COLLABORATION_BOARD_SCHEMAS: readonly BoardSchemaRegistration[] =
  Object.freeze([
    {
      schema: GLADE_ASSIGNMENT_SCHEMA,
      description:
        'Glade delegation assignment intent and colleague constraints.',
      jsonSchema: {
        type: 'object',
        required: [
          'assignmentId',
          'project',
          'target',
          'guidance',
          'brief',
          'reviewPolicy',
        ],
        properties: {
          assignmentId: { type: 'string' },
          project: {
            type: 'object',
            required: ['name'],
            properties: {
              name: { type: 'string' },
              workspace: { type: 'string' },
            },
          },
          target: {
            type: 'object',
            required: ['profile', 'constraints'],
            properties: {
              profile: { type: 'string' },
              constraints: {
                type: 'object',
                properties: {
                  host: { type: 'string' },
                  model: { type: 'string' },
                  reasoning: { type: 'string' },
                  account: { type: 'string' },
                },
              },
            },
          },
          guidance: {
            type: 'object',
            required: ['artifactDigest', 'revision'],
            properties: {
              artifactDigest: { type: 'string' },
              revision: { type: 'string' },
              requiredSkills: { type: 'array', items: { type: 'string' } },
            },
          },
          brief: {
            type: 'object',
            required: ['promptHash', 'summary'],
            properties: {
              promptHash: { type: 'string' },
              summary: { type: 'string' },
              artifactRefs: { type: 'array', items: { type: 'string' } },
            },
          },
          predecessor: {
            type: 'object',
            required: ['threadId', 'contributionId'],
            properties: {
              threadId: { type: 'string' },
              contributionId: { type: 'string' },
              conversationRef: { type: 'string' },
            },
          },
          reviewPolicy: {
            type: 'string',
            enum: ['independent_review', 'auto_complete'],
          },
        },
      },
    },
    {
      schema: GLADE_DELIVERY_SCHEMA,
      description: 'Glade worker attestation and 4-state transport accounting.',
      jsonSchema: {
        type: 'object',
        required: [
          'assignmentId',
          'attemptId',
          'transportState',
          'attested',
          'observedAt',
        ],
        properties: {
          assignmentId: { type: 'string' },
          attemptId: { type: 'string' },
          transportState: {
            type: 'string',
            enum: ['started', 'not_sent', 'sent_unanswered', 'answered'],
          },
          attested: {
            type: 'object',
            required: [
              'host',
              'accountPrincipal',
              'model',
              'modelAttestation',
              'capabilities',
            ],
            properties: {
              host: { type: 'string' },
              accountPrincipal: { type: 'string' },
              model: { type: 'string' },
              modelAttestation: {
                type: 'string',
                enum: ['per_turn', 'catalog', 'host_selected'],
              },
              reasoning: { type: 'string' },
              capabilities: {
                type: 'object',
                required: ['streaming', 'steering', 'liveSkillServing'],
                properties: {
                  streaming: { type: 'boolean' },
                  steering: { type: 'boolean' },
                  liveSkillServing: { type: 'boolean' },
                },
              },
            },
          },
          conversationRef: { type: 'string' },
          observedAt: { type: 'string' },
          lastChangedAt: { type: 'string' },
        },
      },
    },
    {
      schema: GLADE_VERDICT_SCHEMA,
      description:
        'Immutable terminal verdict from a delegated colleague turn.',
      jsonSchema: {
        type: 'object',
        required: [
          'assignmentId',
          'attemptId',
          'contributionId',
          'outcome',
          'hasWrittenReply',
          'summary',
        ],
        properties: {
          assignmentId: { type: 'string' },
          attemptId: { type: 'string' },
          contributionId: { type: 'string' },
          outcome: {
            type: 'string',
            enum: [
              'completed_turn',
              'interrupted',
              'failed',
              'constraint_mismatch',
            ],
          },
          hasWrittenReply: { type: 'boolean' },
          summary: { type: 'string' },
          artifactRefs: { type: 'array', items: { type: 'string' } },
          error: { type: 'string' },
        },
      },
    },
    {
      schema: GLADE_REVIEW_SCHEMA,
      description:
        'Coordinator independent review bound to a specific verdict message.',
      jsonSchema: {
        type: 'object',
        required: [
          'assignmentId',
          'contributionId',
          'verdictMessageId',
          'decision',
          'notes',
        ],
        properties: {
          assignmentId: { type: 'string' },
          contributionId: { type: 'string' },
          verdictMessageId: { type: 'string' },
          decision: {
            type: 'string',
            enum: ['accepted', 'rejected', 'needs_followup'],
          },
          notes: { type: 'string' },
        },
      },
    },
    {
      schema: GLADE_STEER_SCHEMA,
      description: 'Idempotent mid-turn steering request.',
      jsonSchema: {
        type: 'object',
        required: ['steerId', 'payloadHash', 'message'],
        properties: {
          steerId: { type: 'string' },
          payloadHash: { type: 'string' },
          message: { type: 'string' },
        },
      },
    },
  ])

// --- Fail-closed constraint & steering checks ------------------------------

export interface ConstraintViolation {
  readonly field: keyof TargetConstraints
  readonly expected: string
  readonly actual: string | undefined
}

export type ConstraintCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly violations: readonly ConstraintViolation[] }

/**
 * Verify pinned colleague constraints fail-closed before dispatching a turn.
 * Any pinned constraint that does not exactly match the worker's attested
 * identity produces a violation.
 */
export function checkTargetConstraints(
  constraints: TargetConstraints,
  attested: AttestedWorker,
): ConstraintCheckResult {
  const violations: ConstraintViolation[] = []
  if (constraints.host !== undefined && attested.host !== constraints.host) {
    violations.push({
      field: 'host',
      expected: constraints.host,
      actual: attested.host,
    })
  }
  if (constraints.model !== undefined && attested.model !== constraints.model) {
    violations.push({
      field: 'model',
      expected: constraints.model,
      actual: attested.model,
    })
  }
  if (
    constraints.account !== undefined &&
    attested.accountPrincipal !== constraints.account
  ) {
    violations.push({
      field: 'account',
      expected: constraints.account,
      actual: attested.accountPrincipal,
    })
  }
  if (
    constraints.reasoning !== undefined &&
    attested.reasoning !== constraints.reasoning
  ) {
    violations.push({
      field: 'reasoning',
      expected: constraints.reasoning,
      actual: attested.reasoning,
    })
  }
  if (violations.length > 0) {
    return { ok: false, violations }
  }
  return { ok: true }
}

export type SteerCheckResult =
  | { readonly status: 'new' }
  | { readonly status: 'duplicate'; readonly existingMessageId: string }
  | { readonly status: 'conflict'; readonly existingMessageId: string }
  | { readonly status: 'unsupported_capability' }

/**
 * Enforce idempotent steering and honest capability refusal against existing
 * steers on a thread and the active worker's attested capabilities.
 */
export function evaluateSteer(
  steer: GladeSteerV1,
  existingSteers: readonly {
    readonly messageId: string
    readonly data: GladeSteerV1
  }[],
  attested: AttestedWorker,
): SteerCheckResult {
  if (!attested.capabilities.steering) {
    return { status: 'unsupported_capability' }
  }
  for (const existing of existingSteers) {
    if (existing.data.steerId === steer.steerId) {
      if (existing.data.payloadHash === steer.payloadHash) {
        return { status: 'duplicate', existingMessageId: existing.messageId }
      }
      return { status: 'conflict', existingMessageId: existing.messageId }
    }
  }
  return { status: 'new' }
}

// --- Board-mediated protocol operations ------------------------------------

function assertValid<T>(
  schema: StandardSchemaV1<unknown, T>,
  value: T,
  label: string,
): T {
  const result = schema['~standard'].validate(value)
  if ('then' in result) {
    throw new Error(`${label} validator must be synchronous.`)
  }
  if (result.issues !== undefined) {
    const details = result.issues.map((i) => i.message).join('; ')
    throw new Error(`Invalid ${label}: ${details}`)
  }
  return result.value
}

export async function createAssignment(
  board: BoardHandle,
  channel: string,
  assignment: GladeAssignmentV1,
  opts?: {
    readonly headline?: string | undefined
    readonly labels?: Readonly<Record<string, string>> | undefined
    readonly needs?: readonly string[] | undefined
  },
): Promise<BoardMessage> {
  const valid = assertValid(
    gladeAssignmentV1Schema,
    assignment,
    GLADE_ASSIGNMENT_SCHEMA,
  )
  const headline = opts?.headline ?? valid.brief.summary
  const block = board.block(GLADE_ASSIGNMENT_SCHEMA, valid)
  return board.tasks.create(channel, {
    text: `${headline}\n\n${block}`,
    idempotencyKey: valid.assignmentId,
    for: valid.target.profile,
    labels: opts?.labels,
    needs: opts?.needs,
  })
}

export async function postDelivery(
  board: BoardHandle,
  threadId: string,
  delivery: GladeDeliveryV1,
): Promise<BoardMessage> {
  const valid = assertValid(
    gladeDeliveryV1Schema,
    delivery,
    GLADE_DELIVERY_SCHEMA,
  )
  const block = board.block(GLADE_DELIVERY_SCHEMA, valid)
  return board.reply(threadId, {
    text: block,
    noSync: true,
    labels: { 'glade.note': '1' },
  })
}

export async function postVerdictAndHold(
  board: BoardHandle,
  threadId: string,
  verdict: GladeVerdictV1,
  opts?: {
    readonly holdReason?: string | undefined
    readonly autoComplete?: boolean | undefined
  },
): Promise<BoardMessage> {
  const valid = assertValid(gladeVerdictV1Schema, verdict, GLADE_VERDICT_SCHEMA)
  const block = board.block(GLADE_VERDICT_SCHEMA, valid)
  const message = await board.reply(threadId, { text: block })

  if (valid.outcome === 'constraint_mismatch') {
    await board.tasks.fail(
      threadId,
      valid.error ?? `Constraint mismatch: ${valid.summary}`,
    )
    return message
  }

  if (opts?.autoComplete && valid.outcome === 'completed_turn') {
    await board.tasks.complete(threadId, valid.summary)
    return message
  }

  await board.tasks.block(
    threadId,
    opts?.holdReason ?? 'Verdict posted; ready for independent review',
    { kind: 'awaiting_review' },
  )
  return message
}

/**
 * Record an independent review bound to a specific verdict message and settle
 * the task race-free when decision is `accepted` or `rejected`.
 *
 * Enforces the RFC 0003 invariant: a failed or interrupted verdict cannot be
 * settled as `accepted`.
 */
export async function recordReviewAndSettle(
  board: BoardHandle,
  threadId: string,
  review: GladeReviewV1,
  opts: {
    readonly coordinatorProfile: string
    readonly verdictOutcome: VerdictOutcome
  },
): Promise<BoardMessage> {
  const valid = assertValid(gladeReviewV1Schema, review, GLADE_REVIEW_SCHEMA)
  if (
    valid.decision === 'accepted' &&
    opts.verdictOutcome !== 'completed_turn'
  ) {
    throw new Error(
      `Cannot accept a verdict with outcome "${opts.verdictOutcome}". Record "rejected" or "needs_followup" instead.`,
    )
  }

  const block = board.block(GLADE_REVIEW_SCHEMA, valid)
  const message = await board.reply(threadId, { text: block })

  if (valid.decision === 'needs_followup') {
    return message
  }

  // Race-free settlement: assign to coordinator BEFORE unblocking so the
  // original worker cannot re-claim the task between unblock and claim.
  await board.tasks.assign(threadId, opts.coordinatorProfile)
  await board.tasks.unblock(threadId)
  await board.tasks.claim(threadId)
  if (valid.decision === 'accepted') {
    await board.tasks.complete(threadId, valid.notes || 'Reviewed and accepted')
  } else {
    await board.tasks.fail(threadId, valid.notes || 'Rejected in review')
  }
  return message
}

/**
 * Continue an active multi-round review on the same thread: post the
 * `needs_followup` review, post the next `glade.assignment@1` referencing the
 * prior contribution, and unblock the task so the assigned worker claims the
 * next round under a fresh fenced lease.
 */
export async function continueOnThread(
  board: BoardHandle,
  threadId: string,
  review: GladeReviewV1 & { readonly decision: 'needs_followup' },
  nextAssignment: GladeAssignmentV1,
  opts?: { readonly headline?: string | undefined },
): Promise<{
  readonly reviewMessage: BoardMessage
  readonly assignmentMessage: BoardMessage
}> {
  const validReview = assertValid(
    gladeReviewV1Schema,
    review,
    GLADE_REVIEW_SCHEMA,
  )
  if (validReview.decision !== 'needs_followup') {
    throw new Error('continueOnThread requires decision "needs_followup".')
  }
  const validNext = assertValid(
    gladeAssignmentV1Schema,
    nextAssignment,
    GLADE_ASSIGNMENT_SCHEMA,
  )
  if (!validNext.predecessor) {
    throw new Error('Continuation assignment must include predecessor.')
  }

  const reviewMessage = await board.reply(threadId, {
    text: board.block(GLADE_REVIEW_SCHEMA, validReview),
  })
  const headline = opts?.headline ?? validNext.brief.summary
  const assignmentMessage = await board.reply(threadId, {
    text: `${headline}\n\n${board.block(GLADE_ASSIGNMENT_SCHEMA, validNext)}`,
    idempotencyKey: validNext.assignmentId,
  })
  await board.tasks.assign(threadId, validNext.target.profile)
  await board.tasks.unblock(threadId)

  return { reviewMessage, assignmentMessage }
}

export interface RecordedBlock<T> {
  readonly messageId: string
  readonly by: BoardMessage['by']
  readonly noSync: boolean
  readonly data: T
}

export interface CollaborationThreadView {
  readonly threadId: string
  readonly taskState: BoardThread['task']
  readonly assignments: readonly RecordedBlock<GladeAssignmentV1>[]
  readonly deliveries: readonly RecordedBlock<GladeDeliveryV1>[]
  readonly verdicts: readonly RecordedBlock<GladeVerdictV1>[]
  readonly reviews: readonly RecordedBlock<GladeReviewV1>[]
  readonly steers: readonly RecordedBlock<GladeSteerV1>[]
}

function matchBlock<T>(
  block: BoardBlock,
  name: string,
  version: number,
  schema: StandardSchemaV1<unknown, T>,
): T | undefined {
  if (block.schema !== name || block.version !== version) return undefined
  const res = schema['~standard'].validate(block.data)
  if ('then' in res || res.issues !== undefined) return undefined
  return res.value
}

/**
 * Reconstruct the collaboration timeline of a thread strictly from
 * author-immutable typed blocks (never trusting mutable labels).
 */
export function readCollaborationThread(
  thread: BoardThread,
): CollaborationThreadView {
  const assignments: RecordedBlock<GladeAssignmentV1>[] = []
  const deliveries: RecordedBlock<GladeDeliveryV1>[] = []
  const verdicts: RecordedBlock<GladeVerdictV1>[] = []
  const reviews: RecordedBlock<GladeReviewV1>[] = []
  const steers: RecordedBlock<GladeSteerV1>[] = []

  const allMessages = [thread.root, ...thread.replies]
  for (const msg of allMessages) {
    for (const blk of msg.blocks) {
      const a = matchBlock(blk, 'glade.assignment', 1, gladeAssignmentV1Schema)
      if (a) {
        assignments.push({
          messageId: msg.id,
          by: msg.by,
          noSync: msg.noSync,
          data: a,
        })
        continue
      }
      const d = matchBlock(blk, 'glade.delivery', 1, gladeDeliveryV1Schema)
      if (d) {
        deliveries.push({
          messageId: msg.id,
          by: msg.by,
          noSync: msg.noSync,
          data: d,
        })
        continue
      }
      const v = matchBlock(blk, 'glade.verdict', 1, gladeVerdictV1Schema)
      if (v) {
        verdicts.push({
          messageId: msg.id,
          by: msg.by,
          noSync: msg.noSync,
          data: v,
        })
        continue
      }
      const r = matchBlock(blk, 'glade.review', 1, gladeReviewV1Schema)
      if (r) {
        reviews.push({
          messageId: msg.id,
          by: msg.by,
          noSync: msg.noSync,
          data: r,
        })
        continue
      }
      const s = matchBlock(blk, 'glade.steer', 1, gladeSteerV1Schema)
      if (s) {
        steers.push({
          messageId: msg.id,
          by: msg.by,
          noSync: msg.noSync,
          data: s,
        })
      }
    }
  }

  return {
    threadId: thread.root.id,
    taskState: thread.task,
    assignments,
    deliveries,
    verdicts,
    reviews,
    steers,
  }
}

export { formatBoardBlock }
