import {
  HttpError,
  type Backend,
  type Caller,
  type ProfileOption,
  type Protocol,
} from '@vercel/board'

interface ProxyRouteSpec {
  readonly method: 'GET' | 'POST'
  readonly path: string
}

const PROTOCOL_ROUTES: Readonly<Record<keyof Protocol, ProxyRouteSpec>> = {
  discovery: { method: 'GET', path: '/' },
  me: { method: 'GET', path: '/me' },
  inboxItems: { method: 'GET', path: '/me/inbox' },
  inboxEvents: { method: 'GET', path: '/me/inbox/events' },
  addInboxItem: { method: 'POST', path: '/me/inbox' },
  removeInboxItem: { method: 'POST', path: '/me/inbox/remove' },
  markInboxItem: { method: 'POST', path: '/me/inbox/read' },
  snoozeInboxItem: { method: 'POST', path: '/me/inbox/snooze' },
  follow: { method: 'POST', path: '/me/inbox/follow' },
  unfollow: { method: 'POST', path: '/me/inbox/unfollow' },
  follows: { method: 'GET', path: '/me/inbox/follows' },
  channels: { method: 'GET', path: '/channels' },
  createChannel: { method: 'POST', path: '/channels' },
  renameChannel: { method: 'POST', path: '/channels/rename' },
  actors: { method: 'GET', path: '/actors' },
  channelMessages: { method: 'GET', path: '/messages' },
  threads: { method: 'GET', path: '/threads' },
  message: { method: 'GET', path: '/messages/:id' },
  post: { method: 'POST', path: '/messages' },
  posted: { method: 'GET', path: '/posts/:id' },
  edit: { method: 'POST', path: '/messages/:id/edit' },
  delete: { method: 'POST', path: '/messages/:id/delete' },
  react: { method: 'POST', path: '/messages/:id/reactions' },
  label: { method: 'POST', path: '/messages/:id/labels' },
  schedule: { method: 'POST', path: '/schedules' },
  schedules: { method: 'GET', path: '/schedules' },
  cancelSchedule: { method: 'POST', path: '/schedules/:id/cancel' },
  createSync: { method: 'POST', path: '/syncs' },
  syncs: { method: 'GET', path: '/syncs' },
  removeSync: { method: 'POST', path: '/syncs/:id/remove' },
  tasks: { method: 'GET', path: '/tasks' },
  createTask: { method: 'POST', path: '/tasks' },
  createTasks: { method: 'POST', path: '/tasks/batch' },
  createdTasks: { method: 'GET', path: '/tasks/batch/:id' },
  claimReadyTask: { method: 'POST', path: '/tasks/claim' },
  claimTask: { method: 'POST', path: '/tasks/:id/claim' },
  renewTask: { method: 'POST', path: '/tasks/:id/renew' },
  releaseTask: { method: 'POST', path: '/tasks/:id/release' },
  completeTask: { method: 'POST', path: '/tasks/:id/complete' },
  failTask: { method: 'POST', path: '/tasks/:id/fail' },
  blockTask: { method: 'POST', path: '/tasks/:id/block' },
  unblockTask: { method: 'POST', path: '/tasks/:id/unblock' },
  reopenTask: { method: 'POST', path: '/tasks/:id/reopen' },
  assignTask: { method: 'POST', path: '/tasks/:id/assign' },
  setTaskNeeds: { method: 'POST', path: '/tasks/:id/needs' },
  cancelTask: { method: 'POST', path: '/tasks/:id/cancel' },
  grants: { method: 'GET', path: '/grants' },
  createGrant: { method: 'POST', path: '/grants' },
  createGrants: { method: 'POST', path: '/grants/batch' },
  updateGrant: { method: 'POST', path: '/grants/:id/update' },
  explain: { method: 'GET', path: '/grants/explain' },
  revokeGrant: { method: 'POST', path: '/grants/:id/revoke' },
  schemas: { method: 'GET', path: '/schemas' },
  schema: { method: 'GET', path: '/schemas/:id' },
  createSchema: { method: 'POST', path: '/schemas' },
  upload: { method: 'POST', path: '/attachments' },
  attachment: { method: 'GET', path: '/attachments/:id' },
  uploadStart: { method: 'POST', path: '/attachments/uploads' },
  uploadFinish: { method: 'POST', path: '/attachments/uploads/:id' },
  watchers: { method: 'GET', path: '/watchers' },
  register: { method: 'POST', path: '/watchers' },
  matches: { method: 'GET', path: '/watchers/matches' },
  ack: { method: 'POST', path: '/watchers/matches/:id/ack' },
  events: { method: 'GET', path: '/events' },
  typing: { method: 'POST', path: '/messages/:id/typing' },
  listTyping: { method: 'GET', path: '/typing' },
  readSource: { method: 'GET', path: '/sources/:key/read' },
  joinSource: { method: 'POST', path: '/sources/:key/join' },
  synced: { method: 'GET', path: '/messages/:id/sync' },
  linked: { method: 'GET', path: '/links' },
  syncImport: { method: 'POST', path: '/sync/imports' },
  syncReceipt: { method: 'POST', path: '/sync/receipts' },
  syncThread: { method: 'GET', path: '/sync/threads/:thread' },
  syncFind: { method: 'GET', path: '/sync/find' },
  syncCopies: { method: 'GET', path: '/sync/copies' },
  inboxPush: { method: 'POST', path: '/inbox/:key' },
  inboxNext: { method: 'GET', path: '/inbox/:key/next' },
  inboxAck: { method: 'POST', path: '/inbox/:key/:id/ack' },
  inbox: { method: 'GET', path: '/inbox/:key' },
}

