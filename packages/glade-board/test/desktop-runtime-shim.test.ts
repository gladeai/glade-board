import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  access,
  chmod,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import {
  createServer as createHttpServer,
  request as httpRequest,
} from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it, type TestContext } from 'node:test'
import type { BoardClaim } from '@gladeai/glade-board-protocol/board'
import { readCollaborationThread } from '@gladeai/glade-board-protocol/collaboration'
import {
  type DesktopBroker,
  type DesktopBrokerHandoffResumeResult,
  type DesktopBrokerOpenBrowserSessionOptions,
  type DesktopBrokerSession,
  type DesktopBrokerSessionState,
  type DesktopGrantAuditSummary,
  type DesktopGrantEndReason,
  type HandoffPostcondition,
} from '@gladeai/glade-board-protocol/desktop'
import {
  createDesktopControlIpcClient,
  DesktopHandoffControlHub,
  startDesktopControlIpcServer,
} from '../src/desktop-ipc.ts'
import { DesktopRuntimeHost } from '../src/desktop-runtime.ts'
import {
  DESKTOP_CONTROL_TOOL_DEFINITIONS,
  runDesktopMcpShim,
  startDesktopAttemptBridgeServer,
  STATIC_BROWSER_TOOL_DEFINITIONS,
} from '../src/desktop-shim.ts'
import {
  createAgentDelegationExecutor,
  type DoctorDesktopHealth,
} from '../src/executor.ts'
import type { DesktopConfig } from '../src/targets.ts'
import { runWorkerTask, type DelegationExecutor } from '../src/worker.ts'
import { httpBoard } from './http-board.ts'

async function makeTempDir(
  t: TestContext,
  prefix = 'glade-s5-',
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  return dir
}

class StdioMcpTestClient {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  private buffer = ''
  private nextId = 1
  private readonly pending = new Map<
    number,
    {
      resolve: (msg: Record<string, unknown>) => void
      reject: (err: Error) => void
    }
  >()

  constructor() {
    this.stdout.setEncoding('utf8')
    this.stdout.on('data', (chunk: string) => {
      this.buffer += chunk
      while (true) {
        const nl = this.buffer.indexOf('\n')
        if (nl < 0) break
        const line = this.buffer.slice(0, nl).trim()
        this.buffer = this.buffer.slice(nl + 1)
        if (!line) continue
        const msg = JSON.parse(line) as Record<string, unknown>
        const id = msg.id
        if (typeof id === 'number') {
          const entry = this.pending.get(id)
          if (entry) {
            this.pending.delete(id)
            entry.resolve(msg)
          }
        }
      }
    })
  }

