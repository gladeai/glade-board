import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  acquirePersonaLock,
  activateWindowsChromeWindow,
  ALLOWED_BROWSER_TOOLS,
  buildChromeLaunchOptions,
  buildFetchEnablePatterns,
  defaultZeroFocusStartup,
  DesktopBrokerError,
  evaluateFetchRequestPolicy,
  evaluateWebSocketPolicy,
  filterUpstreamToolDefinitions,
  GrantAuditLog,
  InProcessMcpClient,
  loadPlaywrightMcp,
  readPlaywrightMcpVersion,
  resolvePersonaPaths,
  sanitizeToolResult,
  unwrapGenerationRef,
  validateBrowserToolCall,
  validatePersonaSlug,
  websocketUrlToHttpUrl,
} from '../src/index.ts'

async function makeTempDir(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'glade-desktop-unit-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  return dir
}

test('zero-SDK InProcessMcpClient connects to real @playwright/mcp createConnection and filters tools', async () => {
  const version = readPlaywrightMcpVersion()
  assert.match(version, /^\d+\.\d+\.\d+/)

  const mcp = loadPlaywrightMcp()
  const server = await mcp.createConnection(
    { capabilities: ['core'], webmcp: false, ignoreRoots: true },
    async () => {
      throw new Error('contextGetter should not be called during tools/list')
    },
  )
  const client = await InProcessMcpClient.connect(server, {
    name: 'glade-desktop-unit',
    version: '0.5.3',
  })

  try {
    const rawTools = await client.listTools()
    assert.ok(rawTools.length >= 20, 'expected upstream @playwright/mcp tools')
    assert.ok(
      rawTools.some((t) => t.name === 'browser_evaluate'),
      'upstream should expose browser_evaluate before filtering',
    )

    const filtered = filterUpstreamToolDefinitions(rawTools)
    const names = new Set(filtered.map((t) => t.name))

    for (const forbidden of [
      'browser_evaluate',
      'browser_run_code',
      'browser_run_code_unsafe',
      'browser_file_upload',
      'browser_drop',
      'browser_console_messages',
      'browser_network_requests',
      'browser_network_request',
      'browser_close',
      'browser_emulate_media',
    ]) {
      assert.equal(
        names.has(forbidden),
        false,
        `expected ${forbidden} to be stripped from tools/list`,
      )
    }

    for (const expected of ALLOWED_BROWSER_TOOLS) {
      assert.equal(
        names.has(expected),
        true,
        `expected allowlisted tool ${expected} to be present`,
      )
    }

    // Forbidden properties must be removed from advertised schemas.
    const snapshot = filtered.find((t) => t.name === 'browser_snapshot')
    const screenshot = filtered.find(
      (t) => t.name === 'browser_take_screenshot',
    )
    const find = filtered.find((t) => t.name === 'browser_find')
    const tabs = filtered.find((t) => t.name === 'browser_tabs')
    assert.equal(
      'filename' in
        ((snapshot?.inputSchema.properties as Record<string, unknown>) ?? {}),
      false,
    )
    assert.equal(
      'filename' in
        ((screenshot?.inputSchema.properties as Record<string, unknown>) ?? {}),
      false,
    )
    assert.equal(
      'filename' in
        ((find?.inputSchema.properties as Record<string, unknown>) ?? {}),
      false,
    )
    assert.equal(
      'isolatedContext' in
        ((tabs?.inputSchema.properties as Record<string, unknown>) ?? {}),
      false,
    )
  } finally {
    await client.close()
  }
  assert.equal(client.isClosed(), true)
})

