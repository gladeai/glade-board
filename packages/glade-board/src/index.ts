import type {
  Attachment as VercelAttachment,
  Board as VercelBoard,
  ClaimedTask,
  HeldTask,
  MessageView,
  TaskView,
} from '@vercel/board'
import {
  formatBoardBlock,
  type BoardAttachment,
  type BoardAttachmentUpload,
  type BoardAuthor,
  type BoardBlock,
  type BoardClaim,
  type BoardClaimProof,
  type BoardHandle,
  type BoardMessage,
  type BoardMessageInput,
  type BoardTaskClaimTarget,
  type BoardTaskCreateInput,
  type BoardTaskState,
  type BoardTaskStatus,
  type BoardThread,
  type HeldBoardTask,
} from '@gladeai/glade-board-protocol/board'
import {
  COLLABORATION_BOARD_SCHEMAS,
  assertNotCanceling,
  readCollaborationThread,
} from '@gladeai/glade-board-protocol/collaboration'
import { DESKTOP_BOARD_SCHEMAS } from '@gladeai/glade-board-protocol/desktop'
import { PLAN_BOARD_SCHEMAS } from '@gladeai/glade-board-protocol/plan'
import { SESSION_BOARD_SCHEMAS } from '@gladeai/glade-board-protocol/sessions'

function toAuthor(message: MessageView): BoardAuthor {
  const by = message.by as {
    readonly principal?: string | undefined
    readonly actor?: string | undefined
    readonly profile?: string | null | undefined
  }
  const principal = by.principal ?? by.actor ?? 'unknown'
  const actor = by.actor ?? principal
  const profile =
    typeof by.profile === 'string' && by.profile.length > 0
      ? by.profile
      : principal.startsWith('board:client:')
        ? principal.slice('board:client:'.length)
        : undefined
  return { actor, principal, profile }
}

function toBlocks(message: MessageView): readonly BoardBlock[] {
  const raw = (message as { readonly blocks?: readonly BoardBlock[] }).blocks
  if (!Array.isArray(raw)) return []
  return raw.map((b) => ({
    schema: b.schema,
    version: b.version,
    data: b.data,
  }))
}

function toAttachments(
  raw: readonly VercelAttachment[] | undefined,
): readonly BoardAttachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  return raw.map((a) => ({
    id: a.id,
    name: a.name,
    contentType: a.type,
    size: a.size,
  }))
}

function toVercelAttachments(
  attachments: readonly BoardAttachment[] | undefined,
): VercelAttachment[] | undefined {
  if (!attachments || attachments.length === 0) return undefined
  return attachments.map((a) => ({
    id: a.id,
    name: a.name,
    type: a.contentType,
    size: a.size,
  }))
}

function toMessage(message: MessageView): BoardMessage {
  const attachments = toAttachments(message.attachments)
  return {
    id: message.id,
    channel: message.channel,
    re: message.re,
    text: message.text,
    by: toAuthor(message),
    noSync: Boolean(message.noSync),
    labels: { ...message.labels },
    blocks: toBlocks(message),
    ...(attachments ? { attachments } : {}),
    createdAt: message.createdAt,
  }
}

function toTaskState(
  id: string,
  task: TaskView | null | undefined,
): BoardTaskState | undefined {
  if (!task) return undefined
  const blocked = task.blocked
  return {
    id,
    state: task.state as BoardTaskStatus,
    assignee: task.for ?? undefined,
    claimedBy: task.claim?.actor ?? undefined,
    blockKind: blocked?.kind ?? undefined,
    blockReason: blocked?.reason ?? undefined,
    result: task.result ?? undefined,
    reason: task.reason ?? undefined,
  }
}

export function toThread(view: {
  message: MessageView
  replies: readonly MessageView[]
}): BoardThread {
  const rootView = view.message
  return {
    root: toMessage(rootView),
    replies: view.replies.map(toMessage),
    task: toTaskState(rootView.id, rootView.task),
  }
}

function splitSchemaId(id: `${string}@${number}`): {
  readonly name: string
  readonly version: number
} {
  const idx = id.lastIndexOf('@')
  return {
    name: id.slice(0, idx),
    version: Number(id.slice(idx + 1)),
  }
}

function wrapHeldTask(taskId: string, nativeHeld: HeldTask): HeldBoardTask {
  return {
    async renew(leaseSeconds?: number): Promise<BoardClaim> {
      const renewed = await nativeHeld.renew(leaseSeconds)
      return toBoardClaim(renewed)
    },
    async release(): Promise<void> {
      await nativeHeld.release()
    },
    async block(
      reason: string,
      opts?: { readonly kind?: string | undefined },
    ): Promise<void> {
      await nativeHeld.block(
        reason,
        opts?.kind !== undefined ? { kind: opts.kind } : undefined,
      )
    },
    async complete(result?: string): Promise<void> {
      await nativeHeld.complete(result)
    },
    async fail(reason: string): Promise<void> {
      await nativeHeld.fail(reason)
    },
  }
}

