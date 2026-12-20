import type {
  StandardJSONSchemaV1,
  StandardSchemaV1,
} from '@standard-schema/spec'
import {
  defineProtocol,
  formatBoardBlock,
  parseSchema,
  protocolBoardSchemas,
  reduceProtocolThread,
  type BoardAttachment,
  type BoardHandle,
  type BoardMessage,
  type BoardThread,
  type HeldBoardTask,
} from './board.ts'

export const GLADE_ASSIGNMENT_SCHEMA = 'glade.assignment@1' as const
export const GLADE_DELIVERY_SCHEMA = 'glade.delivery@1' as const
export const GLADE_VERDICT_SCHEMA = 'glade.verdict@1' as const
export const GLADE_RECEIPT_SCHEMA = 'glade.receipt@1' as const
export const GLADE_REVIEW_SCHEMA = 'glade.review@1' as const
export const GLADE_STEER_SCHEMA = 'glade.steer@1' as const

export interface TargetConstraints {
  readonly host?: string | undefined
  readonly machine?: string | undefined
  readonly model?: string | undefined
  readonly reasoning?: string | undefined
  readonly account?: string | undefined
}

export interface GladeCheckpointRef {
  readonly attachmentId: string
  readonly baseOid: string
  readonly commitOid: string
  readonly treeOid?: string | undefined
  readonly sha256: string
  readonly files: readonly string[]
  readonly diffstat?: string | undefined
}

export interface AssignmentOrigin {
  readonly kind: 'human' | 'agent'
  readonly host?: string | undefined
  readonly sessionId?: string | undefined
  readonly label?: string | undefined
}

export type AssignmentReviewer = 'human' | 'coordinator'

export interface GladeAssignmentV1 {
  readonly assignmentId: string
  readonly origin?: AssignmentOrigin | undefined
  readonly reviewer?: AssignmentReviewer | undefined
  readonly project: {
    readonly name: string
    readonly workspace?: string | undefined
    readonly workspaceMode?: 'required' | 'none' | 'worktree' | undefined
    readonly revision?: string | undefined
    readonly inputCheckpoint?: GladeCheckpointRef | undefined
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
  readonly machine?: string | undefined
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
  readonly checkpoint?: GladeCheckpointRef | undefined
  readonly error?: string | undefined
}

export interface GladeReceiptConsumer {
  readonly host?: string | undefined
  readonly sessionId?: string | undefined
}

export interface GladeReceiptV1 {
  readonly assignmentId: string
  readonly verdictMessageId: string
  readonly consumedAt: string
  readonly consumer?: GladeReceiptConsumer | undefined
}

export type ReviewDecision = 'accepted' | 'rejected' | 'needs_followup'

export interface GladeReviewV1 {
  readonly assignmentId: string
  readonly contributionId: string
  readonly verdictMessageId: string
  readonly decision: ReviewDecision
  readonly notes: string
  readonly successorAssignmentId?: string | undefined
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

const checkpointRefSpec: FieldSpec = {
  type: 'object',
  required: ['attachmentId', 'baseOid', 'commitOid', 'sha256', 'files'],
  properties: {
    attachmentId: nonEmptyString,
    baseOid: nonEmptyString,
    commitOid: nonEmptyString,
    treeOid: anyString,
    sha256: nonEmptyString,
    files: { type: 'stringArray' },
    diffstat: anyString,
  },
}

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
    origin: {
      type: 'object',
      required: ['kind'],
      properties: {
        kind: { type: 'enum', values: ['human', 'agent'] },
        host: anyString,
        sessionId: anyString,
        label: anyString,
      },
    },
    reviewer: {
      type: 'enum',
      values: ['human', 'coordinator'],
    },
    project: {
      type: 'object',
      required: ['name'],
      properties: {
        name: nonEmptyString,
        workspace: anyString,
        workspaceMode: {
          type: 'enum',
          values: ['required', 'none', 'worktree'],
        },
        revision: anyString,
        inputCheckpoint: checkpointRefSpec,
      },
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
            machine: anyString,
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
        machine: anyString,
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
    checkpoint: checkpointRefSpec,
    error: anyString,
  },
})

