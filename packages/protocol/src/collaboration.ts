import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from '@standard-schema/spec'
import {
  formatBoardBlock,
  type BoardBlock,
  type BoardHandle,
  type BoardMessage,
  type BoardThread,
  type HeldBoardTask,
} from './board.ts'
import { parseSchema } from './operation.ts'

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

// --- Single-source schema descriptor -> StandardSchemaV1 + StandardJSONSchemaV1 ---

type FieldSpec =
  | { readonly type: 'string'; readonly minLength?: number | undefined }
  | { readonly type: 'boolean' }
  | { readonly type: 'enum'; readonly values: readonly string[] }
  | { readonly type: 'stringArray' }
  | {
      readonly type: 'object'
      readonly required?: readonly string[] | undefined
      readonly properties: Readonly<Record<string, FieldSpec>>
    }

interface SchemaIssue {
  readonly message: string
  readonly path: readonly string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toJsonSchema(spec: FieldSpec): Record<string, unknown> {
  switch (spec.type) {
    case 'string':
      return spec.minLength !== undefined
        ? { type: 'string', minLength: spec.minLength }
        : { type: 'string' }
    case 'boolean':
      return { type: 'boolean' }
    case 'enum':
      return { type: 'string', enum: [...spec.values] }
    case 'stringArray':
      return { type: 'array', items: { type: 'string' } }
    case 'object': {
      const properties: Record<string, unknown> = {}
      for (const [key, prop] of Object.entries(spec.properties)) {
        properties[key] = toJsonSchema(prop)
      }
      return {
        type: 'object',
        ...(spec.required && spec.required.length > 0
          ? { required: [...spec.required] }
          : {}),
        properties,
      }
    }
  }
}

function validateSpec(
  spec: FieldSpec,
  value: unknown,
  path: readonly string[],
  issues: SchemaIssue[],
): void {
  switch (spec.type) {
    case 'string':
      if (typeof value !== 'string') {
        issues.push({ message: 'Expected a string.', path })
      } else if (
        spec.minLength !== undefined &&
        value.length < spec.minLength
      ) {
        issues.push({
          message: `Expected string of length >= ${spec.minLength}.`,
          path,
        })
      }
      return
    case 'boolean':
      if (typeof value !== 'boolean') {
        issues.push({ message: 'Expected a boolean.', path })
      }
      return
    case 'enum':
      if (typeof value !== 'string' || !spec.values.includes(value)) {
        issues.push({
          message: `Expected one of ${spec.values.join(', ')}.`,
          path,
        })
      }
      return
    case 'stringArray':
      if (
        !Array.isArray(value) ||
        !value.every((item) => typeof item === 'string')
      ) {
        issues.push({ message: 'Expected an array of strings.', path })
      }
      return
    case 'object': {
      if (!isRecord(value)) {
        issues.push({ message: 'Expected an object.', path })
        return
      }
      const required = new Set(spec.required ?? [])
      for (const [key, prop] of Object.entries(spec.properties)) {
        const fieldValue = value[key]
        if (fieldValue === undefined) {
          if (required.has(key)) {
            issues.push({
              message: `Missing required property "${key}".`,
              path: [...path, key],
            })
          }
          continue
        }
        validateSpec(prop, fieldValue, [...path, key], issues)
      }
    }
  }
}

export type CollaborationSchema<T> = StandardSchemaV1<unknown, T> &
  StandardJSONSchemaV1<unknown, T>

function createBlockSchema<T>(
  spec: Extract<FieldSpec, { readonly type: 'object' }>,
): {
  readonly schema: CollaborationSchema<T>
  readonly jsonSchema: Readonly<Record<string, unknown>>
} {
  const jsonSchema = Object.freeze(toJsonSchema(spec))
  const schema: CollaborationSchema<T> = {
    '~standard': {
      version: 1,
      vendor: '@gladeai/agent-plugins',
      validate(value: unknown) {
        const issues: SchemaIssue[] = []
        validateSpec(spec, value, [], issues)
        if (issues.length === 0) {
          return { value: value as T }
        }
        return {
          issues: issues.map((issue) => ({
            message: issue.message,
            path: issue.path,
          })),
        }
      },
      jsonSchema: {
        input: () => ({ ...jsonSchema }),
        output: () => ({ ...jsonSchema }),
      },
    },
  }
  return { schema, jsonSchema }
}

const nonEmptyString: FieldSpec = { type: 'string', minLength: 1 }
const anyString: FieldSpec = { type: 'string' }

const assignmentBuilt = createBlockSchema<GladeAssignmentV1>({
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
    assignmentId: nonEmptyString,
    project: {
      type: 'object',
      required: ['name'],
      properties: { name: nonEmptyString, workspace: anyString },
    },
    target: {
      type: 'object',
      required: ['profile', 'constraints'],
      properties: {
        profile: nonEmptyString,
        constraints: {
          type: 'object',
          properties: {
            host: anyString,
            model: anyString,
            reasoning: anyString,
            account: anyString,
          },
        },
      },
    },
    guidance: {
      type: 'object',
      required: ['artifactDigest', 'revision'],
      properties: {
        artifactDigest: nonEmptyString,
        revision: nonEmptyString,
        requiredSkills: { type: 'stringArray' },
      },
    },
    brief: {
      type: 'object',
      required: ['promptHash', 'summary'],
      properties: {
        promptHash: nonEmptyString,
        summary: nonEmptyString,
        artifactRefs: { type: 'stringArray' },
      },
    },
    predecessor: {
      type: 'object',
      required: ['threadId', 'contributionId'],
      properties: {
        threadId: nonEmptyString,
        contributionId: nonEmptyString,
        conversationRef: anyString,
      },
    },
    reviewPolicy: {
      type: 'enum',
      values: ['independent_review', 'auto_complete'],
    },
  },
})