  request(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.stdin.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`,
      )
    })
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<{
    readonly raw: Record<string, unknown>
    readonly isError: boolean
    readonly text: string
    readonly parsed: Record<string, unknown> | null
  }> {
    const msg = await this.request('tools/call', { name, arguments: args })
    const result = (msg.result ?? {}) as {
      readonly isError?: boolean
      readonly content?: readonly {
        readonly type?: string
        readonly text?: string
      }[]
    }
    const text = result.content?.[0]?.text ?? ''
    let parsed: Record<string, unknown> | null = null
    try {
      parsed = JSON.parse(text) as Record<string, unknown>
    } catch {
      parsed = null
    }
    return {
      raw: msg,
      isError: result.isError === true,
      text,
      parsed,
    }
  }

  close(): void {
    this.stdin.end()
  }
}

interface MockSessionController {
  readonly session: DesktopBrokerSession
  readonly revokedReasons: DesktopGrantEndReason[]
  readonly callLog: {
    readonly name: string
    readonly args: Record<string, unknown>
  }[]
  readonly beginHandoffCalls: {
    readonly autoNavigateUrl?: string | undefined
  }[]
  setCurrentUrl(url: string): void
  setRevokeDelayMs(ms: number): void
}

function makeMockSession(opts: {
  readonly grantId: string
  readonly persona?: string | undefined
  readonly initialOrigins: readonly string[]
  readonly initialUrl?: string | undefined
  readonly onRevoke?: ((reason: DesktopGrantEndReason) => void) | undefined
}): MockSessionController {
  let state: DesktopBrokerSessionState = 'ready'
  let epoch = 1
  const allowed = new Set<string>(opts.initialOrigins)
  let currentUrl: string | null =
    opts.initialUrl ?? `${opts.initialOrigins[0] ?? 'https://app.example'}/`
  let revokeDelayMs = 0
  const revokedReasons: DesktopGrantEndReason[] = []
  const callLog: {
    readonly name: string
    readonly args: Record<string, unknown>
  }[] = []
  const beginHandoffCalls: { readonly autoNavigateUrl?: string | undefined }[] =
    []
  const digest = createHash('sha256')
    .update(`mock-audit-${opts.grantId}`)
    .digest('hex')

  const makeSummary = (): DesktopGrantAuditSummary => ({
    actionCounts: { toolCall: callLog.length },
    auditDigest: digest,
  })

  const session: DesktopBrokerSession = {
    grantId: opts.grantId,
    persona: opts.persona ?? 'dev',
    backend: {
      name: '@playwright/mcp',
      version: '0.0.88',
      verifiedFeatures: [
        'playwright-mcp-embed',
        'private-pipe-launch',
        'cdp-fetch-origin-fence',
        'tool-and-arg-allowlist',
        'blind-handoff',
      ],
    },
    state: () => state,
    epoch: () => epoch,
    allowedOrigins: () => [...allowed],
    lastBlockedMainFrameNavigation: () => null,
    originatingPageUrl: () => currentUrl,
    async listTools() {
      return STATIC_BROWSER_TOOL_DEFINITIONS
    },
    async callTool(name, args = {}) {
      if (state === 'revoked') {
        throw new Error('session revoked')
      }
      if (state === 'suspended') {
        throw new Error('session suspended in handoff')
      }
      callLog.push({ name, args: { ...args } })
      if (name === 'browser_navigate' && typeof args.url === 'string') {
        currentUrl = args.url
      }
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ ok: true, tool: name, url: currentUrl }),
          },
        ],
      }
    },
    expandOrigins(addOrigins) {
      for (const origin of addOrigins) allowed.add(origin)
      return [...allowed]
    },
    async beginHandoff(options) {
      beginHandoffCalls.push({ autoNavigateUrl: options?.autoNavigateUrl })
      state = 'suspended'
    },
    async resumeHandoff(
      postcondition: HandoffPostcondition,
    ): Promise<DesktopBrokerHandoffResumeResult> {
      const landedUrl = currentUrl ?? 'https://app.example/'
      const landedOrigin = new URL(landedUrl).origin
      if (
        postcondition.type === 'origin_matches' &&
        landedOrigin !== postcondition.origin
      ) {
        return {
          status: 'unsatisfied',
          reason: `current origin ${landedOrigin} does not match ${postcondition.origin}`,
          currentOrigin: landedOrigin,
        }
      }
      state = 'ready'
      epoch += 1
      return {
        status: 'satisfied',
        landedUrl,
        landedOrigin,
        epoch,
      }
    },
    async auditSummary() {
      return makeSummary()
    },
    async revoke(reason) {
      if (revokeDelayMs > 0) {
        await new Promise((r) => setTimeout(r, revokeDelayMs))
      }
      state = 'revoked'
      revokedReasons.push(reason)
      opts.onRevoke?.(reason)
      return makeSummary()
    },
  }

  return {
    session,
    revokedReasons,
    callLog,
    beginHandoffCalls,
    setCurrentUrl(url: string) {
      currentUrl = url
    },
    setRevokeDelayMs(ms: number) {
      revokeDelayMs = ms
    },
  }
}

function makeReadyDesktopDoctor(): DoctorDesktopHealth {
  return {
    mode: 'browser',
    confirmation: 'local-only',
    ready: true,
    status: 'ready',
    backend: {
      name: '@playwright/mcp',
      version: '0.0.88',
      verifiedFeatures: [
        'playwright-mcp-embed',
        'private-pipe-launch',
        'cdp-fetch-origin-fence',
        'tool-and-arg-allowlist',
        'blind-handoff',
      ],
    },
    verifiedFeatures: [
      'playwright-mcp-embed',
      'private-pipe-launch',
      'cdp-fetch-origin-fence',
      'tool-and-arg-allowlist',
      'blind-handoff',
    ],
  }
}

function makeDesktopConfig(
  overrides: Partial<DesktopConfig> = {},
): DesktopConfig {
  return {
    mode: 'browser',
    confirmation: 'local-only',
    profileRoot: 'desktop/profiles',
    defaultGrantTtlSeconds: 1800,
    extraDeniedOrigins: [],
    profileRules: [],
    standingGrants: [],
    ...overrides,
  }
}

function makeSimpleExecutor(
  profile: string,
  executeTurn: DelegationExecutor['executeTurn'],
): DelegationExecutor {
  return {
    profile,
    attested: {
      machine: 'mac:test-machine',
      host: 'claude',
      accountPrincipal: 'local:user:test',
      model: 'claude-opus-5-5',
      modelAttestation: 'per_turn',
      capabilities: {
        streaming: true,
        steering: false,
        liveSkillServing: false,
      },
    },
    executeTurn,
  }
}

describe('RFC 0008 Slice 5 — desktop MCP stdio shim and broker bridge', () => {
  it('exposes static browser + control tools from turn start, handles lazy expand, blind handoff, foreground decline, cancel, and auth', async (t) => {
    const dir = await makeTempDir(t)
    const hub = new DesktopHandoffControlHub({ rootDir: dir })
    const controlServer = await startDesktopControlIpcServer({
      hub,
      rootDir: dir,
    })
    const bridgeServer = await startDesktopAttemptBridgeServer({
      hub,
      rootDir: dir,
    })
    t.after(async () => {
      await bridgeServer.close()
      await controlServer.close()
      await hub.close()
    })

    const createdHolder: { current: MockSessionController | null } = {
      current: null,
    }
    const attemptKey = hub.registerAttempt({
      threadId: 'thread-shim-1',
      assignmentId: 'assign-shim-1',
      attemptId: 'att-shim-1',
      leaseEpoch: 1,
      project: 'acme-web',
      colleague: 'claude',
      persona: 'acme',
      heldRenew: async () => undefined,
      onExpandApproved: async (addOrigins) => {
        if (!createdHolder.current) {
          createdHolder.current = makeMockSession({
            grantId: 'dgrant-lazy-1',
            persona: 'acme',
            initialOrigins: addOrigins,
            initialUrl: 'https://app.example/dashboard',
          })
          await hub.attachGrant(attemptKey, {
            grantId: 'dgrant-lazy-1',
            session: createdHolder.current.session,
            ttlMs: 600_000,
          })
          return createdHolder.current.session.allowedOrigins()
        }
        return createdHolder.current.session.expandOrigins(addOrigins)
      },
    })

    const binding = bridgeServer.registerAttemptBinding({
      threadId: 'thread-shim-1',
      assignmentId: 'assign-shim-1',
      attemptId: 'att-shim-1',
      leaseEpoch: 1,
      project: 'acme-web',
      colleague: 'claude',
    })
    const attemptToken = binding.attemptToken

    // Unauthenticated bridge call must fail with 401.
    const unauthStatus = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        {
          socketPath: bridgeServer.socketPath,
          path: '/mcp/tools/call',
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer wrong-token',
          },
        },
        (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        },
      )
      req.on('error', reject)
      req.end(JSON.stringify({ name: 'browser_snapshot', arguments: {} }))
    })
    assert.equal(unauthStatus, 401)

    const client = new StdioMcpTestClient()
    const shimPromise = runDesktopMcpShim({
      attemptToken,
      socketPath: bridgeServer.socketPath,
      stdin: client.stdin,
      stdout: client.stdout,
    })
    t.after(async () => {
      client.close()
      await shimPromise.catch(() => undefined)
    })

    // 1. initialize + tools/list before any grant exists
    const initResp = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-harness', version: '0.1.0' },
    })
    assert.ok(initResp.result)

    const listResp = await client.request('tools/list')
    const listedTools = (
      listResp.result as {
        readonly tools: readonly { readonly name: string }[]
      }
    ).tools
    const names = listedTools.map((tool) => tool.name)
    assert.equal(
      names.length,
      STATIC_BROWSER_TOOL_DEFINITIONS.length +
        DESKTOP_CONTROL_TOOL_DEFINITIONS.length,
    )
    assert.ok(names.includes('browser_navigate'))
    assert.ok(names.includes('browser_snapshot'))
    assert.ok(names.includes('desktop_request'))
    assert.ok(names.includes('desktop_wait'))
    assert.ok(names.includes('desktop_cancel'))

    // 2. Browser tool with no standing grant returns structured no_active_grant
    const noGrant = await client.callTool('browser_navigate', {
      url: 'https://app.example/',
    })
    assert.equal(noGrant.isError, true)
    assert.equal(noGrant.parsed?.error, 'no_active_grant')

    // 3. Foreground request is declined fail-closed in v1
    const fgReq = await client.callTool('desktop_request', {
      kind: 'foreground',
      reason: 'Need native app',
    })
    assert.equal(fgReq.isError, true)
    assert.equal(fgReq.parsed?.error, 'surface_unsupported')

    // 4. Request origin expansion -> approve locally via control.sock -> lazy grant opens
    const expandReq = await client.callTool('desktop_request', {
      kind: 'expand',
      reason: 'Inspect staging dashboard',
      addOrigins: ['https://app.example'],
      waitSeconds: 0,
    })
    assert.equal(expandReq.isError, false)
    assert.equal(expandReq.parsed?.status, 'pending')
    const expandId = expandReq.parsed?.requestId as string
    assert.ok(expandId)

    const controlClient = createDesktopControlIpcClient({
      socketPath: controlServer.socketPath,
    })
    const inbox1 = await controlClient.getInbox()
    assert.equal(inbox1.requests.length, 1)
    const req1 = inbox1.requests[0]!
    const expandDecision = await controlClient.submitDecision({
      requestMessageId: req1.requestMessageId,
      requestDigest: req1.requestDigest,
      brokerNonce: req1.brokerNonce,
      decision: 'approved',
      confirmationSurface: 'cli-local',
    })
    assert.equal(expandDecision.status, 'satisfied')
    assert.ok(createdHolder.current !== null)
    const createdSession = createdHolder.current!

    // Now browser_navigate succeeds over the newly attached session.
    const navOk = await client.callTool('browser_navigate', {
      url: 'https://app.example/dashboard',
    })
    assert.equal(navOk.isError, false)
    assert.equal(navOk.parsed?.ok, true)
    assert.equal(navOk.parsed?.tool, 'browser_navigate')

    // 5. Blind handoff: beginHandoff suspends browser tools, desktop_wait returns ONLY { status }
    const handoffReq = await client.callTool('desktop_request', {
      kind: 'handoff',
      reason: 'Sign in with SSO',
      targetOrigin: 'https://idp.example',
      postcondition: {
        type: 'origin_matches',
        origin: 'https://app.example',
      },
      waitSeconds: 0,
    })
    assert.equal(handoffReq.isError, false)
    const handoffId = handoffReq.parsed?.requestId as string
    assert.equal(createdSession!.beginHandoffCalls.length, 1)

    const suspendedSnap = await client.callTool('browser_snapshot')
    assert.equal(suspendedSnap.isError, true)
    assert.equal(suspendedSnap.parsed?.error, 'handoff_suspended')

    // Start desktop_wait while human completes sign-in; ensure blind return shape
    const waitPromise = client.callTool('desktop_wait', {
      requestId: handoffId,
      timeoutMs: 10_000,
    })
    // Simulate human completing login and clicking Resume via control.sock
    createdSession!.setCurrentUrl(
      'https://app.example/post-sso?secret_token=xyz',
    )
    const inbox2 = await controlClient.getInbox()
    assert.equal(inbox2.requests.length, 1)
    const req2 = inbox2.requests[0]!
    const resumeDecision = await controlClient.submitDecision({
      requestMessageId: req2.requestMessageId,
      requestDigest: req2.requestDigest,
      brokerNonce: req2.brokerNonce,
      decision: 'resumed',
      confirmationSurface: 'inspector-local',
    })
    assert.equal(resumeDecision.status, 'satisfied')

    const waitResult = await waitPromise
    assert.equal(waitResult.isError, false)
    assert.deepEqual(waitResult.parsed, { status: 'satisfied' })
    assert.ok(!waitResult.text.includes('secret_token'))
    assert.ok(!waitResult.text.includes('post-sso'))

    // Browser tools work again after resume.
    const resumedSnap = await client.callTool('browser_snapshot')
    assert.equal(resumedSnap.isError, false)
    assert.equal(resumedSnap.parsed?.ok, true)

    // 6. desktop_cancel revokes active grant and latches grant_revoked
    const cancelGrant = await client.callTool('desktop_cancel', {
      scope: 'grant',
    })
    assert.equal(cancelGrant.isError, false)
    assert.equal(cancelGrant.parsed?.canceled, true)
    assert.deepEqual(createdSession!.revokedReasons, ['agent_canceled'])

    const afterCancel = await client.callTool('browser_snapshot')
    assert.equal(afterCancel.isError, true)
    assert.equal(afterCancel.parsed?.error, 'grant_revoked')

    client.close()
    await shimPromise
  })
})

describe('RFC 0008 Slice 5 — worker revocation barriers and DesktopRuntimeHost', () => {
  it('awaits turn-exit session revocation BEFORE posting the verdict to the Board', async (t) => {
    const dir = await makeTempDir(t)
    const srv = await httpBoard(t)
    const msg = await srv.assign('assign-desktop-barrier-1')
    const eventLog: string[] = []

    const sessionHolder: { current: MockSessionController | null } = {
      current: null,
    }
    const mockBroker: DesktopBroker = {
      backend: makeReadyDesktopDoctor().backend!,
      async openBrowserSession(opts: DesktopBrokerOpenBrowserSessionOptions) {
        sessionHolder.current = makeMockSession({
          grantId: opts.grantId,
          persona: opts.persona,
          initialOrigins: opts.scope.allowedOrigins,
          onRevoke: (reason) => {
            eventLog.push(`session:revoke:${reason}`)
          },
        })
        sessionHolder.current.setRevokeDelayMs(40)
        return sessionHolder.current.session
      },
      async closeAll() {},
    }

    const host = new DesktopRuntimeHost({
      rootDir: dir,
      loadBroker: async () => mockBroker,
    })
    await host.syncState({
      config: makeDesktopConfig({
        standingGrants: [
          {
            id: 'sg-demo',
            project: '*',
            surface: 'browser-origin',
            profileTier: 'dedicated',
            allowedOrigins: ['https://app.example'],
            profile: 'demo',
          },
        ],
      }),
      doctor: makeReadyDesktopDoctor(),
    })
    t.after(async () => {
      await host.close()
    })

    // Wrap board.post and board.reply to record exact verdict posting timestamp in eventLog.
    const recordIfVerdict = (arg: unknown) => {
      const text = typeof arg === 'string' ? arg : JSON.stringify(arg ?? '')
      if (text.includes('glade.verdict@1')) {
        eventLog.push('board:verdict')
      }
    }
    const originalPost = srv.handle.post.bind(srv.handle)
    const originalReply = srv.handle.reply.bind(srv.handle)
    const wrappedBoard = {
      ...srv.handle,
      as(author: string) {
        const scoped = srv.handle.as(author)
        const scopedPost = scoped.post.bind(scoped)
        const scopedReply = scoped.reply.bind(scoped)
        return {
          ...scoped,
          async post(target: string, body: unknown) {
            recordIfVerdict(body)
            return scopedPost(target, body as never)
          },
          async reply(target: string, body: unknown) {
            recordIfVerdict(body)
            return scopedReply(target, body as never)
          },
        }
      },
      async post(target: string, body: unknown) {
        recordIfVerdict(body)
        return originalPost(target, body as never)
      },
      async reply(target: string, body: unknown) {
        recordIfVerdict(body)
        return originalReply(target, body as never)
      },
    } as typeof srv.handle

    const executor = makeSimpleExecutor('worker', async ({ desktopMcp }) => {
      assert.ok(desktopMcp, 'expected per-attempt desktopMcp injection')
      assert.equal(desktopMcp.serverName, 'glade-desktop')
      assert.ok(desktopMcp.attemptToken.length >= 32)
      eventLog.push('executeTurn:done')
      return {
        kind: 'terminal',
        outcome: 'completed_turn',
        hasWrittenReply: true,
        summary: 'Verified dashboard via desktop shim.',
      }
    })

    const outcome = await runWorkerTask({
      board: wrappedBoard,
      taskId: msg.id,
      executor,
      desktopManager: host,
    })

    assert.equal(outcome.status, 'verdict_posted')
    assert.ok(sessionHolder.current !== null)
    assert.deepEqual(sessionHolder.current!.revokedReasons, ['turn_ended'])
    assert.deepEqual(eventLog, [
      'executeTurn:done',
      'session:revoke:turn_ended',
      'board:verdict',
    ])
  })

  it('synchronously fences shim calls and awaits session.revoke on lease loss and external task cancel', async (t) => {
    const dir = await makeTempDir(t)
    const srv = await httpBoard(t)

    // --- Case 1: Lease loss ---
    const msgLease = await srv.assign('assign-desktop-lease-loss-1')
    const rawClaim = await srv.handle.as('worker').tasks.claim(msgLease.id)
    let renewCount = 0
    const leaseLossClaim: BoardClaim = {
      ...rawClaim,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      held: {
        ...rawClaim.held,
        renew: async (leaseSeconds?: number) => {
          renewCount += 1
          if (renewCount >= 3) {
            throw Object.assign(new Error('Claim lost'), {
              status: 409,
              code: 'claim_lost',
            })
          }
          const renewed = await rawClaim.held.renew(leaseSeconds)
          return {
            ...renewed,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }
        },
      },
    }

    const leaseSessions: MockSessionController[] = []
    const host = new DesktopRuntimeHost({
      rootDir: dir,
      loadBroker: async () => ({
        backend: makeReadyDesktopDoctor().backend!,
        async openBrowserSession(opts) {
          const ctrl = makeMockSession({
            grantId: opts.grantId,
            persona: opts.persona,
            initialOrigins: opts.scope.allowedOrigins,
          })
          leaseSessions.push(ctrl)
          return ctrl.session
        },
        async closeAll() {},
      }),
    })
    await host.syncState({
      config: makeDesktopConfig({
        standingGrants: [
          {
            id: 'sg-lease',
            project: '*',
            surface: 'browser-origin',
            profileTier: 'dedicated',
            allowedOrigins: ['https://app.example'],
            profile: 'demo',
          },
        ],
      }),
      doctor: makeReadyDesktopDoctor(),
    })
    t.after(async () => {
      await host.close()
    })

    let shimCodeAfterLeaseLoss: string | undefined
    const leaseExecutor = makeSimpleExecutor(
      'worker',
      async ({ signal, desktopMcp }) => {
        assert.ok(desktopMcp)
        const client = new StdioMcpTestClient()
        const shimDone = runDesktopMcpShim({
          attemptToken: desktopMcp.attemptToken,
          socketPath: desktopMcp.shimSocketPath,
          stdin: client.stdin,
          stdout: client.stdout,
        })
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => resolve(), { once: true })
        })
        const res = await client.callTool('browser_snapshot')
        shimCodeAfterLeaseLoss = String(res.parsed?.error ?? '')
        client.close()
        await shimDone
        return {
          kind: 'uncertain',
          outcome: 'interrupted',
          hasWrittenReply: false,
          summary: 'Lease lost mid-turn.',
        }
      },
    )

    const leaseOutcome = await runWorkerTask({
      board: srv.handle,
      taskId: msgLease.id,
      executor: leaseExecutor,
      existingClaim: leaseLossClaim,
      desktopManager: host,
      leaseTimings: {
        renewIntervalMs: 25,
        retryInitialMs: 15,
        retryMaxMs: 30,
        safetyMarginMs: 1_000,
        renewTimeoutMs: 2_000,
        boundaryRetryMaxMs: 2_000,
      },
    })
    assert.equal(leaseOutcome.status, 'lease_lost')
    assert.equal(shimCodeAfterLeaseLoss, 'lease_lost')
    assert.deepEqual(leaseSessions[0]?.revokedReasons, ['lease_lost'])

    // --- Case 2: External task cancellation watcher ---
    const msgCancel = await srv.assign('assign-desktop-cancel-1')
    let triggerCancel!: () => void
    let shimCodeAfterCancel: string | undefined

    const cancelExecutor = makeSimpleExecutor(
      'worker',
      async ({ signal, desktopMcp }) => {
        assert.ok(desktopMcp)
        const client = new StdioMcpTestClient()
        const shimDone = runDesktopMcpShim({
          attemptToken: desktopMcp.attemptToken,
          socketPath: desktopMcp.shimSocketPath,
          stdin: client.stdin,
          stdout: client.stdout,
        })
        setTimeout(() => triggerCancel(), 25)
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve()
          else signal.addEventListener('abort', () => resolve(), { once: true })
        })
        const res = await client.callTool('browser_snapshot')
        shimCodeAfterCancel = String(res.parsed?.reason ?? '')
        client.close()
        await shimDone
        return {
          kind: 'uncertain',
          outcome: 'interrupted',
          hasWrittenReply: false,
          summary: 'Canceled externally.',
        }
      },
    )

    const cancelOutcome = await runWorkerTask({
      board: srv.handle,
      taskId: msgCancel.id,
      executor: cancelExecutor,
      desktopManager: host,
      watchTaskCancellation: ({ onCanceled }) => {
        triggerCancel = onCanceled
      },
    })
    assert.equal(cancelOutcome.status, 'lease_lost')
    assert.equal(cancelOutcome.leaseLossReason, 'task_canceled')
    assert.equal(shimCodeAfterCancel, 'task_canceled')
    assert.deepEqual(leaseSessions[1]?.revokedReasons, ['task_canceled'])
  })

  it('human revoke tears down browser and latches grant_revoked without aborting the turn', async (t) => {
    const dir = await makeTempDir(t)
    const srv = await httpBoard(t)
    const msg = await srv.assign('assign-desktop-human-revoke-1')
    let sessionCtrl: MockSessionController | null = null

    const host = new DesktopRuntimeHost({
      rootDir: dir,
      loadBroker: async () => ({
        backend: makeReadyDesktopDoctor().backend!,
        async openBrowserSession(opts) {
          sessionCtrl = makeMockSession({
            grantId: opts.grantId,
            persona: opts.persona,
            initialOrigins: opts.scope.allowedOrigins,
          })
          return sessionCtrl.session
        },
        async closeAll() {},
      }),
    })
    await host.syncState({
      config: makeDesktopConfig({
        standingGrants: [
          {
            id: 'sg-revoke',
            project: '*',
            surface: 'browser-origin',
            profileTier: 'dedicated',
            allowedOrigins: ['https://app.example'],
            profile: 'demo',
          },
        ],
      }),
      doctor: makeReadyDesktopDoctor(),
    })
    t.after(async () => {
      await host.close()
    })

    let turnSignalAborted = false
    let codeAfterHumanRevoke: string | undefined

    const executor = makeSimpleExecutor(
      'worker',
      async ({ signal, desktopMcp }) => {
        assert.ok(desktopMcp)
        signal.addEventListener('abort', () => {
          turnSignalAborted = true
        })
        const client = new StdioMcpTestClient()
        const shimDone = runDesktopMcpShim({
          attemptToken: desktopMcp.attemptToken,
          socketPath: desktopMcp.shimSocketPath,
          stdin: client.stdin,
          stdout: client.stdout,
        })

        const before = await client.callTool('browser_snapshot')
        assert.equal(before.isError, false)

        // Human clicks Revoke via local control.sock
        const controlClient = createDesktopControlIpcClient({
          socketPath: host.controlSocket!,
        })
        const inbox = await controlClient.getInbox()
        assert.equal(inbox.grants.length, 1)
        const revokeRes = await controlClient.revokeGrant(
          inbox.grants[0]!.grantId,
        )
        assert.equal(revokeRes.endReason, 'human_revoked')

        const after = await client.callTool('browser_snapshot')
        assert.equal(after.isError, true)
        codeAfterHumanRevoke = String(after.parsed?.error ?? '')

        client.close()
        await shimDone
        return {
          kind: 'terminal',
          outcome: 'completed_turn',
          hasWrittenReply: true,
          summary: 'Handled human revoke gracefully and finished report.',
        }
      },
    )

    const outcome = await runWorkerTask({
      board: srv.handle,
      taskId: msg.id,
      executor,
      desktopManager: host,
    })

    assert.equal(turnSignalAborted, false)
    assert.equal(codeAfterHumanRevoke, 'grant_revoked')
    assert.equal(outcome.status, 'verdict_posted')
    assert.deepEqual(sessionCtrl!.revokedReasons, ['human_revoked'])
  })

  it('never loads desktop broker when mode=off, and fails closed with constraint_mismatch when doctor probe fails with a standing grant', async (t) => {
    const dir = await makeTempDir(t)
    const srv = await httpBoard(t)
    let brokerLoaded = false

    const host = new DesktopRuntimeHost({
      rootDir: dir,
      loadBroker: async () => {
        brokerLoaded = true
        throw new Error('must not load broker')
      },
    })
    await host.syncState({ config: makeDesktopConfig({ mode: 'off' }) })
    t.after(async () => {
      await host.close()
    })

    // 1. mode = "off" -> no broker loaded, no desktopMcp injected
    const msgOff = await srv.assign('assign-desktop-off-1')
    let sawDesktopMcp = true
    const offOutcome = await runWorkerTask({
      board: srv.handle,
      taskId: msgOff.id,
      desktopManager: host,
      executor: makeSimpleExecutor('worker', async ({ desktopMcp }) => {
        sawDesktopMcp = desktopMcp !== undefined
        return {
          kind: 'terminal',
          outcome: 'completed_turn',
          hasWrittenReply: true,
          summary: 'Completed with desktop mode off.',
        }
      }),
    })
    assert.equal(offOutcome.status, 'verdict_posted')
    assert.equal(sawDesktopMcp, false)
    assert.equal(brokerLoaded, false)

    // 2. mode = "browser-only" with standing grant but unready doctor -> constraint_mismatch fail-closed
    await host.syncState({
      config: makeDesktopConfig({
        mode: 'browser',
        standingGrants: [
          {
            id: 'sg-fail-closed',
            project: '*',
            surface: 'browser-origin',
            profileTier: 'dedicated',
            allowedOrigins: ['https://app.example'],
            profile: 'demo',
          },
        ],
      }),
      doctor: {
        mode: 'browser',
        confirmation: 'local-only',
        ready: false,
        status: 'degraded',
        verifiedFeatures: [],
        reason: 'chrome_not_found',
        remediation: 'Install Chrome or Chromium',
      },
    })

    const msgFail = await srv.assign('assign-desktop-unready-1')
    let executeCalled = false
    const failOutcome = await runWorkerTask({
      board: srv.handle,
      taskId: msgFail.id,
      desktopManager: host,
      executor: makeSimpleExecutor('worker', async () => {
        executeCalled = true
        return {
          kind: 'terminal',
          outcome: 'completed_turn',
          hasWrittenReply: true,
          summary: 'should never run',
        }
      }),
    })
    assert.equal(executeCalled, false)
    assert.equal(failOutcome.status, 'constraint_mismatch')
    const view = readCollaborationThread(
      await srv.handle.readThread(msgFail.id),
    )
    assert.equal(view.verdicts.length, 1)
    assert.equal(view.verdicts[0]?.data.outcome, 'constraint_mismatch')
    assert.match(view.verdicts[0]?.body ?? '', /chrome_not_found/)
  })
})

describe('RFC 0008 Slice 5 — real @gladeai/glade-board-desktop headless Chrome smoke', () => {
  it('dynamically loads @gladeai/glade-board-desktop and serves browser_navigate + browser_snapshot over stdio MCP shim', async (t) => {
    const dir = await makeTempDir(t, 'glade-s5-chrome-')
    const fixtureServer = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(
        '<!doctype html><html><head><title>Slice 5 Fixture</title></head><body><h1>Glade Desktop Shim Works</h1></body></html>',
      )
    })
    await new Promise<void>((resolve) =>
      fixtureServer.listen(0, '127.0.0.1', () => resolve()),
    )
    t.after(async () => {
      await new Promise<void>((resolve) => fixtureServer.close(() => resolve()))
    })
    const addr = fixtureServer.address()
    assert.ok(addr && typeof addr === 'object')
    const fixtureOrigin = `http://127.0.0.1:${String(addr.port)}`

    const host = new DesktopRuntimeHost({
      rootDir: dir,
      headless: true,
    })
    await host.syncState({
      config: makeDesktopConfig({
        mode: 'browser',
        standingGrants: [
          {
            id: 'sg-real-chrome',
            project: 'smoke-proj',
            surface: 'browser-origin',
            profileTier: 'dedicated',
            allowedOrigins: [fixtureOrigin],
            profile: 'smoke',
          },
        ],
      }),
      doctor: makeReadyDesktopDoctor(),
    })
    t.after(async () => {
      await host.close()
    })

    let handle
    try {
      handle = await host.prepareAttempt({
        taskId: 'task-real-1',
        threadId: 'thread-real-1',
        assignmentId: 'assign-real-1',
        attemptId: 'att-real-1',
        leaseEpoch: 1,
        project: 'smoke-proj',
        colleague: 'claude',
        heldRenew: async () => undefined,
      })
    } catch (err) {
      if (process.env.GLADE_DESKTOP_REQUIRE_CHROME === '1') {
        throw err
      }
      t.skip(
        `Real Chrome unavailable in environment: ${err instanceof Error ? err.message : String(err)}`,
      )
      return
    }
    assert.ok(handle)

    const client = new StdioMcpTestClient()
    const shimDone = runDesktopMcpShim({
      attemptToken: handle.mcpInjection.attemptToken,
      socketPath: handle.mcpInjection.shimSocketPath,
      stdin: client.stdin,
      stdout: client.stdout,
    })
    t.after(async () => {
      client.close()
      await shimDone.catch(() => undefined)
    })

    await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'smoke', version: '0.1.0' },
    })

    const nav = await client.callTool('browser_navigate', {
      url: `${fixtureOrigin}/`,
    })
    assert.equal(nav.isError, false, nav.text)

    const snap = await client.callTool('browser_snapshot')
    assert.equal(snap.isError, false, snap.text)
    assert.match(snap.text, /Glade Desktop Shim Works/)

    // Fence synchronously -> immediate structured grant_revoked error.
    handle.fenceSync('turn_ended')
    const afterFence = await client.callTool('browser_snapshot')
    assert.equal(afterFence.isError, true)
    assert.equal(afterFence.parsed?.error, 'grant_revoked')
    assert.equal(afterFence.parsed?.reason, 'turn_ended')

    // Revoke tears down Chrome and unregisters the attempt bearer token.
    await handle.revoke('turn_ended')
    const afterRevoke = await client.callTool('browser_snapshot')
    assert.ok(
      afterRevoke.raw.error,
      'unregistered attempt token must fail auth',
    )

    client.close()
    await shimDone
  })
})

