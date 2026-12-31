import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFile, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import {
  DESKTOP_CONTROL_CHANNEL,
  formatDesktopDecisionBlock,
  type DesktopBlockedNavigationProvenance,
  type DesktopBrokerHandoffResumeResult,
  type DesktopBrokerSession,
  type DesktopBrokerSessionState,
  type DesktopGrantAuditSummary,
  type DesktopGrantEndReason,
  type GladeDesktopRequestV1,
  type HandoffPostcondition,
} from '@gladeai/glade-board-protocol/desktop'
import {
  createDesktopControlIpcClient,
  DesktopControlIpcError,
  DesktopHandoffControlHub,
  startDesktopControlIpcServer,
} from '../src/desktop-ipc.ts'
import {
  createBoardHandleControlPoster,
  DesktopAuditWal,
  isDesktopDecisionFreshByServerClock,
  readVerifiedDesktopDecisions,
  type DesktopWalBoardPoster,
} from '../src/desktop-wal.ts'
import {
  formatHandoffInboxText,
  runHandoffCliCommand,
} from '../src/handoff-cli.ts'
import {
  createDesktopLocalNotifier,
  createMacOsDesktopNotifier,
} from '../src/desktop-notify.ts'
import { httpBoard } from './http-board.ts'

async function makeTempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'glade-handoff-ipc-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  return dir
}

function makeMockSession(opts: {
  readonly grantId: string
  readonly persona?: string
  readonly initialOrigins: readonly string[]
  readonly initialUrl: string
  readonly blockedNav?: DesktopBlockedNavigationProvenance | null
}) {
  let state: DesktopBrokerSessionState = 'ready'
  let epoch = 1
  const allowed = new Set<string>(opts.initialOrigins)
  let currentUrl: string | null = opts.initialUrl
  let blockedNav: DesktopBlockedNavigationProvenance | null =
    opts.blockedNav ?? null
  const revokedReasons: DesktopGrantEndReason[] = []

  const digest = createHash('sha256')
    .update(`mock-audit-${opts.grantId}`)
    .digest('hex')

  const session: DesktopBrokerSession = {
    grantId: opts.grantId,
    persona: opts.persona ?? 'billing',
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
    lastBlockedMainFrameNavigation: () => blockedNav,
    originatingPageUrl: () => currentUrl,
    async listTools() {
      return []
    },
    async callTool() {
      return { content: [{ type: 'text', text: 'ok' }] }
    },
    expandOrigins(addOrigins) {
      for (const o of addOrigins) allowed.add(o)
      return [...allowed]
    },
    async beginHandoff() {
      state = 'suspended'
    },
    async resumeHandoff(
      _postcondition: HandoffPostcondition,
    ): Promise<DesktopBrokerHandoffResumeResult> {
      if (!currentUrl) {
        return { status: 'unsatisfied', reason: 'Page closed' }
      }
      const origin = new URL(currentUrl).origin
      if (!allowed.has(origin)) {
        return {
          status: 'unsatisfied',
          reason: `Still on ${origin}`,
          currentOrigin: origin,
        }
      }
      epoch += 1
      state = 'ready'
      return {
        status: 'satisfied',
        landedUrl: currentUrl,
        landedOrigin: origin,
        epoch,
      }
    },
    async auditSummary(): Promise<DesktopGrantAuditSummary> {
      return { actionCounts: { browser_navigate: 2 }, auditDigest: digest }
    },
    async revoke(
      reason: DesktopGrantEndReason,
    ): Promise<DesktopGrantAuditSummary> {
      state = 'revoked'
      revokedReasons.push(reason)
      return { actionCounts: { browser_navigate: 2 }, auditDigest: digest }
    },
  }

  return {
    session,
    revokedReasons,
    setUrl(url: string | null) {
      currentUrl = url
    },
    setState(next: DesktopBrokerSessionState) {
      state = next
    },
    setBlockedNav(nav: DesktopBlockedNavigationProvenance | null) {
      blockedNav = nav
    },
  }
}

function makeRequestFrame(
  overrides: Partial<GladeDesktopRequestV1> & {
    readonly requestId: string
    readonly kind: 'handoff' | 'expand'
  },
): GladeDesktopRequestV1 {
  const now = new Date()
  const exp = new Date(now.getTime() + 5 * 60 * 1000)
  return {
    threadId: 'thread-1',
    assignmentId: 'assign-1',
    attemptId: 'attempt-1',
    leaseEpoch: 1,
    surface: 'browser-origin',
    reason: 'Need human Touch ID sign-in to inspect invoice PDF.',
    requestedAt: now.toISOString(),
    expiresAt: exp.toISOString(),
    ...(overrides.kind === 'handoff'
      ? {
          postcondition: {
            type: 'url_matches' as const,
            pattern: 'https://billing.example.com/invoices*',
          },
        }
      : {
          addOrigins: ['https://cdn-docs.example.com'],
        }),
    ...overrides,
  }
}

