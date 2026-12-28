import { basename } from 'node:path'
import { createInterface } from 'node:readline'
import type {
  DesktopMcpToolDefinition,
  DesktopMcpToolResult,
} from '@gladeai/glade-board-protocol/desktop'
import {
  createDesktopControlIpcClient,
  DesktopControlIpcError,
  type DesktopControlIpcClient,
  type DesktopLeadSessionRegisterResult,
} from './desktop-ipc.ts'
import {
  DESKTOP_CONTROL_TOOL_DEFINITIONS,
  DESKTOP_MCP_SERVER_NAME,
  STATIC_BROWSER_TOOL_DEFINITIONS,
  shimIpcRequest,
} from './desktop-shim.ts'
import { readRuntimeVersion } from './install.ts'
import {
  detectHarnessFromEnv,
  normalizeOriginHost,
  normalizeOriginLabel,
} from './provenance.ts'
import { detectGitProject } from './setup.ts'

export const DESKTOP_LEAD_PROJECT_ENV = 'GLADE_DESKTOP_PROJECT'

export interface LeadDesktopContextOptions {
  readonly project?: string | undefined
  readonly originHost?: string | undefined
  readonly originSessionId?: string | undefined
  readonly originLabel?: string | undefined
  readonly clientName?: string | undefined
  readonly cwd?: string | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly detectGit?:
    | ((
        cwd: string,
      ) => Promise<{ readonly project?: string | undefined } | null>)
    | undefined
}

export interface ResolvedLeadDesktopContext {
  readonly project: string
  readonly originHost?: string | undefined
  readonly originSessionId?: string | undefined
  readonly originLabel?: string | undefined
}

export function inferHostFromMcpClientName(
  rawName: string | undefined,
): string | undefined {
  const name = rawName?.trim().toLowerCase()
  if (!name) return undefined
  if (name.includes('antigravity')) return 'antigravity'
  if (name.includes('claude')) return 'claude-code'
  if (name.includes('codex')) return 'codex'
  if (
    name.includes('visual studio code') ||
    name.includes('vscode') ||
    name.includes('vs code')
  ) {
    return 'vscode-copilot'
  }
  if (name.includes('copilot')) return 'copilot'
  return normalizeOriginHost(name)
}

export async function resolveLeadDesktopContext(
  options: LeadDesktopContextOptions = {},
): Promise<ResolvedLeadDesktopContext> {
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const detected = detectHarnessFromEnv(env)

  const originHost =
    normalizeOriginHost(options.originHost) ??
    normalizeOriginHost(env.GLADE_ORIGIN_HOST) ??
    detected?.host ??
    inferHostFromMcpClientName(options.clientName)

  const originSessionId =
    options.originSessionId?.trim() ||
    env.GLADE_ORIGIN_SESSION_ID?.trim() ||
    detected?.sessionId ||
    undefined

  const originLabel =
    normalizeOriginLabel(options.originLabel) ??
    normalizeOriginLabel(env.GLADE_ORIGIN_LABEL)

  let project =
    options.project?.trim() || env[DESKTOP_LEAD_PROJECT_ENV]?.trim() || ''

  if (!project) {
    const gitDetector = options.detectGit ?? detectGitProject
    try {
      const git = await gitDetector(cwd)
      if (git?.project) {
        project = git.project
      }
    } catch {
      // Fall back to local workspace directory name below.
    }
  }

  if (!project) {
    const dirSlug = basename(cwd)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
    project = dirSlug ? `local/${dirSlug}` : 'local/interactive'
  }

  return {
    project,
    ...(originHost ? { originHost } : {}),
    ...(originSessionId ? { originSessionId } : {}),
    ...(originLabel ? { originLabel } : {}),
  }
}

interface JsonRpcRequest {
  readonly jsonrpc: '2.0'
  readonly id?: string | number | null | undefined
  readonly method: string
  readonly params?: Record<string, unknown> | undefined
}

function isRetryableShimError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const code = (err as NodeJS.ErrnoException).code
  if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ECONNRESET') {
    return true
  }
  const msg = err.message.toLowerCase()
  return (
    msg.includes('missing or invalid glade_desktop_attempt_token') ||
    msg.includes('http 401') ||
    msg.includes('econnrefused') ||
    msg.includes('enoent')
  )
}

