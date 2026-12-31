import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { describe, it } from 'node:test'
import type { SessionRegistry } from '@gladeai/glade-board-protocol/sessions'
import {
  createDesktopControlIpcClient,
  DesktopHandoffControlHub,
  startDesktopControlIpcServer,
} from '../src/desktop-ipc.ts'
import {
  DesktopAuditWal,
  resolveDesktopAuditWalPath,
} from '../src/desktop-wal.ts'
import { BoardMcpHub } from '../src/mcp-hub.ts'

function createFakeSessionRegistry(): SessionRegistry {
  return {
    machineId: 'mac:test-host',
    async listSessions() {
      return {
        sessions: [
          {
            ref: {
              machineId: 'mac:test-host',
              host: 'vscode-copilot',
              nativeId: 'sess-alpha',
            },
            hostLabel: 'VS Code Copilot',
            title: 'Alpha session',
            project: 'example/app',
            status: 'idle',
            updatedAt: '2026-12-31T00:00:00.000Z',
            capabilities: {
              transcript: true,
              stream: false,
              reply: false,
              approvals: false,
              archive: false,
            },
          },
        ],
        diagnostics: [],
      }
    },
    async readTranscript() {
      return {
        status: 'ok' as const,
        page: {
          ref: {
            machineId: 'mac:test-host',
            host: 'vscode-copilot',
            nativeId: 'sess-alpha',
          },
          updatedAt: '2026-12-31T00:00:00.000Z',
          turns: [
            {
              id: 't1',
              role: 'user' as const,
              author: 'user',
              at: '2026-12-31T00:00:00.000Z',
              text: 'hello',
            },
          ],
          hasMore: false,
        },
      }
    },
  }
}

function resolveBuiltGladeBoardBinary(): string | null {
  const candidates: string[] = []
  const envTarget = process.env.CARGO_TARGET_DIR?.trim()
  const binName =
    process.platform === 'win32' ? 'glade-board.exe' : 'glade-board'
  if (envTarget) {
    candidates.push(join(envTarget, 'debug', binName))
    candidates.push(join(envTarget, 'release', binName))
  }
  try {
    const out = execFileSync(
      'cargo',
      [
        'metadata',
        '--manifest-path',
        join(process.cwd(), 'crates', 'glade-worker', 'Cargo.toml'),
        '--no-deps',
        '--format-version',
        '1',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3_000 },
    )
    const parsed = JSON.parse(out) as { target_directory?: string }
    if (parsed.target_directory) {
      candidates.push(join(parsed.target_directory, 'debug', binName))
      candidates.push(join(parsed.target_directory, 'release', binName))
    }
  } catch {
    // ignore
  }
  candidates.push(join(process.cwd(), '..', '..', 'target', 'debug', binName))
  candidates.push(join(process.cwd(), 'target', 'debug', binName))
  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return null
}