export function toBoardClaim(claimed: ClaimedTask): BoardClaim {
  const taskId = claimed.task.id
  return {
    taskId,
    epoch: claimed.epoch,
    token: claimed.token,
    expiresAt: claimed.until,
    held: wrapHeldTask(taskId, claimed),
  }
}

/**
 * Register all seven `glade.*@1` collaboration schemas on a `@vercel/board`
 * instance. Idempotent: schemas already registered under the same
 * `name@version` are left untouched (since `@vercel/board` schema versions are
 * immutable and additive optional fields are accepted by open-object `@1`
 * schemas).
 */
export async function ensureCollaborationSchemas(
  board: VercelBoard,
): Promise<void> {
  let existingKeys = new Set<string>()
  try {
    const existing = await board.schemas()
    existingKeys = new Set(
      existing.map((s) => `${s.name}@${String(s.version)}`),
    )
  } catch {
    // Fall back to direct createSchema calls if listing schemas is unavailable.
  }

  for (const def of [
    ...COLLABORATION_BOARD_SCHEMAS,
    ...SESSION_BOARD_SCHEMAS,
    ...DESKTOP_BOARD_SCHEMAS,
    ...PLAN_BOARD_SCHEMAS,
  ]) {
    if (existingKeys.has(def.schema)) continue
    const { name, version } = splitSchemaId(def.schema)
    try {
      await board.createSchema({
        name,
        version,
        description: def.description,
        schema: def.jsonSchema as Record<string, unknown>,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!msg.includes('already registered')) {
        throw err
      }
    }
  }
}

export interface VercelBoardAdapterOptions {
  readonly profile?: string | undefined
}

async function resolveProfileActor(
  board: VercelBoard,
  profile: string,
): Promise<string> {
  if (profile.includes('+') || profile.includes(':')) {
    return profile
  }
  const me = await board.me()
  if (me.kind === 'deployment' && me.principal === 'board:client') {
    throw new Error(
      `Cannot assign task to profile "${profile}" on an in-process "board:client" deployment handle. Use an authenticated user/HTTP board handle (e.g. vb serve or a custom authenticate principal) so profile assignment is genuinely enforced.`,
    )
  }
  return `${me.principal}+${profile}`
}

/**
 * Project a `@vercel/board` handle (hosted Vercel API, local `vb serve`, or
 * authenticated HTTP test board) onto `@gladeai/glade-board-protocol`'s
 * `BoardHandle` contract.
 *
 * Exposes native `@vercel/board` fencing proofs (`{ epoch, token }`) and
 * `tasks.held(taskId, proof)` directly—no hidden process-local claim Map.
 */
export function createVercelBoardHandle(
  rootBoard: VercelBoard,
  options: VercelBoardAdapterOptions = {},
): BoardHandle {
  const profile = options.profile
  const board = profile ? rootBoard.as(profile) : rootBoard

  return {
    profile,
    as(nextProfile: string): BoardHandle {
      return createVercelBoardHandle(rootBoard, { profile: nextProfile })
    },
    async post(
      channel: string,
      input: BoardMessageInput,
    ): Promise<BoardMessage> {
      const attachments = toVercelAttachments(input.attachments)
      const res = await board.post(channel, {
        text: input.text,
        ...(input.idempotencyKey !== undefined
          ? { id: input.idempotencyKey }
          : {}),
        ...(input.noSync !== undefined ? { noSync: input.noSync } : {}),
        ...(input.labels !== undefined ? { labels: { ...input.labels } } : {}),
        ...(attachments ? { attachments } : {}),
      })
      return toMessage(res)
    },
    async reply(
      threadId: string,
      input: BoardMessageInput,
    ): Promise<BoardMessage> {
      const attachments = toVercelAttachments(input.attachments)
      const res = await board.reply(threadId, {
        text: input.text,
        ...(input.idempotencyKey !== undefined
          ? { id: input.idempotencyKey }
          : {}),
        ...(input.noSync !== undefined ? { noSync: input.noSync } : {}),
        ...(input.labels !== undefined ? { labels: { ...input.labels } } : {}),
        ...(attachments ? { attachments } : {}),
      })
      return toMessage(res)
    },
    async label(
      messageId: string,
      input: {
        readonly set?: Readonly<Record<string, string>> | undefined
        readonly unset?: readonly string[] | undefined
      },
    ): Promise<void> {
      await board.label(messageId, {
        ...(input.set ? { set: { ...input.set } } : {}),
        ...(input.unset ? { unset: [...input.unset] } : {}),
      })
    },
    async upload(
      input: BoardAttachmentUpload,
      opts?: { readonly signal?: AbortSignal | undefined },
    ): Promise<BoardAttachment> {
      const copy = new Uint8Array(input.data.byteLength)
      copy.set(input.data)
      const uploaded = await board.upload(
        {
          name: input.name,
          data: copy,
          ...(input.contentType ? { type: input.contentType } : {}),
        },
        opts?.signal ? { signal: opts.signal } : undefined,
      )
      return {
        id: uploaded.id,
        name: uploaded.name,
        contentType: uploaded.type,
        size: uploaded.size,
      }
    },
    async download(
      id: string,
      opts?: { readonly signal?: AbortSignal | undefined },
    ): Promise<Uint8Array> {
      const res = await board.download(
        id,
        opts?.signal ? { signal: opts.signal } : undefined,
      )
      if (!res.ok) {
        throw new Error(
          `Failed to download Board attachment "${id}" (HTTP ${String(res.status)}).`,
        )
      }
      return new Uint8Array(await res.arrayBuffer())
    },
    async readThread(threadId: string): Promise<BoardThread> {
      const view = await board.thread(threadId)
      return toThread(view)
    },
    block<T>(schema: `${string}@${number}`, data: T): string {
      return formatBoardBlock(schema, data)
    },
    tasks: {
      async create(
        channel: string,
        input: BoardTaskCreateInput,
      ): Promise<BoardMessage> {
        const assignee =
          input.for !== undefined
            ? await resolveProfileActor(board, input.for)
            : undefined
        const attachments = toVercelAttachments(input.attachments)
        const res = await board.tasks.create(channel, {
          text: input.text,
          ...(input.idempotencyKey !== undefined
            ? { id: input.idempotencyKey }
            : {}),
          ...(input.noSync !== undefined ? { noSync: input.noSync } : {}),
          ...(input.labels !== undefined
            ? { labels: { ...input.labels } }
            : {}),
          ...(attachments ? { attachments } : {}),
          ...(assignee !== undefined ? { for: assignee } : {}),
          ...(input.needs !== undefined ? { needs: [...input.needs] } : {}),
        })
        return toMessage(res.task)
      },
      async claim(
        target: string | BoardTaskClaimTarget,
        opts?: {
          readonly leaseSeconds?: number | undefined
          readonly signal?: AbortSignal | undefined
        },
      ): Promise<BoardClaim> {
        const claimed =
          typeof target === 'string'
            ? await board.tasks.claim(target, {
                ...(opts?.leaseSeconds !== undefined
                  ? { lease: opts.leaseSeconds }
                  : {}),
                ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
              })
            : await board.tasks.claim(
                {
                  channel: target.ready,
                  ...(target.labels !== undefined
                    ? { label: { ...target.labels } }
                    : {}),
                  ...(target.from !== undefined
                    ? { from: [...target.from] }
                    : {}),
                  ...(opts?.leaseSeconds !== undefined
                    ? { lease: opts.leaseSeconds }
                    : {}),
                },
                opts?.signal !== undefined
                  ? { signal: opts.signal }
                  : undefined,
              )
        if (!claimed) {
          throw new Error('No ready task available to claim.')
        }
        return toBoardClaim(claimed)
      },
      held(taskId: string, proof: BoardClaimProof): HeldBoardTask {
        return wrapHeldTask(taskId, board.tasks.held(taskId, proof))
      },
      async block(
        taskId: string,
        reason: string,
        opts?: { readonly kind?: string | undefined },
      ): Promise<void> {
        await board.tasks.block(
          taskId,
          reason,
          opts?.kind !== undefined ? { kind: opts.kind } : undefined,
        )
      },
      async unblock(taskId: string): Promise<void> {
        assertNotCanceling(
          readCollaborationThread(toThread(await board.thread(taskId))),
        )
        await board.tasks.unblock(taskId)
      },
      async assign(taskId: string, nextProfile: string | null): Promise<void> {
        if (nextProfile === null) {
          await board.tasks.assign(taskId, null)
          return
        }
        const actor = await resolveProfileActor(board, nextProfile)
        await board.tasks.assign(taskId, actor)
      },
      async reopen(taskId: string): Promise<void> {
        await board.tasks.reopen(taskId)
      },
      async cancel(taskId: string, reason?: string): Promise<void> {
        await board.tasks.cancel(taskId, reason ?? 'Canceled')
      },
    },
  }
}
