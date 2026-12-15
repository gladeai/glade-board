import type { AgentFeature } from './feature.ts'
import type { AnyOperation, Requirement, Requirements } from './operation.ts'
import { isOperation } from './operation.ts'
import {
  constructWork,
  isObservation,
  isWorkDefinition,
  type AnyObservation,
  type WorkDefinition,
  type WorkPlan,
} from './work.ts'

export {
  defineProtocol,
  formatProtocolFrame,
  protocolBoardSchemas,
  reduceProtocolThread,
  type EmittedProtocolFrame,
  type FramePayload,
  type ProtocolBoardSchemaRegistration,
  type ProtocolDefinition,
  type ProtocolDiagnostic,
  type ProtocolDiagnosticCode,
  type ProtocolFrameSpec,
  type ProtocolSchema,
  type ReducedProtocolThread,
  type ReduceProtocolOptions,
  type RoleMatcher,
} from './protocol.ts'

/** The provider a host must supply for any feature or operation requiring a board. */
export const BOARD_PROVIDER = 'board'

export type BoardPermission = 'read' | 'post' | 'label' | 'task' | 'manage'

export interface BoardBlock<Data = unknown> {
  readonly schema: string
  readonly version: number
  readonly data: Data
}

export interface BoardAuthor {
  readonly actor: string
  readonly principal: string
  readonly profile?: string | undefined
}

export interface BoardAttachment {
  readonly id: string
  readonly name: string
  readonly contentType: string
  readonly size: number
}

export interface BoardAttachmentUpload {
  readonly name: string
  readonly contentType?: string | undefined
  readonly data: Uint8Array
}

export interface BoardMessage {
  readonly id: string
  readonly channel: string
  readonly re: string | null
  readonly text: string
  readonly by: BoardAuthor
  readonly noSync: boolean
  readonly labels: Readonly<Record<string, string>>
  readonly blocks: readonly BoardBlock[]
  readonly attachments?: readonly BoardAttachment[] | undefined
  readonly createdAt: string
}

export interface BoardThread {
  readonly root: BoardMessage
  readonly replies: readonly BoardMessage[]
  readonly task?: BoardTaskState | undefined
}

export type BoardTaskStatus =
  | 'waiting'
  | 'ready'
  | 'claimed'
  | 'blocked'
  | 'completed'
  | 'failed'
  | 'canceled'

export interface BoardTaskState {
  readonly id: string
  readonly state: BoardTaskStatus
  readonly assignee?: string | undefined
  readonly claimedBy?: string | undefined
  readonly blockKind?: string | undefined
  readonly blockReason?: string | undefined
  readonly result?: string | undefined
  readonly reason?: string | undefined
}

export interface BoardMessageInput {
  readonly text: string
  readonly idempotencyKey?: string | undefined
  readonly noSync?: boolean | undefined
  readonly labels?: Readonly<Record<string, string>> | undefined
  readonly attachments?: readonly BoardAttachment[] | undefined
}

export interface BoardTaskCreateInput extends BoardMessageInput {
  readonly for?: string | undefined
  readonly needs?: readonly string[] | undefined
}

export interface BoardTaskClaimTarget {
  readonly ready: string
  readonly labels?: Readonly<Record<string, string>> | undefined
  readonly from?: readonly string[] | undefined
}

/** Opaque fencing proof returned on claim and accepted by `tasks.held` across restarts. */
export interface BoardClaimProof {
  readonly epoch: number
  readonly token: string
}

/** Fenced operations on a task currently held under a valid claim proof. */
export interface HeldBoardTask {
  renew(leaseSeconds?: number): Promise<BoardClaim>
  release(): Promise<void>
  block(
    reason: string,
    opts?: { readonly kind?: string | undefined },
  ): Promise<void>
  complete(result?: string): Promise<void>
  fail(reason: string): Promise<void>
}

export interface BoardClaim extends BoardClaimProof {
  readonly taskId: string
  readonly expiresAt?: string | undefined
  readonly held: HeldBoardTask
}

/** Read-only board surface safe to bind into repeatable `defineOperation` / `defineObservation` steps. */
export interface BoardReads {
  readThread(threadId: string): Promise<BoardThread>
}

export interface BoardTasksHandle {
  create(channel: string, input: BoardTaskCreateInput): Promise<BoardMessage>
  claim(
    target: string | BoardTaskClaimTarget,
    opts?: {
      readonly leaseSeconds?: number | undefined
      readonly signal?: AbortSignal | undefined
    },
  ): Promise<BoardClaim>
  /** Rehydrate a fenced task handle from a persisted `{ epoch, token }` proof. */
  held(taskId: string, proof: BoardClaimProof): HeldBoardTask
  /** Owner-level hold on an unclaimed task. Claimed tasks must use `claim.held.block(...)`. */
  block(
    taskId: string,
    reason: string,
    opts?: { readonly kind?: string | undefined },
  ): Promise<void>
  unblock(taskId: string): Promise<void>
  assign(taskId: string, profile: string | null): Promise<void>
  reopen(taskId: string): Promise<void>
  cancel(taskId: string, reason?: string): Promise<void>
}

/**
 * Runtime-portable board handle supplied by a host (hosted Vercel Board, local
 * `vb serve`, or an in-memory test board).
 */
export interface BoardHandle extends BoardReads {
  readonly profile?: string | undefined
  as(profile: string): BoardHandle
  post(channel: string, input: BoardMessageInput): Promise<BoardMessage>
  reply(threadId: string, input: BoardMessageInput): Promise<BoardMessage>
  upload?(
    input: BoardAttachmentUpload,
    opts?: { readonly signal?: AbortSignal | undefined },
  ): Promise<BoardAttachment>
  download?(
    id: string,
    opts?: { readonly signal?: AbortSignal | undefined },
  ): Promise<Uint8Array>
  block<T>(schema: `${string}@${number}`, data: T): string
  readonly tasks: BoardTasksHandle
}