test('tool-policy enforces positive allowlist, generation refs, and origin checks', () => {
  const ctx = {
    epoch: 2,
    allowedOrigins: new Set(['https://app.example.com']),
    extraDeniedOrigins: ['https://admin.internal.example'],
  }

  // Allowed calls & ref unwrapping
  const nav = validateBrowserToolCall(
    'browser_navigate',
    { url: 'https://app.example.com/dashboard', _meta: { traceId: 'abc' } },
    ctx,
  )
  assert.deepEqual(nav.arguments, { url: 'https://app.example.com/dashboard' })

  const click = validateBrowserToolCall(
    'browser_click',
    { target: '2:e14', button: 'left' },
    ctx,
  )
  assert.deepEqual(click.arguments, { target: 'e14', button: 'left' })

  const iframeClick = validateBrowserToolCall(
    'browser_click',
    { target: '2:f0e9' },
    ctx,
  )
  assert.deepEqual(iframeClick.arguments, { target: 'f0e9' })

  // Screenshot defaults scale to css
  const shot = validateBrowserToolCall('browser_take_screenshot', {}, ctx)
  assert.deepEqual(shot.arguments, { scale: 'css' })

  // Stale ref rejection
  assert.throws(
    () => validateBrowserToolCall('browser_click', { target: '1:e14' }, ctx),
    (err: unknown) =>
      err instanceof DesktopBrokerError && err.code === 'stale_ref',
  )
  assert.equal(unwrapGenerationRef('2:e7', 'target', 2), 'e7')

  // Raw CSS / XPath selectors rejected as tool_denied
  for (const badTarget of ['button', '#submit', 'e14', 'css=button', '']) {
    assert.throws(
      () =>
        validateBrowserToolCall('browser_click', { target: badTarget }, ctx),
      (err: unknown) =>
        err instanceof DesktopBrokerError && err.code === 'tool_denied',
    )
  }

  // Disallowed tools rejected
  for (const badTool of [
    'browser_evaluate',
    'browser_run_code',
    'browser_run_code_unsafe',
    'browser_file_upload',
    'browser_drop',
    'browser_console_messages',
    'browser_network_requests',
    'browser_network_request',
    'browser_close',
    'devtools_open',
  ]) {
    assert.throws(
      () => validateBrowserToolCall(badTool, {}, ctx),
      (err: unknown) =>
        err instanceof DesktopBrokerError && err.code === 'tool_denied',
    )
  }

  // Forbidden args rejected
  for (const [tool, args] of [
    ['browser_snapshot', { filename: '/tmp/leak.txt' }],
    ['browser_take_screenshot', { filename: 'leak.png' }],
    ['browser_find', { text: 'ok', filename: 'leak.txt' }],
    ['browser_tabs', { action: 'new', isolatedContext: 'other' }],
    ['browser_tabs', { action: 'list', isolatedContext: 'default' }],
    ['browser_tabs', { action: 'list', index: 0 }],
    ['browser_navigate', { url: 'file:///etc/passwd' }],
    ['browser_navigate', { url: 'data:text/html,<h1>x</h1>' }],
    ['browser_navigate', { url: 'javascript:alert(1)' }],
    ['browser_navigate', { url: 'chrome://settings' }],
    ['browser_navigate', { url: 'about:blank' }],
  ] as const) {
    assert.throws(
      () => validateBrowserToolCall(tool, args, ctx),
      (err: unknown) =>
        err instanceof DesktopBrokerError && err.code === 'tool_denied',
      `expected tool_denied for ${tool} ${JSON.stringify(args)}`,
    )
  }

  // Out-of-scope or denylisted navigation origins rejected as origin_denied
  for (const badUrl of [
    'https://other.example.com/',
    'https://workbench.localhost/',
    'https://my.1password.com/',
    'https://admin.internal.example/secret',
  ]) {
    assert.throws(
      () => validateBrowserToolCall('browser_navigate', { url: badUrl }, ctx),
      (err: unknown) =>
        err instanceof DesktopBrokerError && err.code === 'origin_denied',
    )
    assert.throws(
      () =>
        validateBrowserToolCall(
          'browser_tabs',
          { action: 'new', url: badUrl },
          ctx,
        ),
      (err: unknown) =>
        err instanceof DesktopBrokerError && err.code === 'origin_denied',
    )
  }
})