const deliveryBuilt = createBlockSchema<GladeDeliveryV1>({
  type: 'object',
  required: [
    'assignmentId',
    'attemptId',
    'transportState',
    'attested',
    'observedAt',
  ],
  properties: {
    assignmentId: nonEmptyString,
    attemptId: nonEmptyString,
    transportState: {
      type: 'enum',
      values: ['started', 'not_sent', 'sent_unanswered', 'answered'],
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
        host: nonEmptyString,
        accountPrincipal: nonEmptyString,
        model: nonEmptyString,
        modelAttestation: {
          type: 'enum',
          values: ['per_turn', 'catalog', 'host_selected'],
        },
        reasoning: anyString,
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
    conversationRef: anyString,
    observedAt: nonEmptyString,
    lastChangedAt: anyString,
  },
})

const verdictBuilt = createBlockSchema<GladeVerdictV1>({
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
    assignmentId: nonEmptyString,
    attemptId: nonEmptyString,
    contributionId: nonEmptyString,
    outcome: {
      type: 'enum',
      values: [
        'completed_turn',
        'interrupted',
        'failed',
        'constraint_mismatch',
      ],
    },
    hasWrittenReply: { type: 'boolean' },
    summary: anyString,
    artifactRefs: { type: 'stringArray' },
    error: anyString,
  },
})

const reviewBuilt = createBlockSchema<GladeReviewV1>({
  type: 'object',
  required: [
    'assignmentId',
    'contributionId',
    'verdictMessageId',
    'decision',
    'notes',
  ],
  properties: {
    assignmentId: nonEmptyString,
    contributionId: nonEmptyString,
    verdictMessageId: nonEmptyString,
    decision: {
      type: 'enum',
      values: ['accepted', 'rejected', 'needs_followup'],
    },
    notes: anyString,
  },
})

const steerBuilt = createBlockSchema<GladeSteerV1>({
  type: 'object',
  required: ['steerId', 'payloadHash', 'message'],
  properties: {
    steerId: nonEmptyString,
    payloadHash: nonEmptyString,
    message: nonEmptyString,
  },
})

export const gladeAssignmentV1Schema = assignmentBuilt.schema
export const gladeDeliveryV1Schema = deliveryBuilt.schema
export const gladeVerdictV1Schema = verdictBuilt.schema
export const gladeReviewV1Schema = reviewBuilt.schema
export const gladeSteerV1Schema = steerBuilt.schema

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
      jsonSchema: assignmentBuilt.jsonSchema,
    },
    {
      schema: GLADE_DELIVERY_SCHEMA,
      description: 'Glade worker attestation and 4-state transport accounting.',
      jsonSchema: deliveryBuilt.jsonSchema,
    },
    {
      schema: GLADE_VERDICT_SCHEMA,
      description:
        'Immutable terminal verdict from a delegated colleague turn.',
      jsonSchema: verdictBuilt.jsonSchema,
    },
    {
      schema: GLADE_REVIEW_SCHEMA,
      description:
        'Coordinator independent review bound to a specific verdict message.',
      jsonSchema: reviewBuilt.jsonSchema,
    },
    {
      schema: GLADE_STEER_SCHEMA,
      description: 'Idempotent mid-turn steering request.',
      jsonSchema: steerBuilt.jsonSchema,
    },
  ])