/** Static channel-access requirement declared by a feature or operation. */
export interface BoardRequirement<
  Handle = BoardHandle,
> extends Requirement<Handle> {
  readonly provider: typeof BOARD_PROVIDER
  readonly channel: string
  readonly permissions: readonly BoardPermission[]
}

const VALID_PERMISSIONS: ReadonlySet<string> = new Set<BoardPermission>([
  'read',
  'post',
  'label',
  'task',
  'manage',
])

const VALID_CHANNEL = /^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*\/?$/

/** Format a versioned JSON data block (`json#<name>@<version>`) for a board message. */
export function formatBoardBlock<T>(
  schema: `${string}@${number}`,
  data: T,
): string {
  return `\`\`\`json#${schema}\n${JSON.stringify(data)}\n\`\`\``
}

function validateChannelPattern(channelPattern: string): string {
  const trimmed = channelPattern.trim()
  if (trimmed.length === 0 || !VALID_CHANNEL.test(trimmed)) {
    throw new Error(
      `Board channel pattern "${channelPattern}" must be a valid slash-separated channel path (e.g. "delegation/").`,
    )
  }
  return trimmed
}

/**
 * Declare static access to a board channel or channel prefix (e.g. `delegation/`).
 * Constructing this requirement performs no I/O and grants no access; the host
 * inspects it before a turn starts and narrows credentials accordingly.
 */
function channel(
  channelPattern: string,
  permissions: readonly BoardPermission[],
): BoardRequirement<BoardHandle> {
  const normalized = validateChannelPattern(channelPattern)
  if (permissions.length === 0) {
    throw new Error(
      `Board requirement for "${normalized}" must declare at least one permission.`,
    )
  }
  const unique: BoardPermission[] = []
  const seen = new Set<BoardPermission>()
  for (const permission of permissions) {
    if (!VALID_PERMISSIONS.has(permission)) {
      throw new Error(`Unknown board permission "${String(permission)}".`)
    }
    if (!seen.has(permission)) {
      seen.add(permission)
      unique.push(permission)
    }
  }
  return Object.freeze({
    provider: BOARD_PROVIDER,
    channel: normalized,
    permissions: Object.freeze(unique),
  })
}

/**
 * Declare read-only access to a board channel or prefix, safe for repeatable
 * `defineOperation` and `defineObservation` steps.
 */
function read(channelPattern: string): BoardRequirement<BoardReads> {
  const normalized = validateChannelPattern(channelPattern)
  return Object.freeze({
    provider: BOARD_PROVIDER,
    channel: normalized,
    permissions: Object.freeze(['read'] as const),
  })
}

export const Board: {
  readonly channel: typeof channel
  readonly read: typeof read
} = Object.freeze({ channel, read })

export function isBoardRequirement(
  requirement: Requirement<unknown>,
): requirement is BoardRequirement<unknown> {
  const candidate = requirement as Partial<BoardRequirement<unknown>>
  return (
    requirement.provider === BOARD_PROVIDER &&
    typeof candidate.channel === 'string' &&
    Array.isArray(candidate.permissions)
  )
}

export interface DeclaredBoardAccess {
  readonly channel: string
  readonly permissions: readonly BoardPermission[]
}

export type BoardAccessSource =
  | AnyOperation
  | AnyObservation
  | WorkDefinition
  | WorkPlan
  | AgentFeature
  | Requirements

function isWorkPlan(value: unknown): value is WorkPlan {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as Partial<WorkPlan>).steps) &&
    'input' in value &&
    'output' in value
  )
}

function isAgentFeature(value: unknown): value is AgentFeature {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Partial<AgentFeature>).name === 'string' &&
    Array.isArray((value as Partial<AgentFeature>).capabilities) &&
    Array.isArray((value as Partial<AgentFeature>).guidances)
  )
}

function collectRequirementsFromSource(
  source: BoardAccessSource,
): readonly Requirements[] {
  if (isOperation(source) || isObservation(source)) {
    return [source.requires]
  }
  if (isWorkDefinition(source)) {
    return collectRequirementsFromSource(constructWork(source))
  }
  if (isWorkPlan(source)) {
    const out: Requirements[] = []
    for (const planned of source.steps) {
      if (planned.kind === 'observation') {
        out.push(planned.step.requires)
      } else if (planned.kind === 'act') {
        out.push(planned.step.observe.requires)
      }
    }
    return out
  }
  if (isAgentFeature(source)) {
    const out: Requirements[] = [source.needs]
    for (const cap of source.capabilities) {
      out.push(cap.requirements)
    }
    return out
  }
  return [source]
}

/**
 * Collect static board channel access declared across features, work plans,
 * observations, operations, or requirement maps so a host can inspect
 * permissions before a turn starts.
 */
export function boardAccessOf(
  entries: readonly BoardAccessSource[],
): readonly DeclaredBoardAccess[] {
  const byChannel = new Map<string, Set<BoardPermission>>()
  for (const entry of entries) {
    for (const reqs of collectRequirementsFromSource(entry)) {
      for (const requirement of Object.values(reqs)) {
        if (!isBoardRequirement(requirement)) continue
        let set = byChannel.get(requirement.channel)
        if (!set) {
          set = new Set<BoardPermission>()
          byChannel.set(requirement.channel, set)
        }
        for (const perm of requirement.permissions) {
          set.add(perm)
        }
      }
    }
  }
  return [...byChannel.entries()].map(([ch, perms]) =>
    Object.freeze({
      channel: ch,
      permissions: Object.freeze([...perms]),
    }),
  )
}