test('sanitizeToolResult rewrites refs, scrubs out-of-scope tabs, and redacts broker paths', () => {
  const result = sanitizeToolResult(
    {
      content: [
        {
          type: 'text',
          text: [
            '### Open tabs',
            '- 0: (current) [App](https://app.example.com/home)',
            '- 1: [Secret](https://idp.example.com/oauth?code=123)',
            '- 2: [Vault](https://1password.com/vault)',
            '### Page',
            '- button "Submit" [ref=e12]',
            '- link "Frame" [ref=f0e3]',
            'Saved in ../../../../secret/profile-dir/epoch-3/snap.yml',
          ].join('\n'),
        },
      ],
    },
    {
      epoch: 3,
      allowedOrigins: new Set(['https://app.example.com']),
      extraDeniedOrigins: [],
      redactPaths: ['/secret/profile-dir'],
    },
  )

  const item = result.content[0]
  assert.equal(item?.type, 'text')
  const text = (item as { type: 'text'; text: string }).text
  assert.match(text, /\[App\]\(https:\/\/app\.example\.com\/home\)/)
  assert.doesNotMatch(text, /idp\.example\.com/)
  assert.doesNotMatch(text, /1password\.com/)
  assert.match(text, /\[ref=3:e12\]/)
  assert.match(text, /\[ref=3:f0e3\]/)
  assert.doesNotMatch(text, /\/secret\/profile-dir/)
  assert.doesNotMatch(text, /\.\.\//)
  assert.match(text, /Saved in <broker-path>\/epoch-3\/snap\.yml/)
})

test('origin-fence policies enforce document allowlist, passive CDN assets, denylist, and WebSockets', () => {
  const allowedOrigins = new Set(['https://app.example.com'])
  const extraDeniedOrigins = new Set(['https://admin.internal.example'])

  // Strict mode
  assert.equal(
    evaluateFetchRequestPolicy({
      url: 'https://app.example.com/page',
      resourceType: 'Document',
      mode: 'strict',
      allowedOrigins,
      extraDeniedOrigins,
    }).allow,
    true,
  )
  assert.equal(
    evaluateFetchRequestPolicy({
      url: 'https://other.example.com/page',
      resourceType: 'Document',
      mode: 'strict',
      allowedOrigins,
      extraDeniedOrigins,
    }).allow,
    false,
  )
  // Passive third-party CDN asset is allowed in v1 document/navigation fence
  assert.equal(
    evaluateFetchRequestPolicy({
      url: 'https://cdn.example.net/app.css',
      resourceType: 'Stylesheet',
      mode: 'strict',
      allowedOrigins,
      extraDeniedOrigins,
    }).allow,
    true,
  )
  // Denylisted targets are blocked across ALL resource types
  for (const deniedUrl of [
    'http://workbench.localhost/api',
    'https://sub.1password.com/icon.png',
    'https://admin.internal.example/script.js',
    'file:///etc/hosts',
    'chrome-extension://abcdef/popup.html',
  ]) {
    for (const resourceType of ['Document', 'Image', 'Script', 'XHR']) {
      assert.equal(
        evaluateFetchRequestPolicy({
          url: deniedUrl,
          resourceType,
          mode: 'strict',
          allowedOrigins,
          extraDeniedOrigins,
        }).allow,
        false,
        `expected ${resourceType} ${deniedUrl} to be blocked`,
      )
    }
  }

  // Human passthrough allows IdP navigation while keeping workbench & extraDenied blocked
  assert.equal(
    evaluateFetchRequestPolicy({
      url: 'https://accounts.google.com/signin',
      resourceType: 'Document',
      mode: 'human-passthrough',
      allowedOrigins,
      extraDeniedOrigins,
    }).allow,
    true,
  )
  assert.equal(
    evaluateFetchRequestPolicy({
      url: 'http://workbench.localhost/handoff',
      resourceType: 'Document',
      mode: 'human-passthrough',
      allowedOrigins,
      extraDeniedOrigins,
    }).allow,
    false,
  )
  assert.equal(
    evaluateFetchRequestPolicy({
      url: 'https://admin.internal.example/x',
      resourceType: 'Document',
      mode: 'human-passthrough',
      allowedOrigins,
      extraDeniedOrigins,
    }).allow,
    false,
  )

  // WebSocket fence
  assert.equal(
    websocketUrlToHttpUrl('wss://app.example.com/ws'),
    'https://app.example.com/ws',
  )
  assert.equal(
    evaluateWebSocketPolicy({
      url: 'wss://app.example.com/ws',
      mode: 'strict',
      allowedOrigins,
      extraDeniedOrigins,
    }).allow,
    true,
  )
  assert.equal(
    evaluateWebSocketPolicy({
      url: 'wss://other.example.com/ws',
      mode: 'strict',
      allowedOrigins,
      extraDeniedOrigins,
    }).allow,
    false,
  )
  assert.equal(
    evaluateWebSocketPolicy({
      url: 'ws://workbench.localhost/ws',
      mode: 'human-passthrough',
      allowedOrigins,
      extraDeniedOrigins,
    }).allow,
    false,
  )

  // Fetch.enable patterns include Document Request+Response and denylisted origins
  const patterns = buildFetchEnablePatterns(['https://admin.internal.example'])
  assert.ok(
    patterns.some(
      (p) => p.requestStage === 'Request' && p.resourceType === 'Document',
    ),
  )
  assert.ok(
    patterns.some(
      (p) => p.requestStage === 'Response' && p.resourceType === 'Document',
    ),
  )
  assert.ok(
    patterns.some((p) => p.urlPattern === 'https://admin.internal.example/*'),
  )
  assert.ok(patterns.some((p) => p.urlPattern === '*://workbench.localhost/*'))
})

test('persona paths and kernel-released SQLite lock enforce mutual exclusion and crash recovery', async (t) => {
  const root = await makeTempDir(t)

  assert.equal(validatePersonaSlug('work-dev'), 'work-dev')
  for (const bad of ['../escape', 'Work', 'a/b', '', '.hidden', 'a..b']) {
    assert.throws(() => validatePersonaSlug(bad))
  }

  const named = resolvePersonaPaths({
    profileRoot: root,
    project: 'acme/billing',
    persona: 'billing',
  })
  assert.equal(named.isNamedPersona, true)
  assert.equal(named.persona, 'billing')
  assert.equal(named.personaDir, join(root, 'personas', 'billing'))

  const fallbackA = resolvePersonaPaths({
    profileRoot: root,
    project: 'acme/billing',
  })
  const fallbackB = resolvePersonaPaths({
    profileRoot: root,
    project: 'acme/other',
  })
  assert.equal(fallbackA.isNamedPersona, false)
  assert.notEqual(fallbackA.personaDir, fallbackB.personaDir)

  // Same-process lock contention
  const lock1 = await acquirePersonaLock(named, { grantId: 'grant-1' })
  await assert.rejects(
    acquirePersonaLock(named, { grantId: 'grant-2' }),
    (err: unknown) =>
      err instanceof DesktopBrokerError && err.code === 'persona_locked',
  )
  await lock1.release()

  // Cross-process lock contention + SIGKILL kernel release
  const holderScript = `
    import { DatabaseSync } from 'node:sqlite'
    import { writeFileSync } from 'node:fs'
    const db = new DatabaseSync(process.argv[1], { timeout: 0 })
    db.exec('PRAGMA busy_timeout = 0')
    db.exec('BEGIN EXCLUSIVE')
    writeFileSync(process.argv[2], JSON.stringify({ pid: process.pid, grantId: 'child-grant', acquiredAt: new Date().toISOString() }))
    process.stdout.write('LOCKED\\n')
    setInterval(() => {}, 60_000)
  `
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      holderScript,
      named.lockDbPath,
      named.ownerFilePath,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  t.after(() => {
    if (child.exitCode === null) child.kill('SIGKILL')
  })

  await new Promise<void>((resolveReady, rejectReady) => {
    let out = ''
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString('utf8')
      if (out.includes('LOCKED')) resolveReady()
    })
    child.once('exit', (code) => {
      if (!out.includes('LOCKED')) {
        rejectReady(new Error(`lock holder exited early: ${String(code)}`))
      }
    })
  })

  await assert.rejects(
    acquirePersonaLock(named, { grantId: 'parent-grant' }),
    (err: unknown) =>
      err instanceof DesktopBrokerError && err.code === 'persona_locked',
  )

  // Force-kill holder without cleanup: OS kernel releases SQLite lock immediately.
  const childPid = child.pid
  const exited = new Promise<void>((r) => child.once('exit', () => r()))
  child.kill('SIGKILL')
  await exited

  const recovered = await acquirePersonaLock(named, {
    grantId: 'recovered-grant',
  })
  assert.equal(recovered.staleOwner?.pid, childPid)
  assert.equal(recovered.staleOwner?.grantId, 'child-grant')
  await recovered.release()
})