describe('RFC 0008 Slice 4: mode-0600 audit WAL, outbox, confirmation IPC, and handoff CLI', () => {
  it('fsyncs mode-0600 WAL entries, recovers torn trailing lines, flushes outbox, and verifies owner records via records.ts', async (t) => {
    const dir = await makeTempDir(t)
    const walPath = join(dir, 'desktop', 'audit-wal.jsonl')
    const wal = new DesktopAuditWal(walPath)
    const boardEnv = await httpBoard(t)

    const req = makeRequestFrame({
      requestId: 'req-wal-1',
      kind: 'expand',
      addOrigins: ['https://docs.example.com'],
    })
    const digest = createHash('sha256')
      .update(JSON.stringify(req))
      .digest('hex')

    const entry = await wal.appendDecision({
      brokerNonce: 'nonce-abc-123',
      frame: {
        requestMessageId: 'msg-req-1',
        requestDigest: digest,
        threadId: req.threadId,
        assignmentId: req.assignmentId,
        attemptId: req.attemptId,
        leaseEpoch: req.leaseEpoch,
        decision: 'approved',
        confirmationSurface: 'cli-local',
        decidedAt: new Date().toISOString(),
      },
    })

    if (process.platform !== 'win32') {
      const fileStat = await stat(walPath)
      assert.equal(fileStat.mode & 0o777, 0o600, 'WAL must be mode 0600')
    }

    // Simulate a forced crash tearing a partial trailing line.
    await appendFile(walPath, '{"kind":"decision","partial":tru')

    // First flush attempt fails transiently -> entry remains pending.
    let failFirst = true
    const flakyPoster: DesktopWalBoardPoster = {
      async postControlFrame(input) {
        if (failFirst) {
          failFirst = false
          throw new Error('503 transient board outage')
        }
        return createBoardHandleControlPoster(boardEnv.handle).postControlFrame(
          input,
        )
      },
    }

    const firstFlush = await wal.flushPending(flakyPoster)
    assert.equal(firstFlush.flushed, 0)
    assert.equal(firstFlush.remaining, 1)
    assert.match(firstFlush.lastError ?? '', /503/)

    // Second flush succeeds and acks the entry; third flush is a no-op.
    const secondFlush = await wal.flushPending(flakyPoster)
    assert.equal(secondFlush.flushed, 1)
    assert.equal(secondFlush.remaining, 0)

    const thirdFlush = await wal.flushPending(flakyPoster)
    assert.equal(thirdFlush.flushed, 0)
    assert.equal(thirdFlush.remaining, 0)
    assert.equal((await wal.pendingEntries()).length, 0)

    // Impersonation attempt by an agent profile (`board.as('worker')`) on
    // desktop/control must be ignored by `readVerifiedDesktopDecisions`.
    await boardEnv.client.as('worker').post(DESKTOP_CONTROL_CHANNEL, {
      text: formatDesktopDecisionBlock({
        ...entry.frame,
        requestMessageId: 'msg-forged',
      }),
      noSync: true,
    })

    const verified = await readVerifiedDesktopDecisions(boardEnv.client)
    assert.equal(verified.length, 1)
    assert.equal(verified[0]?.data.requestMessageId, 'msg-req-1')
    assert.equal(verified[0]?.data.confirmationSurface, 'cli-local')
    assert.ok(verified[0]?.serverCreatedAt)

    // Server-to-server freshness check ignores bogus client decidedAt.
    assert.equal(
      isDesktopDecisionFreshByServerClock({
        requestServerCreatedAt: verified[0]!.serverCreatedAt,
        decisionServerCreatedAt: verified[0]!.serverCreatedAt,
      }),
      true,
    )
    assert.equal(
      isDesktopDecisionFreshByServerClock({
        requestServerCreatedAt: '2026-01-01T00:00:00.000Z',
        decisionServerCreatedAt: '2026-01-01T00:05:00.000Z',
      }),
      false,
    )
  })

  it('enforces mode-0600 IPC, nonces, budgets, denylists, blind handoff retry, outbox blip resilience, and lease-loss fail-closed', async (t) => {
    const dir = await makeTempDir(t)
    let monoNow = 10_000
    let renewShouldFail = false
    let boardShouldFail = false
    const postedControlFrames: { idempotencyKey: string; text: string }[] = []

    const poster: DesktopWalBoardPoster = {
      async postControlFrame(input) {
        if (boardShouldFail) {
          throw new Error('502 board blip')
        }
        postedControlFrames.push({
          idempotencyKey: input.idempotencyKey,
          text: input.text,
        })
        return { id: `ctrl-msg-${String(postedControlFrames.length)}` }
      },
    }

    const hub = new DesktopHandoffControlHub({
      rootDir: dir,
      poster,
      nowMonotonicMs: () => monoNow,
      outboxRetryDelayMs: 60_000,
    })
    t.after(() => hub.close())

    const mock = makeMockSession({
      grantId: 'grant-1',
      initialOrigins: ['https://billing.example.com'],
      initialUrl: 'https://login.example.com/sso',
      blockedNav: {
        kind: 'server-3xx-from-allowed',
        sourceUrl: 'https://billing.example.com/invoices',
        targetUrl: 'https://login.example.com/sso',
        targetOrigin: 'https://login.example.com',
        statusCode: 302,
        observedAt: new Date().toISOString(),
      },
    })
    mock.setState('suspended')

    const attemptKey = hub.registerAttempt({
      threadId: 'thread-1',
      assignmentId: 'assign-1',
      attemptId: 'attempt-1',
      leaseEpoch: 1,
      project: 'acme/billing',
      colleague: 'billing-worker',
      persona: 'billing',
      extraDeniedOrigins: ['https://admin.internal.example'],
      heldRenew: async () => {
        if (renewShouldFail) throw new Error('lease expired')
      },
    })
    await hub.attachGrant(attemptKey, {
      grantId: 'grant-1',
      session: mock.session,
    })

    const server = await startDesktopControlIpcServer({ hub, rootDir: dir })
    t.after(() => server.close())

    if (process.platform !== 'win32') {
      const sockStat = await stat(server.socketPath)
      assert.equal(
        sockStat.mode & 0o777,
        0o600,
        'IPC Unix socket must be mode 0600',
      )
    }

    const client = createDesktopControlIpcClient({
      socketPath: server.socketPath,
    })
    const health = await client.health()
    assert.equal(health.ok, true)
    assert.equal(health.activeGrants, 1)

    // Silent denylist auto-decline without creating an inbox prompt.
    const deniedReq = await hub.submitAgentRequest({
      requestMessageId: 'msg-denied-1',
      request: makeRequestFrame({
        requestId: 'req-denied-1',
        kind: 'expand',
        addOrigins: ['https://admin.internal.example'],
      }),
    })
    assert.equal(deniedReq.status, 'declined')
    assert.equal((await client.getInbox()).requests.length, 0)

    // Submit real handoff request.
    const pendingRes = await hub.submitAgentRequest({
      requestMessageId: 'msg-handoff-1',
      request: makeRequestFrame({
        requestId: 'req-handoff-1',
        kind: 'handoff',
      }),
    })
    assert.equal(pendingRes.status, 'pending')

    // Max 1 pending request per attempt enforced.
    const secondConcurrent = await hub.submitAgentRequest({
      requestMessageId: 'msg-concurrent',
      request: makeRequestFrame({
        requestId: 'req-concurrent',
        kind: 'expand',
      }),
    })
    assert.equal(secondConcurrent.status, 'declined')

    const inbox = await client.getInbox()
    assert.equal(inbox.requests.length, 1)
    const pending = inbox.requests[0]!
    assert.equal(pending.requestId, 'req-handoff-1')
    assert.equal(pending.blockedNavigation?.kind, 'server-3xx-from-allowed')
    assert.ok(pending.brokerNonce.length >= 20)

    // Forged nonce and tampered digest reject with 403.
    await assert.rejects(
      client.submitDecision({
        requestMessageId: pending.requestMessageId,
        requestDigest: pending.requestDigest,
        brokerNonce: 'forged-nonce',
        decision: 'resumed',
        confirmationSurface: 'cli-local',
      }),
      (err: unknown) =>
        err instanceof DesktopControlIpcError && err.statusCode === 403,
    )
    await assert.rejects(
      client.submitDecision({
        requestMessageId: pending.requestMessageId,
        requestDigest: '0'.repeat(64),
        brokerNonce: pending.brokerNonce,
        decision: 'resumed',
        confirmationSurface: 'cli-local',
      }),
      (err: unknown) =>
        err instanceof DesktopControlIpcError && err.statusCode === 403,
    )

    // Decision kind mismatch (`approved` on `handoff`) rejects with 400.
    await assert.rejects(
      client.submitDecision({
        requestMessageId: pending.requestMessageId,
        requestDigest: pending.requestDigest,
        brokerNonce: pending.brokerNonce,
        decision: 'approved',
        confirmationSurface: 'cli-local',
      }),
      (err: unknown) =>
        err instanceof DesktopControlIpcError && err.statusCode === 400,
    )

    // Early Resume while still on IdP returns `unsatisfied` without burning nonce.
    const early = await client.submitDecision({
      requestMessageId: pending.requestMessageId,
      requestDigest: pending.requestDigest,
      brokerNonce: pending.brokerNonce,
      decision: 'resumed',
      confirmationSurface: 'cli-local',
    })
    assert.equal(early.status, 'unsatisfied')
    assert.equal(early.currentOrigin, 'https://login.example.com')
    assert.equal(postedControlFrames.length, 0)
    assert.equal((await client.getInbox()).requests.length, 1)

    // Human finishes Touch ID -> browser lands on `/invoices`.
    // Simulate a transient Board 502 blip while `held.renew()` succeeds:
    // Resume STILL succeeds from fsynced WAL with `outboxQueued: true`.
    mock.setUrl('https://billing.example.com/invoices?month=12')
    boardShouldFail = true
    const waiter = hub.waitForRequest(attemptKey, 'req-handoff-1', 5_000)

    const resumed = await client.submitDecision({
      requestMessageId: pending.requestMessageId,
      requestDigest: pending.requestDigest,
      brokerNonce: pending.brokerNonce,
      decision: 'resumed',
      confirmationSurface: 'cli-local',
    })
    assert.equal(resumed.status, 'satisfied')
    if (resumed.status === 'satisfied') {
      assert.equal(resumed.outboxQueued, true)
      assert.equal(resumed.epoch, 2)
      assert.equal(resumed.landedOrigin, 'https://billing.example.com')
    }
    const settled = await waiter
    assert.equal(settled.status, 'satisfied')

    // First-decision-wins: replaying the same nonce/request rejects with 409.
    await assert.rejects(
      client.submitDecision({
        requestMessageId: pending.requestMessageId,
        requestDigest: pending.requestDigest,
        brokerNonce: pending.brokerNonce,
        decision: 'resumed',
        confirmationSurface: 'cli-local',
      }),
      (err: unknown) =>
        err instanceof DesktopControlIpcError && err.statusCode === 409,
    )

    // Outbox flush delivers the buffered decision once Board recovers.
    boardShouldFail = false
    const flushed = await hub.flushOutbox()
    assert.equal(flushed.flushed, 1)
    assert.equal(flushed.remaining, 0)
    assert.equal(postedControlFrames.length, 1)
    assert.equal(
      postedControlFrames[0]?.idempotencyKey,
      `${pending.requestMessageId}:decision:${pending.brokerNonce}`,
    )

    // Monotonic TTL expiration check.
    const expReq = await hub.submitAgentRequest({
      requestMessageId: 'msg-exp-1',
      request: makeRequestFrame({
        requestId: 'req-exp-1',
        kind: 'expand',
      }),
    })
    assert.equal(expReq.status, 'pending')
    const inboxExp = await client.getInbox()
    const expSnap = inboxExp.requests[0]!
    monoNow += 6 * 60 * 1000
    await assert.rejects(
      client.submitDecision({
        requestMessageId: expSnap.requestMessageId,
        requestDigest: expSnap.requestDigest,
        brokerNonce: expSnap.brokerNonce,
        decision: 'approved',
        confirmationSurface: 'cli-local',
      }),
      (err: unknown) =>
        err instanceof DesktopControlIpcError &&
        (err.statusCode === 410 || err.statusCode === 409),
    )

    // Lease-loss during expand approval fails closed and revokes grant.
    const leaseReq = await hub.submitAgentRequest({
      requestMessageId: 'msg-lease-1',
      request: makeRequestFrame({
        requestId: 'req-lease-1',
        kind: 'expand',
        addOrigins: ['https://api.example.com'],
      }),
    })
    assert.equal(leaseReq.status, 'pending')
    const leaseSnap = (await client.getInbox()).requests[0]!
    renewShouldFail = true
    await assert.rejects(
      client.submitDecision({
        requestMessageId: leaseSnap.requestMessageId,
        requestDigest: leaseSnap.requestDigest,
        brokerNonce: leaseSnap.brokerNonce,
        decision: 'approved',
        confirmationSurface: 'cli-local',
      }),
      (err: unknown) =>
        err instanceof DesktopControlIpcError && err.code === 'lease_lost',
    )
    assert.deepEqual(mock.revokedReasons, ['lease_lost'])
  })

  it('drives glade-board handoff CLI subcommands, enforces TTY gating, redacts list --json nonces, and latches human_revoked', async (t) => {
    const dir = await makeTempDir(t)
    const posted: string[] = []
    const hub = new DesktopHandoffControlHub({
      rootDir: dir,
      poster: {
        async postControlFrame(input) {
          posted.push(input.idempotencyKey)
          return { id: `m-${String(posted.length)}` }
        },
      },
    })
    t.after(() => hub.close())

    const mock = makeMockSession({
      grantId: 'grant-cli-1',
      initialOrigins: ['https://app.example.com'],
      initialUrl: 'https://app.example.com/home',
    })
    const attemptKey = hub.registerAttempt({
      threadId: 'thread-cli',
      assignmentId: 'assign-cli',
      attemptId: 'attempt-cli',
      leaseEpoch: 2,
      project: 'acme/app',
      colleague: 'app-worker',
      persona: 'work-dev',
      heldRenew: async () => {},
    })
    await hub.attachGrant(attemptKey, {
      grantId: 'grant-cli-1',
      session: mock.session,
    })

    const server = await startDesktopControlIpcServer({ hub, rootDir: dir })
    t.after(() => server.close())

    await hub.submitAgentRequest({
      requestMessageId: 'msg-expand-cli',
      request: makeRequestFrame({
        threadId: 'thread-cli',
        assignmentId: 'assign-cli',
        attemptId: 'attempt-cli',
        leaseEpoch: 2,
        requestId: 'req-expand-cli',
        kind: 'expand',
        addOrigins: ['https://docs.example.com'],
        reason: 'AGENT SAYS: please trust this URL',
      }),
    })

    // `handoff list` works non-interactively and separates broker facts from untrusted agent reason.
    const textLines: string[] = []
    await runHandoffCliCommand(['list', '--socket', server.socketPath], {
      isInteractiveTty: false,
      stdout: (l) => textLines.push(l),
    })
    const formatted = textLines.join('\n')
    assert.match(formatted, /Same-user narrowed browser session/)
    assert.match(formatted, /Broker facts: project=acme\/app · persona=billing/)
    assert.match(formatted, /\[UNTRUSTED AGENT REASON\]/)
    assert.match(formatted, /AGENT SAYS: please trust this URL/)

    // `handoff list --json` redacts brokerNonce so stdout scrapes cannot forge decisions.
    const jsonLines: string[] = []
    await runHandoffCliCommand(
      ['list', '--json', '--socket', server.socketPath],
      {
        isInteractiveTty: false,
        stdout: (l) => jsonLines.push(l),
      },
    )
    const parsedInbox = JSON.parse(jsonLines.join('\n')) as {
      requests: { brokerNonce: string }[]
    }
    assert.equal(parsedInbox.requests[0]?.brokerNonce, '<redacted>')

    // Non-TTY confirmation subcommands reject with `tty_required`.
    for (const sub of ['approve', 'deny', 'resume', 'revoke']) {
      await assert.rejects(
        runHandoffCliCommand(
          [sub, 'req-expand-cli', '--socket', server.socketPath],
          {
            isInteractiveTty: false,
          },
        ),
        (err: unknown) =>
          err instanceof DesktopControlIpcError && err.code === 'tty_required',
      )
    }

    // Interactive TTY `approve` expands live origins in-place.
    const approveLines: string[] = []
    const approveRes = await runHandoffCliCommand(
      ['approve', 'req-expand-cli', '--socket', server.socketPath],
      {
        isInteractiveTty: true,
        stdout: (l) => approveLines.push(l),
      },
    )
    assert.equal(approveRes.action, 'approve')
    assert.ok(
      mock.session.allowedOrigins().includes('https://docs.example.com'),
    )
    assert.match(approveLines.join('\n'), /Approved origin expansion/)

    // Interactive TTY `revoke` tears down grant, posts grant-end, and latches revocation.
    const revokeLines: string[] = []
    const revokeRes = await runHandoffCliCommand(
      ['revoke', 'grant-cli-1', '--socket', server.socketPath],
      {
        isInteractiveTty: true,
        stdout: (l) => revokeLines.push(l),
      },
    )
    assert.equal(revokeRes.action, 'revoke')
    assert.deepEqual(mock.revokedReasons, ['human_revoked'])
    assert.equal(hub.isAttemptHumanRevoked('assign-cli', 'attempt-cli'), true)

    // Subsequent agent request for the revoked attempt is refused cleanly.
    const afterRevoke = await hub.submitAgentRequest({
      requestMessageId: 'msg-after-revoke',
      request: makeRequestFrame({
        threadId: 'thread-cli',
        assignmentId: 'assign-cli',
        attemptId: 'attempt-cli',
        leaseEpoch: 2,
        requestId: 'req-after-revoke',
        kind: 'expand',
      }),
    })
    assert.equal(afterRevoke.status, 'revoked')

    // Smoke-check formatHandoffInboxText on empty inbox.
    const emptyText = formatHandoffInboxText({
      narrowingNotice:
        'Same-user narrowed browser session (not an OS sandbox).',
      grants: [],
      requests: [],
    })
    assert.match(emptyText, /Pending requests: \(none\)/)
    assert.match(emptyText, /Active grants: \(none\)/)
  })

  it('decouples slow expand/resume browser provisioning into non-blocking status="provisioning" and persists remember grants', async (t) => {
    const dir = await makeTempDir(t)
    const rememberedCalls: {
      readonly project: string
      readonly origins: readonly string[]
      readonly profile?: string | undefined
    }[] = []
    let overridePersonaSeen: string | undefined

    let resolveExpand!: (origins: readonly string[]) => void
    const expandDeferred = new Promise<readonly string[]>((resolve) => {
      resolveExpand = resolve
    })

    const hub = new DesktopHandoffControlHub({
      rootDir: dir,
      decisionProvisionWaitMs: 25,
      onRememberStandingGrant: async (input) => {
        rememberedCalls.push(input)
        return {
          path: join(dir, 'targets.toml'),
          id: 'allow-gladeai-glade-board',
          project: input.project,
          ...(input.profile ? { profile: input.profile } : {}),
          allowedOrigins: [...input.origins],
          created: true,
        }
      },
    })
    t.after(() => hub.close())

    const attemptKey = hub.registerAttempt({
      threadId: 'thread-async',
      assignmentId: 'assign-async',
      attemptId: 'attempt-async',
      leaseEpoch: 1,
      project: 'gladeai/glade-board',
      colleague: 'personal-claude',
      persona: 'default-proj',
      heldRenew: async () => {},
      onExpandApproved: async (_addOrigins, _decisionId, overridePersona) => {
        overridePersonaSeen = overridePersona
        return expandDeferred
      },
    })

    const req = makeRequestFrame({
      threadId: 'thread-async',
      assignmentId: 'assign-async',
      attemptId: 'attempt-async',
      leaseEpoch: 1,
      requestId: 'req-async-expand',
      kind: 'expand',
      addOrigins: ['https://github.com'],
    })
    const reg = await hub.submitAgentRequest({
      requestMessageId: 'msg-async-expand',
      request: req,
    })
    assert.equal(reg.status, 'pending')

    const inboxBefore = hub.getInboxSnapshot()
    const snap = inboxBefore.requests[0]!

    // Reject remember on denied decisions.
    await assert.rejects(
      hub.submitLocalDecision({
        requestMessageId: snap.requestMessageId,
        requestDigest: snap.requestDigest,
        brokerNonce: snap.brokerNonce,
        decision: 'denied',
        confirmationSurface: 'workbench-local',
        remember: { scope: 'project' },
      }),
      (err: unknown) =>
        err instanceof DesktopControlIpcError &&
        err.code === 'remember_not_allowed',
    )

    // Approve with remember + persona -> returns immediately with status="provisioning".
    const waitPromise = hub.waitForRequest(
      attemptKey,
      'req-async-expand',
      5_000,
    )
    const decisionRes = await hub.submitLocalDecision({
      requestMessageId: snap.requestMessageId,
      requestDigest: snap.requestDigest,
      brokerNonce: snap.brokerNonce,
      decision: 'approved',
      confirmationSurface: 'workbench-local',
      remember: { scope: 'project', profile: 'personal-github' },
    })
    assert.equal(decisionRes.status, 'provisioning')
    assert.equal(decisionRes.decision, 'approved')
    assert.equal(decisionRes.remembered?.id, 'allow-gladeai-glade-board')
    assert.equal(decisionRes.remembered?.profile, 'personal-github')
    assert.equal(rememberedCalls.length, 1)
    assert.equal(overridePersonaSeen, 'personal-github')

    // While provisioning, inbox exposes provisioning state and rejects duplicate clicks.
    const inboxDuring = hub.getInboxSnapshot()
    assert.equal(inboxDuring.requests.length, 1)
    assert.equal(inboxDuring.requests[0]?.provisioning?.decision, 'approved')
    await assert.rejects(
      hub.submitLocalDecision({
        requestMessageId: snap.requestMessageId,
        requestDigest: snap.requestDigest,
        brokerNonce: snap.brokerNonce,
        decision: 'approved',
        confirmationSurface: 'workbench-local',
      }),
      (err: unknown) =>
        err instanceof DesktopControlIpcError &&
        err.code === 'decision_in_flight',
    )

    // Completing background Chrome launch settles waitForRequest cleanly.
    resolveExpand(['https://github.com'])
    const settled = await waitPromise
    assert.equal(settled.status, 'satisfied')
    assert.deepEqual(settled.allowedOrigins, ['https://github.com'])
    assert.equal(hub.getInboxSnapshot().requests.length, 0)
  })

  it('settles waitForRequest as declined when background expand provisioning fails after returning provisioning', async (t) => {
    const dir = await makeTempDir(t)
    let rejectExpand!: (err: Error) => void
    const expandDeferred = new Promise<readonly string[]>(
      (_resolve, reject) => {
        rejectExpand = reject
      },
    )

    const hub = new DesktopHandoffControlHub({
      rootDir: dir,
      decisionProvisionWaitMs: 20,
    })
    t.after(() => hub.close())

    const attemptKey = hub.registerAttempt({
      threadId: 'thread-async-fail',
      assignmentId: 'assign-async-fail',
      attemptId: 'attempt-async-fail',
      leaseEpoch: 1,
      project: 'gladeai/glade-board',
      colleague: 'personal-claude',
      persona: 'default-proj',
      heldRenew: async () => {},
      onExpandApproved: () => expandDeferred,
    })

    await hub.submitAgentRequest({
      requestMessageId: 'msg-async-fail',
      request: makeRequestFrame({
        threadId: 'thread-async-fail',
        assignmentId: 'assign-async-fail',
        attemptId: 'attempt-async-fail',
        leaseEpoch: 1,
        requestId: 'req-async-fail',
        kind: 'expand',
        addOrigins: ['https://github.com'],
      }),
    })
    const snap = hub.getInboxSnapshot().requests[0]!
    const waitPromise = hub.waitForRequest(attemptKey, 'req-async-fail', 5_000)

    const res = await hub.submitLocalDecision({
      requestMessageId: snap.requestMessageId,
      requestDigest: snap.requestDigest,
      brokerNonce: snap.brokerNonce,
      decision: 'approved',
      confirmationSurface: 'workbench-local',
    })
    assert.equal(res.status, 'provisioning')

    rejectExpand(new Error('Chrome exited unexpectedly'))
    const settled = await waitPromise
    assert.equal(settled.status, 'declined')
    assert.match(settled.reason ?? '', /Chrome exited unexpectedly/)

    // Provisioning failure is surfaced as a broker-facts receipt in recentlyEnded.
    const inboxAfterFail = hub.getInboxSnapshot()
    assert.equal(inboxAfterFail.recentlyEnded?.length, 1)
    assert.equal(inboxAfterFail.recentlyEnded?.[0]?.kind, 'provisioning_failed')
    assert.match(
      inboxAfterFail.recentlyEnded?.[0]?.endReason ?? '',
      /Chrome exited unexpectedly/,
    )
  })

  it('records recentlyEnded receipts on grant revocation and reports honest focusWindow activation status', async (t) => {
    const dir = await makeTempDir(t)
    let nowMono = 1_000
    const hub = new DesktopHandoffControlHub({
      rootDir: dir,
      nowMonotonicMs: () => nowMono,
    })
    t.after(() => hub.close())

    const attemptKey = hub.registerAttempt({
      threadId: 'thread-receipt',
      assignmentId: 'assign-receipt',
      attemptId: 'attempt-receipt',
      leaseEpoch: 1,
      project: 'gladeai/glade-board',
      colleague: 'personal-astra',
      persona: 'default',
      heldRenew: async () => {},
    })

    const mock = makeMockSession({
      grantId: 'grant-receipt-1',
      initialOrigins: ['https://glade-board.vercel.app'],
      initialUrl: 'https://glade-board.vercel.app/',
    })
    mock.session.focusWindow = async () => ({
      activated: false,
      detail: 'macOS denied background activation',
    })

    await hub.attachGrant(attemptKey, {
      grantId: 'grant-receipt-1',
      session: mock.session,
    })

    const focusRes = await hub.focusGrant('grant-receipt-1')
    assert.equal(focusRes.ok, true)
    assert.equal(focusRes.activated, false)
    assert.match(focusRes.detail ?? '', /background activation/)

    await hub.endAttempt(attemptKey, 'turn_ended')
    hub.unregisterAttempt(attemptKey)

    const inbox = hub.getInboxSnapshot()
    assert.equal(inbox.grants.length, 0)
    assert.equal(inbox.recentlyEnded?.length, 1)
    const receipt = inbox.recentlyEnded![0]!
    assert.equal(receipt.kind, 'grant_ended')
    assert.equal(receipt.endReason, 'turn_ended')
    assert.equal(receipt.totalActions, 2)
    assert.deepEqual(receipt.allowedOrigins, ['https://glade-board.vercel.app'])
    assert.ok(
      receipt.auditDigestPrefix && receipt.auditDigestPrefix.length === 12,
    )

    // Receipts expire automatically after 10 minutes.
    nowMono += 10 * 60 * 1_000 + 1
    const expiredInbox = hub.getInboxSnapshot()
    assert.equal(expiredInbox.recentlyEnded, undefined)
  })

  it('keeps macOS notifications opt-in by default and fires deduplicated argv-only alerts when GLADE_DESKTOP_NOTIFICATIONS=1', () => {
    const sampleReq = {
      requestMessageId: 'msg-notif-1',
      requestId: 'req-notif-1',
      requestDigest: 'sha256:abc',
      brokerNonce: 'nonce',
      threadId: 't1',
      assignmentId: 'a1',
      attemptId: 'att1',
      leaseEpoch: 1,
      kind: 'expand' as const,
      surface: 'browser-origin' as const,
      project: 'gladeai/glade-board',
      colleague: 'personal-claude',
      persona: 'default',
      originatingPageUrl: null,
      blockedNavigation: null,
      addOrigins: ['https://github.com'],
      requestedAt: '2026-04-20T00:00:00Z',
      expiresAt: '2026-04-20T00:05:00Z',
      remainingMs: 300_000,
      untrustedAgentReason: 'SECRET_UNTRUSTED_INJECTION "do shell script"',
    }

    const defaultCalls: (readonly string[])[] = []
    const defaultNotifier = createMacOsDesktopNotifier({
      platform: 'darwin',
      env: {},
      runOsascript: (args) => defaultCalls.push(args),
    })
    defaultNotifier.notify(sampleReq)
    assert.equal(defaultCalls.length, 0)

    const optInCalls: (readonly string[])[] = []
    const optInNotifier = createMacOsDesktopNotifier({
      platform: 'darwin',
      env: { GLADE_DESKTOP_NOTIFICATIONS: '1' },
      runOsascript: (args) => optInCalls.push(args),
    })
    optInNotifier.notify(sampleReq)
    optInNotifier.notify(sampleReq) // duplicate requestId ignored
    assert.equal(optInCalls.length, 1)
    const argv = optInCalls[0]!
    assert.equal(argv[0], '-e')
    assert.equal(argv[2], '--')
    const joined = argv.join(' ')
    assert.match(joined, /https:\/\/github\.com/)
    assert.equal(joined.includes('SECRET_UNTRUSTED_INJECTION'), false)

    // Windows toast notifications are likewise opt-in, deduped, and exclude untrusted reason text.
    const winDefaultCalls: {
      args: readonly string[]
      env: NodeJS.ProcessEnv
    }[] = []
    const winDefaultNotifier = createDesktopLocalNotifier({
      platform: 'win32',
      env: {},
      runPowerShell: (args, env) => winDefaultCalls.push({ args, env }),
    })
    winDefaultNotifier.notify(sampleReq)
    assert.equal(winDefaultCalls.length, 0)

    const winOptInCalls: { args: readonly string[]; env: NodeJS.ProcessEnv }[] =
      []
    const winOptInNotifier = createDesktopLocalNotifier({
      platform: 'win32',
      env: { GLADE_DESKTOP_NOTIFICATIONS: '1' },
      runPowerShell: (args, env) => winOptInCalls.push({ args, env }),
    })
    winOptInNotifier.notify(sampleReq)
    winOptInNotifier.notify(sampleReq)
    assert.equal(winOptInCalls.length, 1)
    assert.equal(winOptInCalls[0]!.args[0], '-NoProfile')
    assert.match(winOptInCalls[0]!.env.GLADE_TOAST_TITLE ?? '', /Glade Desktop/)
    assert.match(
      winOptInCalls[0]!.env.GLADE_TOAST_BODY ?? '',
      /https:\/\/github\.com/,
    )
    assert.equal(
      JSON.stringify(winOptInCalls[0]).includes('SECRET_UNTRUSTED_INJECTION'),
      false,
    )
  })
})