describe('RFC 0008 Slice 5 — executor desktop-mcp.json mode-0600 injection & cleanup', () => {
  it('writes mode-0600 desktop-mcp.json for native runners, passes --desktop-mcp, and removes the token file on exit', async (t) => {
    const dir = await makeTempDir(t, 'glade-s5-exec-')
    const workspace = join(dir, 'repo')
    const runsDir = join(dir, 'runs')
    const captureFile = join(dir, 'captured.json')
    const scriptPath = join(dir, 'fake-worker.mjs')
    await mkdtemp(join(dir, 'w-')) // ensure dir exists
    await writeFile(
      scriptPath,
      [
        "import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'",
        "import { join } from 'node:path'",
        'const args = process.argv.slice(2)',
        'const mcpIdx = args.indexOf("--desktop-mcp")',
        'const runIdx = args.indexOf("--run-dir")',
        'const mcpPath = mcpIdx >= 0 ? args[mcpIdx + 1] : null',
        'const runDir = runIdx >= 0 ? args[runIdx + 1] : null',
        'const mcpJson = mcpPath ? JSON.parse(readFileSync(mcpPath, "utf8")) : null',
        'const mcpMode = mcpPath ? (statSync(mcpPath).mode & 0o777) : null',
        `writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({ args, mcpPath, mcpJson, mcpMode }))`,
        'if (runDir) { mkdirSync(runDir, { recursive: true }); writeFileSync(join(runDir, "final.txt"), "ok\\n") }',
      ].join('\n') + '\n',
      { mode: 0o755 },
    )
    let binaryPath = scriptPath
    if (process.platform === 'win32') {
      const cmdPath = join(dir, 'fake-worker.cmd')
      await writeFile(
        cmdPath,
        `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      )
      binaryPath = cmdPath
    } else {
      await writeFile(
        scriptPath,
        `#!${process.execPath}\n` + (await readFile(scriptPath, 'utf8')),
        { mode: 0o755 },
      )
      await chmod(scriptPath, 0o755)
    }

    const executor = createAgentDelegationExecutor({
      target: {
        kind: 'colleague',
        name: 'claude-test',
        backend: 'claude',
        model: 'claude-opus-5-5',
      },
      binaryPath,
      runsDir,
      defaultWorkspace: workspace,
    })

    const res = await executor.executeTurn({
      threadId: 'thread-exec-1',
      attemptId: 'att-exec-1',
      assignment: {
        assignmentId: 'assign-exec-1',
        project: { name: 'demo', workspaceMode: 'none' },
        target: {
          profile: 'claude-test',
          constraints: {},
        },
        guidance: {
          artifactDigest: 'sha256:0000000000000000',
          revision: 'rev-1',
        },
        brief: {
          promptHash: 'sha256:0123456789abcdef',
          summary: 'Check desktop injection',
        },
        reviewPolicy: 'independent_review',
      },
      signal: new AbortController().signal,
      desktopMcp: {
        serverName: 'glade-desktop',
        command: process.execPath,
        args: ['cli.js', 'desktop-shim'],
        attemptToken: 'secret-token-xyz-987',
        shimSocketPath: join(dir, 'shim.sock'),
      },
    })

    assert.equal(res.kind, 'terminal')
    assert.equal(res.outcome, 'completed_turn')

    const captured = JSON.parse(await readFile(captureFile, 'utf8')) as {
      readonly args: readonly string[]
      readonly mcpPath: string | null
      readonly mcpJson: {
        readonly serverName: string
        readonly env: Record<string, string>
      } | null
      readonly mcpMode: number | null
    }
    assert.ok(captured.mcpPath, 'expected --desktop-mcp path in worker argv')
    assert.ok(
      !captured.args.join(' ').includes('secret-token-xyz-987'),
      'attempt bearer token must never appear on argv',
    )
    assert.equal(captured.mcpJson?.serverName, 'glade-desktop')
    assert.equal(
      captured.mcpJson?.env.GLADE_DESKTOP_ATTEMPT_TOKEN,
      'secret-token-xyz-987',
    )
    if (process.platform !== 'win32') {
      assert.equal(captured.mcpMode, 0o600)
    }

    // Token file must be removed once the turn exits.
    await assert.rejects(() => access(captured.mcpPath!))
    assert.ok((await stat(runsDir)).isDirectory())
  })
})