test('buildChromeLaunchOptions preserves private pipe, keychain flags, zero-focus mode, and macOS CodeSignClone suppression', () => {
  const headlessLinux = buildChromeLaunchOptions({
    userDataDir: '/tmp/persona',
    headless: true,
    zeroFocusStartup: true,
    allowExtensions: false,
    downloadPolicy: 'disabled',
    platform: 'linux',
  })
  assert.equal(headlessLinux.zeroFocusWindowViaCdp, false)
  assert.equal(headlessLinux.playwrightOptions?.headless, true)
  assert.equal(headlessLinux.playwrightOptions?.acceptDownloads, false)
  assert.equal(headlessLinux.playwrightOptions?.serviceWorkers, 'block')
  assert.deepEqual(headlessLinux.playwrightOptions?.ignoreDefaultArgs, [
    '--use-mock-keychain',
    '--password-store=basic',
  ])
  assert.deepEqual(headlessLinux.playwrightOptions?.args, [
    '--disable-blink-features=AutomationControlled',
  ])

  const withExtDarwin = buildChromeLaunchOptions({
    userDataDir: '/tmp/persona',
    headless: false,
    zeroFocusStartup: false,
    allowExtensions: true,
    downloadPolicy: 'isolated-dir',
    downloadsDir: '/tmp/downloads',
    platform: 'darwin',
  })
  assert.equal(withExtDarwin.zeroFocusWindowViaCdp, false)
  assert.equal(withExtDarwin.playwrightOptions?.acceptDownloads, true)
  assert.equal(withExtDarwin.playwrightOptions?.downloadsPath, '/tmp/downloads')
  assert.deepEqual(withExtDarwin.playwrightOptions?.ignoreDefaultArgs, [
    '--use-mock-keychain',
    '--password-store=basic',
    '--disable-extensions',
  ])
  const extArgs = withExtDarwin.playwrightOptions?.args ?? []
  assert.ok(extArgs.includes('--disable-blink-features=AutomationControlled'))
  const darwinDisableFeat = extArgs.find((a) =>
    a.startsWith('--disable-features='),
  )
  assert.ok(darwinDisableFeat)
  assert.match(darwinDisableFeat, /MacAppCodeSignClone/)
  assert.match(darwinDisableFeat, /AvoidCorsURLLoaderRestartOnRedirect/)

  const zeroFocusDarwin = buildChromeLaunchOptions({
    userDataDir: '/tmp/persona',
    headless: false,
    zeroFocusStartup: true,
    allowExtensions: false,
    downloadPolicy: 'isolated-dir',
    downloadsDir: '/tmp/downloads',
    platform: 'darwin',
  })
  assert.equal(zeroFocusDarwin.zeroFocusWindowViaCdp, true)
  assert.equal(zeroFocusDarwin.playwrightOptions?.ignoreDefaultArgs, true)
  const args = zeroFocusDarwin.playwrightOptions?.args ?? []
  assert.ok(args.includes('--remote-debugging-pipe'))
  assert.ok(args.includes('--no-startup-window'))
  assert.ok(args.includes('--disable-extensions'))
  assert.ok(args.includes('--disable-blink-features=AutomationControlled'))
  assert.ok(args.includes('--user-data-dir=/tmp/persona'))
  const zfDisableFeat = args.find((a) => a.startsWith('--disable-features='))
  assert.ok(zfDisableFeat)
  assert.match(zfDisableFeat, /MacAppCodeSignClone/)
  assert.match(zfDisableFeat, /AvoidCorsURLLoaderRestartOnRedirect/)
  assert.equal(
    args.some((a) =>
      /^(--remote-debugging-port|--use-mock-keychain|--password-store=basic|about:blank)/.test(
        a,
      ),
    ),
    false,
  )

  // Windows enables zero-focus startup by default for headed sessions without macOS-only flags.
  assert.equal(defaultZeroFocusStartup(false, 'darwin'), true)
  assert.equal(defaultZeroFocusStartup(false, 'win32'), true)
  assert.equal(defaultZeroFocusStartup(false, 'linux'), false)
  assert.equal(defaultZeroFocusStartup(true, 'win32'), false)

  const zeroFocusWin = buildChromeLaunchOptions({
    userDataDir:
      'C:\\Users\\alice\\AppData\\Local\\glade-board\\personas\\default',
    headless: false,
    zeroFocusStartup: true,
    allowExtensions: true,
    downloadPolicy: 'isolated-dir',
    downloadsDir: 'C:\\Users\\alice\\AppData\\Local\\glade-board\\downloads',
    platform: 'win32',
  })
  assert.equal(zeroFocusWin.zeroFocusWindowViaCdp, true)
  assert.equal(zeroFocusWin.playwrightOptions?.ignoreDefaultArgs, true)
  const winArgs = zeroFocusWin.playwrightOptions?.args ?? []
  assert.ok(winArgs.includes('--remote-debugging-pipe'))
  assert.ok(winArgs.includes('--no-startup-window'))
  assert.equal(winArgs.includes('--disable-extensions'), false)
  const winDisableFeat = winArgs.find((a) =>
    a.startsWith('--disable-features='),
  )
  assert.ok(winDisableFeat)
  assert.doesNotMatch(winDisableFeat, /MacAppCodeSignClone/)
  assert.match(winDisableFeat, /AvoidCorsURLLoaderRestartOnRedirect/)
})

