import { createRequire } from 'node:module'
import type {
  DesktopMcpContentItem,
  DesktopMcpToolDefinition,
  DesktopMcpToolResult,
} from '@gladeai/glade-board-protocol/desktop'
import type { BrowserContext } from 'playwright-core'
import { DesktopBrokerError } from './errors.ts'

export interface JsonRpcMessage {
  readonly jsonrpc?: '2.0'
  readonly id?: number | string | null
  readonly method?: string
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: {
    readonly code: number
    readonly message: string
    readonly data?: unknown
  }
}

export interface PlainMcpTransport {
  start(): Promise<void>
  send(message: JsonRpcMessage): Promise<void>
  close(): Promise<void>
  onmessage?: ((message: JsonRpcMessage) => void) | undefined
  onerror?: ((error: Error) => void) | undefined
  onclose?: (() => void) | undefined
}

export interface UpstreamMcpServer {
  connect(transport: PlainMcpTransport): Promise<void>
  close?(): Promise<void>
}

export interface PlaywrightMcpConfig {
  readonly capabilities?: readonly string[] | undefined
  readonly webmcp?: boolean | undefined
  readonly outputDir?: string | undefined
  readonly ignoreRoots?: boolean | undefined
  readonly console?: { readonly level?: string | undefined } | undefined
}

export interface PlaywrightMcpModule {
  createConnection(
    config?: PlaywrightMcpConfig,
    contextGetter?: () => Promise<BrowserContext>,
  ): Promise<UpstreamMcpServer>
}

const requireFromHere = createRequire(import.meta.url)

export function loadPlaywrightMcp(): PlaywrightMcpModule {
  const mod = requireFromHere('@playwright/mcp') as Partial<PlaywrightMcpModule>
  if (typeof mod.createConnection !== 'function') {
    throw new DesktopBrokerError(
      'internal_error',
      '@playwright/mcp does not export createConnection()',
    )
  }
  return mod as PlaywrightMcpModule
}

export function readPlaywrightMcpVersion(): string {
  const pkg = requireFromHere('@playwright/mcp/package.json') as {
    readonly version?: unknown
  }
  if (typeof pkg.version !== 'string' || pkg.version.trim().length === 0) {
    throw new DesktopBrokerError(
      'internal_error',
      'Unable to read installed @playwright/mcp version.',
    )
  }
  return pkg.version
}

interface PendingRequest {
  readonly resolve: (result: unknown) => void
  readonly reject: (error: Error) => void
}

const MCP_PROTOCOL_VERSION = '2025-03-26'

/**
 * Zero-SDK in-process JSON-RPC client speaking directly to an upstream
 * `@playwright/mcp` `Server` via a minimal plain-JS MCP `Transport`.
 */
export class InProcessMcpClient {
  private readonly server: UpstreamMcpServer
  private readonly transport: PlainMcpTransport
  private readonly pending = new Map<number, PendingRequest>()
  private nextId = 1
  private closed = false

  private constructor(server: UpstreamMcpServer) {
    this.server = server
    this.transport = {
      start: async () => {},
      send: async (message: JsonRpcMessage) => {
        this.handleFromServer(message)
      },
      close: async () => {
        if (!this.closed) {
          this.closed = true
          this.rejectAllPending(
            new DesktopBrokerError(
              'handoff_suspended',
              'Upstream MCP transport closed.',
            ),
          )
          this.transport.onclose?.()
        }
      },
    }
  }

  static async connect(
    server: UpstreamMcpServer,
    clientInfo: { readonly name: string; readonly version: string },
  ): Promise<InProcessMcpClient> {
    const client = new InProcessMcpClient(server)
    await server.connect(client.transport)
    await client.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo,
    })
    client.notify('notifications/initialized', {})
    return client
  }

  isClosed(): boolean {
    return this.closed
  }

  private handleFromServer(message: JsonRpcMessage): void {
    // Handle server-to-client requests (e.g. ping, roots/list) so the upstream
    // server never blocks waiting on client capabilities.
    if (
      typeof message.method === 'string' &&
      message.id !== undefined &&
      message.id !== null
    ) {
      if (message.method === 'ping') {
        this.deliverToServer({ jsonrpc: '2.0', id: message.id, result: {} })
      } else if (message.method === 'roots/list') {
        this.deliverToServer({
          jsonrpc: '2.0',
          id: message.id,
          result: { roots: [] },
        })
      } else {
        this.deliverToServer({
          jsonrpc: '2.0',
          id: message.id,
          error: {
            code: -32601,
            message: `Unsupported client request "${message.method}"`,
          },
        })
      }
      return
    }

    if (typeof message.id !== 'number') return
    const waiter = this.pending.get(message.id)
    if (!waiter) return
    this.pending.delete(message.id)
    if (message.error) {
      waiter.reject(
        new DesktopBrokerError(
          'internal_error',
          `Upstream MCP error (${String(message.error.code)}): ${message.error.message}`,
          message.error.data !== undefined
            ? { upstreamData: message.error.data }
            : undefined,
        ),
      )
    } else {
      waiter.resolve(message.result)
    }
  }

  private deliverToServer(message: JsonRpcMessage): void {
    if (this.closed) return
    try {
      this.transport.onmessage?.(message)
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      this.transport.onerror?.(err)
    }
  }

  private rejectAllPending(error: Error): void {
    for (const waiter of this.pending.values()) {
      waiter.reject(error)
    }
    this.pending.clear()
  }

  request(method: string, params?: Record<string, unknown>): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(
        new DesktopBrokerError(
          'handoff_suspended',
          'Upstream MCP client is closed.',
        ),
      )
    }
    const id = this.nextId++
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.deliverToServer({
        jsonrpc: '2.0',
        id,
        method,
        ...(params !== undefined ? { params } : {}),
      })
    })
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (this.closed) return
    this.deliverToServer({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    })
  }

  async listTools(): Promise<readonly DesktopMcpToolDefinition[]> {
    const raw = (await this.request('tools/list', {})) as {
      readonly tools?: readonly {
        readonly name: string
        readonly description?: string
        readonly inputSchema?: Readonly<Record<string, unknown>>
      }[]
    }
    const tools = Array.isArray(raw?.tools) ? raw.tools : []
    return tools.map((tool) => ({
      name: tool.name,
      ...(tool.description !== undefined
        ? { description: tool.description }
        : {}),
      inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
    }))
  }

  async callTool(
    name: string,
    args: Readonly<Record<string, unknown>>,
  ): Promise<DesktopMcpToolResult> {
    const raw = (await this.request('tools/call', {
      name,
      arguments: args,
    })) as {
      readonly content?: readonly DesktopMcpContentItem[]
      readonly isError?: boolean
    }
    const content = Array.isArray(raw?.content) ? raw.content : []
    return {
      content,
      ...(raw?.isError !== undefined ? { isError: raw.isError } : {}),
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.rejectAllPending(
      new DesktopBrokerError(
        'handoff_suspended',
        'Upstream MCP transport closed.',
      ),
    )
    this.transport.onclose?.()
    if (typeof this.server.close === 'function') {
      await this.server.close().catch(() => {})
    }
  }
}