function toolErrorResult(
  errorCode: string,
  message: string,
): DesktopMcpToolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify({ error: errorCode, message }),
      },
    ],
    isError: true,
  }
}

export interface RunDesktopLeadMcpServerOptions {
  readonly rootDir?: string | undefined
  readonly controlSocketPath?: string | undefined
  readonly controlClient?: DesktopControlIpcClient | undefined
  readonly project?: string | undefined
  readonly originHost?: string | undefined
  readonly originSessionId?: string | undefined
  readonly originLabel?: string | undefined
  readonly idleTtlMs?: number | undefined
  readonly hardMaxTtlMs?: number | undefined
  readonly clientPid?: number | undefined
  readonly cwd?: string | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly stdin?: NodeJS.ReadableStream | undefined
  readonly stdout?: NodeJS.WritableStream | undefined
  readonly attachSignalHandlers?: boolean | undefined
}

/**
 * Interactive lead-chat stdio MCP server (`glade-board desktop-mcp`).
 *
 * Exposes the exact same origin-fenced 16 browser tools + `desktop_request` /
 * `desktop_wait` / `desktop_cancel` directly to interactive chats (VS Code,
 * Antigravity, Claude Code, Codex) backed by the local supervisor's
 * `DesktopRuntimeHost` and Workbench confirmation inbox.
 *
 * Connection-bound lifecycle:
 * - Lazy registration on first `tools/call` (idle editor windows never spawn
 *   Chrome or clutter Workbench).
 * - Sliding idle TTL (15m default) + hard cap (60m default).
 * - Instant teardown on `stdin` EOF / `SIGINT` / `SIGTERM`.
 */