const receiptBuilt = createBlockSchema<GladeReceiptV1>({
  type: 'object',
  required: ['assignmentId', 'verdictMessageId', 'consumedAt'],
  properties: {
    assignmentId: nonEmptyString,
    verdictMessageId: nonEmptyString,
    consumedAt: nonEmptyString,
    consumer: {
      type: 'object',
      properties: {
        host: anyString,
        sessionId: anyString,
      },
    },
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
    successorAssignmentId: nonEmptyString,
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
export const gladeReceiptV1Schema = receiptBuilt.schema
export const gladeReviewV1Schema = reviewBuilt.schema
export const gladeSteerV1Schema = steerBuilt.schema

export interface BoardSchemaRegistration {
  readonly schema: `${string}@${number}`
  readonly description: string
  readonly jsonSchema: Readonly<Record<string, unknown>>
}

export const gladeDelegationProtocol = defineProtocol({
  name: 'glade',
  version: 1,
  frames: {
    assignment: {
      description:
        'Glade delegation assignment intent and colleague constraints.',
      schema: gladeAssignmentV1Schema,
    },
    delivery: {
      description: 'Glade worker attestation and 4-state transport accounting.',
      noSync: true,
      schema: gladeDeliveryV1Schema,
    },
    verdict: {
      description:
        'Immutable terminal verdict from a delegated colleague turn.',
      schema: gladeVerdictV1Schema,
    },
    receipt: {
      description:
        'Coordinator read-to-settle consumption receipt bound to a verdict.',
      noSync: true,
      schema: gladeReceiptV1Schema,
    },
    review: {
      description:
        'Coordinator independent review bound to a specific verdict message.',
      schema: gladeReviewV1Schema,
    },
    steer: {
      description: 'Idempotent mid-turn steering request.',
      noSync: true,
      schema: gladeSteerV1Schema,
    },
  },
  initial: () => ({
    assignments: [] as RecordedBlock<GladeAssignmentV1>[],
    deliveries: [] as RecordedBlock<GladeDeliveryV1>[],
    verdicts: [] as RecordedBlock<GladeVerdictV1>[],
    receipts: [] as RecordedBlock<GladeReceiptV1>[],
    reviews: [] as RecordedBlock<GladeReviewV1>[],
    steers: [] as RecordedBlock<GladeSteerV1>[],
  }),
  reduce(state, frame) {
    const entry = {
      messageId: frame.messageId,
      by: frame.by,
      noSync: frame.noSync,
    }
    switch (frame.kind) {
      case 'assignment':
        return {
          ...state,
          assignments: [...state.assignments, { ...entry, data: frame.data }],
        }
      case 'delivery':
        return {
          ...state,
          deliveries: [...state.deliveries, { ...entry, data: frame.data }],
        }
      case 'verdict':
        return {
          ...state,
          verdicts: [...state.verdicts, { ...entry, data: frame.data }],
        }
      case 'receipt':
        return {
          ...state,
          receipts: [...state.receipts, { ...entry, data: frame.data }],
        }
      case 'review':
        return {
          ...state,
          reviews: [...state.reviews, { ...entry, data: frame.data }],
        }
      case 'steer':
        return {
          ...state,
          steers: [...state.steers, { ...entry, data: frame.data }],
        }
    }
  },
})

export const COLLABORATION_BOARD_SCHEMAS: readonly BoardSchemaRegistration[] =
  protocolBoardSchemas(gladeDelegationProtocol)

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
  if (
    constraints.machine !== undefined &&
    attested.machine !== constraints.machine
  ) {
    violations.push({
      field: 'machine',
      expected: constraints.machine,
      actual: attested.machine,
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
 * retry when an existing attempt for `assignmentId` already has a terminal
 * verdict OR reached `started`, `sent_unanswered`, or `answered` without a
 * verdict (absence of a verdict is not evidence that the turn was never
 * dispatched). Only `not_sent` (or no prior attempt) permits a fresh dispatch.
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
    if (
      state === 'started' ||
      state === 'sent_unanswered' ||
      state === 'answered'
    ) {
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
    readonly attachments?: readonly BoardAttachment[] | undefined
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
    attachments: opts?.attachments,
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

const BOARD_MESSAGE_MAX_CHARS = 10_000

/**
 * Post an immutable `glade.verdict@1` (with deterministic idempotency key) and
 * settle or hold the claimed task via its explicit fenced `HeldBoardTask`.
 *
 * Follows the Board authoring convention ("the message body is for the reader,
 * the block is for the next program"): renders the colleague's Markdown prose
 * as the message body, keeps the `glade.verdict@1` block compact, and bounds
 * total message text under `@vercel/board`'s 10,000-character limit.
 *
 * Reads `reviewPolicy` from the thread's `glade.assignment@1` block rather than
 * trusting a caller-supplied flag.
 */
/**
 * Inspect Markdown text for an unclosed top-level fenced code block
 * (CommonMark: at most 0–3 leading spaces before ``` or ~~~; 4+ spaces is an
 * indented code block, not a fence) and return the exact matching closing
 * fence needed before appending a top-level Board protocol block, or `''`
 * when all top-level fences are balanced.
 */
function closingFenceForUnclosedBlock(markdown: string): string {
  let openChar: '`' | '~' | null = null
  let openLen = 0
  for (const line of markdown.split(/\r?\n/)) {
    // CommonMark fenced code blocks allow at most 3 leading spaces.
    const indentMatch = line.match(/^ {0,3}(.*)$/)
    if (!indentMatch) continue
    const content = indentMatch[1]!
    if (openChar === null) {
      const m = content.match(/^(`{3,}|~{3,})/)
      if (m) {
        const ch = m[1]![0] as '`' | '~'
        // Backtick info strings may not contain backticks (CommonMark §4.5).
        if (ch === '`' && content.slice(m[1]!.length).includes('`')) continue
        openChar = ch
        openLen = m[1]!.length
      }
    } else {
      const re = new RegExp(`^${openChar}{${String(openLen)},}\\s*$`)
      if (re.test(content)) {
        openChar = null
        openLen = 0
      }
    }
  }
  return openChar ? `\n${openChar.repeat(openLen)}` : ''
}

function truncateBoardReason(text: string, max = 980): string {
  const trimmed = text.trim()
  if (trimmed.length <= max) return trimmed
  return `${trimmed.slice(0, max - 3)}...`
}

export async function postVerdictAndHold(
  board: BoardHandle,
  held: HeldBoardTask,
  threadId: string,
  verdict: GladeVerdictV1,
  opts?: {
    readonly holdReason?: string | undefined
    readonly attachments?: readonly BoardAttachment[] | undefined
    readonly coordinatorProfile?: string | undefined
  },
): Promise<BoardMessage> {
  const valid = await parseSchema(gladeVerdictV1Schema, verdict)
  const view = readCollaborationThread(await board.readThread(threadId))
  const assignment = view.assignments.find(
    (a) => a.data.assignmentId === valid.assignmentId,
  )
  const reviewPolicy = assignment?.data.reviewPolicy ?? 'independent_review'

  // Keep a concise summary inside the structured block while putting full
  // Markdown prose in the message body, respecting Board's 10,000-char limit.
  const fullBody = valid.summary.trim()
  const compactBlockSummary =
    fullBody.length > 400 ? `${fullBody.slice(0, 397)}...` : fullBody
  const compactVerdict: GladeVerdictV1 =
    fullBody.length > 400 ? { ...valid, summary: compactBlockSummary } : valid
  const block = board.block(GLADE_VERDICT_SCHEMA, compactVerdict)

  let text: string
  if (fullBody.length === 0) {
    text = block
  } else {
    const budget = BOARD_MESSAGE_MAX_CHARS - block.length - 4
    const suffix = '\n\n*(truncated to fit Board 10,000-char message limit)*'
    let bodyText: string
    const fullCloser = closingFenceForUnclosedBlock(fullBody)
    if (fullBody.length + fullCloser.length <= budget) {
      bodyText = `${fullBody}${fullCloser}`
    } else {
      let sliceLen = Math.max(0, budget - suffix.length - 16)
      let sliced = fullBody.slice(0, sliceLen).trimEnd()
      let closer = closingFenceForUnclosedBlock(sliced)
      while (
        sliced.length + closer.length + suffix.length > budget &&
        sliceLen > 0
      ) {
        sliceLen = Math.max(0, sliceLen - 16)
        sliced = fullBody.slice(0, sliceLen).trimEnd()
        closer = closingFenceForUnclosedBlock(sliced)
      }
      bodyText = `${sliced}${closer}${suffix}`
    }
    text = `${bodyText}\n\n${block}`
  }

  const message = await board.reply(threadId, {
    text,
    idempotencyKey: `${valid.assignmentId}:${valid.attemptId}:verdict:${valid.contributionId}`,
    ...(opts?.attachments && opts.attachments.length > 0
      ? { attachments: opts.attachments }
      : {}),
  })

  // Verify the Board actually parsed the top-level glade.verdict@1 block
  // before placing awaiting_review, so a coordinator is never left with zero verdicts.
  const hasParsedVerdict = message.blocks.some(
    (b) => b.schema === 'glade.verdict' && b.version === 1,
  )
  if (!hasParsedVerdict) {
    throw new Error(
      `Posted verdict message "${message.id}" did not contain a parsed glade.verdict@1 block; refusing to place awaiting_review hold.`,
    )
  }

  if (valid.outcome === 'constraint_mismatch') {
    await held.fail(
      truncateBoardReason(
        valid.error ?? `Constraint mismatch: ${compactBlockSummary}`,
      ),
    )
    return message
  }

  if (reviewPolicy === 'auto_complete' && valid.outcome === 'completed_turn') {
    await held.complete(truncateBoardReason(compactBlockSummary))
    return message
  }

  await held.block(
    truncateBoardReason(
      opts?.holdReason ?? 'Verdict posted; ready for independent review',
    ),
    { kind: 'awaiting_review' },
  )

  // Write-then-read handshake (RFC 0007): after placing the hold, re-read to
  // check if a polling parent already recorded a glade.receipt@1 during the
  // verdict-to-hold gap, and converge to completed if so.
  if (
    assignment?.data.reviewer === 'coordinator' &&
    valid.outcome === 'completed_turn' &&
    valid.hasWrittenReply
  ) {
    try {
      const postHoldView = readCollaborationThread(
        await board.readThread(threadId),
      )
      const hasReceipt = postHoldView.receipts.some(
        (r) =>
          r.data.assignmentId === valid.assignmentId &&
          r.data.verdictMessageId === message.id,
      )
      if (hasReceipt) {
        const isClientPrincipal = Boolean(
          postHoldView.assignments
            .at(-1)
            ?.by.principal.startsWith('board:client'),
        )
        const coordinatorProfile =
          opts?.coordinatorProfile ??
          (isClientPrincipal ? undefined : 'coordinator')
        await settleConsumedThread(
          board,
          threadId,
          { assignmentId: valid.assignmentId, verdictMessageId: message.id },
          { coordinatorProfile },
        )
      }
    } catch {
      // Best-effort convergence; verdict and awaiting_review hold are durable.
    }
  }
  return message
}

export interface SettleConsumedResult {
  readonly settled: boolean
  readonly thread: BoardThread
}

function assigneeMatchesProfile(
  assignee: string | undefined,
  profile: string | undefined,
): boolean {
  if (!assignee) return true
  if (!profile) return false
  return assignee === profile || assignee.endsWith(`+${profile}`)
}

/**
 * Record an optional `glade.receipt@1` (`noSync: true`) consumption frame and
 * converge a coordinator-owned thread to `completed` race-free (RFC 0007).
 *
 * Write-then-read safe: posts `glade.receipt@1` first, re-reads thread state,
 * handles both `blocked(awaiting_review)` and stuck `ready` coordinator tasks,
 * re-checks inside the fenced claim before completing (releasing if a Round 2
 * assignment or explicit review appeared mid-race), and tolerates concurrent
 * settlement races backend-agnostically.
 */
export async function settleConsumedThread(
  board: BoardHandle,
  threadId: string,
  target: {
    readonly assignmentId: string
    readonly verdictMessageId: string
    readonly receipt?: GladeReceiptV1 | undefined
  },
  opts?: { readonly coordinatorProfile?: string | undefined },
): Promise<SettleConsumedResult> {
  if (target.receipt) {
    const validReceipt = await parseSchema(gladeReceiptV1Schema, target.receipt)
    const before = readCollaborationThread(await board.readThread(threadId))
    const alreadyRecorded = before.receipts.some(
      (r) =>
        r.data.assignmentId === validReceipt.assignmentId &&
        r.data.verdictMessageId === validReceipt.verdictMessageId,
    )
    if (!alreadyRecorded) {
      const block = board.block(GLADE_RECEIPT_SCHEMA, validReceipt)
      await board.reply(threadId, {
        text: block,
        noSync: true,
        idempotencyKey: `${validReceipt.assignmentId}:${validReceipt.verdictMessageId}:receipt`,
      })
    }
  }

  const thread = await board.readThread(threadId)
  const view = readCollaborationThread(thread)
  const hasReceipt = view.receipts.some(
    (r) =>
      r.data.assignmentId === target.assignmentId &&
      r.data.verdictMessageId === target.verdictMessageId,
  )
  if (!hasReceipt) {
    return { settled: false, thread }
  }

  const task = thread.task
  if (!task || task.state === 'completed' || task.state === 'claimed') {
    return { settled: false, thread }
  }
  if (task.state === 'blocked' && task.blockKind !== 'awaiting_review') {
    return { settled: false, thread }
  }

  const targetProfile = opts?.coordinatorProfile ?? board.profile
  const claimHandle =
    targetProfile && targetProfile !== board.profile
      ? board.as(targetProfile)
      : board

  if (task.state !== 'blocked' && task.state !== 'ready') {
    return { settled: false, thread }
  }

  try {
    if (task.state === 'blocked') {
      await board.tasks.assign(threadId, targetProfile ?? null)
      await board.tasks.unblock(threadId)
    } else if (
      task.state === 'ready' &&
      !assigneeMatchesProfile(task.assignee, targetProfile)
    ) {
      // Recover an expired worker lease after a durable verdict was already
      // posted and receipted (RFC 0007): reassign to coordinator before claim.
      await board.tasks.assign(threadId, targetProfile ?? null)
    }

    const claim = await claimHandle.tasks.claim(threadId)
    const checkThread = await board.readThread(threadId)
    const checkView = readCollaborationThread(checkThread)
    const latestAssign = checkView.assignments.at(-1)?.data
    const latestVerdict = [...checkView.verdicts]
      .reverse()
      .find((v) => v.data.assignmentId === target.assignmentId)
    const hasReview = checkView.reviews.some(
      (r) => r.data.verdictMessageId === target.verdictMessageId,
    )
    if (
      latestAssign?.assignmentId !== target.assignmentId ||
      latestVerdict?.messageId !== target.verdictMessageId ||
      hasReview
    ) {
      await claim.held.release()
      return { settled: false, thread: checkThread }
    }

    await claim.held.complete('Consumed via board_inspect')
    const finalThread = await board.readThread(threadId)
    return { settled: true, thread: finalThread }
  } catch (err) {
    const freshThread = await board.readThread(threadId).catch(() => null)
    if (freshThread?.task?.state === 'completed') {
      return { settled: false, thread: freshThread }
    }
    throw err
  }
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
  const latestAssignment = view.assignments.at(-1)?.data
  if (
    latestAssignment &&
    verdict.data.assignmentId !== latestAssignment.assignmentId &&
    valid.decision !== 'needs_followup'
  ) {
    throw new Error(
      `Verdict "${valid.verdictMessageId}" belongs to assignment "${verdict.data.assignmentId}", not the latest round "${latestAssignment.assignmentId}".`,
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

  const existingReview = view.reviews.find(
    (r) => r.data.verdictMessageId === valid.verdictMessageId,
  )
  if (existingReview && existingReview.data.decision !== valid.decision) {
    throw new Error(
      `Verdict "${valid.verdictMessageId}" was already reviewed with decision "${existingReview.data.decision}"; refusing conflicting decision "${valid.decision}".`,
    )
  }

  // Use one idempotency key per verdict so concurrent conflicting reviews
  // (e.g. accepted vs rejected) cannot both persist on the same verdict.
  const block = board.block(GLADE_REVIEW_SCHEMA, valid)
  const message = await board.reply(threadId, {
    text: block,
    idempotencyKey: `${valid.assignmentId}:${valid.verdictMessageId}:review`,
  })
  const refreshedThread = await board.readThread(threadId)
  const persistedReview = readCollaborationThread(refreshedThread).reviews.find(
    (r) => r.data.verdictMessageId === valid.verdictMessageId,
  )
  if (persistedReview && persistedReview.data.decision !== valid.decision) {
    throw new Error(
      `Verdict "${valid.verdictMessageId}" was already reviewed with decision "${persistedReview.data.decision}"; refusing conflicting decision "${valid.decision}".`,
    )
  }

  if (valid.decision === 'needs_followup') {
    return message
  }

  const stampDecisionLabel = async () => {
    if (board.label) {
      await board
        .label(threadId, { set: { 'glade.decision': valid.decision } })
        .catch(() => undefined)
    }
  }

  const state = refreshedThread.task?.state
  if (state === 'completed' || state === 'failed') {
    await stampDecisionLabel()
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
    await claim.held.complete(
      truncateBoardReason(valid.notes || 'Reviewed and accepted'),
    )
  } else {
    await claim.held.fail(
      truncateBoardReason(valid.notes || 'Rejected in review'),
    )
  }
  await stampDecisionLabel()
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
  const validNext = await parseSchema(gladeAssignmentV1Schema, nextAssignment)
  const validReview = await parseSchema(gladeReviewV1Schema, {
    ...review,
    successorAssignmentId:
      review.successorAssignmentId ?? validNext.assignmentId,
  })
  if (validReview.decision !== 'needs_followup') {
    throw new Error('continueOnThread requires decision "needs_followup".')
  }
  if (!validNext.predecessor) {
    throw new Error('Continuation assignment must include predecessor.')
  }

  const latestBefore = await board.readThread(threadId)
  const existingView = readCollaborationThread(latestBefore)
  const existingReview = existingView.reviews.find(
    (r) => r.data.verdictMessageId === validReview.verdictMessageId,
  )
  if (existingReview && existingReview.data.decision !== 'needs_followup') {
    throw new Error(
      `Verdict "${validReview.verdictMessageId}" was already reviewed with decision "${existingReview.data.decision}"; refusing conflicting "needs_followup".`,
    )
  }
  if (
    existingReview &&
    existingReview.data.successorAssignmentId &&
    existingReview.data.successorAssignmentId !== validNext.assignmentId
  ) {
    throw new Error(
      `Verdict "${validReview.verdictMessageId}" already has follow-up successor "${existingReview.data.successorAssignmentId}"; refusing forked assignment "${validNext.assignmentId}".`,
    )
  }

  const reviewMessage = await board.reply(threadId, {
    text: board.block(GLADE_REVIEW_SCHEMA, validReview),
    idempotencyKey: `${validReview.assignmentId}:${validReview.verdictMessageId}:review`,
  })
  const headline = opts?.headline ?? validNext.brief.summary
  const existingAssignment = existingView.assignments.find(
    (a) => a.data.assignmentId === validNext.assignmentId,
  )
  let assignmentMessage: BoardMessage
  if (existingAssignment) {
    const existingMsg = latestBefore.replies.find(
      (m) => m.id === existingAssignment.messageId,
    )
    assignmentMessage =
      existingMsg ??
      (await board.reply(threadId, {
        text: `${headline}\n\n${board.block(GLADE_ASSIGNMENT_SCHEMA, validNext)}`,
        idempotencyKey: `${validNext.assignmentId}:inplace`,
      }))
  } else {
    assignmentMessage = await board.reply(threadId, {
      text: `${headline}\n\n${board.block(GLADE_ASSIGNMENT_SCHEMA, validNext)}`,
      idempotencyKey: `${validNext.assignmentId}:inplace`,
    })
  }
  await board.tasks.assign(threadId, validNext.target.profile)
  if (board.label) {
    await board
      .label(threadId, { unset: ['glade.decision'] })
      .catch(() => undefined)
  }
  const latest = await board.readThread(threadId)
  if (latest.task?.state === 'blocked') {
    await board.tasks.unblock(threadId)
  }

  return { reviewMessage, assignmentMessage }
}

/**
 * Continue work from an unreviewed `completed` thread (such as a read-settled
 * coordinator thread) by recording a `successorAssignmentId`-bound
 * `glade.review@1` (`needs_followup`) on the original thread, creating a linked
 * successor task on the project channel, and posting a cross-link reply.
 *
 * Refuses conflicting reviews or forked follow-up summaries that produce a
 * different `successorAssignmentId` for the same verdict.
 */
export async function continueInLinkedTask(
  board: BoardHandle,
  threadId: string,
  review: GladeReviewV1 & { readonly decision: 'needs_followup' },
  nextAssignment: GladeAssignmentV1,
  opts?: {
    readonly channel?: string | undefined
    readonly headline?: string | undefined
    readonly labels?: Readonly<Record<string, string>> | undefined
    readonly attachments?: readonly BoardAttachment[] | undefined
  },
): Promise<{
  readonly reviewMessage: BoardMessage
  readonly assignmentMessage: BoardMessage
  readonly nextThreadId: string
}> {
  const validNext = await parseSchema(gladeAssignmentV1Schema, nextAssignment)
  if (!validNext.predecessor) {
    throw new Error('Continuation assignment must include predecessor.')
  }
  const validReview = await parseSchema(gladeReviewV1Schema, {
    ...review,
    successorAssignmentId:
      review.successorAssignmentId ?? validNext.assignmentId,
  })
  if (validReview.decision !== 'needs_followup') {
    throw new Error('continueInLinkedTask requires decision "needs_followup".')
  }

  const latestBefore = await board.readThread(threadId)
  const existingView = readCollaborationThread(latestBefore)
  const existingReview = existingView.reviews.find(
    (r) => r.data.verdictMessageId === validReview.verdictMessageId,
  )
  if (existingReview && existingReview.data.decision !== 'needs_followup') {
    throw new Error(
      `Verdict "${validReview.verdictMessageId}" was already reviewed with decision "${existingReview.data.decision}"; refusing conflicting "needs_followup".`,
    )
  }
  if (
    existingReview &&
    existingReview.data.successorAssignmentId &&
    existingReview.data.successorAssignmentId !== validNext.assignmentId
  ) {
    throw new Error(
      `Verdict "${validReview.verdictMessageId}" already has follow-up successor "${existingReview.data.successorAssignmentId}"; refusing forked assignment "${validNext.assignmentId}".`,
    )
  }

  let reviewMessage: BoardMessage | undefined
  try {
    reviewMessage = await board.reply(threadId, {
      text: board.block(GLADE_REVIEW_SCHEMA, validReview),
      idempotencyKey: `${validReview.assignmentId}:${validReview.verdictMessageId}:review`,
    })
  } catch (err) {
    const afterErr = await board.readThread(threadId)
    const persisted = readCollaborationThread(afterErr).reviews.find(
      (r) => r.data.verdictMessageId === validReview.verdictMessageId,
    )
    if (!persisted) throw err
    if (persisted.data.decision !== 'needs_followup') {
      throw new Error(
        `Verdict "${validReview.verdictMessageId}" was already reviewed with decision "${persisted.data.decision}"; refusing conflicting "needs_followup".`,
      )
    }
    if (
      persisted.data.successorAssignmentId &&
      persisted.data.successorAssignmentId !== validNext.assignmentId
    ) {
      throw new Error(
        `Verdict "${validReview.verdictMessageId}" already has follow-up successor "${persisted.data.successorAssignmentId}"; refusing forked assignment "${validNext.assignmentId}".`,
      )
    }
    reviewMessage = afterErr.replies.find((m) => m.id === persisted.messageId)
  }

  const afterReview = await board.readThread(threadId)
  const persistedReview = readCollaborationThread(afterReview).reviews.find(
    (r) => r.data.verdictMessageId === validReview.verdictMessageId,
  )
  if (persistedReview && persistedReview.data.decision !== 'needs_followup') {
    throw new Error(
      `Verdict "${validReview.verdictMessageId}" was already reviewed with decision "${persistedReview.data.decision}"; refusing conflicting "needs_followup".`,
    )
  }
  if (
    persistedReview?.data.successorAssignmentId &&
    persistedReview.data.successorAssignmentId !== validNext.assignmentId
  ) {
    throw new Error(
      `Verdict "${validReview.verdictMessageId}" already has follow-up successor "${persistedReview.data.successorAssignmentId}"; refusing forked assignment "${validNext.assignmentId}".`,
    )
  }
  if (!reviewMessage) {
    const found = persistedReview
      ? afterReview.replies.find((m) => m.id === persistedReview.messageId)
      : undefined
    if (!found) {
      throw new Error(
        `Failed to resolve persisted review message for verdict "${validReview.verdictMessageId}".`,
      )
    }
    reviewMessage = found
  }

  const channel = opts?.channel?.trim() || latestBefore.root.channel
  const assignmentMessage = await createAssignment(board, channel, validNext, {
    headline: opts?.headline ?? validNext.brief.summary,
    labels: opts?.labels,
    attachments: opts?.attachments,
  })
  const nextThreadId = assignmentMessage.id

  await board
    .reply(threadId, {
      text: `Continued in follow-up thread ${nextThreadId} (${validNext.assignmentId}).`,
      idempotencyKey: `${validReview.verdictMessageId}:${validNext.assignmentId}:continued`,
    })
    .catch(() => undefined)

  if (board.label) {
    await board
      .label(threadId, { set: { 'glade.decision': 'needs_followup' } })
      .catch(() => undefined)
  }

  return { reviewMessage, assignmentMessage, nextThreadId }
}

// --- Pure thread reader with explicit diagnostics --------------------------

export interface RecordedBlock<T> {
  readonly messageId: string
  readonly by: BoardMessage['by']
  readonly noSync: boolean
  readonly data: T
  /**
   * Full Markdown prose body of the Board message (stripped of trailing
   * `glade.*@1` protocol blocks) when present. Especially important on
   * `verdicts`, where `data.summary` is capped at 400 characters while the
   * message body carries up to 10,000 characters of the colleague's reply.
   */
  readonly body?: string | undefined
}

export interface CollaborationDiagnostic {
  readonly messageId: string
  readonly code:
    | 'invalid_block'
    | 'unsupported_version'
    | 'dangling_review'
    | 'self_review'
    | 'settlement_error'
  readonly detail: string
}

export interface CollaborationThreadView {
  readonly threadId: string
  readonly taskState: BoardThread['task']
  readonly assignments: readonly RecordedBlock<GladeAssignmentV1>[]
  readonly deliveries: readonly RecordedBlock<GladeDeliveryV1>[]
  readonly verdicts: readonly RecordedBlock<GladeVerdictV1>[]
  readonly receipts: readonly RecordedBlock<GladeReceiptV1>[]
  readonly reviews: readonly RecordedBlock<GladeReviewV1>[]
  readonly steers: readonly RecordedBlock<GladeSteerV1>[]
  readonly diagnostics: readonly CollaborationDiagnostic[]
}

/**
 * Strip top-level fenced `json#glade.<frame>@<version>` protocol JSON blocks
 * (CommonMark 0–3 leading spaces) from a Board message while preserving
 * indented code blocks (4+ spaces), list-item examples, nested/quoted fences,
 * and ordinary non-protocol code blocks.
 */
export function stripProtocolBlocks(text: string): string {
  const lines = text.split(/\r?\n/)
  const out: string[] = []
  let outerFenceChar: '`' | '~' | null = null
  let outerFenceLen = 0
  let skippingProtocolBlock = false
  let protocolFenceLen = 0

  for (const line of lines) {
    const indentMatch = line.match(/^ {0,3}(.*)$/)
    const topContent = indentMatch ? indentMatch[1]! : null
    if (skippingProtocolBlock) {
      if (
        topContent !== null &&
        new RegExp(`^\`{${String(protocolFenceLen)},}\\s*$`).test(topContent)
      ) {
        skippingProtocolBlock = false
        protocolFenceLen = 0
      }
      continue
    }
    if (outerFenceChar !== null) {
      out.push(line)
      if (
        topContent !== null &&
        new RegExp(`^${outerFenceChar}{${String(outerFenceLen)},}\\s*$`).test(
          topContent,
        )
      ) {
        outerFenceChar = null
        outerFenceLen = 0
      }
      continue
    }
    if (topContent !== null) {
      const protoOpen = topContent.match(
        /^(`{3,})json#glade\.[a-z][a-z0-9-]*@\d+\s*$/,
      )
      if (protoOpen) {
        skippingProtocolBlock = true
        protocolFenceLen = protoOpen[1]!.length
        continue
      }
      const anyOpen = topContent.match(/^(`{3,}|~{3,})/)
      if (anyOpen) {
        const ch = anyOpen[1]![0] as '`' | '~'
        if (
          !(ch === '`' && topContent.slice(anyOpen[1]!.length).includes('`'))
        ) {
          outerFenceChar = ch
          outerFenceLen = anyOpen[1]!.length
          out.push(line)
          continue
        }
      }
    }
    out.push(line)
  }
  return out.join('\n').trim()
}

/**
 * Reconstruct the collaboration timeline of a thread strictly from
 * author-immutable typed blocks via `reduceProtocolThread`, surfacing
 * schema/version/epistemic anomalies as explicit diagnostics.
 */
export function readCollaborationThread(
  thread: BoardThread,
): CollaborationThreadView {
  const reduced = reduceProtocolThread(gladeDelegationProtocol, thread)
  const diagnostics: CollaborationDiagnostic[] = reduced.diagnostics.map(
    (d) => ({
      messageId: d.messageId,
      code:
        d.code === 'unsupported_version'
          ? 'unsupported_version'
          : 'invalid_block',
      detail: d.detail,
    }),
  )

  const bodyByMessageId = new Map<string, string>()
  for (const msg of [thread.root, ...thread.replies]) {
    const prose = stripProtocolBlocks(msg.text)
    if (prose.length > 0) {
      bodyByMessageId.set(msg.id, prose)
    }
  }
  const attachBody = <T>(
    blocks: readonly RecordedBlock<T>[],
  ): readonly RecordedBlock<T>[] =>
    blocks.map((entry) => {
      const body = bodyByMessageId.get(entry.messageId)
      return body !== undefined ? { ...entry, body } : entry
    })

  const assignments = attachBody(reduced.state.assignments)
  const deliveries = attachBody(reduced.state.deliveries)
  const verdicts = attachBody(reduced.state.verdicts)
  const receipts = attachBody(reduced.state.receipts)
  const reviews = attachBody(reduced.state.reviews)
  const steers = attachBody(reduced.state.steers)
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
    threadId: reduced.threadId,
    taskState: reduced.taskState,
    assignments,
    deliveries,
    verdicts,
    receipts,
    reviews,
    steers,
    diagnostics,
  }
}

export { formatBoardBlock }
