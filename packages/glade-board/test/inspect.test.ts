import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { board, type Board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import type { DesktopBrokerSession } from '@gladeai/glade-board-protocol/desktop'
import {
  DesktopHandoffControlHub,
  startDesktopControlIpcServer,
} from '../src/desktop-ipc.ts'
import {
  loadPrebuiltInspectorBundle,
  startDelegationInspector,
} from '../src/inspect.ts'
import { createInspectorProxyBackend } from '../src/inspector-proxy-backend.ts'

function rawLoopbackHttp(opts: {
  readonly port: number
  readonly method: 'GET' | 'POST'
  readonly path: string
  readonly headers?: Record<string, string>
  readonly body?: string
}): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      },
    )
    req.on('error', reject)
    if (opts.body !== undefined) req.write(opts.body)
    req.end()
  })
}

describe('glade-board inspect server', () => {
  it('loads the prebuilt delegation inspector bundle with DesktopHandoffBar from dist/inspector/app.js', async () => {
    const bundle = await loadPrebuiltInspectorBundle()
    assert.ok(bundle.length > 10_000, 'expected non-empty prebuilt bundle')
    assert.ok(
      bundle.includes('glade.assignment'),
      'expected delegationProjector bundled',
    )
    assert.ok(
      bundle.includes('Desktop Handoff Inbox'),
      'expected DesktopHandoffBar bundled',
    )
    assert.ok(
      bundle.includes('Untrusted agent text'),
      'expected untrusted agent label bundled',
    )
  })

  it('serves the shell HTML, app.js, enforces x-inspect-token, and accepts configured --host headers', async () => {
    const fakeBoard = {
      async me() {
        return { profile: null }
      },
      async request(path: string) {
        return Response.json({ ok: true, path })
      },
    } as unknown as Board

    const running = await startDelegationInspector({
      board: fakeBoard,
      port: 0,
      hosts: ['board.localhost'],
      page: 'console.log("ok")',
    })

    try {
      const pageRes = await fetch(`${running.url}/c/delegation/example`)
      assert.equal(pageRes.status, 200)
      const html = await pageRes.text()
      assert.ok(html.includes('<div id="root"></div>'))
      assert.ok(
        html.includes('<meta name="inspect-desktop-local" content="1">'),
      )
      const token = /<meta name="inspect-token" content="([^"]+)">/.exec(
        html,
      )?.[1]
      assert.ok(token)

      const appRes = await fetch(`${running.url}/app.js`)
      assert.equal(appRes.status, 200)
      assert.equal(await appRes.text(), 'console.log("ok")')

      const unauth = await fetch(`${running.url}/board/me`)
      assert.equal(unauth.status, 403)

      const authed = await fetch(`${running.url}/board/me`, {
        headers: { 'x-inspect-token': token },
      })
      assert.equal(authed.status, 200)
      assert.deepEqual(await authed.json(), { ok: true, path: '/me' })
    } finally {
      await running.close()
    }
  })

  it('gates /desktop/* confirmation strictly to non-forwarded loopback and stamps inspector-local surface', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-inspect-desktop-'))
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))

    const postedDecisions: { text: string }[] = []
    const hub = new DesktopHandoffControlHub({
      rootDir: dir,
      poster: {
        async postControlFrame(input) {
          postedDecisions.push({ text: input.text })
          return { id: `dec-${String(postedDecisions.length)}` }
        },
      },
    })
    t.after(() => hub.close())

    let focusCount = 0
    const allowed = new Set(['https://app.example.com'])
    const mockSession = {
      grantId: 'grant-insp-1',
      persona: 'work',
      backend: {
        name: '@playwright/mcp',
        version: '0.0.88',
        verifiedFeatures: ['playwright-mcp-embed'],
      },
      state: () => 'ready' as const,
      epoch: () => 1,
      allowedOrigins: () => [...allowed],
      lastBlockedMainFrameNavigation: () => null,
      originatingPageUrl: () => 'https://app.example.com/',
      listTools: async () => [],
      callTool: async () => ({ content: [] }),
      expandOrigins: (add: readonly string[]) => {
        for (const o of add) allowed.add(o)
        return [...allowed]
      },
      beginHandoff: async () => {},
      focusWindow: async () => {
        focusCount += 1
      },
      resumeHandoff: async () => ({
        status: 'satisfied' as const,
        landedUrl: 'https://app.example.com/',
        landedOrigin: 'https://app.example.com',
        epoch: 2,
      }),
      auditSummary: async () => ({
        actionCounts: {},
        auditDigest: 'a'.repeat(64),
      }),
      revoke: async () => ({
        actionCounts: {},
        auditDigest: 'a'.repeat(64),
      }),
    } satisfies DesktopBrokerSession

    const attemptKey = hub.registerAttempt({
      threadId: 'thread-insp',
      assignmentId: 'assign-insp',
      attemptId: 'attempt-insp',
      leaseEpoch: 1,
      project: 'acme/insp',
      colleague: 'worker',
      persona: 'work',
      heldRenew: async () => {},
    })
    await hub.attachGrant(attemptKey, {
      grantId: 'grant-insp-1',
      session: mockSession,
    })

    const ipcServer = await startDesktopControlIpcServer({ hub, rootDir: dir })
    t.after(() => ipcServer.close())

    const now = new Date()
    await hub.submitAgentRequest({
      requestMessageId: 'msg-insp-expand',
      request: {
        threadId: 'thread-insp',
        assignmentId: 'assign-insp',
        attemptId: 'attempt-insp',
        leaseEpoch: 1,
        requestId: 'req-insp-expand',
        kind: 'expand',
        surface: 'browser-origin',
        reason: 'Need docs origin',
        addOrigins: ['https://docs.example.com'],
        requestedAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      },
    })

    const fakeBoard = {
      async me() {
        return { profile: null }
      },
      async request(path: string) {
        return Response.json({ ok: true, path })
      },
    } as unknown as Board

    const running = await startDelegationInspector({
      board: fakeBoard,
      port: 0,
      hosts: ['board.localhost'],
      desktopControlSocketPath: ipcServer.socketPath,
      page: 'console.log("ok")',
    })
    t.after(() => running.close())

    const htmlRes = await fetch(running.url)
    const html = await htmlRes.text()
    const token = /<meta name="inspect-token" content="([^"]+)">/.exec(
      html,
    )?.[1]
    assert.ok(token)

    // Non-loopback `--host board.localhost` page gets inspect-desktop-local="0"
    // and is rejected with 403 on `/desktop/*` even though `/board/me` works.
    const proxiedHtml = await rawLoopbackHttp({
      port: running.port,
      method: 'GET',
      path: '/',
      headers: { host: 'board.localhost' },
    })
    assert.equal(proxiedHtml.status, 200)
    assert.ok(
      proxiedHtml.body.includes(
        '<meta name="inspect-desktop-local" content="0">',
      ),
    )

    const hostDenied = await rawLoopbackHttp({
      port: running.port,
      method: 'GET',
      path: '/desktop/inbox',
      headers: {
        host: 'board.localhost',
        'x-inspect-token': token,
      },
    })
    assert.equal(hostDenied.status, 403)
    assert.match(hostDenied.body, /desktop_confirmation_loopback_only/)

    // Forwarded headers on loopback host are rejected with 403 (or 421 if host check hits first).
    const forwardedDenied = await rawLoopbackHttp({
      port: running.port,
      method: 'GET',
      path: '/desktop/inbox',
      headers: {
        host: `127.0.0.1:${String(running.port)}`,
        'x-forwarded-for': '203.0.113.5',
        'x-inspect-token': token,
      },
    })
    assert.ok(
      forwardedDenied.status === 403 || forwardedDenied.status === 421,
      `expected 403/421 on forwarded header, got ${String(forwardedDenied.status)}`,
    )

    // Direct loopback GET /desktop/inbox succeeds with valid token.
    const inboxRes = await fetch(`${running.url}/desktop/inbox`, {
      headers: { 'x-inspect-token': token },
    })
    assert.equal(inboxRes.status, 200)
    const inbox = (await inboxRes.json()) as {
      available: boolean
      requests: {
        requestMessageId: string
        requestDigest: string
        brokerNonce: string
      }[]
    }
    assert.equal(inbox.available, true)
    assert.equal(inbox.requests.length, 1)
    const pending = inbox.requests[0]!

    // POST /desktop/decisions rejects non-loopback Origin header.
    const badOrigin = await rawLoopbackHttp({
      port: running.port,
      method: 'POST',
      path: '/desktop/decisions',
      headers: {
        host: `127.0.0.1:${String(running.port)}`,
        origin: 'https://board.localhost',
        'content-type': 'application/json',
        'x-inspect-token': token,
      },
      body: JSON.stringify({
        requestMessageId: pending.requestMessageId,
        requestDigest: pending.requestDigest,
        brokerNonce: pending.brokerNonce,
        decision: 'approved',
      }),
    })
    assert.equal(badOrigin.status, 403)

    // Direct loopback POST /desktop/decisions succeeds and server-stamps `inspector-local`
    // (ignoring any client-supplied confirmationSurface).
    const approveRes = await rawLoopbackHttp({
      port: running.port,
      method: 'POST',
      path: '/desktop/decisions',
      headers: {
        host: `127.0.0.1:${String(running.port)}`,
        origin: running.url,
        'content-type': 'application/json',
        'x-inspect-token': token,
      },
      body: JSON.stringify({
        requestMessageId: pending.requestMessageId,
        requestDigest: pending.requestDigest,
        brokerNonce: pending.brokerNonce,
        decision: 'approved',
        confirmationSurface: 'cli-local',
      }),
    })
    assert.equal(approveRes.status, 200)
    const approved = JSON.parse(approveRes.body) as {
      status: string
      allowedOrigins: string[]
    }
    assert.equal(approved.status, 'satisfied')
    assert.ok(approved.allowedOrigins.includes('https://docs.example.com'))
    assert.match(
      postedDecisions[0]?.text ?? '',
      /"confirmationSurface":\s*"inspector-local"/,
    )

    // Direct loopback POST /desktop/grants/:grantId/focus invokes session.focusWindow().
    const focusRes = await rawLoopbackHttp({
      port: running.port,
      method: 'POST',
      path: '/desktop/grants/grant-insp-1/focus',
      headers: {
        host: `127.0.0.1:${String(running.port)}`,
        origin: running.url,
        'content-type': 'application/json',
        'x-inspect-token': token,
      },
      body: '{}',
    })
    assert.equal(focusRes.status, 200)
    assert.equal(focusCount, 1)

    // Direct loopback POST /desktop/grants/:grantId/revoke tears down grant.
    const revokeRes = await rawLoopbackHttp({
      port: running.port,
      method: 'POST',
      path: '/desktop/grants/grant-insp-1/revoke',
      headers: {
        host: `127.0.0.1:${String(running.port)}`,
        origin: running.url,
        'content-type': 'application/json',
        'x-inspect-token': token,
      },
      body: '{}',
    })
    assert.equal(revokeRes.status, 200)
    assert.equal(hub.isAttemptHumanRevoked('assign-insp', 'attempt-insp'), true)
  })

  it('proxies real Board HTTP protocol calls through createInspectorProxyBackend without stray slug query params', async (t) => {
    const backend = local({ memory: true })
    t.after(() => backend.close())
    const srvBoard = board({ backend })
    await srvBoard.post('delegation/demo', 'hello from inspector test')

    const seenUrls: string[] = []
    const running = await startDelegationInspector({
      board: srvBoard,
      port: 0,
      page: 'console.log("ok")',
    })
    t.after(() => running.close())

    const html = await (await fetch(running.url)).text()
    const token = /<meta name="inspect-token" content="([^"]+)">/.exec(
      html,
    )?.[1]
    assert.ok(token)

    const client = board({
      backend: createInspectorProxyBackend({
        baseUrl: `${running.url}/board`,
        token,
        fetch: (input, init) => {
          const url = typeof input === 'string' ? input : input.toString()
          seenUrls.push(url)
          const headers = new Headers(init?.headers)
          if (init?.method && init.method !== 'GET' && init.method !== 'HEAD') {
            headers.set('origin', running.url)
          }
          return fetch(input, { ...init, headers })
        },
      }),
    })

    const me = await client.me()
    assert.equal(me.profile, null)
    const channels = await client.channels()
    assert.ok(channels.channels.some((c) => c.path === 'delegation/demo'))
    const threads = await client.threads({ channel: 'delegation/demo' })
    assert.equal(threads.threads.length, 1)
    assert.equal(threads.threads[0]?.message.text, 'hello from inspector test')

    // Writes pass through cleanly too.
    const posted = await client.post('delegation/demo', 'second message')
    assert.equal(posted.text, 'second message')

    for (const url of seenUrls) {
      assert.equal(
        url.includes('slug='),
        false,
        `inspector proxy must never append ?slug= (saw ${url})`,
      )
      assert.equal(
        url.includes('/v1/messageboard/'),
        false,
        `inspector proxy must speak Board HTTP paths directly (saw ${url})`,
      )
    }
  })

  it('never exposes desktop approval, resume, or revoke tools on glade-board mcp', async () => {
    const mcpSource = await readFile(
      fileURLToPath(new URL('../src/mcp.ts', import.meta.url)),
      'utf8',
    )
    for (const forbidden of [
      'desktop_approve',
      'desktop_resume',
      'desktop_revoke',
      'handoff_approve',
      'handoff_resume',
      'submitLocalDecision',
    ]) {
      assert.equal(
        mcpSource.includes(forbidden),
        false,
        `glade-board mcp must never expose "${forbidden}"`,
      )
    }
  })
})