function formatProfileHeader(
  profile: ProfileOption | undefined,
): string | null {
  if (!profile) return null
  if (typeof profile === 'string') return profile
  return profile.avatar
    ? `${profile.name}; avatar=${profile.avatar}`
    : profile.name
}

function buildQueryString(fields: Record<string, unknown>): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === false) continue
    if (key === 'label' && Array.isArray(value)) {
      for (const entry of value) {
        if (Array.isArray(entry)) {
          const [name, vals] = entry as [string, readonly string[] | null]
          params.append(
            'label',
            vals === null ? name : `${name}=${vals.join('|')}`,
          )
        } else {
          params.append('label', String(entry))
        }
      }
    } else if (Array.isArray(value)) {
      for (const item of value) params.append(key, String(item))
    } else {
      params.set(key, String(value))
    }
  }
  const encoded = params.toString()
  return encoded ? `?${encoded}` : ''
}

function parseAttachmentResponse(id: string, response: Response) {
  const disposition = response.headers.get('content-disposition') ?? ''
  const encoded = /filename\*=UTF-8''([^;]+)/.exec(disposition)?.[1]
  let name = 'file'
  if (encoded) {
    try {
      name = decodeURIComponent(encoded)
    } catch {
      name = 'file'
    }
  }
  return {
    attachment: {
      id,
      name,
      type: response.headers.get('content-type') ?? 'application/octet-stream',
      size: Number(response.headers.get('content-length') ?? 0),
    },
    data: response.body ?? new Uint8Array(),
  }
}

export interface InspectorProxyBackendOptions {
  readonly baseUrl: string
  readonly token: string
  readonly fetch?: typeof fetch
}

/**
 * Browser-safe `@vercel/board` `Backend` that speaks the Board HTTP protocol
 * directly to `glade-board inspect`'s `/board/*` proxy (`rawBoard.request`),
 * avoiding Vercel REST API URL rewriting and stray `?slug=...` query params.
 */
export function createInspectorProxyBackend(
  options: InspectorProxyBackendOptions,
): Backend {
  const remote = options.baseUrl.replace(/\/+$/, '')
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init))

  async function callMethod(
    methodName: keyof Protocol,
    caller: Caller,
    input: unknown,
    signal: AbortSignal,
  ): Promise<unknown> {
    if ('identity' in caller) {
      throw new HttpError(
        404,
        'not_found',
        'inspector proxy backend does not serve inbound requests',
      )
    }
    const spec = PROTOCOL_ROUTES[methodName]
    const fields: Record<string, unknown> =
      input && typeof input === 'object'
        ? { ...(input as Record<string, unknown>) }
        : {}
    const path = spec.path.replace(/:(\w+)/g, (_, name: string) => {
      const value = fields[name]
      delete fields[name]
      return encodeURIComponent(String(value))
    })

    const headers: Record<string, string> = {
      'x-inspect-token': options.token,
    }
    const profileHeader = formatProfileHeader(caller.profile)
    if (profileHeader) {
      headers['x-board-profile'] = profileHeader
    }

    let response: Response
    if (methodName === 'upload') {
      const uploadInput = input as {
        readonly data: Uint8Array
        readonly name: string | null
        readonly type: string | null
      }
      if (uploadInput.type) headers['content-type'] = uploadInput.type
      if (uploadInput.name !== null) {
        headers['x-board-filename'] = encodeURIComponent(uploadInput.name)
      }
      const bytes = new Uint8Array(
        uploadInput.data.buffer as ArrayBuffer,
        uploadInput.data.byteOffset,
        uploadInput.data.byteLength,
      )
      response = await doFetch(`${remote}${path}`, {
        method: 'POST',
        headers,
        body: bytes,
        signal,
      })
    } else if (spec.method === 'GET') {
      response = await doFetch(`${remote}${path}${buildQueryString(fields)}`, {
        method: 'GET',
        headers,
        signal,
      })
    } else {
      headers['content-type'] = 'application/json'
      response = await doFetch(`${remote}${path}`, {
        method: spec.method,
        headers,
        body: JSON.stringify(fields),
        signal,
      })
    }

    if (!response.ok) {
      interface ProxyErrorPayload {
        readonly error?: {
          readonly code?: string
          readonly message?: string
          readonly hint?: string
        }
      }
      let payload: ProxyErrorPayload | null = null
      try {
        payload = (await response.json()) as ProxyErrorPayload
      } catch {
        payload = null
      }
      const message =
        payload?.error?.message ?? `inspector proxy answered ${response.status}`
      const code = payload?.error?.code ?? 'error'
      throw new HttpError(
        response.status,
        code,
        message,
        typeof payload?.error?.hint === 'string'
          ? { hint: payload.error.hint }
          : undefined,
      )
    }

    if (methodName === 'attachment') {
      return parseAttachmentResponse(
        String((input as { readonly id?: unknown })?.id ?? ''),
        response,
      )
    }
    return response.json()
  }

  const methods: Record<string, unknown> = {
    routes: [],
    keeps: false,
    settlesMentions: true,
    bind: () => undefined,
  }
  for (const name of Object.keys(PROTOCOL_ROUTES) as (keyof Protocol)[]) {
    methods[name] = (caller: Caller, input: unknown, signal: AbortSignal) =>
      callMethod(name, caller, input, signal)
  }

  return methods as unknown as Backend
}
