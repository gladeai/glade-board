import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import type {
  DesktopBroker,
  DesktopBrokerOpenBrowserSessionOptions,
  DesktopBrokerSession,
  DesktopGrantEndReason,
} from '@gladeai/glade-board-protocol/desktop'
import { createDesktopControlIpcClient } from '../src/desktop-ipc.ts'
import {
  inferHostFromMcpClientName,
  resolveLeadDesktopContext,
  runDesktopLeadMcpServer,
} from '../src/desktop-lead.ts'
import { DesktopRuntimeHost } from '../src/desktop-runtime.ts'
import type { DesktopConfig } from '../src/targets.ts'

interface FakeSessionHandle {
  readonly grantId: string
  readonly project: string
  readonly persona: string
  readonly calls: Array<{ name: string; args: Record<string, unknown> }>
  revokedReason: DesktopGrantEndReason | null
  session: DesktopBrokerSession
}

function createFakeBroker() {
  const opened: FakeSessionHandle[] = []
  const broker: DesktopBroker = {
    backend: {
      name: 'fake-playwright-broker',
      version: '0.0.1',
      verifiedFeatures: ['playwright-mcp-embed', 'cdp-fetch-origin-fence'],
    },
    async openBrowserSession(
      options: DesktopBrokerOpenBrowserSessionOptions,
    ): Promise<DesktopBrokerSession> {
      let state: 'ready' | 'suspended' | 'revoked' = 'ready'
      let epoch = 1
      let allowed = [...options.scope.allowedOrigins]
      const calls: Array<{ name: string; args: Record<string, unknown> }> = []
      const actionCounts: Record<string, number> = { grant_start: 1 }

      const handle: FakeSessionHandle = {
        grantId: options.grantId,
        project: options.project,
        persona: options.persona ?? 'default',
        calls,
        revokedReason: null,
        session: null as unknown as DesktopBrokerSession,
      }

      const session: DesktopBrokerSession = {
        grantId: options.grantId,
        persona: handle.persona,
        backend: broker.backend,
        state: () => state,
        epoch: () => epoch,
        allowedOrigins: () => [...allowed],
        lastBlockedMainFrameNavigation: () => null,
        originatingPageUrl: () => allowed[0] ?? null,
        async listTools() {
          return []
        },
        async callTool(name, args = {}) {
          calls.push({ name, args: { ...args } })
          actionCounts[name] = (actionCounts[name] ?? 0) + 1
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  tool: name,
                  grantId: options.grantId,
                  allowedOrigins: allowed,
                }),
              },
            ],
          }
        },
        expandOrigins(addOrigins) {
          for (const o of addOrigins) {
            if (!allowed.includes(o)) allowed.push(o)
          }
          return [...allowed]
        },
        async beginHandoff() {
          state = 'suspended'
          actionCounts.handoff_begin = (actionCounts.handoff_begin ?? 0) + 1
        },
        async focusWindow() {
          return { activated: true }
        },
        async resumeHandoff() {
          state = 'ready'
          epoch += 1
          actionCounts.handoff_resume = (actionCounts.handoff_resume ?? 0) + 1
          return {
            status: 'satisfied',
            landedUrl: allowed[0] ?? 'https://example.com',
            landedOrigin: allowed[0] ?? 'https://example.com',
            epoch,
          }
        },
        async auditSummary() {
          return {
            actionCounts: { ...actionCounts },
            auditDigest: 'a'.repeat(64),
          }
        },
        async revoke(reason) {
          state = 'revoked'
          handle.revokedReason = reason
          actionCounts.grant_end = 1
          return {
            actionCounts: { ...actionCounts },
            auditDigest: 'b'.repeat(64),
          }
        },
      }
      handle.session = session
      opened.push(handle)
      return session
    },
    async closeAll(reason = 'worker_aborted') {
      for (const h of opened) {
        if (h.revokedReason === null) {
          await h.session.revoke(reason)
        }
      }
    },
  }
  return { broker, opened }
}