// --- Fail-closed constraint, steering, and replay: 'never' checks ----------

export interface ConstraintViolation {
  readonly field: keyof TargetConstraints
  readonly expected: string
  readonly actual: string | undefined
}

export type ConstraintCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly violations: readonly ConstraintViolation[] }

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
  return violations.length > 0 ? { ok: false, violations } : { ok: true }
}

export type SteerCheckResult =
  | { readonly status: 'new' }
  | { readonly status: 'duplicate'; readonly existingMessageId: string }
  | { readonly status: 'conflict'; readonly existingMessageId: string }
  | { readonly status: 'unsupported_capability' }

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

export type DispatchReadiness =
  | { readonly allowed: true }
  | {
      readonly allowed: false
      readonly reason: 'uncertain_delivery' | 'already_settled'
      readonly attemptId: string
    }

/**
 * Enforce `replay: 'never'` before dispatching a worker turn: refuses blind
 * retry when an existing attempt for `assignmentId` is `sent_unanswered` or
 * already has a recorded terminal verdict.
 */
export function canDispatchAssignment(
  view: CollaborationThreadView,
  assignmentId: string,
): DispatchReadiness {
  const verdict = view.verdicts.find(
    (v) => v.data.assignmentId === assignmentId,
  )
  if (verdict) {
    return {
      allowed: false,
      reason: 'already_settled',
      attemptId: verdict.data.attemptId,
    }
  }
  const latestByAttempt = new Map<string, TransportState>()
  for (const d of view.deliveries) {
    if (d.data.assignmentId === assignmentId) {
      latestByAttempt.set(d.data.attemptId, d.data.transportState)
    }
  }
  for (const [attemptId, state] of latestByAttempt) {
    if (state === 'sent_unanswered') {
      return { allowed: false, reason: 'uncertain_delivery', attemptId }
    }
  }
  return { allowed: true }
}

// --- Board-mediated protocol operations (idempotent, fenced, thread-verified) ---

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
  const valid = await parseSchema(gladeAssignmentV1Schema, assignment)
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
  const valid = await parseSchema(gladeDeliveryV1Schema, delivery)
  const block = board.block(GLADE_DELIVERY_SCHEMA, valid)
  return board.reply(threadId, {
    text: block,
    noSync: true,
    idempotencyKey: `${valid.assignmentId}:${valid.attemptId}:delivery:${valid.transportState}`,
  })
}

/**
 * Post an immutable `glade.verdict@1` (with deterministic idempotency key) and
 * settle or hold the claimed task via its explicit fenced `HeldBoardTask`.
 *
 * Reads `reviewPolicy` from the thread's `glade.assignment@1` block rather than
 * trusting a caller-supplied flag.
 */
export async function postVerdictAndHold(
  board: BoardHandle,
  held: HeldBoardTask,
  threadId: string,
  verdict: GladeVerdictV1,
  opts?: { readonly holdReason?: string | undefined },
): Promise<BoardMessage> {
  const valid = await parseSchema(gladeVerdictV1Schema, verdict)
  const view = readCollaborationThread(await board.readThread(threadId))
  const assignment = view.assignments.find(
    (a) => a.data.assignmentId === valid.assignmentId,
  )
  const reviewPolicy = assignment?.data.reviewPolicy ?? 'independent_review'

  const block = board.block(GLADE_VERDICT_SCHEMA, valid)
  const message = await board.reply(threadId, {
    text: block,
    idempotencyKey: `${valid.assignmentId}:${valid.attemptId}:verdict:${valid.contributionId}`,
  })

  if (valid.outcome === 'constraint_mismatch') {
    await held.fail(valid.error ?? `Constraint mismatch: ${valid.summary}`)
    return message
  }

  if (reviewPolicy === 'auto_complete' && valid.outcome === 'completed_turn') {
    await held.complete(valid.summary)
    return message
  }

  await held.block(
    opts?.holdReason ?? 'Verdict posted; ready for independent review',
    { kind: 'awaiting_review' },
  )
  return message
}