export async function runDesktopLeadMcpServer(
  options: RunDesktopLeadMcpServerOptions = {},
): Promise<void> {
  const serverVersion = (await readRuntimeVersion()) ?? '0.1.0'
  const controlClient =
    options.controlClient ??
    createDesktopControlIpcClient({
      rootDir: options.rootDir,
      socketPath: options.controlSocketPath,
    })

  const input = options.stdin ?? process.stdin
  const output = options.stdout ?? process.stdout
  const clientPid = options.clientPid ?? process.pid

  let clientName: string | undefined
  let activeLease: DesktopLeadSessionRegisterResult | null = null
  let registerPromise: Promise<DesktopLeadSessionRegisterResult> | null = null
  let closing = false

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

  const ensureLease = async (): Promise<DesktopLeadSessionRegisterResult> => {
    if (activeLease) return activeLease
    if (registerPromise) return registerPromise
    registerPromise = (async () => {
      const ctx = await resolveLeadDesktopContext({
        project: options.project,
        originHost: options.originHost,
        originSessionId: options.originSessionId,
        originLabel: options.originLabel,
        clientName,
        cwd: options.cwd,
        env: options.env,
      })
      const registered = await controlClient.registerLeadSession({
        project: ctx.project,
        ...(ctx.originHost ? { originHost: ctx.originHost } : {}),
        ...(ctx.originSessionId
          ? { originSessionId: ctx.originSessionId }
          : {}),
        ...(ctx.originLabel ? { originLabel: ctx.originLabel } : {}),
        clientPid,
        ...(options.idleTtlMs !== undefined
          ? { idleTtlMs: options.idleTtlMs }
          : {}),
        ...(options.hardMaxTtlMs !== undefined
          ? { hardMaxTtlMs: options.hardMaxTtlMs }
          : {}),
      })
      if (closing) {
        await controlClient
          .closeLeadSession(registered.leadSessionId, 'turn_ended')
          .catch(() => undefined)
        throw new Error('Lead desktop MCP server is closing.')
      }
      activeLease = registered
      return registered
    })().finally(() => {
      registerPromise = null
    })
    return registerPromise
  }

  const closeActiveLease = async (): Promise<void> => {
    if (closing) return
    closing = true
    const lease = activeLease
    activeLease = null
    if (!lease) return
    await controlClient
      .closeLeadSession(lease.leadSessionId, 'turn_ended')
      .catch(() => undefined)
  }

  const callShimWithReconnect = async <T>(
    path: string,
    body: unknown,
  ): Promise<T> => {
    const first = await ensureLease()
    try {
      return await shimIpcRequest<T>({
        socketPath: first.shimSocketPath,
        attemptToken: first.attemptToken,
        method: 'POST',
        path,
        body,
      })
    } catch (err) {
      if (!isRetryableShimError(err) || closing) {
        throw err
      }
      // Supervisor likely restarted while this interactive chat remained open;
      // discard the stale lease and register once against the fresh daemon.
      if (activeLease?.leadSessionId === first.leadSessionId) {
        activeLease = null
      }
      const refreshed = await ensureLease()
      return shimIpcRequest<T>({
        socketPath: refreshed.shimSocketPath,
        attemptToken: refreshed.attemptToken,
        method: 'POST',
        path,
        body,
      })
    }
  }

  const handleRequest = async (req: JsonRpcRequest): Promise<void> => {
    const id = req.id ?? null
    try {
      if (req.method === 'initialize') {
        const params = req.params ?? {}
        const clientVersion =
          typeof params.protocolVersion === 'string'
            ? params.protocolVersion
            : '2024-11-05'
        const rawClientInfo = params.clientInfo
        if (
          typeof rawClientInfo === 'object' &&
          rawClientInfo !== null &&
          !Array.isArray(rawClientInfo) &&
          typeof (rawClientInfo as { name?: unknown }).name === 'string'
        ) {
          clientName = (rawClientInfo as { name: string }).name
        }
        sendResult(id, {
          protocolVersion: clientVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: DESKTOP_MCP_SERVER_NAME,
            version: serverVersion,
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
        if (activeLease) {
          try {
            const res = await shimIpcRequest<{
              readonly tools: readonly DesktopMcpToolDefinition[]
            }>({
              socketPath: activeLease.shimSocketPath,
              attemptToken: activeLease.attemptToken,
              method: 'POST',
              path: '/mcp/tools/list',
              body: {},
            })
            sendResult(id, { tools: res.tools })
            return
          } catch {
            // Fall through to static schema list if daemon restarted.
          }
        }
        sendResult(id, {
          tools: [
            ...STATIC_BROWSER_TOOL_DEFINITIONS,
            ...DESKTOP_CONTROL_TOOL_DEFINITIONS,
          ],
        })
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
        try {
          const result = await callShimWithReconnect<DesktopMcpToolResult>(
            '/mcp/tools/call',
            { name, arguments: args },
          )
          sendResult(id, result)
        } catch (err) {
          if (err instanceof DesktopControlIpcError) {
            sendResult(id, toolErrorResult(err.code, err.message))
            return
          }
          sendResult(
            id,
            toolErrorResult(
              'desktop_broker_error',
              err instanceof Error ? err.message : String(err),
            ),
          )
        }
        return
      }
      if (req.id !== undefined) {
        sendError(id, -32601, `Method not found: ${req.method}`)
      }
    } catch (err) {
      if (req.id !== undefined) {
        sendError(id, -32603, err instanceof Error ? err.message : String(err))
      }
    }
  }

  const rl = createInterface({
    input,
    crlfDelay: Infinity,
    terminal: false,
  })

  const pending = new Set<Promise<void>>()
  const onSignal = () => {
    rl.close()
  }
  const attachSignals = options.attachSignalHandlers !== false
  if (attachSignals) {
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
  }

  try {
    await new Promise<void>((resolve) => {
      rl.on('line', (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let parsed: JsonRpcRequest
        try {
          parsed = JSON.parse(trimmed) as JsonRpcRequest
        } catch {
          sendError(null, -32700, 'Parse error')
          return
        }
        const task = handleRequest(parsed).finally(() => {
          pending.delete(task)
        })
        pending.add(task)
      })
      rl.once('close', () => {
        void Promise.allSettled(pending).then(() => resolve())
      })
    })
  } finally {
    if (attachSignals) {
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
    }
    await closeActiveLease()
  }
}