describe('STATIC_BROWSER_TOOL_DEFINITIONS parity with @gladeai/glade-board-desktop tool policy', () => {
  it('matches ALLOWED_BROWSER_TOOLS 1-to-1 and validates representative arguments against tool-policy.ts', async () => {
    const { ALLOWED_BROWSER_TOOLS, validateBrowserToolCall } =
      await import('../../desktop/src/tool-policy.ts')

    const staticNames = STATIC_BROWSER_TOOL_DEFINITIONS.map((t) => t.name)
    assert.deepEqual(
      [...staticNames].sort(),
      [...ALLOWED_BROWSER_TOOLS].sort(),
      'STATIC_BROWSER_TOOL_DEFINITIONS must match ALLOWED_BROWSER_TOOLS 1-to-1',
    )

    const ctx = {
      epoch: 1,
      allowedOrigins: new Set(['https://example.com']),
      extraDeniedOrigins: [] as readonly string[],
    }

    const samples: Record<string, Record<string, unknown>> = {
      browser_navigate: { url: 'https://example.com/docs' },
      browser_navigate_back: {},
      browser_snapshot: { target: '1:e1', depth: 4, boxes: false },
      browser_take_screenshot: {
        target: '1:e1',
        element: 'Hero',
        type: 'png',
        scale: 'css',
        omitBackground: false,
      },
      browser_click: { target: '1:e2', element: 'Submit', button: 'left' },
      browser_hover: { target: '1:e3', element: 'Menu' },
      browser_type: { target: '1:e4', text: 'hello', submit: false },
      browser_fill_form: {
        fields: [
          {
            element: 'Email',
            name: 'email',
            type: 'textbox',
            target: '1:e5',
            value: 'a@example.com',
          },
        ],
      },
      browser_select_option: { target: '1:e6', values: ['opt1'] },
      browser_drag: { startTarget: '1:e7', endTarget: '1:e8' },
      browser_press_key: { key: 'Enter' },
      browser_wait_for: { text: 'Ready' },
      browser_handle_dialog: { accept: true },
      browser_resize: { width: 1280, height: 800 },
      browser_tabs: { action: 'new', url: 'https://example.com/tab' },
      browser_find: { text: 'Sign in', maxResults: 10 },
    }

    for (const def of STATIC_BROWSER_TOOL_DEFINITIONS) {
      const sample = samples[def.name]
      assert.ok(sample, `missing sample for ${def.name}`)
      const props =
        (def.inputSchema as { properties?: Record<string, unknown> })
          .properties ?? {}
      for (const key of Object.keys(sample)) {
        assert.ok(
          key in props,
          `STATIC_BROWSER_TOOL_DEFINITIONS[${def.name}] missing property "${key}"`,
        )
      }
      assert.doesNotThrow(
        () => validateBrowserToolCall(def.name, sample, ctx),
        `tool-policy rejected sample args for ${def.name}`,
      )
    }

    // Also verify browser_find regex mode matches the fallback schema.
    const findDef = STATIC_BROWSER_TOOL_DEFINITIONS.find(
      (t) => t.name === 'browser_find',
    )
    assert.ok(findDef)
    const findProps =
      (findDef.inputSchema as { properties?: Record<string, unknown> })
        .properties ?? {}
    assert.ok(
      'text' in findProps && 'regex' in findProps && 'maxResults' in findProps,
    )
    assert.equal('role' in findProps, false)
    assert.equal('label' in findProps, false)
    assert.doesNotThrow(() =>
      validateBrowserToolCall('browser_find', { regex: 'Sign.*' }, ctx),
    )
  })
})
