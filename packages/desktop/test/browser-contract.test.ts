import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createPlaywrightDesktopBroker,
  DesktopBrokerError,
} from '../src/index.ts'

function detectBrandedChromeExecutable(): string | null {
  const override = process.env.GLADE_CHROME_BIN?.trim()
  if (override && existsSync(override)) return override

  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      ...(process.env.HOME
        ? [
            join(
              process.env.HOME,
              'Applications',
              'Google Chrome.app',
              'Contents',
              'MacOS',
              'Google Chrome',
            ),
          ]
        : []),
    ]
    return candidates.find((p) => existsSync(p)) ?? null
  }

  if (process.platform === 'win32') {
    const roots = [
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
      process.env.LocalAppData,
    ].filter((r): r is string => Boolean(r))
    for (const root of roots) {
      const candidate = join(
        root,
        'Google',
        'Chrome',
        'Application',
        'chrome.exe',
      )
      if (existsSync(candidate)) return candidate
    }
    return null
  }

  for (const candidate of [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/opt/google/chrome/chrome',
  ]) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

interface TestHttpServer {
  readonly server: Server
  readonly origin: string
  readonly hits: string[]
  readonly bytes: number
}

async function startTestServer(
  t: test.TestContext,
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<TestHttpServer> {
  const server = createServer(handler)
  const hits: string[] = []
  let byteCount = 0
  server.on('connection', (socket) => {
    socket.on('data', (chunk: Buffer) => {
      byteCount += chunk.length
    })
  })
  server.prependListener('request', (req) => {
    hits.push(req.url ?? '')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to resolve test HTTP server port.')
  }
  return {
    server,
    origin: `http://127.0.0.1:${String(addr.port)}`,
    hits,
    get bytes() {
      return byteCount
    },
  }
}

function sendHtml(
  res: ServerResponse,
  body: string,
  headers?: Record<string, string>,
): void {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(`<!doctype html><link rel="icon" href="data:,"><body>${body}</body>`)
}

async function readDirectoryFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, {
    recursive: true,
    withFileTypes: true,
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const contents: string[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    contents.push(entry.name)
    contents.push(await readFile(join(entry.parentPath, entry.name), 'utf8'))
  }
  return contents
}

const chromeExecutable = detectBrandedChromeExecutable()
const requireChrome = process.env.GLADE_DESKTOP_REQUIRE_CHROME === '1'

test(
  'live Chrome contract: private-pipe embed, CDP origin fence, 3xx redirects, popups, WS, expansion, and blind handoff',
  { skip: !chromeExecutable && !requireChrome },
  async (t) => {
    assert.ok(
      chromeExecutable,
      'GLADE_DESKTOP_REQUIRE_CHROME=1 requires branded Google Chrome to be installed',
    )

    const workDir = await mkdtemp(join(tmpdir(), 'glade-desktop-live-'))
    t.after(async () => {
      await rm(workDir, { recursive: true, force: true, maxRetries: 3 })
    })
    const profileRoot = join(workDir, 'profiles')
    const outputBaseDir = join(workDir, 'mcp-output')

    const canary = `handoff-secret-${randomUUID()}`
    let releaseSsoBarrier: (() => void) | null = null
    const ssoBarrier = new Promise<void>((resolve) => {
      releaseSsoBarrier = resolve
    })

    const target = await startTestServer(t, (_req, res) => {
      sendHtml(res, '<h1>Expanded Target</h1>')
    })

    const denied = await startTestServer(t, (_req, res) => {
      sendHtml(res, '<h1>Denied Host</h1>')
    })

    const cdn = await startTestServer(t, (req, res) => {
      if (req.url === '/ok.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' })
        res.end('body { color: rgb(1, 2, 3); }')
        return
      }
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' })
      res.end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"/>',
      )
    })

    let appOrigin = ''
    const idp = await startTestServer(t, (req, res) => {
      if (req.url === '/login') {
        sendHtml(
          res,
          `<h1>IdP Login</h1>
          <script>
            console.log(${JSON.stringify(canary)});
            fetch('/wait-barrier').then(() => {
              window.location.href = ${JSON.stringify(`${appOrigin}/complete`)};
            });
          </script>`,
        )
        return
      }
      if (req.url === '/wait-barrier') {
        void ssoBarrier.then(() => {
          res.writeHead(200, { 'Content-Type': 'text/plain' })
          res.end('ok')
        })
        return
      }
      sendHtml(res, '<h1>IdP Other</h1>')
    })

    const app = await startTestServer(t, (req, res) => {
      if (req.url === '/302') {
        res.writeHead(302, { Location: `${target.origin}/from-302` }).end()
        return
      }
      if (req.url === '/307') {
        res.writeHead(307, { Location: `${target.origin}/from-307` }).end()
        return
      }
      if (req.url === '/start-sso') {
        res.writeHead(302, { Location: `${idp.origin}/login` }).end()
        return
      }
      if (req.url === '/img-302') {
        res.writeHead(302, { Location: `${denied.origin}/img-hop` }).end()
        return
      }
      if (req.url === '/popup-302') {
        res.writeHead(302, { Location: `${denied.origin}/popup-hop` }).end()
        return
      }
      if (req.url === '/assets') {
        sendHtml(
          res,
          `
          <link rel="stylesheet" href="${cdn.origin}/ok.css">
          <img id="cdn-img" src="${cdn.origin}/ok.svg">
          <img src="${denied.origin}/img">
          <img src="/img-302">
          <link rel="stylesheet" href="${denied.origin}/css">
          <script src="${denied.origin}/js"></script>
          <iframe src="${target.origin}/frame"></iframe>
          <iframe src="${denied.origin}/frame"></iframe>
          <button id="popup-direct" onclick="window.open('${denied.origin}/popup')">Popup Direct</button>
          <button id="popup-redir" onclick="window.open('${appOrigin}/popup-302')">Popup 302</button>
          <button id="ws-probe" onclick="
            const ws = new WebSocket('${target.origin.replace('http:', 'ws:')}/socket');
            ws.onerror = ws.onclose = () => { this.textContent = 'ws-closed' };
            ws.onopen = () => { this.textContent = 'ws-opened'; ws.close() };
          ">Probe WS</button>
          <script>
            fetch('${denied.origin}/fetch', { mode: 'no-cors' }).catch(() => {});
          </script>
          `,
        )
        return
      }
      if (req.url === '/complete') {
        const cookieHeader = req.headers.cookie ?? ''
        if (!cookieHeader.includes('glade_auth=verified')) {
          sendHtml(
            res,
            '<h1>Authenticated Landing</h1><p>glade_auth=verified</p>',
            {
              'Set-Cookie': 'glade_auth=verified; SameSite=Strict; Path=/',
            },
          )
          return
        }
        sendHtml(
          res,
          `<h1>Authenticated Landing</h1><p>cookie=${cookieHeader}</p>`,
        )
        return
      }
      sendHtml(
        res,
        `<button onclick="this.textContent='clicked-ok'">Go</button>`,
      )
    })
    appOrigin = app.origin

    const broker = createPlaywrightDesktopBroker()
    t.after(async () => {
      await broker.closeAll('worker_aborted')
    })

    const session = await broker.openBrowserSession({
      grantId: 'grant-live-1',
      project: 'acme/live-contract',
      profileRoot,
      persona: 'live-contract',
      scope: {
        surface: 'browser-origin',
        profileTier: 'dedicated',
        allowedOrigins: [app.origin],
        downloadPolicy: 'disabled',
      },
      extraDeniedOrigins: [denied.origin],
      headless: true,
      executablePath: chromeExecutable,
      outputBaseDir,
    })

    // 1. Concurrent session on the same persona fails cleanly with persona_locked.
    await assert.rejects(
      broker.openBrowserSession({
        grantId: 'grant-live-conflict',
        project: 'acme/live-contract',
        profileRoot,
        persona: 'live-contract',
        scope: {
          surface: 'browser-origin',
          profileTier: 'dedicated',
          allowedOrigins: [app.origin],
        },
        headless: true,
        executablePath: chromeExecutable,
      }),
      (err: unknown) =>
        err instanceof DesktopBrokerError && err.code === 'persona_locked',
    )

    // 2. Basic navigation, snapshot generation-1 ref, and click.
    const tools = await session.listTools()
    assert.equal(
      tools.some((tool) => tool.name === 'browser_evaluate'),
      false,
    )
    const navHome = await session.callTool('browser_navigate', {
      url: app.origin,
    })
    assert.notEqual(navHome.isError, true)

    const snap1 = await session.callTool('browser_snapshot', {})
    const refMatch = /\[ref=(1:(?:f\d+)?e\d+)\]/.exec(JSON.stringify(snap1))
    assert.ok(
      refMatch?.[1],
      `expected epoch-1 ref in snapshot: ${JSON.stringify(snap1)}`,
    )
    const epoch1Ref = refMatch[1]

    const clickRes = await session.callTool('browser_click', {
      target: epoch1Ref,
    })
    assert.notEqual(clickRes.isError, true)
    const snapAfterClick = await session.callTool('browser_snapshot', {})
    assert.match(JSON.stringify(snapAfterClick), /clicked-ok/)

    // 3. Disallowed tools and arguments fail closed.
    for (const [toolName, toolArgs] of [
      ['browser_evaluate', { function: '() => 1' }],
      ['browser_run_code_unsafe', { code: 'return 1' }],
      ['browser_file_upload', { paths: ['/etc/hosts'] }],
      ['browser_console_messages', {}],
      ['browser_network_requests', {}],
      ['browser_tabs', { action: 'new', isolatedContext: 'escape' }],
      ['browser_snapshot', { filename: 'escape.txt' }],
      ['browser_click', { target: 'button' }],
    ] as const) {
      await assert.rejects(
        session.callTool(toolName, toolArgs),
        (err: unknown) =>
          err instanceof DesktopBrokerError && err.code === 'tool_denied',
      )
    }

    // 4. Pre-hop 302 and 307 redirect blocking with 0 bytes to target + server-3xx provenance.
    for (const status of [302, 307] as const) {
      await assert.rejects(
        session.callTool('browser_navigate', {
          url: `${app.origin}/${String(status)}`,
        }),
        (err: unknown) =>
          err instanceof DesktopBrokerError && err.code === 'origin_denied',
      )
      assert.equal(
        target.bytes,
        0,
        `expected 0 bytes to target on ${String(status)}`,
      )
      const prov = session.lastBlockedMainFrameNavigation()
      assert.equal(prov?.kind, 'server-3xx-from-allowed')
      assert.equal(prov?.statusCode, status)
      assert.equal(prov?.sourceUrl, `${app.origin}/${String(status)}`)
      assert.equal(prov?.targetUrl, `${target.origin}/from-${String(status)}`)
      assert.equal(prov?.targetOrigin, target.origin)
    }

    // 5. Passive CDN loads, denylisted subresources/iframes/302-img/popups and disallowed WS send 0 bytes.
    await session.callTool('browser_navigate', { url: `${app.origin}/assets` })
    const assetsSnap = await session.callTool('browser_snapshot', {})
    const assetsText = assetsSnap.content
      .filter(
        (item): item is { readonly type: 'text'; readonly text: string } =>
          item.type === 'text' && typeof item.text === 'string',
      )
      .map((item) => item.text)
      .join('\n')
    const popupDirectRef = /Popup Direct" \[ref=(1:(?:f\d+)?e\d+)\]/.exec(
      assetsText,
    )?.[1]
    const popupRedirRef = /Popup 302" \[ref=(1:(?:f\d+)?e\d+)\]/.exec(
      assetsText,
    )?.[1]
    const wsRef = /Probe WS" \[ref=(1:(?:f\d+)?e\d+)\]/.exec(assetsText)?.[1]
    assert.ok(
      popupDirectRef && popupRedirRef && wsRef,
      `expected button refs in snapshot:\n${assetsText}`,
    )

    await session.callTool('browser_click', { target: popupDirectRef })
    await session.callTool('browser_click', { target: popupRedirRef })
    await session.callTool('browser_click', { target: wsRef })
    await session.callTool('browser_wait_for', { text: 'ws-closed', time: 5 })

    assert.ok(cdn.hits.includes('/ok.css'), 'passive CDN CSS should load')
    assert.equal(denied.bytes, 0, 'denylisted host must receive 0 bytes')
    assert.equal(
      target.bytes,
      0,
      'disallowed target iframe + WS must receive 0 bytes',
    )

    // 6. Blind handoff: server 302 -> IdP, disposal drain, early Resume refused,
    //    cookie preserved across clean-page rotation, stale ref rejected, 0 canary leaks.
    await session.callTool('browser_navigate', { url: app.origin })
    await assert.rejects(
      session.callTool('browser_navigate', { url: `${app.origin}/start-sso` }),
      (err: unknown) =>
        err instanceof DesktopBrokerError && err.code === 'origin_denied',
    )
    assert.equal(idp.bytes, 0, 'IdP must receive 0 bytes before human handoff')
    assert.equal(
      session.lastBlockedMainFrameNavigation()?.kind,
      'server-3xx-from-allowed',
    )

    // Provenance-gated auto-navigation permits the verified 302 destination.
    await session.beginHandoff({ autoNavigateUrl: `${idp.origin}/login` })
    assert.equal(session.state(), 'suspended')

    // All agent observation/actuation rejects while suspended.
    await assert.rejects(
      session.callTool('browser_snapshot', {}),
      (err: unknown) =>
        err instanceof DesktopBrokerError && err.code === 'handoff_suspended',
    )

    // Premature Resume while still on IdP returns unsatisfied and keeps freeze active.
    const postcondition = {
      type: 'url_matches' as const,
      pattern: `${app.origin}/complete`,
    }
    const earlyResume = await session.resumeHandoff(postcondition)
    assert.equal(earlyResume.status, 'unsatisfied')
    assert.equal(session.state(), 'suspended')
    await assert.rejects(
      session.callTool('browser_snapshot', {}),
      (err: unknown) =>
        err instanceof DesktopBrokerError && err.code === 'handoff_suspended',
    )

    // Complete simulated human SSO on IdP -> redirects back to app /complete with auth cookie.
    releaseSsoBarrier!()
    const deadline = performance.now() + 8_000
    while (session.originatingPageUrl() !== `${app.origin}/complete`) {
      if (performance.now() >= deadline) {
        throw new Error(
          `Timed out waiting for SSO landing; current URL=${String(session.originatingPageUrl())}`,
        )
      }
      await new Promise((r) => setTimeout(r, 25))
    }

    const resumed = await session.resumeHandoff(postcondition)
    assert.equal(resumed.status, 'satisfied')
    if (resumed.status === 'satisfied') {
      assert.equal(resumed.epoch, 2)
      assert.equal(resumed.landedOrigin, app.origin)
      assert.equal(resumed.landedUrl, `${app.origin}/complete`)
    }
    assert.equal(session.state(), 'ready')
    assert.equal(session.epoch(), 2)

    // Stale epoch-1 ref fails with stale_ref.
    await assert.rejects(
      session.callTool('browser_click', { target: epoch1Ref }),
      (err: unknown) =>
        err instanceof DesktopBrokerError && err.code === 'stale_ref',
    )

    // Fresh snapshot at epoch 2 preserves auth cookie across clean-page rotation
    // and leaks zero IdP console canary strings in replies or epoch-2 output files.
    const snap2 = await session.callTool('browser_snapshot', {})
    const snap2Text = JSON.stringify(snap2)
    assert.match(snap2Text, /glade_auth=verified/)
    assert.doesNotMatch(snap2Text, new RegExp(canary))

    const epoch2Files = await readDirectoryFiles(join(outputBaseDir, 'epoch-2'))
    assert.equal(
      epoch2Files.some((chunk) => chunk.includes(canary)),
      false,
      'epoch-2 outputDir must not contain pre-handoff console canary',
    )

    // 7. Provenance-gated auto-nav refuses direct unapproved URLs AND
    //    in-flight calls are suppressed cleanly when beginHandoff() fires.
    const inFlightWaitAssertion = assert.rejects(
      session.callTool('browser_wait_for', { time: 2 }),
      (err: unknown) =>
        err instanceof DesktopBrokerError && err.code === 'handoff_suspended',
    )
    // Give the in-flight wait a moment to dispatch to upstream before fencing.
    await new Promise((r) => setTimeout(r, 80))
    await session.beginHandoff({
      autoNavigateUrl: `${target.origin}/unverified-direct`,
    })
    await inFlightWaitAssertion
    assert.equal(
      session.originatingPageUrl(),
      `${app.origin}/complete`,
      'direct non-3xx autoNavigateUrl must not navigate Chrome away from safe page',
    )
    assert.equal(target.bytes, 0)
    const resumedAfterRefused = await session.resumeHandoff(postcondition)
    assert.equal(resumedAfterRefused.status, 'satisfied')
    assert.equal(session.epoch(), 3)

    // 8. In-place origin expansion works without restarting Chrome.
    const expanded = session.expandOrigins([target.origin])
    assert.ok(expanded.includes(target.origin))
    const navExpanded = await session.callTool('browser_navigate', {
      url: `${target.origin}/now-allowed`,
    })
    assert.notEqual(navExpanded.isError, true)
    assert.ok(target.hits.includes('/now-allowed'))

    // 9. Clean revocation returns redacted audit summary, fences calls, and releases persona lock.
    const summary = await session.revoke('turn_ended')
    assert.equal(session.state(), 'revoked')
    assert.match(summary.auditDigest, /^[0-9a-f]{64}$/)
    assert.ok((summary.actionCounts.browser_navigate ?? 0) >= 3)
    assert.equal(summary.actionCounts.handoff_begin, 2)
    assert.equal(summary.actionCounts.handoff_resume, 2)
    assert.equal(summary.actionCounts.handoff_auto_nav_denied, 1)

    await assert.rejects(
      session.callTool('browser_snapshot', {}),
      (err: unknown) =>
        err instanceof DesktopBrokerError && err.code === 'grant_revoked',
    )

    // Persona lock released cleanly: reopening succeeds.
    const session2 = await broker.openBrowserSession({
      grantId: 'grant-live-2',
      project: 'acme/live-contract',
      profileRoot,
      persona: 'live-contract',
      scope: {
        surface: 'browser-origin',
        profileTier: 'dedicated',
        allowedOrigins: [app.origin],
      },
      headless: true,
      executablePath: chromeExecutable,
    })
    await session2.revoke('turn_ended')
  },
)
