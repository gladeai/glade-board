import type {
  Board as VercelBoard,
  ClaimedTask,
  MessageView,
  TaskView,
  ThreadView,
} from '@vercel/board'
import {
  formatBoardBlock,
  type BoardAuthor,
  type BoardBlock,
  type BoardClaim,
  type BoardHandle,
  type BoardMessage,
  type BoardMessageInput,
  type BoardTaskClaimTarget,
  type BoardTaskCreateInput,
  type BoardTaskState,
  type BoardTaskStatus,
  type BoardThread,
} from '@gladeai/agent-plugins/board'
import { COLLABORATION_BOARD_SCHEMAS } from '@gladeai/agent-plugins/collaboration'

function toAuthor(message: MessageView): BoardAuthor {
  const by = message.by as {
    readonly principal?: string | undefined
    readonly actor?: string | undefined
    readonly profile?: string | null | undefined
  }
  const principal = by.principal ?? by.actor ?? 'unknown'
  const profile =
    typeof by.profile === 'string' && by.profile.length > 0
      ? by.profile
      : principal.startsWith('board:client:')
        ? principal.slice('board:client:'.length)
        : undefined
  return {
    principal,
    profile,
  }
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

function toMessage(message: MessageView): BoardMessage {
  return {
    id: message.id,
    channel: message.channel,
    re: message.re,
    text: message.text,
    by: toAuthor(message),
    noSync: Boolean(message.noSync),
    labels: { ...message.labels },
    blocks: toBlocks(message),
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

function toThread(view: ThreadView): BoardThread {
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

/**
 * Register all five `glade.*@1` collaboration schemas on a `@vercel/board`
 * instance. Idempotent: existing identical definitions are left untouched.
 */
export async function ensureCollaborationSchemas(
  board: VercelBoard,
): Promise<void> {
  for (const def of COLLABORATION_BOARD_SCHEMAS) {
    const { name, version } = splitSchemaId(def.schema)
    await board.createSchema({
      name,
      version,
      description: def.description,
      schema: def.jsonSchema as Record<string, unknown>,
    })
  }
}

export interface VercelBoardAdapterOptions {
  readonly profile?: string | undefined
  readonly claims?: Map<string, ClaimedTask> | undefined
}

async function resolveProfileActor(
  board: VercelBoard,
  profile: string,
): Promise<string | null> {
  if (profile.includes('+') || profile.includes(':')) {
    return profile
  }
  const me = await board.me()
  // In-process deployment handles (`board:client`) distinguish profiles via
  // `board:client:<profile>` rather than user-owned `<principal>+<profile>`,
  // so `for: <principal>+<profile>` would reject `board.as(profile)` claims.
  if (me.kind === 'deployment' && me.principal === 'board:client') {
    return null
  }
  return `${me.principal}+${profile}`
}

/**
 * Project a `@vercel/board` handle (hosted Vercel API, local `vb serve`, or
 * in-process `local({ memory: true })`) onto `@gladeai/agent-plugins/board`'s
 * `BoardHandle` contract.
 *
 * Tracks active fenced `ClaimedTask` handles per `(profile, taskId)` so
 * callers can invoke `tasks.renew`, `tasks.release`, `tasks.block`,
 * `tasks.complete`, and `tasks.fail` cleanly by task ID.
 */
export function createVercelBoardHandle(
  rootBoard: VercelBoard,
  options: VercelBoardAdapterOptions = {},
): BoardHandle {
  const profile = options.profile
  const board = profile ? rootBoard.as(profile) : rootBoard
  const claims = options.claims ?? new Map<string, ClaimedTask>()
  const claimKey = (taskId: string) => `${profile ?? ''}:${taskId}`

  function requireClaim(taskId: string): ClaimedTask {
    const held = claims.get(claimKey(taskId))
    if (!held) {
      throw new Error(
        `No active claim held for task "${taskId}" under profile "${profile ?? '(default)'}".`,
      )
    }
    return held
  }

  return {
    profile,
    as(nextProfile: string): BoardHandle {
      return createVercelBoardHandle(rootBoard, {
        profile: nextProfile,
        claims,
      })
    },
    async post(
      channel: string,
      input: BoardMessageInput,
    ): Promise<BoardMessage> {
      const res = await board.post(channel, {
        text: input.text,
        ...(input.idempotencyKey !== undefined
          ? { id: input.idempotencyKey }
          : {}),
        ...(input.noSync !== undefined ? { noSync: input.noSync } : {}),
        ...(input.labels !== undefined ? { labels: { ...input.labels } } : {}),
      })
      return toMessage(res)
    },
    async reply(
      threadId: string,
      input: BoardMessageInput,
    ): Promise<BoardMessage> {
      const res = await board.reply(threadId, {
        text: input.text,
        ...(input.idempotencyKey !== undefined
          ? { id: input.idempotencyKey }
          : {}),
        ...(input.noSync !== undefined ? { noSync: input.noSync } : {}),
        ...(input.labels !== undefined ? { labels: { ...input.labels } } : {}),
      })
      return toMessage(res)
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
        const res = await board.tasks.create(channel, {
          text: input.text,
          ...(input.idempotencyKey !== undefined
            ? { id: input.idempotencyKey }
            : {}),
          ...(input.noSync !== undefined ? { noSync: input.noSync } : {}),
          ...(input.labels !== undefined
            ? { labels: { ...input.labels } }
            : {}),
          ...(assignee !== undefined && assignee !== null
            ? { for: assignee }
            : {}),
          ...(input.needs !== undefined ? { needs: [...input.needs] } : {}),
        })
        return toMessage(res.task)
      },
      async claim(
        target: string | BoardTaskClaimTarget,
        opts?: { readonly leaseSeconds?: number | undefined },
      ): Promise<BoardClaim> {
        const claimed =
          typeof target === 'string'
            ? await board.tasks.claim(
                target,
                opts?.leaseSeconds !== undefined
                  ? { lease: opts.leaseSeconds }
                  : undefined,
              )
            : await board.tasks.claim({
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
              })
        if (!claimed) {
          throw new Error('No ready task available to claim.')
        }
        const taskId = claimed.task.id
        claims.set(claimKey(taskId), claimed)
        return {
          taskId,
          epoch: claimed.epoch,
          expiresAt: claimed.until,
        }
      },
      async renew(taskId: string): Promise<void> {
        const held = requireClaim(taskId)
        const renewed = await held.renew()
        claims.set(claimKey(taskId), renewed)
      },
      async release(taskId: string): Promise<void> {
        const held = requireClaim(taskId)
        await held.release()
        claims.delete(claimKey(taskId))
      },
      async block(
        taskId: string,
        reason: string,
        opts?: { readonly kind?: string | undefined },
      ): Promise<void> {
        const held = claims.get(claimKey(taskId))
        if (held) {
          await held.block(
            reason,
            opts?.kind !== undefined ? { kind: opts.kind } : undefined,
          )
          claims.delete(claimKey(taskId))
        } else {
          await board.tasks.block(
            taskId,
            reason,
            opts?.kind !== undefined ? { kind: opts.kind } : undefined,
          )
        }
      },
      async unblock(taskId: string): Promise<void> {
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
      async complete(taskId: string, result?: string): Promise<void> {
        const held = requireClaim(taskId)
        await held.complete(result)
        claims.delete(claimKey(taskId))
      },
      async fail(taskId: string, reason: string): Promise<void> {
        const held = requireClaim(taskId)
        await held.fail(reason)
        claims.delete(claimKey(taskId))
      },
      async reopen(taskId: string): Promise<void> {
        await board.tasks.reopen(taskId)
      },
      async cancel(taskId: string, reason?: string): Promise<void> {
        await board.tasks.cancel(taskId, reason ?? 'Canceled')
        claims.delete(claimKey(taskId))
      },
    },
  }
}