describe('BoardMcpHub & supervisor cooperative drain IPC', () => {
  it('enforces worker fence, isolates per-connection state, and exposes cooperative drain on control.sock', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gb-mcp-hub-'))
    const wal = new DesktopAuditWal(resolveDesktopAuditWalPath(dir))
    const hub = new DesktopHandoffControlHub({ rootDir: dir, wal })
    const mcpHub = new BoardMcpHub({
      rootDir: dir,
      version: '0.9.3-test',
      machineId: 'mac:test-host',
      sessionRegistry: createFakeSessionRegistry(),
    })

    let drainCalls = 0
    const server = await startDesktopControlIpcServer({
      hub,
      mcpHub,
      supervisorVersion: '0.9.3-test',
      onSupervisorHealth: () => ({
        version: '0.9.3-test',
        draining: drainCalls > 0,
        activeWorkerTasks: 0,
        inFlightMcpCalls: mcpHub.inFlightCount,
      }),
      onSupervisorDrain: async (input) => {
        drainCalls += 1
        return {
          ok: true,
          draining: true,
          drained: true,
          restartRequested: input.restart !== false,
          pid: process.pid,
          version: '0.9.3-test',
          remaining: {
            workers: 0,
            mcpCalls: mcpHub.inFlightCount,
            activeGrants: 0,
            pendingRequests: 0,
          },
        }
      },
      rootDir: dir,
    })

    try {
      assert.equal(mcpHub.listTools({ fenced: false }).tools.length, 9)
      assert.equal(mcpHub.listTools({ fenced: true }).tools.length, 6)

      const unfenced = await mcpHub.callTool({
        connectionId: 'conn-a',
        name: 'session_list',
        arguments: { localOnly: true },
        fenced: false,
        originHost: 'vscode-copilot',
      })
      assert.equal(unfenced.ok, true)
      assert.equal(unfenced.version, '0.9.3-test')
      const parsedUnfenced = JSON.parse(unfenced.text) as { count: number }
      assert.equal(parsedUnfenced.count, 1)

      const fenced = await mcpHub.callTool({
        connectionId: 'conn-worker',
        name: 'session_list',
        arguments: { localOnly: true },
        fenced: true,
      })
      const parsedFenced = JSON.parse(fenced.text) as {
        status: string
        code: string
      }
      assert.equal(parsedFenced.status, 'refused')
      assert.equal(parsedFenced.code, 'delegated_worker_fenced')

      assert.equal(mcpHub.connectionCount, 2)
      assert.equal(mcpHub.closeConnection('conn-a'), true)
      assert.equal(mcpHub.connectionCount, 1)

      const client = createDesktopControlIpcClient({ rootDir: dir })
      const healthBefore = await client.health()
      assert.equal(healthBefore.ok, true)
      assert.equal(healthBefore.version, '0.9.3-test')
      assert.equal(healthBefore.mcpEnabled, true)
      assert.equal(healthBefore.draining, false)

      const drain = await client.drainSupervisor({
        reason: 'test_upgrade',
        restart: true,
        waitMs: 1_000,
      })
      assert.equal(drain.drained, true)
      assert.equal(drain.restartRequested, true)
      assert.equal(drainCalls, 1)

      const healthAfter = await client.health()
      assert.equal(healthAfter.draining, true)
    } finally {
      await server.close()
      hub.close()
      mcpHub.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('survives supervisor restart on native Rust glade-board mcp edge and emits tools/list_changed', async (t) => {
    const bin = resolveBuiltGladeBoardBinary()
    if (!bin) {
      t.skip('compiled glade-board debug binary not found')
      return
    }

    const dir = await mkdtemp(join(tmpdir(), 'gb-rust-edge-'))
    const wal = new DesktopAuditWal(resolveDesktopAuditWalPath(dir))
    const hub1 = new DesktopHandoffControlHub({ rootDir: dir, wal })
    const mcpHub1 = new BoardMcpHub({
      rootDir: dir,
      version: '0.9.2',
      machineId: 'mac:test-host',
      sessionRegistry: createFakeSessionRegistry(),
    })
    let activeServer = await startDesktopControlIpcServer({
      hub: hub1,
      mcpHub: mcpHub1,
      supervisorVersion: '0.9.2',
      rootDir: dir,
    })

    const child = spawn(bin, ['mcp', '--dir', dir], {
      env: {
        ...process.env,
        GLADE_ORIGIN_HOST: 'vscode-copilot',
        GLADE_BOARD_DISPATCHED: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const lines: Array<Record<string, unknown>> = []
    const waiters: Array<() => void> = []
    const rl = createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      try {
        lines.push(JSON.parse(line) as Record<string, unknown>)
        for (const w of waiters.splice(0)) w()
      } catch {
        // ignore non-JSON debug output
      }
    })

    const waitForMessage = async (
      pred: (msg: Record<string, unknown>) => boolean,
      timeoutMs = 5_000,
    ): Promise<Record<string, unknown>> => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const idx = lines.findIndex(pred)
        if (idx !== -1) {
          return lines.splice(idx, 1)[0]!
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 50)
          waiters.push(() => {
            clearTimeout(timer)
            resolve()
          })
        })
      }
      throw new Error(
        `Timed out waiting for MCP message; received: ${JSON.stringify(lines)}`,
      )
    }

    const sendReq = (msg: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify(msg)}\n`)
    }

    let hub2: DesktopHandoffControlHub | null = null
    let mcpHub2: BoardMcpHub | null = null

    try {
      sendReq({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          clientInfo: { name: 'Visual Studio Code' },
        },
      })
      const initResp = await waitForMessage((m) => m.id === 1)
      const initResult = initResp.result as {
        capabilities?: { tools?: { listChanged?: boolean } }
      }
      assert.equal(initResult.capabilities?.tools?.listChanged, true)

      sendReq({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
      const listResp = await waitForMessage((m) => m.id === 2)
      const listResult = listResp.result as { tools: unknown[] }
      assert.equal(listResult.tools.length, 9)

      sendReq({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'session_list', arguments: { localOnly: true } },
      })
      const call1 = await waitForMessage((m) => m.id === 3)
      const text1 =
        (call1.result as { content: Array<{ text: string }> }).content[0]
          ?.text ?? ''
      assert.equal((JSON.parse(text1) as { count: number }).count, 1)

      // Simulate supervisor upgrade restart onto a new version with a changed tool schema.
      await activeServer.close()
      hub1.close()
      mcpHub1.close()

      hub2 = new DesktopHandoffControlHub({ rootDir: dir, wal })
      mcpHub2 = new BoardMcpHub({
        rootDir: dir,
        version: '0.9.3',
        machineId: 'mac:test-host',
        sessionRegistry: createFakeSessionRegistry(),
      })
      const origList = mcpHub2.listTools.bind(mcpHub2)
      mcpHub2.listTools = (opts) => {
        const base = origList(opts)
        return {
          version: base.version,
          tools: base.tools.slice(0, -1),
        }
      }

      // Delay restarting the supervisor slightly to also exercise connect-only retry.
      const restartPromise = new Promise<void>((resolve, reject) => {
        setTimeout(() => {
          startDesktopControlIpcServer({
            hub: hub2!,
            mcpHub: mcpHub2!,
            supervisorVersion: '0.9.3',
            rootDir: dir,
          })
            .then((srv) => {
              activeServer = srv
              resolve()
            })
            .catch(reject)
        }, 300)
      })

      sendReq({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'session_list', arguments: { localOnly: true } },
      })
      await restartPromise

      const call2 = await waitForMessage((m) => m.id === 4, 10_000)
      const text2 =
        (call2.result as { content: Array<{ text: string }> }).content[0]
          ?.text ?? ''
      assert.equal((JSON.parse(text2) as { count: number }).count, 1)

      const listChanged = await waitForMessage(
        (m) => m.method === 'notifications/tools/list_changed',
        5_000,
      )
      assert.equal(listChanged.method, 'notifications/tools/list_changed')

      child.stdin.end()
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve())
      })
    } finally {
      rl.close()
      if (child.exitCode === null) child.kill()
      await activeServer.close().catch(() => undefined)
      hub1.close()
      mcpHub1.close()
      hub2?.close()
      mcpHub2?.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns clear supervisor_unavailable remediation when supervisor is stopped for both mcp and desktop-mcp edges', async (t) => {
    const bin = resolveBuiltGladeBoardBinary()
    if (!bin) {
      t.skip('compiled glade-board debug binary not found')
      return
    }

    const dir = await mkdtemp(join(tmpdir(), 'gb-rust-offline-'))
    try {
      for (const subcmd of ['mcp', 'desktop-mcp'] as const) {
        const child = spawn(bin, [subcmd, '--dir', dir], {
          env: {
            ...process.env,
            GLADE_ORIGIN_HOST: 'vscode-copilot',
            GLADE_BOARD_DISPATCHED: '1',
            GLADE_MCP_CONNECT_RETRY_MS: '50',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        const rl = createInterface({ input: child.stdout })
        const received: Array<Record<string, unknown>> = []
        const waiters: Array<() => void> = []
        rl.on('line', (line) => {
          try {
            received.push(JSON.parse(line) as Record<string, unknown>)
            for (const w of waiters.splice(0)) w()
          } catch {
            // ignore
          }
        })
        const waitFor = async (id: number) => {
          const deadline = Date.now() + 3_000
          while (Date.now() < deadline) {
            const idx = received.findIndex((m) => m.id === id)
            if (idx !== -1) return received.splice(idx, 1)[0]!
            await new Promise<void>((r) => {
              const tmr = setTimeout(r, 25)
              waiters.push(() => {
                clearTimeout(tmr)
                r()
              })
            })
          }
          throw new Error(`Timed out waiting for id=${String(id)} on ${subcmd}`)
        }

        try {
          child.stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })}\n`,
          )
          const init = await waitFor(1)
          assert.ok(init.result)

          child.stdin.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`,
          )
          const listed = await waitFor(2)
          const tools = (listed.result as { tools: unknown[] }).tools
          assert.equal(tools.length, subcmd === 'mcp' ? 9 : 19)

          child.stdin.write(
            `${JSON.stringify({
              jsonrpc: '2.0',
              id: 3,
              method: 'tools/call',
              params: {
                name:
                  subcmd === 'mcp' ? 'board_list_threads' : 'browser_snapshot',
                arguments: {},
              },
            })}\n`,
          )
          const called = await waitFor(3)
          const callRes = called.result as {
            isError?: boolean
            content: Array<{ text: string }>
          }
          assert.equal(callRes.isError, true)
          assert.match(callRes.content[0]?.text ?? '', /supervisor_unavailable/)
        } finally {
          rl.close()
          child.stdin.end()
          await new Promise<void>((r) => {
            child.once('exit', () => r())
          })
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
