import type { AnyOperation, Requirement, Requirements } from './operation.ts'
import { isOperation } from './operation.ts'

/** The provider a host must supply for any feature or operation requiring a board. */
export const BOARD_PROVIDER = 'board'

export type BoardPermission = 'read' | 'post' | 'label' | 'task' | 'manage'

export interface BoardBlock<Data = unknown> {
  readonly schema: string
  readonly version: number
  readonly data: Data
}

export interface BoardAuthor {
  readonly principal: string
  readonly profile?: string | undefined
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

export interface BoardClaim {
  readonly taskId: string
  readonly epoch: number
  readonly expiresAt?: string | undefined
}

export interface BoardEventFilter {
  readonly channel?: string | undefined
  readonly threadId?: string | undefined
  readonly after?: string | undefined
  readonly labels?: Readonly<Record<string, string>> | undefined
}

export interface BoardEvent {
  readonly id: string
  readonly type: string
  readonly channel: string
  readonly threadId?: string | undefined
  readonly message?: BoardMessage | undefined
}

export interface BoardTasksHandle {
  create(channel: string, input: BoardTaskCreateInput): Promise<BoardMessage>
  claim(
    target: string | BoardTaskClaimTarget,
    opts?: { readonly leaseSeconds?: number | undefined },
  ): Promise<BoardClaim>
  renew(taskId: string): Promise<void>
  release(taskId: string): Promise<void>
  block(
    taskId: string,
    reason: string,
    opts?: { readonly kind?: string | undefined },
  ): Promise<void>
  unblock(taskId: string): Promise<void>
  assign(taskId: string, profile: string | null): Promise<void>
  complete(taskId: string, result?: string): Promise<void>
  fail(taskId: string, reason: string): Promise<void>
  reopen(taskId: string): Promise<void>
  cancel(taskId: string, reason?: string): Promise<void>
}

/**
 * Runtime-portable board handle supplied by a host (hosted Vercel Board, local
 * SQLite board, or an in-memory test board).
 */
export interface BoardHandle {
  readonly profile?: string | undefined
  as(profile: string): BoardHandle
  post(channel: string, input: BoardMessageInput): Promise<BoardMessage>
  reply(threadId: string, input: BoardMessageInput): Promise<BoardMessage>
  readThread(threadId: string): Promise<BoardThread>
  block<T>(schema: `${string}@${number}`, data: T): string
  readonly tasks: BoardTasksHandle
  wait?(
    filter: BoardEventFilter,
    opts?: { readonly timeoutMs?: number | undefined },
  ): Promise<BoardEvent | null>
  tail?(filter: BoardEventFilter): AsyncIterable<BoardEvent>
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

/** Format a versioned JSON data block (`json#<name>@<version>`) for a board message. */
export function formatBoardBlock<T>(
  schema: `${string}@${number}`,
  data: T,
): string {
  return `\`\`\`json#${schema}\n${JSON.stringify(data)}\n\`\`\``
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
  const trimmed = channelPattern.trim()
  if (trimmed.length === 0) {
    throw new Error('Board channel pattern must be a non-empty string.')
  }
  if (permissions.length === 0) {
    throw new Error(
      `Board requirement for "${trimmed}" must declare at least one permission.`,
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
    channel: trimmed,
    permissions: Object.freeze(unique),
  })
}

export const Board: {
  readonly channel: typeof channel
} = Object.freeze({ channel })

export function isBoardRequirement(
  requirement: Requirement<unknown>,
): requirement is BoardRequirement<BoardHandle> {
  const candidate = requirement as Partial<BoardRequirement<BoardHandle>>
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

/**
 * Collect static board channel access declared across one or more operations
 * or requirement maps so a host can inspect permissions before a turn starts.
 */
export function boardAccessOf(
  entries: readonly (AnyOperation | Requirements)[],
): readonly DeclaredBoardAccess[] {
  const byChannel = new Map<string, Set<BoardPermission>>()
  for (const entry of entries) {
    const reqs = isOperation(entry) ? entry.requires : entry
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
  return [...byChannel.entries()].map(([ch, perms]) =>
    Object.freeze({
      channel: ch,
      permissions: Object.freeze([...perms]),
    }),
  )
}
