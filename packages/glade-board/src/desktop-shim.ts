import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, rm } from 'node:fs/promises'
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import {
  DESKTOP_CONTROL_CHANNEL,
  DESKTOP_MAX_WAIT_SLICE_MS,
  DESKTOP_MIN_WAIT_SLICE_MS,
  DESKTOP_REQUEST_TTL_MS,
  DESKTOP_SAME_USER_NARROWING_NOTICE,
  desktopAttemptKey,
  formatDesktopRequestBlock,
  type DesktopGrantEndReason,
  type DesktopMcpToolDefinition,
  type DesktopMcpToolResult,
  type GladeDesktopRequestV1,
  type HandoffPostcondition,
} from '@gladeai/glade-board-protocol/desktop'
import type { DesktopHandoffControlHub } from './desktop-ipc.ts'
import { resolveLocalBoardPaths } from './local.ts'

export const DESKTOP_MCP_SERVER_NAME = 'glade-desktop'
export const DESKTOP_ATTEMPT_TOKEN_ENV = 'GLADE_DESKTOP_ATTEMPT_TOKEN'
export const DESKTOP_SHIM_SOCKET_ENV = 'GLADE_DESKTOP_SHIM_SOCKET'

const MAX_SHIM_BODY_BYTES = 1024 * 1024