/**
 * Record an independent review bound to a specific verdict message (verifying
 * the verdict outcome directly from the thread's immutable block) and settle
 * the task race-free using `coordinatorProfile`.
 *
 * Idempotent on retry: skips steps already completed if a previous call
 * crashed mid-settlement.
 */
export async function recordReviewAndSettle(
  board: BoardHandle,
  threadId: string,
  review: GladeReviewV1,
  opts?: { readonly coordinatorProfile?: string | undefined },
): Promise<BoardMessage> {
  const valid = await parseSchema(gladeReviewV1Schema, review)
  const thread = await board.readThread(threadId)
  const view = readCollaborationThread(thread)
  const verdict = view.verdicts.find(
    (v) => v.messageId === valid.verdictMessageId,
  )
  if (!verdict) {
    throw new Error(
      `Verdict message "${valid.verdictMessageId}" not found on thread "${threadId}".`,
    )
  }
  if (
    valid.decision === 'accepted' &&
    verdict.data.outcome !== 'completed_turn'
  ) {
    throw new Error(
      `Cannot accept a verdict with outcome "${verdict.data.outcome}". Record "rejected" or "needs_followup" instead.`,
    )
  }

  const block = board.block(GLADE_REVIEW_SCHEMA, valid)
  const message = await board.reply(threadId, {
    text: block,
    idempotencyKey: `${valid.assignmentId}:${valid.verdictMessageId}:review:${valid.decision}`,
  })

  if (valid.decision === 'needs_followup') {
    return message
  }

  const state = thread.task?.state
  if (state === 'completed' || state === 'failed') {
    return message
  }

  const targetProfile = opts?.coordinatorProfile ?? board.profile
  const claimHandle =
    targetProfile && targetProfile !== board.profile
      ? board.as(targetProfile)
      : board

  if (state === 'blocked') {
    if (targetProfile) {
      await board.tasks.assign(threadId, targetProfile)
    } else {
      await board.tasks.assign(threadId, null)
    }
    await board.tasks.unblock(threadId)
  }

  const claim = await claimHandle.tasks.claim(threadId)
  if (valid.decision === 'accepted') {
    await claim.held.complete(valid.notes || 'Reviewed and accepted')
  } else {
    await claim.held.fail(valid.notes || 'Rejected in review')
  }
  return message
}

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
  const validReview = await parseSchema(gladeReviewV1Schema, review)
  if (validReview.decision !== 'needs_followup') {
    throw new Error('continueOnThread requires decision "needs_followup".')
  }
  const validNext = await parseSchema(gladeAssignmentV1Schema, nextAssignment)
  if (!validNext.predecessor) {
    throw new Error('Continuation assignment must include predecessor.')
  }

  const reviewMessage = await board.reply(threadId, {
    text: board.block(GLADE_REVIEW_SCHEMA, validReview),
    idempotencyKey: `${validReview.assignmentId}:${validReview.verdictMessageId}:review:needs_followup`,
  })
  const headline = opts?.headline ?? validNext.brief.summary
  const assignmentMessage = await board.reply(threadId, {
    text: `${headline}\n\n${board.block(GLADE_ASSIGNMENT_SCHEMA, validNext)}`,
    idempotencyKey: validNext.assignmentId,
  })
  await board.tasks.assign(threadId, validNext.target.profile)
  const latest = await board.readThread(threadId)
  if (latest.task?.state === 'blocked') {
    await board.tasks.unblock(threadId)
  }

  return { reviewMessage, assignmentMessage }
}

// --- Pure thread reader with explicit diagnostics --------------------------

export interface RecordedBlock<T> {
  readonly messageId: string
  readonly by: BoardMessage['by']
  readonly noSync: boolean
  readonly data: T
}

export interface CollaborationDiagnostic {
  readonly messageId: string
  readonly code:
    | 'invalid_block'
    | 'unsupported_version'
    | 'dangling_review'
    | 'self_review'
  readonly detail: string
}

