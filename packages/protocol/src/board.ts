import type { StandardSchemaV1 } from '@standard-schema/spec'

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

/** Read-only board surface safe to bind into repeatable read steps. */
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
  label?(
    messageId: string,
    input: {
      readonly set?: Readonly<Record<string, string>> | undefined
      readonly unset?: readonly string[] | undefined
    },
  ): Promise<void>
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

/** Format a versioned JSON data block (`json#<name>@<version>`) for a board message. */
export function formatBoardBlock<T>(
  schema: `${string}@${number}`,
  data: T,
): string {
  return `\`\`\`json#${schema}\n${JSON.stringify(data)}\n\`\`\``
}

/** Await either synchronous or asynchronous Standard Schema validation. */
export async function parseSchema<Output>(
  schema: StandardSchemaV1<unknown, Output>,
  value: unknown,
): Promise<Output> {
  const result = await schema['~standard'].validate(value)
  if (result.issues) {
    throw new TypeError(result.issues.map((issue) => issue.message).join(' '))
  }
  return result.value
}