test('activateWindowsChromeWindow passes profile path via env and maps Win32 activation outcomes', async () => {
  const captured: { args: readonly string[]; dir: string | undefined }[] = []
  const ok = await activateWindowsChromeWindow(
    'C:\\Users\\alice\\profile with spaces',
    async (args, env) => {
      captured.push({ args, dir: env.GLADE_CHROME_USER_DATA_DIR })
      return { stdout: 'activated\r\n' }
    },
  )
  assert.deepEqual(ok, { activated: true })
  assert.equal(captured.length, 1)
  assert.equal(captured[0]!.args[0], '-NoProfile')
  assert.equal(captured[0]!.dir, 'C:\\Users\\alice\\profile with spaces')
  assert.equal(
    captured[0]!.args.join(' ').includes('profile with spaces'),
    false,
    'profile path must travel via env var, not interpolated into PowerShell source',
  )

  const missing = await activateWindowsChromeWindow('C:\\tmp\\p', async () => ({
    stdout: 'not_found\n',
  }))
  assert.equal(missing.activated, false)
  assert.match(missing.detail ?? '', /not_found/)

  const failed = await activateWindowsChromeWindow('C:\\tmp\\p', async () => {
    throw new Error('powershell failed')
  })
  assert.equal(failed.activated, false)
  assert.match(failed.detail ?? '', /powershell failed/)
})

test('GrantAuditLog strips URL paths/queries and produces canonical SHA-256 auditDigest', () => {
  const audit = new GrantAuditLog('grant-audit-1')
  audit.record({
    event: 'tool_call',
    tool: 'browser_navigate',
    outcome: 'allowed',
    urlOrOrigin: 'https://app.example.com/secret/path?token=super-secret',
  })
  audit.record({
    event: 'tool_call',
    tool: 'browser_click',
    outcome: 'allowed',
  })
  audit.record({
    event: 'handoff_begin',
    outcome: 'lifecycle',
  })

  const entries = audit.snapshotEntries()
  assert.equal(entries[0]?.origin, 'https://app.example.com')
  assert.doesNotMatch(JSON.stringify(entries), /super-secret/)
  assert.doesNotMatch(JSON.stringify(entries), /\/secret\/path/)

  const summary = audit.summary()
  assert.deepEqual(summary.actionCounts, {
    browser_click: 1,
    browser_navigate: 1,
    handoff_begin: 1,
  })
  assert.match(summary.auditDigest, /^[0-9a-f]{64}$/)
})