export const STATIC_BROWSER_TOOL_DEFINITIONS: readonly DesktopMcpToolDefinition[] =
  Object.freeze([
    {
      name: 'browser_navigate',
      description:
        'Navigate the active origin-scoped browser tab to an allowlisted URL.',
      inputSchema: {
        type: 'object',
        required: ['url'],
        properties: {
          url: { type: 'string', description: 'Target URL to navigate to.' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'browser_navigate_back',
      description: 'Navigate back in the active browser tab history.',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: 'browser_snapshot',
      description:
        'Capture an accessibility tree snapshot of the current page with generation-bound element refs.',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string' },
          depth: { type: 'number' },
          boxes: { type: 'boolean' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'browser_take_screenshot',
      description: 'Capture a screenshot of the current page or element.',
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['png', 'jpeg', 'webp'] },
          fullPage: { type: 'boolean' },
          element: { type: 'string' },
          target: { type: 'string' },
          scale: { type: 'string', enum: ['css', 'device'] },
          omitBackground: { type: 'boolean' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'browser_click',
      description:
        'Click an element identified by a generation-bound target ref.',
      inputSchema: {
        type: 'object',
        required: ['target'],
        properties: {
          element: { type: 'string' },
          target: { type: 'string' },
          doubleClick: { type: 'boolean' },
          button: { type: 'string', enum: ['left', 'right', 'middle'] },
          modifiers: {
            type: 'array',
            items: {
              type: 'string',
              enum: ['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'],
            },
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'browser_hover',
      description:
        'Hover over an element identified by a generation-bound target ref.',
      inputSchema: {
        type: 'object',
        required: ['target'],
        properties: {
          element: { type: 'string' },
          target: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'browser_type',
      description: 'Type text into an editable element.',
      inputSchema: {
        type: 'object',
        required: ['target', 'text'],
        properties: {
          element: { type: 'string' },
          target: { type: 'string' },
          text: { type: 'string' },
          submit: { type: 'boolean' },
          slowly: { type: 'boolean' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'browser_fill_form',
      description:
        'Fill multiple form fields using generation-bound target refs.',
      inputSchema: {
        type: 'object',
        required: ['fields'],
        properties: {
          fields: {
            type: 'array',
            items: {
              type: 'object',
              required: ['name', 'type', 'target', 'value'],
              properties: {
                element: { type: 'string' },
                name: { type: 'string' },
                type: {
                  type: 'string',
                  enum: ['textbox', 'checkbox', 'radio', 'combobox', 'slider'],
                },
                target: { type: 'string' },
                value: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'browser_select_option',
      description: 'Select option(s) in a dropdown element.',
      inputSchema: {
        type: 'object',
        required: ['target', 'values'],
        properties: {
          element: { type: 'string' },
          target: { type: 'string' },
          values: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'browser_drag',
      description:
        'Drag from one generation-bound element target ref to another.',
      inputSchema: {
        type: 'object',
        required: ['startTarget', 'endTarget'],
        properties: {
          startElement: { type: 'string' },
          startTarget: { type: 'string' },
          endElement: { type: 'string' },
          endTarget: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'browser_press_key',
      description: 'Press a keyboard key.',
      inputSchema: {
        type: 'object',
        required: ['key'],
        properties: {
          key: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'browser_wait_for',
      description: 'Wait for text to appear/disappear or for a brief duration.',
      inputSchema: {
        type: 'object',
        properties: {
          time: { type: 'number' },
          text: { type: 'string' },
          textGone: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'browser_handle_dialog',
      description: 'Accept or dismiss an active browser dialog.',
      inputSchema: {
        type: 'object',
        required: ['accept'],
        properties: {
          accept: { type: 'boolean' },
          promptText: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'browser_resize',
      description: 'Resize the browser viewport.',
      inputSchema: {
        type: 'object',
        required: ['width', 'height'],
        properties: {
          width: { type: 'number' },
          height: { type: 'number' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'browser_tabs',
      description:
        'List, select, close, or open tabs within the active context.',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['list', 'new', 'close', 'select'] },
          index: { type: 'number' },
          url: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'browser_find',
      description:
        'Search the page snapshot by literal text or regex (provide exactly one of text or regex).',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          regex: { type: 'string' },
          maxResults: { type: 'number' },
        },
        additionalProperties: false,
      },
    },
  ])

export const DESKTOP_CONTROL_TOOL_DEFINITIONS: readonly DesktopMcpToolDefinition[] =
  Object.freeze([
    {
      name: 'desktop_request',
      description:
        'Request local human confirmation in Workbench (or `glade-board handoff`) for browser origin access (`kind: "expand"`) or a blind human handoff (`kind: "handoff"`, e.g. SSO, MFA, passkey, or Touch ID). Waits up to `waitSeconds` (default 25s, max 30s) so quick approvals return `{ status: "satisfied", requestId }` in one call. If it returns `{ status: "pending", requestId }`, immediately call `desktop_wait(requestId, timeoutSeconds: 30)` in a loop until a terminal status arrives — do not end your turn asking the user to reply in chat.',
      inputSchema: {
        type: 'object',
        required: ['kind', 'reason'],
        properties: {
          kind: {
            type: 'string',
            enum: ['handoff', 'expand'],
            description:
              '"expand" requests initial or additional canonical origins; "handoff" freezes agent browser tools so the human can sign in locally and click Resume.',
          },
          reason: {
            type: 'string',
            description:
              'Short, clear explanation of why browser access or sign-in is needed (shown as an unverified agent note in the confirmation UI).',
          },
          addOrigins: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Canonical scheme://host[:port] origins requested when kind is "expand".',
          },
          postcondition: {
            type: 'object',
            description:
              'Required for kind="handoff": broker-verified landing predicate inside allowedOrigins.',
            properties: {
              type: {
                type: 'string',
                enum: ['url_matches', 'origin_matches'],
              },
              pattern: { type: 'string' },
              origin: { type: 'string' },
            },
          },
          autoNavigateUrl: {
            type: 'string',
            description:
              'Optional URL for provenance-gated human handoff navigation (only honored for broker-verified 3xx redirects or configured handoff_origins).',
          },
          ttlSeconds: {
            type: 'number',
            description:
              'Optional request TTL in seconds (capped at 300 seconds / 5 minutes).',
          },
          waitSeconds: {
            type: 'number',
            description:
              'Optional initial bounded wait in seconds before returning (default 25, clamped to 0–30; pass 0 to return immediately without waiting).',
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'desktop_wait',
      description:
        'Continue waiting on a pending `desktop_request` in bounded 5–30 second slices. Keep calling in a loop while `{ status: "pending" }` until a terminal status (`satisfied`, `declined`, `revoked`, `timeout`, `lease_lost`) arrives — do not yield your turn waiting for a chat reply. Returns only `{ status }` (plus `retryAfterMs` while pending) without exposing intermediate browser state during a handoff.',
      inputSchema: {
        type: 'object',
        required: ['requestId'],
        properties: {
          requestId: { type: 'string' },
          timeoutSeconds: {
            type: 'number',
            description:
              'Bounded long-poll slice duration in seconds (default 30, clamped to 5–30s).',
          },
        },
        additionalProperties: false,
      },
    },
    {
      name: 'desktop_cancel',
      description:
        'Cancel a pending `desktop_request` by `requestId`, or close the active browser grant (`scope: "grant"` or `grantId`). Interactive chats should call `desktop_cancel({ scope: "grant" })` once a browser task is finished so Chrome closes cleanly.',
      inputSchema: {
        type: 'object',
        properties: {
          requestId: { type: 'string' },
          grantId: { type: 'string' },
          scope: { type: 'string', enum: ['grant'] },
        },
        additionalProperties: false,
      },
    },
  ])

const BROWSER_TOOL_NAMES = new Set<string>(
  STATIC_BROWSER_TOOL_DEFINITIONS.map((t) => t.name),
)

export interface DesktopAttemptShimRegistration {
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly leaseEpoch: number
  readonly project: string
  readonly colleague: string
  /**
   * Optional single-writer Board poster for recording `glade-desktop.request@1`
   * frames on `desktop/control`. Returns the published Board message ID.
   */
  readonly postRequestFrame?:
    | ((input: {
        readonly channel: typeof DESKTOP_CONTROL_CHANNEL
        readonly text: string
        readonly idempotencyKey: string
        readonly noSync: true
      }) => Promise<{ readonly id: string }>)
    | undefined
}

export interface DesktopAttemptShimLease {
  readonly attemptKey: string
  readonly attemptToken: string
  readonly socketPath: string
  readonly fenceSync: (reason: DesktopGrantEndReason) => void
  readonly unregister: () => void
}

interface InternalShimBinding {
  readonly attemptKey: string
  readonly attemptToken: string
  readonly registration: DesktopAttemptShimRegistration
  fencedReason: DesktopGrantEndReason | null
  unregistered: boolean
  requestSeq: number
}

function sameSecret(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  return ba.length === bb.length && timingSafeEqual(ba, bb)
}

/**
 * Resolve the user-private local shim IPC endpoint (strictly separate from the
 * human confirmation control socket):
 * - Unix: mode-0600 Unix domain socket under `<rootDir>/desktop/shim.sock`
 *   (falling back to a short hashed path in `tmpdir()` when `sun_path` would
 *   exceed macOS's 104-byte limit).
 * - Windows: per-home named pipe `\\.\pipe\glade-board-desktop-shim-<hash>`.
 */
export function resolveDesktopShimSocketPath(options?: {
  readonly rootDir?: string | undefined
  readonly socketPath?: string | undefined
}): string {
  const explicit =
    options?.socketPath?.trim() || process.env[DESKTOP_SHIM_SOCKET_ENV]?.trim()
  if (explicit) return explicit

  const { rootDir } = resolveLocalBoardPaths(options?.rootDir)
  if (process.platform === 'win32') {
    const hash = createHash('sha256').update(rootDir).digest('hex').slice(0, 16)
    return `\\\\.\\pipe\\glade-board-desktop-shim-${hash}`
  }

  const candidate = join(rootDir, 'desktop', 'shim.sock')
  if (Buffer.byteLength(candidate, 'utf8') <= 96) {
    return candidate
  }
  const hash = createHash('sha256').update(rootDir).digest('hex').slice(0, 16)
  return join(tmpdir(), `glade-dshim-${hash}.sock`)
}

function probeUnixSocketActive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = netConnect({ path: socketPath })
    const timer = setTimeout(() => {
      sock.destroy()
      resolve(false)
    }, 300)
    sock.once('connect', () => {
      clearTimeout(timer)
      sock.destroy()
      resolve(true)
    })
    sock.once('error', () => {
      clearTimeout(timer)
      resolve(false)
    })
  })
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_SHIM_BODY_BYTES) {
      throw new Error('Request body too large.')
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload, 'utf8'),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

function toolJsonResult(
  payload: unknown,
  isError = false,
): DesktopMcpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...(isError ? { isError: true } : {}),
  }
}

function parseHandoffPostcondition(raw: unknown): HandoffPostcondition | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  if (
    rec.type === 'url_matches' &&
    typeof rec.pattern === 'string' &&
    rec.pattern.trim().length > 0
  ) {
    return { type: 'url_matches', pattern: rec.pattern.trim() }
  }
  if (
    rec.type === 'origin_matches' &&
    typeof rec.origin === 'string' &&
    rec.origin.trim().length > 0
  ) {
    return { type: 'origin_matches', origin: rec.origin.trim() }
  }
  return null
}

export interface DesktopAttemptBridgeServer {
  readonly socketPath: string
  registerAttemptBinding(
    registration: DesktopAttemptShimRegistration,
  ): DesktopAttemptShimLease
  close(): Promise<void>
}

export interface StartDesktopAttemptBridgeServerOptions {
  readonly hub: DesktopHandoffControlHub
  readonly rootDir?: string | undefined
  readonly socketPath?: string | undefined
}

/**
 * Start the mode-0600 supervisor-hosted bridge server that authenticates thin
 * per-attempt stdio MCP shims via `GLADE_DESKTOP_ATTEMPT_TOKEN`.
 *
 * Strictly exposes only worker-facing browser tools and `desktop_request` /
 * `desktop_wait` / `desktop_cancel` — never human approval, resume, inbox, or
 * owner Board credentials.
 */
export async function startDesktopAttemptBridgeServer(
  options: StartDesktopAttemptBridgeServerOptions,
): Promise<DesktopAttemptBridgeServer> {
  const socketPath = resolveDesktopShimSocketPath({
    rootDir: options.rootDir,
    socketPath: options.socketPath,
  })

  if (process.platform !== 'win32') {
    await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 })
    const alive = await probeUnixSocketActive(socketPath)
    if (alive) {
      throw new Error(
        `Desktop shim IPC socket "${socketPath}" is already actively served by another supervisor process.`,
      )
    }
    await rm(socketPath, { force: true }).catch(() => {})
  }

  const bindings = new Map<string, InternalShimBinding>()

  const authenticate = (req: IncomingMessage): InternalShimBinding | null => {
    const auth = req.headers.authorization
    if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return null
    const token = auth.slice('Bearer '.length).trim()
    if (!token) return null
    for (const binding of bindings.values()) {
      if (!binding.unregistered && sameSecret(binding.attemptToken, token)) {
        return binding
      }
    }
    return null
  }

  const handleToolsList = async (
    binding: InternalShimBinding,
  ): Promise<{ readonly tools: readonly DesktopMcpToolDefinition[] }> => {
    const state = options.hub.getAttemptSessionState(binding.attemptKey)
    let browserTools: readonly DesktopMcpToolDefinition[] =
      STATIC_BROWSER_TOOL_DEFINITIONS
    if (
      binding.fencedReason === null &&
      !state.fencedReason &&
      !state.humanRevoked &&
      state.activeGrant &&
      !state.activeGrant.revoked &&
      state.activeGrant.session.state() === 'ready'
    ) {
      try {
        const live = await state.activeGrant.session.listTools()
        if (live.length > 0) {
          const liveByName = new Map(live.map((t) => [t.name, t]))
          browserTools = STATIC_BROWSER_TOOL_DEFINITIONS.map(
            (fallback) => liveByName.get(fallback.name) ?? fallback,
          )
        }
      } catch {
        // Fall back to static tool schemas so tools/list remains stable.
      }
    }
    return {
      tools: [...browserTools, ...DESKTOP_CONTROL_TOOL_DEFINITIONS],
    }
  }

  const handleDesktopRequest = async (
    binding: InternalShimBinding,
    args: Record<string, unknown>,
  ): Promise<DesktopMcpToolResult> => {
    const state = options.hub.getAttemptSessionState(binding.attemptKey)
    const fenced = binding.fencedReason ?? state.fencedReason
    if (fenced) {
      return toolJsonResult(
        {
          error: fenced === 'lease_lost' ? 'lease_lost' : 'grant_revoked',
          status: fenced === 'lease_lost' ? 'lease_lost' : 'revoked',
          reason: `Attempt desktop access ended (${fenced}).`,
        },
        true,
      )
    }
    if (state.humanRevoked) {
      return toolJsonResult(
        {
          error: 'grant_revoked',
          status: 'revoked',
          reason:
            'Desktop authority was revoked by the human for this attempt; no further requests are permitted.',
        },
        true,
      )
    }

    const kind = typeof args.kind === 'string' ? args.kind : ''
    if (kind !== 'handoff' && kind !== 'expand') {
      return toolJsonResult(
        {
          error: 'surface_unsupported',
          status: 'declined',
          reason: `Request kind "${kind || '(missing)'}" is not supported in v1 browser-only broker.`,
        },
        true,
      )
    }
    const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
    if (!reason) {
      return toolJsonResult(
        {
          error: 'invalid_request',
          status: 'declined',
          reason: 'desktop_request requires a non-empty reason.',
        },
        true,
      )
    }

    let addOrigins: string[] | undefined
    let postcondition: HandoffPostcondition | undefined
    const autoNavigateUrl =
      typeof args.autoNavigateUrl === 'string' &&
      args.autoNavigateUrl.trim().length > 0
        ? args.autoNavigateUrl.trim()
        : undefined

    if (kind === 'expand') {
      if (
        !Array.isArray(args.addOrigins) ||
        args.addOrigins.length === 0 ||
        !args.addOrigins.every((o) => typeof o === 'string')
      ) {
        return toolJsonResult(
          {
            error: 'invalid_request',
            status: 'declined',
            reason:
              'desktop_request(kind: "expand") requires a non-empty addOrigins array.',
          },
          true,
        )
      }
      addOrigins = args.addOrigins as string[]
    } else {
      if (!state.activeGrant || state.activeGrant.revoked) {
        return toolJsonResult(
          {
            error: 'no_active_grant',
            status: 'declined',
            reason:
              'Cannot start a human handoff without an active browser grant. Request an origin grant with desktop_request(kind: "expand") first.',
          },
          true,
        )
      }
      const parsed = parseHandoffPostcondition(args.postcondition)
      if (!parsed) {
        return toolJsonResult(
          {
            error: 'invalid_request',
            status: 'declined',
            reason:
              'desktop_request(kind: "handoff") requires a valid postcondition ({ type: "url_matches", pattern } or { type: "origin_matches", origin }).',
          },
          true,
        )
      }
      postcondition = parsed
    }

    const ttlRaw =
      typeof args.ttlSeconds === 'number' && Number.isFinite(args.ttlSeconds)
        ? Math.floor(args.ttlSeconds * 1000)
        : DESKTOP_REQUEST_TTL_MS
    const ttlMs = Math.max(1_000, Math.min(DESKTOP_REQUEST_TTL_MS, ttlRaw))
    const nowMs = Date.now()
    binding.requestSeq += 1
    const requestId = `dreq-${binding.registration.attemptId}-${String(binding.requestSeq)}-${randomBytes(4).toString('hex')}`

    const requestFrame: GladeDesktopRequestV1 = {
      threadId: binding.registration.threadId,
      assignmentId: binding.registration.assignmentId,
      attemptId: binding.registration.attemptId,
      leaseEpoch: binding.registration.leaseEpoch,
      requestId,
      kind,
      surface: 'browser-origin',
      reason,
      ...(addOrigins ? { addOrigins } : {}),
      ...(postcondition ? { postcondition } : {}),
      requestedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + ttlMs).toISOString(),
    }

    let requestMessageId = `local-req-${requestId}`
    if (binding.registration.postRequestFrame) {
      try {
        const posted = await binding.registration.postRequestFrame({
          channel: DESKTOP_CONTROL_CHANNEL,
          text: formatDesktopRequestBlock(requestFrame),
          idempotencyKey: `desktop-req:${binding.registration.assignmentId}:${binding.registration.attemptId}:${requestId}`,
          noSync: true,
        })
        if (typeof posted?.id === 'string' && posted.id.length > 0) {
          requestMessageId = posted.id
        }
      } catch {
        // Keep local request id so transient Board network glitches never
        // block local confirmation; decision/grant audit still flows through WAL.
      }
    }

    const submitted = await options.hub.submitAgentRequest({
      requestMessageId,
      request: requestFrame,
    })
    if (submitted.status !== 'pending') {
      return toolJsonResult(
        {
          status: submitted.status,
          reason: submitted.reason,
        },
        true,
      )
    }

    if (kind === 'handoff' && state.activeGrant && !state.activeGrant.revoked) {
      try {
        await state.activeGrant.session.beginHandoff(
          autoNavigateUrl ? { autoNavigateUrl } : undefined,
        )
      } catch (err) {
        await options.hub.cancelAgentTarget(binding.attemptKey, {
          requestId: submitted.requestId,
        })
        return toolJsonResult(
          {
            error: 'handoff_begin_failed',
            status: 'declined',
            reason: err instanceof Error ? err.message : String(err),
          },
          true,
        )
      }
    }

    const DEFAULT_REQUEST_WAIT_MS = 25_000
    const rawWaitSeconds =
      typeof args.waitSeconds === 'number' && Number.isFinite(args.waitSeconds)
        ? args.waitSeconds
        : DEFAULT_REQUEST_WAIT_MS / 1000
    const waitMs =
      rawWaitSeconds <= 0
        ? 0
        : Math.min(DESKTOP_MAX_WAIT_SLICE_MS, Math.floor(rawWaitSeconds * 1000))

    if (waitMs > 0) {
      const waitResult = await options.hub.waitForRequest(
        binding.attemptKey,
        submitted.requestId,
        waitMs,
        { minWaitMs: 50 },
      )
      if (waitResult.status === 'pending') {
        return toolJsonResult({
          status: 'pending',
          requestId: submitted.requestId,
          retryAfterMs: waitResult.retryAfterMs,
          narrowingNotice: DESKTOP_SAME_USER_NARROWING_NOTICE,
        })
      }
      // Preserve RFC 0008 blind handoff invariant: never include page state.
      if (kind === 'handoff') {
        return toolJsonResult({
          status: waitResult.status,
          requestId: submitted.requestId,
        })
      }
      return toolJsonResult({
        status: waitResult.status,
        requestId: submitted.requestId,
        narrowingNotice: DESKTOP_SAME_USER_NARROWING_NOTICE,
      })
    }

    return toolJsonResult({
      status: 'pending',
      requestId: submitted.requestId,
      narrowingNotice: DESKTOP_SAME_USER_NARROWING_NOTICE,
    })
  }

  const handleDesktopWait = async (
    binding: InternalShimBinding,
    args: Record<string, unknown>,
  ): Promise<DesktopMcpToolResult> => {
    const requestId =
      typeof args.requestId === 'string' ? args.requestId.trim() : ''
    if (!requestId) {
      return toolJsonResult({ status: 'declined' }, true)
    }
    const timeoutMs =
      typeof args.timeoutSeconds === 'number' &&
      Number.isFinite(args.timeoutSeconds)
        ? Math.max(
            DESKTOP_MIN_WAIT_SLICE_MS,
            Math.min(
              DESKTOP_MAX_WAIT_SLICE_MS,
              Math.floor(args.timeoutSeconds * 1000),
            ),
          )
        : undefined
    const res = await options.hub.waitForRequest(
      binding.attemptKey,
      requestId,
      timeoutMs,
    )
    // RFC 0008 blind handoff invariant: return ONLY `{ status }` (plus
    // `retryAfterMs` while pending) — never expose intermediate URLs, titles,
    // cookies, console logs, or DOM text from the suspended window.
    if (res.status === 'pending') {
      return toolJsonResult({
        status: 'pending',
        retryAfterMs: res.retryAfterMs,
      })
    }
    return toolJsonResult({ status: res.status })
  }

  const handleDesktopCancel = async (
    binding: InternalShimBinding,
    args: Record<string, unknown>,
  ): Promise<DesktopMcpToolResult> => {
    if (typeof args.requestId === 'string' && args.requestId.trim()) {
      const res = await options.hub.cancelAgentTarget(binding.attemptKey, {
        requestId: args.requestId.trim(),
      })
      return toolJsonResult(res, !res.canceled)
    }
    if (typeof args.grantId === 'string' && args.grantId.trim()) {
      const res = await options.hub.cancelAgentTarget(binding.attemptKey, {
        grantId: args.grantId.trim(),
      })
      return toolJsonResult(res, !res.canceled)
    }
    if (args.scope === 'grant') {
      const res = await options.hub.cancelAgentTarget(binding.attemptKey, {
        scope: 'grant',
      })
      return toolJsonResult(res, !res.canceled)
    }
    return toolJsonResult(
      {
        canceled: false,
        detail:
          'desktop_cancel requires { requestId }, { grantId }, or { scope: "grant" }.',
      },
      true,
    )
  }

  const handleToolsCall = async (
    binding: InternalShimBinding,
    name: string,
    args: Record<string, unknown>,
  ): Promise<DesktopMcpToolResult> => {
    if (name === 'desktop_request') {
      options.hub.touchAttemptActivity(binding.attemptKey)
      return handleDesktopRequest(binding, args)
    }
    if (name === 'desktop_wait') {
      options.hub.touchAttemptActivity(binding.attemptKey)
      return handleDesktopWait(binding, args)
    }
    if (name === 'desktop_cancel') {
      return handleDesktopCancel(binding, args)
    }

    if (!BROWSER_TOOL_NAMES.has(name)) {
      return toolJsonResult(
        {
          error: 'tool_denied',
          message: `Tool "${name}" is not allowed on the desktop broker shim.`,
        },
        true,
      )
    }

    let state = options.hub.getAttemptSessionState(binding.attemptKey)
    const fenced = binding.fencedReason ?? state.fencedReason
    if (fenced) {
      return toolJsonResult(
        {
          error: fenced === 'lease_lost' ? 'lease_lost' : 'grant_revoked',
          reason: fenced,
          message: `Desktop grant is no longer active (${fenced}).`,
        },
        true,
      )
    }
    if (state.humanRevoked) {
      return toolJsonResult(
        {
          error: 'grant_revoked',
          reason: 'human_revoked',
          message:
            'Desktop grant was revoked by the human operator for this attempt.',
        },
        true,
      )
    }
    if (!state.activeGrant) {
      try {
        const opened = await options.hub.ensureLazyStandingGrant(
          binding.attemptKey,
        )
        if (opened) {
          state = options.hub.getAttemptSessionState(binding.attemptKey)
        }
      } catch (err) {
        return toolJsonResult(
          {
            error: 'browser_launch_failed',
            message: err instanceof Error ? err.message : String(err),
          },
          true,
        )
      }
    }
    if (!state.activeGrant) {
      return toolJsonResult(
        {
          error: 'no_active_grant',
          message:
            'No active browser grant is attached to this attempt. Call desktop_request(kind: "expand", addOrigins: [...], reason: "...") to request origin-scoped access.',
        },
        true,
      )
    }
    if (state.activeGrant.revoked) {
      return toolJsonResult(
        {
          error: 'grant_revoked',
          message: `Desktop grant "${state.activeGrant.grantId}" has been revoked.`,
        },
        true,
      )
    }
    if (state.activeGrant.session.state() === 'suspended') {
      return toolJsonResult(
        {
          error: 'handoff_suspended',
          message:
            'Browser automation is suspended while human handoff is active. Wait with desktop_wait until the human resumes.',
        },
        true,
      )
    }

    options.hub.touchAttemptActivity(binding.attemptKey)

    try {
      return await state.activeGrant.session.callTool(name, args)
    } catch (err) {
      const code =
        typeof (err as { readonly code?: unknown } | null)?.code === 'string'
          ? (err as { readonly code: string }).code
          : 'browser_tool_failed'
      const message = err instanceof Error ? err.message : String(err)
      return toolJsonResult({ error: code, message }, true)
    }
  }

  const server: Server = createServer(async (req, res) => {
    try {
      const binding = authenticate(req)
      if (!binding) {
        writeJson(res, 401, {
          error: {
            code: 'unauthorized',
            message: 'Missing or invalid GLADE_DESKTOP_ATTEMPT_TOKEN.',
          },
        })
        return
      }

      const url = new URL(req.url ?? '/', 'http://localhost')
      const method = (req.method ?? 'GET').toUpperCase()

      if (method === 'GET' && url.pathname === '/health') {
        writeJson(res, 200, {
          ok: true,
          attemptKey: binding.attemptKey,
          fenced: binding.fencedReason !== null,
        })
        return
      }

      if (method === 'POST' && url.pathname === '/mcp/tools/list') {
        const result = await handleToolsList(binding)
        writeJson(res, 200, result)
        return
      }

      if (method === 'POST' && url.pathname === '/mcp/tools/call') {
        const raw = (await readJsonBody(req)) as {
          readonly name?: unknown
          readonly arguments?: unknown
        }
        const name = typeof raw.name === 'string' ? raw.name : ''
        const args =
          typeof raw.arguments === 'object' &&
          raw.arguments !== null &&
          !Array.isArray(raw.arguments)
            ? (raw.arguments as Record<string, unknown>)
            : {}
        const result = await handleToolsCall(binding, name, args)
        writeJson(res, 200, result)
        return
      }

      writeJson(res, 404, {
        error: {
          code: 'not_found',
          message: `Unknown desktop shim route ${method} ${url.pathname}`,
        },
      })
    } catch (err) {
      writeJson(res, 500, {
        error: {
          code: 'internal_error',
          message: err instanceof Error ? err.message : String(err),
        },
      })
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      server.off('error', reject)
      resolve()
    })
  })

  if (process.platform !== 'win32') {
    await chmod(socketPath, 0o600)
  }

  return {
    socketPath,
    registerAttemptBinding(
      registration: DesktopAttemptShimRegistration,
    ): DesktopAttemptShimLease {
      const attemptKey = desktopAttemptKey(
        registration.assignmentId,
        registration.attemptId,
      )
      const attemptToken = randomBytes(32).toString('hex')
      const binding: InternalShimBinding = {
        attemptKey,
        attemptToken,
        registration,
        fencedReason: null,
        unregistered: false,
        requestSeq: 0,
      }
      bindings.set(attemptKey, binding)
      return {
        attemptKey,
        attemptToken,
        socketPath,
        fenceSync(reason: DesktopGrantEndReason) {
          if (binding.fencedReason === null) {
            binding.fencedReason = reason
          }
          options.hub.fenceAttemptSync(attemptKey, reason)
        },
        unregister() {
          binding.unregistered = true
          if (bindings.get(attemptKey) === binding) {
            bindings.delete(attemptKey)
          }
        },
      }
    },
    async close(): Promise<void> {
      bindings.clear()
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      })
      if (process.platform !== 'win32') {
        await rm(socketPath, { force: true }).catch(() => {})
      }
    },
  }
}

interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id?: string | number | null | undefined
  readonly method: string
  readonly params?: Record<string, unknown> | undefined
}

export function shimIpcRequest<T>(opts: {
  readonly socketPath: string
  readonly attemptToken: string
  readonly method: 'GET' | 'POST'
  readonly path: string
  readonly body?: unknown
}): Promise<T> {
  return new Promise((resolve, reject) => {
    const payload =
      opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    const req = httpRequest(
      {
        socketPath: opts.socketPath,
        method: opts.method,
        path: opts.path,
        headers: {
          authorization: `Bearer ${opts.attemptToken}`,
          accept: 'application/json',
          ...(payload !== undefined
            ? {
                'content-type': 'application/json; charset=utf-8',
                'content-length': Buffer.byteLength(payload, 'utf8'),
              }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let parsed: unknown = null
          try {
            parsed = text ? JSON.parse(text) : {}
          } catch {
            reject(
              new Error(
                `Desktop shim IPC returned non-JSON response (HTTP ${String(res.statusCode ?? 0)}).`,
              ),
            )
            return
          }
          const status = res.statusCode ?? 0
          if (status >= 200 && status < 300) {
            resolve(parsed as T)
            return
          }
          const errObj = (
            parsed as {
              readonly error?: { readonly message?: string }
            } | null
          )?.error
          reject(
            new Error(
              errObj?.message ??
                `Desktop shim IPC failed with HTTP ${String(status)}.`,
            ),
          )
        })
      },
    )
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

export interface RunDesktopMcpShimOptions {
  readonly socketPath?: string | undefined
  readonly attemptToken?: string | undefined
  readonly stdin?: NodeJS.ReadableStream | undefined
  readonly stdout?: NodeJS.WritableStream | undefined
}

/**
 * Thin per-attempt stdio MCP server (`glade-board desktop-shim`) injected into
 * delegated worker harnesses (`codex`, `claude`, `google`, `ahp`).
 *
 * Holds ONLY `GLADE_DESKTOP_ATTEMPT_TOKEN` and `GLADE_DESKTOP_SHIM_SOCKET` —
 * never owner Board credentials or browser `--userDataDir` paths.
 */
export async function runDesktopMcpShim(
  options: RunDesktopMcpShimOptions = {},
): Promise<void> {
  const socketPath =
    options.socketPath?.trim() ||
    process.env[DESKTOP_SHIM_SOCKET_ENV]?.trim() ||
    ''
  const attemptToken =
    options.attemptToken?.trim() ||
    process.env[DESKTOP_ATTEMPT_TOKEN_ENV]?.trim() ||
    ''

  if (!socketPath || !attemptToken) {
    throw new Error(
      `glade-board desktop-shim requires ${DESKTOP_SHIM_SOCKET_ENV} and ${DESKTOP_ATTEMPT_TOKEN_ENV}.`,
    )
  }

  const input = options.stdin ?? process.stdin
  const output = options.stdout ?? process.stdout

  const send = (msg: Record<string, unknown>) => {
    output.write(`${JSON.stringify(msg)}\n`)
  }

  const sendResult = (id: string | number | null, result: unknown) => {
    send({ jsonrpc: '2.0', id, result })
  }

  const sendError = (
    id: string | number | null,
    code: number,
    message: string,
  ) => {
    send({ jsonrpc: '2.0', id, error: { code, message } })
  }

  const handleRequest = async (req: JsonRpcRequest): Promise<void> => {
    const id = req.id ?? null
    try {
      if (req.method === 'initialize') {
        const clientVersion =
          typeof req.params?.protocolVersion === 'string'
            ? req.params.protocolVersion
            : '2024-11-05'
        sendResult(id, {
          protocolVersion: clientVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: DESKTOP_MCP_SERVER_NAME,
            version: '0.1.0',
          },
        })
        return
      }
      if (
        req.method === 'notifications/initialized' ||
        req.method === 'notifications/cancelled'
      ) {
        return
      }
      if (req.method === 'ping') {
        sendResult(id, {})
        return
      }
      if (req.method === 'tools/list') {
        const res = await shimIpcRequest<{
          readonly tools: readonly DesktopMcpToolDefinition[]
        }>({
          socketPath,
          attemptToken,
          method: 'POST',
          path: '/mcp/tools/list',
          body: {},
        })
        sendResult(id, { tools: res.tools })
        return
      }
      if (req.method === 'tools/call') {
        const params = req.params ?? {}
        const name = typeof params.name === 'string' ? params.name : ''
        const args =
          typeof params.arguments === 'object' &&
          params.arguments !== null &&
          !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : {}
        const result = await shimIpcRequest<DesktopMcpToolResult>({
          socketPath,
          attemptToken,
          method: 'POST',
          path: '/mcp/tools/call',
          body: { name, arguments: args },
        })
        sendResult(id, result)
        return
      }
      if (req.id !== undefined) {
        sendError(id, -32601, `Method not found: ${req.method}`)
      }
    } catch (err) {
      if (req.id !== undefined) {
        sendError(id, -32000, err instanceof Error ? err.message : String(err))
      }
    }
  }

  const rl = createInterface({ input, crlfDelay: Infinity })
  for await (const line of rl) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let req: JsonRpcRequest
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest
    } catch {
      sendError(null, -32700, 'Parse error')
      continue
    }
    await handleRequest(req)
  }
}