export interface CollaborationThreadView {
  readonly threadId: string
  readonly taskState: BoardThread['task']
  readonly assignments: readonly RecordedBlock<GladeAssignmentV1>[]
  readonly deliveries: readonly RecordedBlock<GladeDeliveryV1>[]
  readonly verdicts: readonly RecordedBlock<GladeVerdictV1>[]
  readonly reviews: readonly RecordedBlock<GladeReviewV1>[]
  readonly steers: readonly RecordedBlock<GladeSteerV1>[]
  readonly diagnostics: readonly CollaborationDiagnostic[]
}

function validateBlockSync<T>(
  block: BoardBlock,
  expectedSchema: string,
  schema: CollaborationSchema<T>,
  messageId: string,
  diagnostics: CollaborationDiagnostic[],
): T | undefined {
  if (block.schema !== expectedSchema) return undefined
  if (block.version !== 1) {
    diagnostics.push({
      messageId,
      code: 'unsupported_version',
      detail: `Unsupported ${expectedSchema}@${block.version} (expected version 1).`,
    })
    return undefined
  }
  const res = schema['~standard'].validate(block.data)
  if ('then' in res) return undefined
  if (res.issues !== undefined) {
    diagnostics.push({
      messageId,
      code: 'invalid_block',
      detail: `${expectedSchema}@1 failed validation: ${res.issues.map((i) => i.message).join('; ')}`,
    })
    return undefined
  }
  return res.value
}

/**
 * Reconstruct the collaboration timeline of a thread strictly from
 * author-immutable typed blocks, surfacing schema/version/epistemic anomalies
 * as explicit diagnostics rather than silently dropping them.
 */
export function readCollaborationThread(
  thread: BoardThread,
): CollaborationThreadView {
  const assignments: RecordedBlock<GladeAssignmentV1>[] = []
  const deliveries: RecordedBlock<GladeDeliveryV1>[] = []
  const verdicts: RecordedBlock<GladeVerdictV1>[] = []
  const reviews: RecordedBlock<GladeReviewV1>[] = []
  const steers: RecordedBlock<GladeSteerV1>[] = []
  const diagnostics: CollaborationDiagnostic[] = []

  const allMessages = [thread.root, ...thread.replies]
  for (const msg of allMessages) {
    for (const blk of msg.blocks) {
      const a = validateBlockSync(
        blk,
        'glade.assignment',
        gladeAssignmentV1Schema,
        msg.id,
        diagnostics,
      )
      if (a) {
        assignments.push({
          messageId: msg.id,
          by: msg.by,
          noSync: msg.noSync,
          data: a,
        })
        continue
      }
      const d = validateBlockSync(
        blk,
        'glade.delivery',
        gladeDeliveryV1Schema,
        msg.id,
        diagnostics,
      )
      if (d) {
        deliveries.push({
          messageId: msg.id,
          by: msg.by,
          noSync: msg.noSync,
          data: d,
        })
        continue
      }
      const v = validateBlockSync(
        blk,
        'glade.verdict',
        gladeVerdictV1Schema,
        msg.id,
        diagnostics,
      )
      if (v) {
        verdicts.push({
          messageId: msg.id,
          by: msg.by,
          noSync: msg.noSync,
          data: v,
        })
        continue
      }
      const r = validateBlockSync(
        blk,
        'glade.review',
        gladeReviewV1Schema,
        msg.id,
        diagnostics,
      )
      if (r) {
        reviews.push({
          messageId: msg.id,
          by: msg.by,
          noSync: msg.noSync,
          data: r,
        })
        continue
      }
      const s = validateBlockSync(
        blk,
        'glade.steer',
        gladeSteerV1Schema,
        msg.id,
        diagnostics,
      )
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

  const verdictById = new Map(verdicts.map((v) => [v.messageId, v]))
  for (const rev of reviews) {
    const targetVerdict = verdictById.get(rev.data.verdictMessageId)
    if (!targetVerdict) {
      diagnostics.push({
        messageId: rev.messageId,
        code: 'dangling_review',
        detail: `Review references unknown verdict message "${rev.data.verdictMessageId}".`,
      })
    } else if (targetVerdict.by.actor === rev.by.actor) {
      diagnostics.push({
        messageId: rev.messageId,
        code: 'self_review',
        detail: `Review actor "${rev.by.actor}" matches verdict actor.`,
      })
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
    diagnostics,
  }
}

export { formatBoardBlock }