function createJsonRpcHarness(
  stdin: PassThrough,
  stdout: PassThrough,
): {
  call: (method: string, params?: Record<string, unknown>) => Promise<unknown>
  close: () => void
} {
  let nextId = 1
  let buffer = ''
  const pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (err: Error) => void }
  >()

  stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    let idx = buffer.indexOf('\n')
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (line) {
        const msg = JSON.parse(line) as {
          id?: number
          result?: unknown
          error?: { message?: string }
        }
        if (typeof msg.id === 'number') {
          const waiter = pending.get(msg.id)
          if (waiter) {
            pending.delete(msg.id)
            if (msg.error) {
              waiter.reject(new Error(msg.error.message ?? 'JSON-RPC error'))
            } else {
              waiter.resolve(msg.result)
            }
          }
        }
      }
      idx = buffer.indexOf('\n')
    }
  })

  return {
    call(method, params) {
      const id = nextId++
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject })
        stdin.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`,
        )
      })
    },
    close() {
      stdin.end()
    },
  }
}

function parseToolText(result: unknown): Record<string, unknown> {
  const res = result as {
    content?: Array<{ type: string; text?: string }>
    isError?: boolean
  }
  const text = res.content?.[0]?.text ?? '{}'
  return JSON.parse(text) as Record<string, unknown>
}

describe('direct lead-session glade-desktop MCP', () => {
  it('resolves project and origin provenance from flags, env, clientInfo, git, and cwd', async () => {
    assert.equal(
      inferHostFromMcpClientName('Visual Studio Code'),
      'vscode-copilot',
    )
    assert.equal(inferHostFromMcpClientName('Claude Code'), 'claude-code')
    assert.equal(inferHostFromMcpClientName('Codex CLI'), 'codex')
    assert.equal(inferHostFromMcpClientName('Antigravity'), 'antigravity')

    const fromEnv = await resolveLeadDesktopContext({
      env: {
        COPILOT_AGENT_SESSION_ID: 'sess-vscode-123',
        AI_AGENT: 'github_copilot_vscode_agent',
      },
      detectGit: async () => ({ project: 'gladeai/glade-board' }),
    })
    assert.deepEqual(fromEnv, {
      project: 'gladeai/glade-board',
      originHost: 'vscode-copilot',
      originSessionId: 'sess-vscode-123',
    })

    const fromClientAndCwd = await resolveLeadDesktopContext({
      env: {},
      clientName: 'Visual Studio Code',
      cwd: '/tmp/My Scratch Workspace',
      detectGit: async () => null,
    })
    assert.deepEqual(fromClientAndCwd, {
      project: 'local/my-scratch-workspace',
      originHost: 'vscode-copilot',
    })
  })

  it('supports expand approval via Workbench IPC, stamps lead provenance, and tears down cleanly on stdin EOF', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-lead-mcp-'))
    t.after(async () => {
      await rm(dir, { recursive: true, force: true })
    })

    const fake = createFakeBroker()
    const host = new DesktopRuntimeHost({
      rootDir: dir,
      loadBroker: async () => fake.broker,
      notifyOnPendingRequest: false,
      sweepIntervalMs: 0,
      leadPidCheckIntervalMs: 0,
    })
    t.after(async () => {
      await host.close()
    })

    const desktopConfig: DesktopConfig = {
      mode: 'browser',
      confirmation: 'local-only',
      defaultGrantTtlSeconds: 900,
      profileRoot: 'desktop-profiles',
      extraDeniedOrigins: [],
      profileRules: [],
      standingGrants: [],
    }
    await host.syncState({ config: desktopConfig })

    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const serverPromise = runDesktopLeadMcpServer({
      rootDir: dir,
      controlSocketPath: host.controlSocket!,
      project: 'gladeai/glade-board',
      originHost: 'vscode-copilot',
      originSessionId: 'chat-lead-42',
      originLabel: 'Direct dogfood chat',
      stdin,
      stdout,
      attachSignalHandlers: false,
    })

    const rpc = createJsonRpcHarness(stdin, stdout)
    await rpc.call('initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'Visual Studio Code', version: '1.0.0' },
    })

    // tools/list must stay lazy (zero Chrome launch, zero Workbench inbox noise).
    const listed = (await rpc.call('tools/list')) as {
      tools: Array<{ name: string }>
    }
    assert.ok(listed.tools.some((tool) => tool.name === 'browser_navigate'))
    assert.ok(listed.tools.some((tool) => tool.name === 'desktop_request'))
    assert.equal(fake.opened.length, 0)

    const control = createDesktopControlIpcClient({
      socketPath: host.controlSocket!,
    })
    const initialInbox = await control.getInbox()
    assert.equal(initialInbox.grants.length, 0)
    assert.equal(initialInbox.requests.length, 0)

    // Calling browser_navigate without a standing grant returns no_active_grant.
    const noGrantRes = await rpc.call('tools/call', {
      name: 'browser_navigate',
      arguments: { url: 'https://example.com/' },
    })
    assert.equal(parseToolText(noGrantRes).error, 'no_active_grant')

    // Request origin expansion -> appears in Workbench inbox with lead provenance.
    const reqRes = await rpc.call('tools/call', {
      name: 'desktop_request',
      arguments: {
        kind: 'expand',
        addOrigins: ['https://example.com'],
        reason: 'Inspect example.com directly from my chat',
        waitSeconds: 0,
      },
    })
    const reqBody = parseToolText(reqRes)
    assert.equal(reqBody.status, 'pending')
    const requestId = reqBody.requestId as string

    const pendingInbox = await control.getInbox()
    assert.equal(pendingInbox.requests.length, 1)
    const pendingReq = pendingInbox.requests[0]!
    assert.equal(pendingReq.sessionKind, 'lead')
    assert.equal(pendingReq.originHost, 'vscode-copilot')
    assert.equal(pendingReq.originSessionId, 'chat-lead-42')
    assert.equal(pendingReq.originLabel, 'Direct dogfood chat')
    assert.equal(pendingReq.project, 'gladeai/glade-board')

    // Approve locally via control IPC (Workbench path).
    const decision = await control.submitDecision({
      requestMessageId: pendingReq.requestMessageId,
      requestDigest: pendingReq.requestDigest,
      brokerNonce: pendingReq.brokerNonce,
      decision: 'approved',
      confirmationSurface: 'workbench-local',
    })
    assert.equal(decision.status, 'satisfied')

    const waitRes = await rpc.call('tools/call', {
      name: 'desktop_wait',
      arguments: { requestId, timeoutSeconds: 5 },
    })
    assert.equal(parseToolText(waitRes).status, 'satisfied')

    // Navigate works and active grant carries lead provenance.
    const navRes = await rpc.call('tools/call', {
      name: 'browser_navigate',
      arguments: { url: 'https://example.com/' },
    })
    assert.equal(parseToolText(navRes).ok, true)
    assert.equal(fake.opened.length, 1)
    assert.equal(fake.opened[0]!.calls.length, 1)

    const activeInbox = await control.getInbox()
    assert.equal(activeInbox.grants.length, 1)
    assert.equal(activeInbox.grants[0]!.sessionKind, 'lead')
    assert.equal(activeInbox.grants[0]!.originHost, 'vscode-copilot')
    assert.equal(activeInbox.grants[0]!.originSessionId, 'chat-lead-42')

    // Closing stdin immediately revokes Chrome and writes a receipt with lead provenance.
    rpc.close()
    await serverPromise

    assert.equal(fake.opened[0]!.revokedReason, 'turn_ended')
    const afterClose = await control.getInbox()
    assert.equal(afterClose.grants.length, 0)
    assert.equal(afterClose.recentlyEnded?.length, 1)
    const receipt = afterClose.recentlyEnded![0]!
    assert.equal(receipt.sessionKind, 'lead')
    assert.equal(receipt.originHost, 'vscode-copilot')
    assert.equal(receipt.originSessionId, 'chat-lead-42')
    assert.equal(receipt.totalActions, 1)
  })

  it('enforces sliding idle TTL, hard lifetime cap, lazy standing grants, and human revoke semantics', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-lead-ttl-'))
    t.after(async () => {
      await rm(dir, { recursive: true, force: true })
    })

    let nowMono = 1_000
    const fake = createFakeBroker()
    const host = new DesktopRuntimeHost({
      rootDir: dir,
      loadBroker: async () => fake.broker,
      notifyOnPendingRequest: false,
      nowMonotonicMs: () => nowMono,
      sweepIntervalMs: 0,
      leadPidCheckIntervalMs: 0,
    })
    t.after(async () => {
      await host.close()
    })

    await host.syncState({
      config: {
        mode: 'browser',
        confirmation: 'local-only',
        defaultGrantTtlSeconds: 900,
        profileRoot: 'desktop-profiles',
        extraDeniedOrigins: [],
        profileRules: [],
        standingGrants: [
          {
            id: 'sg-example',
            project: 'gladeai/glade-board',
            surface: 'browser-origin',
            profileTier: 'dedicated',
            allowedOrigins: ['https://example.com'],
          },
        ],
      },
    })

    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const serverPromise = runDesktopLeadMcpServer({
      rootDir: dir,
      controlSocketPath: host.controlSocket!,
      project: 'gladeai/glade-board',
      originHost: 'claude-code',
      originSessionId: 'lead-ttl-1',
      idleTtlMs: 15 * 60 * 1000,
      hardMaxTtlMs: 60 * 60 * 1000,
      stdin,
      stdout,
      attachSignalHandlers: false,
    })

    const rpc = createJsonRpcHarness(stdin, stdout)
    await rpc.call('initialize', { protocolVersion: '2024-11-05' })

    // Standing grant does NOT open Chrome until the first browser_* call.
    assert.equal(fake.opened.length, 0)
    const firstNav = await rpc.call('tools/call', {
      name: 'browser_navigate',
      arguments: { url: 'https://example.com/' },
    })
    assert.equal(parseToolText(firstNav).ok, true)
    assert.equal(fake.opened.length, 1)

    // Activity at +10m extends sliding idle window past the initial 15m mark.
    nowMono += 10 * 60 * 1000
    const secondNav = await rpc.call('tools/call', {
      name: 'browser_snapshot',
      arguments: {},
    })
    assert.equal(parseToolText(secondNav).ok, true)

    // At +20m (10m after last tool call), grant is still alive thanks to sliding idle.
    nowMono += 10 * 60 * 1000
    const control = createDesktopControlIpcClient({
      socketPath: host.controlSocket!,
    })
    assert.equal((await control.getInbox()).grants.length, 1)

    // Human Revoke closes Chrome immediately AND suppresses silent standing-grant re-open.
    const grantId = (await control.getInbox()).grants[0]!.grantId
    await control.revokeGrant(grantId)
    assert.equal(fake.opened[0]!.revokedReason, 'human_revoked')

    const afterRevokeCall = await rpc.call('tools/call', {
      name: 'browser_navigate',
      arguments: { url: 'https://example.com/' },
    })
    assert.equal(parseToolText(afterRevokeCall).error, 'no_active_grant')
    assert.equal(fake.opened.length, 1)

    // Explicit human-approved expand CAN reopen later in the same lead chat.
    const reopenReq = await rpc.call('tools/call', {
      name: 'desktop_request',
      arguments: {
        kind: 'expand',
        addOrigins: ['https://example.com'],
        reason: 'Reopen browser after manual stop',
        waitSeconds: 0,
      },
    })
    assert.equal(parseToolText(reopenReq).status, 'pending')
    const inbox2 = await control.getInbox()
    await control.submitDecision({
      requestMessageId: inbox2.requests[0]!.requestMessageId,
      requestDigest: inbox2.requests[0]!.requestDigest,
      brokerNonce: inbox2.requests[0]!.brokerNonce,
      decision: 'approved',
      confirmationSurface: 'workbench-local',
    })
    assert.equal(fake.opened.length, 2)

    // Advance past the 60m hard cap with periodic activity -> grant expires anyway.
    for (let step = 0; step < 5; step++) {
      nowMono += 12 * 60 * 1000
      await rpc.call('tools/call', {
        name: 'browser_snapshot',
        arguments: {},
      })
    }
    assert.equal(fake.opened[1]!.revokedReason, 'ttl_expired')

    rpc.close()
    await serverPromise
  })

  it('reaps orphaned lead sessions when the MCP client PID disappears', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-lead-reap-'))
    t.after(async () => {
      await rm(dir, { recursive: true, force: true })
    })

    let clientAlive = true
    const fake = createFakeBroker()
    const host = new DesktopRuntimeHost({
      rootDir: dir,
      loadBroker: async () => fake.broker,
      notifyOnPendingRequest: false,
      sweepIntervalMs: 0,
      leadPidCheckIntervalMs: 0,
      isPidAlive: () => clientAlive,
    })
    t.after(async () => {
      await host.close()
    })

    await host.syncState({
      config: {
        mode: 'browser',
        confirmation: 'local-only',
        defaultGrantTtlSeconds: 900,
        profileRoot: 'desktop-profiles',
        extraDeniedOrigins: [],
        profileRules: [],
        standingGrants: [
          {
            id: 'sg-reap',
            project: 'gladeai/glade-board',
            surface: 'browser-origin',
            profileTier: 'dedicated',
            allowedOrigins: ['https://example.com'],
          },
        ],
      },
    })

    const control = createDesktopControlIpcClient({
      socketPath: host.controlSocket!,
    })
    const reg = await control.registerLeadSession({
      project: 'gladeai/glade-board',
      originHost: 'codex',
      originSessionId: 'dead-pid-chat',
      clientPid: 999999,
    })
    assert.equal(reg.hasStandingGrant, true)

    // Still alive -> reaper leaves it alone.
    assert.equal(await host.reapDeadLeadSessions(), 0)

    // Simulate SIGKILL of client process -> reaper tears down session cleanly.
    clientAlive = false
    assert.equal(await host.reapDeadLeadSessions(), 1)
    assert.equal(await host.reapDeadLeadSessions(), 0)
  })

  it('waits inline during desktop_request when waitSeconds > 0 and returns pending when slice elapses', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-lead-inline-wait-'))
    t.after(async () => {
      await rm(dir, { recursive: true, force: true })
    })

    const fake = createFakeBroker()
    const host = new DesktopRuntimeHost({
      rootDir: dir,
      loadBroker: async () => fake.broker,
      notifyOnPendingRequest: false,
      sweepIntervalMs: 0,
      leadPidCheckIntervalMs: 0,
    })
    t.after(async () => {
      await host.close()
    })

    await host.syncState({
      config: {
        mode: 'browser',
        confirmation: 'local-only',
        defaultGrantTtlSeconds: 900,
        profileRoot: 'desktop-profiles',
        extraDeniedOrigins: [],
        profileRules: [],
        standingGrants: [],
      },
    })

    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const serverPromise = runDesktopLeadMcpServer({
      rootDir: dir,
      controlSocketPath: host.controlSocket!,
      project: 'gladeai/glade-board',
      originHost: 'vscode-copilot',
      originSessionId: 'chat-inline-wait',
      stdin,
      stdout,
      attachSignalHandlers: false,
    })

    const rpc = createJsonRpcHarness(stdin, stdout)
    await rpc.call('initialize', { protocolVersion: '2024-11-05' })
    const control = createDesktopControlIpcClient({
      socketPath: host.controlSocket!,
    })

    // 1. Short waitSeconds elapses before approval -> returns pending with requestId + retryAfterMs.
    const timedOutWaitRes = await rpc.call('tools/call', {
      name: 'desktop_request',
      arguments: {
        kind: 'expand',
        addOrigins: ['https://example.com'],
        reason: 'Wait briefly and return pending',
        waitSeconds: 0.08,
      },
    })
    const pendingBody = parseToolText(timedOutWaitRes)
    assert.equal(pendingBody.status, 'pending')
    assert.equal(typeof pendingBody.requestId, 'string')
    assert.equal(typeof pendingBody.retryAfterMs, 'number')

    // Cancel that first request so we can issue a fresh inline-satisfied request.
    await rpc.call('tools/call', {
      name: 'desktop_cancel',
      arguments: { requestId: pendingBody.requestId },
    })

    // 2. Approval arrives mid-wait -> desktop_request returns satisfied directly in one call.
    const fastReqPromise = rpc.call('tools/call', {
      name: 'desktop_request',
      arguments: {
        kind: 'expand',
        addOrigins: ['https://example.com'],
        reason: 'Approve immediately in one tool call',
        waitSeconds: 5,
      },
    })

    let pendingReq = (await control.getInbox()).requests[0]
    for (let i = 0; i < 40 && !pendingReq; i += 1) {
      await new Promise((r) => setTimeout(r, 25))
      pendingReq = (await control.getInbox()).requests[0]
    }
    assert.ok(pendingReq, 'expected pending request in inbox')
    const decision = await control.submitDecision({
      requestMessageId: pendingReq.requestMessageId,
      requestDigest: pendingReq.requestDigest,
      brokerNonce: pendingReq.brokerNonce,
      decision: 'approved',
      confirmationSurface: 'workbench-local',
    })
    assert.equal(decision.status, 'satisfied')

    const fastBody = parseToolText(await fastReqPromise)
    assert.equal(fastBody.status, 'satisfied')
    assert.equal(fastBody.requestId, pendingReq.requestId)

    rpc.close()
    await serverPromise
  })
})
