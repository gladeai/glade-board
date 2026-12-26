import type { Board as VercelBoard } from '@vercel/board'

export interface RecordOwner {
  readonly actor: string
  readonly principal: string
  readonly kind: string
}

export interface RawBoardRecordMessage {
  readonly id: string
  readonly thread?: string | undefined
  readonly re?: string | null | undefined
  readonly text?: string | undefined
  readonly createdAt?: string | undefined
  readonly editedAt?: string | null | undefined
  readonly deleted?: boolean | undefined
  readonly from?: string | null | undefined
  readonly by?:
    | {
        readonly actor?: string | undefined
        readonly principal?: string | undefined
        readonly profile?: string | null | undefined
      }
    | undefined
  readonly author?:
    | {
        readonly kind?: string | undefined
      }
    | null
    | undefined
  readonly blocks?:
    | readonly {
        readonly schema?: string | undefined
        readonly version?: number | undefined
        readonly data?: unknown
      }[]
    | undefined
}

export interface VerifyOwnerRecordOptions {
  /** Require root messages (`re === null`). Defaults to true. */
  readonly rootOnly?: boolean | undefined
  /** Allow post-hoc edited messages. Defaults to false (fail-closed). */
  readonly allowEdited?: boolean | undefined
}

export interface ReadOwnerRecordsOptions extends VerifyOwnerRecordOptions {
  readonly limit?: number | undefined
  /**
   * Require an authenticated `person` principal (rejects in-process
   * `board:client` deployment handles). High-privilege control and RPC channels
   * (`delegation/control`, `sessions/rpc`) set this to `true`.
   */
  readonly requirePerson?: boolean | undefined
}

/**
 * Resolve the server-verified owner identity for reading owner-only
 * `board/records` channels. Fails closed whenever `board.me()` is missing an
 * `actor`, carries an agent `profile`, or (when `requirePerson` is set) is not
 * an authenticated `person` principal.
 */
export async function resolveRecordOwner(
  board: VercelBoard,
  opts: { readonly requirePerson?: boolean | undefined } = {},
): Promise<RecordOwner | null> {
  try {
    const me = (await board.me()) as {
      readonly actor?: unknown
      readonly principal?: unknown
      readonly kind?: unknown
      readonly profile?: unknown
    } | null
    if (!me || typeof me !== 'object') return null
    const actor = typeof me.actor === 'string' ? me.actor : ''
    const principal = typeof me.principal === 'string' ? me.principal : ''
    const kind = typeof me.kind === 'string' ? me.kind : ''
    const profile = me.profile ?? null
    if (
      !actor ||
      actor === 'unknown' ||
      !principal ||
      principal === 'unknown' ||
      profile !== null
    ) {
      return null
    }
    if (opts.requirePerson) {
      if (kind !== 'person' || principal === 'board:client') return null
    }
    return { actor, principal, kind }
  } catch {
    return null
  }
}

/**
 * Verify that a raw Board message is an authentic, unedited, non-synced,
 * owner-authored record (`by.actor === ownerActor && by.profile === null`).
 *
 * Checking `by.actor === ownerActor && by.profile === null` rejects both:
 * - foreign teammates on a shared Board (`by.actor !== ownerActor`), and
 * - agent profiles acting under the owner's credentials via `board.as(profile)`
 *   (which sets `by.profile !== null` on hosted/HTTP Boards and rewrites
 *   `by.actor` to `board:client:<profile>` on in-memory local Boards).
 */
export function isOwnerRecord(
  msg: RawBoardRecordMessage,
  ownerActor: string,
  opts: VerifyOwnerRecordOptions = {},
): boolean {
  if (!ownerActor || ownerActor === 'unknown') return false
  if (msg.deleted) return false
  if ((opts.rootOnly ?? true) && msg.re !== null && msg.re !== undefined) {
    return false
  }
  if (
    !(opts.allowEdited ?? false) &&
    msg.editedAt !== null &&
    msg.editedAt !== undefined
  ) {
    return false
  }
  if (msg.from !== null && msg.from !== undefined) return false
  if (msg.by?.actor !== ownerActor) return false
  if (msg.by?.profile !== null) return false
  return true
}

