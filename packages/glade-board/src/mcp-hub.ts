import type { SessionRegistry } from '@gladeai/glade-board-protocol/sessions'
import {
  handleBoardMcpToolCall,
  listBoardMcpTools,
  McpSessionTaintTracker,
  serializeMcpToolResult,
  type BoardMcpOptions,
} from './mcp.ts'

export interface BoardMcpHubOptions {
  readonly rootDir?: string | undefined
  readonly configPath?: string | undefined
  readonly binaryPath?: string | undefined
  readonly version?: string | undefined
  readonly machineId?: string | undefined
  readonly sessionRegistry?: SessionRegistry | undefined
  readonly isPidAlive?: ((pid: number) => boolean) | undefined
  readonly reapIntervalMs?: number | undefined
  readonly idleConnectionTtlMs?: number | undefined
}

export interface BoardMcpRpcCallInput {
  readonly connectionId: string
  readonly name: string
  readonly arguments?: Record<string, unknown> | undefined
  readonly fenced?: boolean | undefined
  readonly clientPid?: number | undefined
  readonly originHost?: string | undefined
  readonly originSessionId?: string | undefined
  readonly originLabel?: string | undefined
  readonly cwd?: string | undefined
}

export interface BoardMcpRpcCallResult {
  readonly ok: true
  readonly version: string
  readonly result: unknown
  readonly text: string
}

export interface BoardMcpToolsListResult {
  readonly version: string
  readonly tools: ReturnType<typeof listBoardMcpTools>
}

interface TrackedConnection {
  readonly connectionId: string
  readonly taintTracker: McpSessionTaintTracker
  clientPid: number | undefined
  lastUsedAt: number
}

const DEFAULT_REAP_INTERVAL_MS = 30_000
const DEFAULT_IDLE_CONNECTION_TTL_MS = 24 * 60 * 60 * 1_000

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    return code === 'EPERM'
  }
}

/**
 * Supervisor-hosted stateful dispatcher for interactive `glade-board mcp` edges.
 *
 * Keeps per-connection `McpSessionTaintTracker` state isolated by `connectionId`
 * (reaped on close or dead `clientPid`), respects edge-computed delegated-worker
 * fencing and caller provenance without mutating `process.env`, and tracks
 * in-flight calls so cooperative supervisor drains wait cleanly for active MCP
 * tool calls to settle.
 */
export class BoardMcpHub {
  private readonly rootDir: string | undefined
  private readonly configPath: string | undefined
  private readonly binaryPath: string | undefined
  private readonly version: string
  private readonly machineId: string | undefined
  private readonly sessionRegistry: SessionRegistry | undefined
  private readonly isPidAlive: (pid: number) => boolean
  private readonly idleConnectionTtlMs: number
  private readonly connections = new Map<string, TrackedConnection>()
  private readonly idleWaiters = new Set<() => void>()
  private reapTimer: ReturnType<typeof setInterval> | null = null
  private inFlightCalls = 0
  private closed = false

  constructor(options: BoardMcpHubOptions = {}) {
    this.rootDir = options.rootDir
    this.configPath = options.configPath
    this.binaryPath = options.binaryPath
    this.version = options.version ?? '0.0.0'
    this.machineId = options.machineId
    this.sessionRegistry = options.sessionRegistry
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive
    this.idleConnectionTtlMs =
      options.idleConnectionTtlMs ?? DEFAULT_IDLE_CONNECTION_TTL_MS

    const reapIntervalMs = options.reapIntervalMs ?? DEFAULT_REAP_INTERVAL_MS
    if (reapIntervalMs > 0) {
      this.reapTimer = setInterval(() => {
        this.reapDeadConnections()
      }, reapIntervalMs)
      this.reapTimer.unref?.()
    }
  }

  get inFlightCount(): number {
    return this.inFlightCalls
  }

  get connectionCount(): number {
    return this.connections.size
  }

  listTools(
    opts: { readonly fenced?: boolean | undefined } = {},
  ): BoardMcpToolsListResult {
    const fenced = opts.fenced === true
    return {
      version: this.version,
      tools: listBoardMcpTools({
        allowSessionTools: !fenced,
        hasGladeWorkerAncestor: fenced,
      }),
    }
  }

