import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import type { Board } from '@vercel/board'
import {
  DESKTOP_SAME_USER_NARROWING_NOTICE,
  type DesktopLocalDecisionInput,
} from '@gladeai/glade-board-protocol/desktop'
import {
  createDesktopControlIpcClient,
  DesktopControlIpcError,
  type DesktopControlIpcClient,
} from './desktop-ipc.ts'

const DEFAULT_INSPECT_PORT = 4747
const BODY_LIMIT = 1024 * 1024
const ATTACHMENT_LIMIT = 25 * 1024 * 1024
const FORWARDED = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
]

const CSP = [
  "default-src 'none'",
  'img-src https: http://localhost:* http://127.0.0.1:* data: blob:',
  'media-src blob:',
  "style-src 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self' https:",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ')

const attr = (v: string) =>
  v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

function shellHtml(
  token: string,
  profile: unknown,
  desktopLocal: boolean,
): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="inspect-token" content="${attr(token)}">
<meta name="inspect-profile" content="${attr(JSON.stringify(profile ?? null))}">
<meta name="inspect-base" content="">
<meta name="inspect-desktop-local" content="${desktopLocal ? '1' : '0'}">
<title>board</title>
</head>
<body>
<div id="root"></div>
<script type="module" src="/app.js"></script>
</body>
</html>`
}

function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function sameSecret(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

function isRelativePath(p: string): boolean {
  let decoded: string
  try {
    decoded = decodeURIComponent(p)
  } catch {
    return true
  }
  return /(^|\/)\.\.?(\/|$)|\\/.test(decoded)
}

function readBody(
  req: IncomingMessage,
  limit: number,
): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request too large'))
        req.destroy()
      } else {
        chunks.push(chunk)
      }
    })
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))))
    req.on('error', reject)
  })
}

function sendText(
  res: ServerResponse,
  status: number,
  type: string,
  body: string,
  extra: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    ...extra,
  })
  res.end(body)
}

function listenOn(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening)
      reject(err)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve((server.address() as AddressInfo).port)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, '127.0.0.1')
  })
}

export interface DelegationInspectorOptions {
  readonly board: Board
  readonly port?: number
  readonly hosts?: readonly string[]
  readonly rootDir?: string | undefined
  readonly desktopControlSocketPath?: string | undefined
  /** Optional local desktop control IPC client override (used by tests). */
  readonly desktopControlClient?: DesktopControlIpcClient | undefined
  /** Override prebuilt bundle contents (used by tests). */
  readonly page?: string
}

export interface RunningDelegationInspector {
  readonly url: string
  readonly port: number
  close(): Promise<void>
}

interface RawRequestBoard {
  request(
    path: string,
    init: {
      as?: string | null
      method?: string
      headers?: Record<string, string>
      body?: Uint8Array<ArrayBuffer>
      signal?: AbortSignal
    },
  ): Promise<Response>
  me(): Promise<{ profile?: string | null; avatar?: string | null }>
}

/**
 * Load the prebuilt browser inspector bundle (`dist/inspector/app.js`) that
 * ships inside `@gladeai/glade-board` with `delegationProjector` wired
 * into `@vercel/board/inspector`'s `<App projectors={[delegationProjector]} />`.
 */
export async function loadPrebuiltInspectorBundle(): Promise<string> {
  const candidates = [
    new URL('./inspector/app.js', import.meta.url),
    new URL('../dist/inspector/app.js', import.meta.url),
  ]
  for (const candidate of candidates) {
    try {
      return await readFile(fileURLToPath(candidate), 'utf8')
    } catch {}
  }
  throw new Error(
    'Prebuilt inspector bundle (dist/inspector/app.js) not found; run `pnpm --filter @gladeai/glade-board build`.',
  )
}

/**
 * Start a local HTTP inspector server proxying to `options.board` and serving
 * the prebuilt delegation-projected inspector UI. Supports `--host` (e.g.
 * `board.localhost` under `locald`) with per-run `x-inspect-token` + origin
 * protection matching `@vercel/board`'s built-in inspector server.
 */
export async function startDelegationInspector(
  options: DelegationInspectorOptions,
): Promise<RunningDelegationInspector> {
  const rawBoard = options.board as unknown as RawRequestBoard
  const me = await rawBoard.me()
  const startedProfile =
    me.profile === null || me.profile === undefined
      ? null
      : me.avatar
        ? { name: me.profile, avatar: me.avatar }
        : me.profile
  const appJs = options.page ?? (await loadPrebuiltInspectorBundle())
  const token = randomBytes(24).toString('base64url')
  const allowed = new Set(
    (options.hosts ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean),
  )
  const streams = new Set<AbortController>()
  const desktopClient =
    options.desktopControlClient ??
    createDesktopControlIpcClient({
      rootDir: options.rootDir,
      socketPath: options.desktopControlSocketPath,
    })

  let hosts = new Set<string>()
  let proxied = new Set<string>()
  let origins = new Set<string>()
  let loopbackHosts = new Set<string>()
  let loopbackOrigins = new Set<string>()

  async function handleDesktopRoute(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    namedHost: string,
    isForwarded: boolean,
  ): Promise<void> {
    // RFC 0008 §Single-writer local confirmation: inspector-local confirmation
    // routes MUST accept requests strictly on non-forwarded loopback
    // (127.0.0.1:<port> / localhost:<port>), rejecting forwarded Host headers
    // and `--host` non-loopback bindings.
    if (
      isForwarded ||
      !loopbackHosts.has(namedHost) ||
      !isLoopbackRemoteAddress(req.socket.remoteAddress)
    ) {
      sendText(
        res,
        403,
        'application/json',
        JSON.stringify({
          error: {
            code: 'desktop_confirmation_loopback_only',
            message:
              'Desktop handoff confirmation is restricted to direct non-forwarded loopback (127.0.0.1 / localhost).',
          },
        }),
      )
      return
    }

    const reading = req.method === 'GET' || req.method === 'HEAD'
    if (
      !sameSecret(String(req.headers['x-inspect-token'] ?? ''), token) ||
      (!reading && !loopbackOrigins.has(String(req.headers.origin ?? '')))
    ) {
      sendText(
        res,
        403,
        'application/json',
        JSON.stringify({
          error: {
            code: 'forbidden',
            message:
              'Desktop handoff confirmation requires a valid loopback inspector token and origin.',
          },
        }),
      )
      return
    }

    try {
      if (req.method === 'GET' && url.pathname === '/desktop/inbox') {
        try {
          const inbox = await desktopClient.getInbox()
          sendText(
            res,
            200,
            'application/json',
            JSON.stringify({ available: true, ...inbox }),
          )
        } catch (err) {
          if (
            err instanceof DesktopControlIpcError &&
            err.code === 'broker_unavailable'
          ) {
            sendText(
              res,
              200,
              'application/json',
              JSON.stringify({
                available: false,
                narrowingNotice: DESKTOP_SAME_USER_NARROWING_NOTICE,
                grants: [],
                requests: [],
              }),
            )
            return
          }
          throw err
        }
        return
      }

      if (req.method === 'POST' && url.pathname === '/desktop/decisions') {
        const raw = await readBody(req, BODY_LIMIT)
        let parsed: Partial<DesktopLocalDecisionInput>
        try {
          parsed = JSON.parse(
            Buffer.from(raw).toString('utf8'),
          ) as Partial<DesktopLocalDecisionInput>
        } catch {
          sendText(
            res,
            400,
            'application/json',
            JSON.stringify({
              error: { code: 'invalid_json', message: 'Invalid JSON body.' },
            }),
          )
          return
        }
        const result = await desktopClient.submitDecision({
          requestMessageId: String(parsed.requestMessageId ?? ''),
          requestDigest: String(parsed.requestDigest ?? ''),
          brokerNonce: String(parsed.brokerNonce ?? ''),
          decision: parsed.decision as DesktopLocalDecisionInput['decision'],
          confirmationSurface: 'inspector-local',
          ...(typeof parsed.notes === 'string' ? { notes: parsed.notes } : {}),
          ...(parsed.remember !== undefined
            ? { remember: parsed.remember }
            : {}),
        })
        sendText(res, 200, 'application/json', JSON.stringify(result))
        return
      }

      const revokeMatch = /^\/desktop\/grants\/([^/]+)\/revoke$/.exec(
        url.pathname,
      )
      if (req.method === 'POST' && revokeMatch) {
        const grantId = decodeURIComponent(revokeMatch[1]!)
        const result = await desktopClient.revokeGrant(grantId)
        sendText(res, 200, 'application/json', JSON.stringify(result))
        return
      }

      const focusMatch = /^\/desktop\/grants\/([^/]+)\/focus$/.exec(
        url.pathname,
      )
      if (req.method === 'POST' && focusMatch) {
        const grantId = decodeURIComponent(focusMatch[1]!)
        const result = await desktopClient.focusGrant(grantId)
        sendText(res, 200, 'application/json', JSON.stringify(result))
        return
      }

      sendText(
        res,
        404,
        'application/json',
        JSON.stringify({
          error: {
            code: 'not_found',
            message: `Unknown desktop route ${url.pathname}`,
          },
        }),
      )
    } catch (err) {
      if (err instanceof DesktopControlIpcError) {
        sendText(
          res,
          err.statusCode,
          'application/json',
          JSON.stringify({
            error: { code: err.code, message: err.message },
          }),
        )
        return
      }
      sendText(
        res,
        502,
        'application/json',
        JSON.stringify({
          error: {
            code: 'desktop_ipc_error',
            message: err instanceof Error ? err.message : String(err),
          },
        }),
      )
    }
  }

  async function proxy(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const reading = req.method === 'GET' || req.method === 'HEAD'
    if (
      !sameSecret(String(req.headers['x-inspect-token'] ?? ''), token) ||
      (!reading && !origins.has(String(req.headers.origin ?? '')))
    ) {
      sendText(
        res,
        403,
        'application/json',
        JSON.stringify({
          error: {
            code: 'forbidden',
            message: 'the board is reachable only from the inspector page',
          },
        }),
      )
      return
    }
    const path = url.pathname.slice('/board'.length) || '/'
    if (isRelativePath(path)) {
      sendText(
        res,
        400,
        'application/json',
        JSON.stringify({
          error: { code: 'bad_path', message: 'no relative paths' },
        }),
      )
      return
    }
    const controller = new AbortController()
    streams.add(controller)
    res.on('close', () => controller.abort())
    try {
      const body = reading
        ? undefined
        : await readBody(
            req,
            path === '/attachments' ? ATTACHMENT_LIMIT : BODY_LIMIT,
          )
      const named = req.headers['x-board-profile']
      const as =
        typeof named === 'string' && named.trim() !== '' ? named.trim() : null
      const headers: Record<string, string> = {}
      for (const h of ['content-type', 'accept', 'x-board-filename']) {
        const val = req.headers[h]
        if (typeof val === 'string') headers[h] = val
      }
      const upstream = await rawBoard.request(`${path}${url.search}`, {
        as,
        method: req.method ?? 'GET',
        headers,
        ...(body ? { body } : {}),
        signal: controller.signal,
      })
      res.writeHead(upstream.status, {
        'content-type':
          upstream.headers.get('content-type') ?? 'application/json',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      if (upstream.body) {
        for await (const chunk of upstream.body) res.write(chunk)
      }
      res.end()
    } catch (err) {
      if (controller.signal.aborted || res.headersSent) {
        res.end()
        return
      }
      sendText(
        res,
        502,
        'application/json',
        JSON.stringify({
          error: {
            code: 'unreachable',
            message: `board proxy error: ${(err as Error).message}`,
          },
        }),
      )
    } finally {
      streams.delete(controller)
    }
  }

  const server = createServer((req, res) => {
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://inspector')
    } catch {
      sendText(res, 400, 'text/plain; charset=utf-8', 'bad request')
      return
    }
    const namedHost = String(req.headers.host ?? '').toLowerCase()
    const isForwarded = FORWARDED.some((h) => req.headers[h] !== undefined)
    if (!(isForwarded ? proxied : hosts).has(namedHost)) {
      sendText(res, 421, 'text/plain; charset=utf-8', 'wrong host')
      return
    }
    if (url.pathname === '/desktop' || url.pathname.startsWith('/desktop/')) {
      void handleDesktopRoute(req, res, url, namedHost, isForwarded).catch(
        () => {
          if (res.headersSent) res.end()
          else sendText(res, 500, 'text/plain; charset=utf-8', 'error')
        },
      )
      return
    }
    if (url.pathname === '/board' || url.pathname.startsWith('/board/')) {
      void proxy(req, res, url).catch(() => {
        if (res.headersSent) res.end()
        else sendText(res, 500, 'text/plain; charset=utf-8', 'error')
      })
      return
    }
    if (req.method !== 'GET') {
      sendText(res, 405, 'text/plain; charset=utf-8', 'method not allowed')
      return
    }
    if (url.pathname === '/app.js') {
      sendText(res, 200, 'text/javascript; charset=utf-8', appJs)
      return
    }
    const desktopLocal =
      !isForwarded &&
      loopbackHosts.has(namedHost) &&
      isLoopbackRemoteAddress(req.socket.remoteAddress)
    sendText(
      res,
      200,
      'text/html; charset=utf-8',
      shellHtml(token, startedProfile, desktopLocal),
      { 'content-security-policy': CSP },
    )
  })

  const requestedPort = options.port ?? DEFAULT_INSPECT_PORT
  let port: number
  try {
    port = await listenOn(server, requestedPort)
  } catch (err) {
    if (
      options.port === undefined &&
      (err as NodeJS.ErrnoException).code === 'EADDRINUSE'
    ) {
      port = await listenOn(server, 0)
    } else {
      throw err
    }
  }

  const own = [`127.0.0.1:${port}`, `localhost:${port}`]
  loopbackHosts = new Set(own)
  loopbackOrigins = new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
  ])
  hosts = new Set([...own, ...allowed])
  proxied = new Set([...allowed].filter((h) => !own.includes(h)))
  origins = new Set([
    ...loopbackOrigins,
    ...[...allowed].flatMap((h) => [`http://${h}`, `https://${h}`]),
  ])

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of streams) c.abort()
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}