/**
 * Verify that a raw Board message was posted under the owner's authenticated
 * principal with an explicit named agent profile (e.g. `raw.as('session-reader')`).
 *
 * Checking `by.principal === owner.principal && by.profile === expectedProfile`
 * is required because `@vercel/board` qualifies `by.actor` when posting via
 * `.as(profile)` while preserving `by.principal` and stamping `by.profile`.
 * Unlike `isOwnerRecord()`, this helper is only used on channels that explicitly
 * accept a dedicated non-null agent profile (such as `sessions/rpc` agent reads).
 */
export function isOwnerProfileRecord(
  msg: RawBoardRecordMessage,
  owner: RecordOwner,
  expectedProfile: string,
  opts: VerifyOwnerRecordOptions = {},
): boolean {
  if (!owner.principal || owner.principal === 'unknown') return false
  if (!expectedProfile) return false
  if (msg.deleted) return false
  if ((opts.rootOnly ?? true) && msg.re !== null && msg.re !== undefined) {
    return false
  }
  if (
    !(opts.allowEdited ?? false) &&
    msg.editedAt !== null &&
    msg.editedAt !== undefined
  ) {
    return false
  }
  if (msg.from !== null && msg.from !== undefined) return false
  return (
    msg.by?.principal === owner.principal && msg.by?.profile === expectedProfile
  )
}

export interface ClassifiedOwnerChannelRecord {
  readonly msg: RawBoardRecordMessage
  readonly kind: 'owner' | 'profile'
}

/**
 * Read root records authored either directly by the human owner (`profile: null`)
 * or by one explicitly allowlisted owner profile (e.g. `'session-reader'`).
 */
export async function readOwnerAndProfileChannelRecords(
  board: VercelBoard,
  channel: string,
  expectedProfile: string,
  opts: ReadOwnerRecordsOptions = {},
): Promise<readonly ClassifiedOwnerChannelRecord[]> {
  const owner = await resolveRecordOwner(board, {
    requirePerson: opts.requirePerson,
  })
  if (!owner) return []
  try {
    const page = await board
      .channel(channel)
      .messages(opts.limit !== undefined ? { limit: opts.limit } : undefined)
    const messages = (page.messages ?? []) as readonly RawBoardRecordMessage[]
    const out: ClassifiedOwnerChannelRecord[] = []
    for (const msg of messages) {
      const verifyOpts = {
        rootOnly: opts.rootOnly ?? true,
        allowEdited: opts.allowEdited ?? false,
      }
      if (isOwnerRecord(msg, owner.actor, verifyOpts)) {
        out.push({ msg, kind: 'owner' })
      } else if (
        isOwnerProfileRecord(msg, owner, expectedProfile, verifyOpts)
      ) {
        out.push({ msg, kind: 'profile' })
      }
    }
    return out
  } catch {
    return []
  }
}

/**
 * Read owner-verified root records from a Board channel. Returns an empty list
 * if owner resolution fails or the channel cannot be read.
 */
export async function readOwnerChannelRecords(
  board: VercelBoard,
  channel: string,
  opts: ReadOwnerRecordsOptions = {},
): Promise<readonly RawBoardRecordMessage[]> {
  const owner = await resolveRecordOwner(board, {
    requirePerson: opts.requirePerson,
  })
  if (!owner) return []
  try {
    const page = await board
      .channel(channel)
      .messages(opts.limit !== undefined ? { limit: opts.limit } : undefined)
    const messages = (page.messages ?? []) as readonly RawBoardRecordMessage[]
    return messages.filter((msg) =>
      isOwnerRecord(msg, owner.actor, {
        rootOnly: opts.rootOnly ?? true,
        allowEdited: opts.allowEdited ?? false,
      }),
    )
  } catch {
    return []
  }
}

/**
 * Read owner-verified replies on a Board thread. Returns an empty list if owner
 * resolution fails or the thread cannot be read.
 */
export async function readOwnerThreadReplies(
  board: VercelBoard,
  threadId: string,
  opts: ReadOwnerRecordsOptions = {},
): Promise<readonly RawBoardRecordMessage[]> {
  const owner = await resolveRecordOwner(board, {
    requirePerson: opts.requirePerson,
  })
  if (!owner) return []
  try {
    const thread = await board.thread(
      threadId,
      opts.limit !== undefined ? { limit: opts.limit } : undefined,
    )
    const replies = (thread.replies ?? []) as readonly RawBoardRecordMessage[]
    return replies.filter((msg) =>
      isOwnerRecord(msg, owner.actor, {
        rootOnly: false,
        allowEdited: opts.allowEdited ?? false,
      }),
    )
  } catch {
    return []
  }
}