  async callTool(input: BoardMcpRpcCallInput): Promise<BoardMcpRpcCallResult> {
    const connectionId = input.connectionId.trim()
    if (!connectionId) {
      throw new Error('connectionId is required.')
    }
    const name = input.name.trim()
    if (!name) {
      throw new Error('tool name is required.')
    }

    const now = Date.now()
    let conn = this.connections.get(connectionId)
    if (!conn) {
      conn = {
        connectionId,
        taintTracker: new McpSessionTaintTracker(),
        clientPid: input.clientPid,
        lastUsedAt: now,
      }
      this.connections.set(connectionId, conn)
    } else {
      conn.lastUsedAt = now
      if (input.clientPid !== undefined) {
        conn.clientPid = input.clientPid
      }
    }

    const scopedEnv: NodeJS.ProcessEnv = { ...process.env }
    delete scopedEnv.GLADE_ORIGIN_HOST
    delete scopedEnv.GLADE_ORIGIN_SESSION_ID
    delete scopedEnv.GLADE_ORIGIN_LABEL
    delete scopedEnv.ANTIGRAVITY_CONVERSATION_ID
    delete scopedEnv.CODEX_THREAD_ID
    if (input.originHost?.trim()) {
      scopedEnv.GLADE_ORIGIN_HOST = input.originHost.trim()
    }
    if (input.originSessionId?.trim()) {
      scopedEnv.GLADE_ORIGIN_SESSION_ID = input.originSessionId.trim()
    }
    if (input.originLabel?.trim()) {
      scopedEnv.GLADE_ORIGIN_LABEL = input.originLabel.trim()
    }

    const fenced = input.fenced === true
    const options: BoardMcpOptions = {
      rootDir: this.rootDir,
      configPath: this.configPath,
      binaryPath: this.binaryPath,
      machineId: this.machineId,
      sessionRegistry: this.sessionRegistry,
      allowSessionTools: !fenced,
      hasGladeWorkerAncestor: fenced,
      env: scopedEnv,
      ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
      taintTracker: conn.taintTracker,
    }

    this.inFlightCalls += 1
    try {
      const result = await handleBoardMcpToolCall(
        name,
        input.arguments ?? {},
        options,
      )
      return {
        ok: true,
        version: this.version,
        result,
        text: serializeMcpToolResult(name, result),
      }
    } finally {
      this.inFlightCalls = Math.max(0, this.inFlightCalls - 1)
      if (this.inFlightCalls === 0) {
        this.notifyIdleWaiters()
      }
    }
  }

  closeConnection(connectionId: string): boolean {
    const trimmed = connectionId.trim()
    if (!trimmed) return false
    return this.connections.delete(trimmed)
  }

  async waitForIdle(timeoutMs = 30_000): Promise<boolean> {
    if (this.inFlightCalls === 0) return true
    const clamped = Math.max(0, Math.floor(timeoutMs))
    if (clamped === 0) return this.inFlightCalls === 0
    return new Promise<boolean>((resolve) => {
      let settled = false
      const done = (idle: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.idleWaiters.delete(onIdle)
        resolve(idle)
      }
      const onIdle = () => done(true)
      const timer = setTimeout(() => done(this.inFlightCalls === 0), clamped)
      timer.unref?.()
      this.idleWaiters.add(onIdle)
      if (this.inFlightCalls === 0) {
        done(true)
      }
    })
  }

  reapDeadConnections(nowMs = Date.now()): number {
    let reaped = 0
    for (const [id, conn] of this.connections.entries()) {
      const pidDead =
        conn.clientPid !== undefined && !this.isPidAlive(conn.clientPid)
      const idleExpired = nowMs - conn.lastUsedAt > this.idleConnectionTtlMs
      if (pidDead || idleExpired) {
        this.connections.delete(id)
        reaped += 1
      }
    }
    return reaped
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.reapTimer !== null) {
      clearInterval(this.reapTimer)
      this.reapTimer = null
    }
    this.connections.clear()
    this.notifyIdleWaiters()
  }

  private notifyIdleWaiters(): void {
    const waiters = Array.from(this.idleWaiters)
    this.idleWaiters.clear()
    for (const waiter of waiters) {
      waiter()
    }
  }
}
