import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import {
  checkNonGrantableTarget,
  evaluateBrowserHandoffPostcondition,
  extractCanonicalOriginFromUrl,
  parseCanonicalOrigin,
  validateDesktopGrantScope,
  type DesktopBlockedNavigationProvenance,
  type DesktopBroker,
  type DesktopBrokerHandoffResumeResult,
  type DesktopBrokerOpenBrowserSessionOptions,
  type DesktopBrokerSession,
  type DesktopBrokerSessionState,
  type DesktopFocusWindowResult,
  type DesktopGrantAuditSummary,
  type DesktopGrantEndReason,
  type DesktopMcpToolDefinition,
  type DesktopMcpToolResult,
  type HandoffPostcondition,
  type VerifiedBackendAttestation,
} from '@gladeai/glade-board-protocol/desktop'
import { chromium, type BrowserContext, type Page } from 'playwright-core'
import { GrantAuditLog } from './audit.ts'
import { DesktopBrokerError, isDesktopBrokerError } from './errors.ts'
import { BrowserOriginFence } from './origin-fence.ts'
import {
  acquirePersonaLock,
  resolvePersonaPaths,
  type PersonaLockHandle,
} from './persona-lock.ts'
import {
  filterUpstreamToolDefinitions,
  sanitizeToolResult,
  validateBrowserToolCall,
} from './tool-policy.ts'
import {
  InProcessMcpClient,
  loadPlaywrightMcp,
  readPlaywrightMcpVersion,
} from './transport.ts'

export const REQUIRED_BROWSER_FEATURES: readonly string[] = Object.freeze([
  'playwright-mcp-embed',
  'private-pipe-launch',
  'cdp-fetch-origin-fence',
  'tool-and-arg-allowlist',
  'blind-handoff',
])

const DISPOSAL_DRAIN_TIMEOUT_MS = 3_000
const DISPOSAL_DRAIN_POLL_MS = 10
const INFLIGHT_QUIESCE_TIMEOUT_MS = 5_000
const execFileAsync = promisify(execFile)

async function findDedicatedChromePid(
  userDataDir: string,
): Promise<number | null> {
  if (process.platform !== 'darwin') return null
  try {
    const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,args='], {
      timeout: 2_000,
      maxBuffer: 2 * 1024 * 1024,
    })
    const needle = `--user-data-dir=${userDataDir}`
    for (const line of stdout.split('\n')) {
      if (!line.includes(needle)) continue
      // Only match the root browser process (helpers pass `--type=...`).
      if (line.includes('--type=')) continue
      const match = /^\s*(\d+)\s/.exec(line)
      if (match) {
        const pid = Number.parseInt(match[1]!, 10)
        if (Number.isInteger(pid) && pid > 0) return pid
      }
    }
  } catch {
    // Best-effort OS process lookup.
  }
  return null
}

const JXA_ACTIVATE_PID_SCRIPT = [
  'ObjC.import("AppKit");',
  'function run(argv) {',
  '  var pid = parseInt(argv[0], 10);',
  '  if (!pid || pid <= 0) return "invalid_pid";',
  '  var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid);',
  '  if (!app || app.isNil()) return "not_found";',
  '  var ok = app.activateWithOptions($.NSApplicationActivateIgnoringOtherApps);',
  '  return ok ? "activated" : "rejected";',
  '}',
].join('\n')

async function activateMacOsPid(
  pid: number,
): Promise<DesktopFocusWindowResult> {
  try {
    const { stdout } = await execFileAsync(
      'osascript',
      ['-l', 'JavaScript', '-e', JXA_ACTIVATE_PID_SCRIPT, '--', String(pid)],
      { timeout: 2_000 },
    )
    const outcome = stdout.trim()
    if (outcome === 'activated') {
      return { activated: true }
    }
    return {
      activated: false,
      detail: `macOS AppKit activation returned "${outcome || 'unknown'}" for pid ${String(pid)}.`,
    }
  } catch (err) {
    return {
      activated: false,
      detail: err instanceof Error ? err.message : String(err),
    }
  }
}

const WINDOWS_ACTIVATE_CHROME_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '$targetDir = $env:GLADE_CHROME_USER_DATA_DIR',
  'if ([string]::IsNullOrWhiteSpace($targetDir)) { Write-Output "invalid_dir"; exit 0 }',
  '$normDir = $targetDir.Replace("/", "\\").TrimEnd("\\").ToLowerInvariant()',
  '$procs = Get-CimInstance Win32_Process -Filter "Name = \'chrome.exe\'"',
  '$matchPid = $null',
  'foreach ($p in $procs) {',
  '  $cmd = [string]$p.CommandLine',
  '  if ([string]::IsNullOrEmpty($cmd)) { continue }',
  '  if ($cmd.IndexOf("--type=", [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { continue }',
  '  $normCmd = $cmd.Replace("/", "\\").ToLowerInvariant()',
  '  if ($normCmd.Contains("--user-data-dir=" + $normDir) -or $normCmd.Contains("--user-data-dir=`"" + $normDir)) {',
  '    $matchPid = [int]$p.ProcessId',
  '    break',
  '  }',
  '}',
  'if ($null -eq $matchPid) { Write-Output "not_found"; exit 0 }',
  'if (-not ("GladeWin32Focus" -as [type])) {',
  '  Add-Type -TypeDefinition @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'public static class GladeWin32Focus {',
  '  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
  '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);',
  '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
  '  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);',
  '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
  '  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
  '  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);',
  '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);',
  '  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();',
  '  public static IntPtr FindVisibleWindow(uint pid) {',
  '    IntPtr found = IntPtr.Zero;',
  '    EnumWindows((hWnd, lParam) => {',
  '      if (!IsWindowVisible(hWnd)) return true;',
  '      uint winPid = 0;',
  '      GetWindowThreadProcessId(hWnd, out winPid);',
  '      if (winPid == pid) { found = hWnd; return false; }',
  '      return true;',
  '    }, IntPtr.Zero);',
  '    return found;',
  '  }',
  '  public static bool ActivateWindow(IntPtr hWnd) {',
  '    if (hWnd == IntPtr.Zero) return false;',
  '    ShowWindow(hWnd, IsIconic(hWnd) ? 9 : 5);',
  '    if (SetForegroundWindow(hWnd)) { BringWindowToTop(hWnd); return true; }',
  '    IntPtr fg = GetForegroundWindow();',
  '    uint fgPid = 0;',
  '    uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;',
  '    uint curThread = GetCurrentThreadId();',
  '    bool attached = false;',
  '    try {',
  '      if (fgThread != 0 && fgThread != curThread) {',
  '        attached = AttachThreadInput(curThread, fgThread, true);',
  '      }',
  '      BringWindowToTop(hWnd);',
  '      return SetForegroundWindow(hWnd);',
  '    } finally {',
  '      if (attached) AttachThreadInput(curThread, fgThread, false);',
  '    }',
  '  }',
  '}',
  '"@',
  '}',
  '$proc = Get-Process -Id $matchPid -ErrorAction SilentlyContinue',
  '$hwnd = if ($null -ne $proc -and $proc.MainWindowHandle -ne [IntPtr]::Zero) { $proc.MainWindowHandle } else { [GladeWin32Focus]::FindVisibleWindow([uint32]$matchPid) }',
  'if ($hwnd -eq [IntPtr]::Zero) { Write-Output "no_window"; exit 0 }',
  '$ok = [GladeWin32Focus]::ActivateWindow($hwnd)',
  'if ($ok) { Write-Output "activated" } else { Write-Output "rejected" }',
].join('\n')

export async function activateWindowsChromeWindow(
  userDataDir: string,
  runPowerShell?: (
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ) => Promise<{ readonly stdout: string }>,
): Promise<DesktopFocusWindowResult> {
  const args = [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    WINDOWS_ACTIVATE_CHROME_SCRIPT,
  ] as const
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GLADE_CHROME_USER_DATA_DIR: userDataDir,
  }
  try {
    const { stdout } = runPowerShell
      ? await runPowerShell(args, env)
      : await execFileAsync('powershell.exe', [...args], {
          timeout: 4_000,
          windowsHide: true,
          env,
        })
    const outcome = stdout.trim()
    if (outcome === 'activated') {
      return { activated: true }
    }
    return {
      activated: false,
      detail: `Windows Win32 activation returned "${outcome || 'unknown'}" for Chrome profile.`,
    }
  } catch (err) {
    return {
      activated: false,
      detail: err instanceof Error ? err.message : String(err),
    }
  }
}

export function defaultZeroFocusStartup(
  headless: boolean,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return !headless && (platform === 'darwin' || platform === 'win32')
}

/**
 * Core Playwright Chromium disabled features preserved across both launch
 * branches so appending macOS-specific switches never clobbers Playwright's
 * own `--disable-features` list (Chromium applies last-wins semantics).
 */
const PLAYWRIGHT_BASE_DISABLED_FEATURES: readonly string[] = Object.freeze([
  'AvoidUnnecessaryBeforeUnloadCheckSync',
  'DestroyProfileOnBrowserClose',
  'HttpsUpgrades',
  'HttpsFirstBalancedModeAutoEnable',
  'LensOverlay',
  'MediaRouter',
  'PaintHolding',
  'SuppressFullscreenFromUnfocusedView',
  'ThirdPartyStoragePartitioning',
  'AvoidCorsURLLoaderRestartOnRedirect',
  'OptimizationHints',
  'NetworkTimeServiceQuerying',
  'AimEnabled',
  'PreconnectToSearch',
])

/**
 * On macOS, branded Chrome's `CodeSignCloneManager` hard-links
 * `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` into
 * `$DARWIN_USER_TEMP_DIR/../X/` on startup so Keystone updates won't invalidate
 * a long-running process's code signature. When Chrome is spawned by a
 * LaunchAgent-hosted broker, macOS TCC attributes that `file-link` to
 * `glade-board` and pops an App Management (`kTCCServiceSystemPolicyAppBundles`)
 * block alert. Broker grants are short-lived and turn/session-scoped, so
 * disabling `MacAppCodeSignClone` eliminates the TCC denial cleanly.
 */
function buildDisabledFeaturesArg(platform: NodeJS.Platform): string {
  const features =
    platform === 'darwin'
      ? [...PLAYWRIGHT_BASE_DISABLED_FEATURES, 'MacAppCodeSignClone']
      : [...PLAYWRIGHT_BASE_DISABLED_FEATURES]
  return `--disable-features=${features.join(',')}`
}

/**
 * Audited explicit Chromium launch flags used when launching headed macOS
 * Chrome with `--no-startup-window` for zero-focus startup (preserving
 * Playwright's safe automation flags while omitting `--use-mock-keychain`,
 * `--password-store=basic`, and `about:blank`).
 */
const AUDITED_ZERO_FOCUS_CHROME_ARGS: readonly string[] = Object.freeze([
  '--disable-field-trial-config',
  '--disable-background-networking',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-back-forward-cache',
  '--disable-breakpad',
  '--disable-client-side-phishing-detection',
  '--disable-component-extensions-with-background-pages',
  '--disable-component-update',
  '--no-default-browser-check',
  '--disable-default-apps',
  '--disable-dev-shm-usage',
  '--allow-pre-commit-input',
  '--disable-hang-monitor',
  '--disable-ipc-flooding-protection',
  '--disable-popup-blocking',
  '--disable-prompt-on-repost',
  '--disable-renderer-backgrounding',
  '--force-color-profile=srgb',
  '--metrics-recording-only',
  '--no-first-run',
  '--no-service-autorun',
  '--disable-search-engine-choice-screen',
  '--disable-infobars',
  '--disable-sync',
  '--do-not-de-elevate',
  '--disable-blink-features=AutomationControlled',
])

export interface BuiltChromeLaunchOptions {
  readonly zeroFocusWindowViaCdp: boolean
  readonly playwrightOptions: Parameters<
    typeof chromium.launchPersistentContext
  >[1]
}

/**
 * Build private-pipe branded Chrome launch options. Strips mock-keychain flags
 * so platform authenticators (Touch ID / Keychain passkeys) remain available,
 * isolates or disables downloads, blocks service workers, and never opens a
 * loopback `--remote-debugging-port`.
 */
export function buildChromeLaunchOptions(input: {
  readonly userDataDir: string
  readonly headless: boolean
  readonly zeroFocusStartup: boolean
  readonly allowExtensions: boolean
  readonly downloadPolicy: 'isolated-dir' | 'disabled'
  readonly downloadsDir?: string | undefined
  readonly executablePath?: string | undefined
  readonly platform?: NodeJS.Platform | undefined
}): BuiltChromeLaunchOptions {
  const platform = input.platform ?? process.platform
  const disabledFeaturesArg = buildDisabledFeaturesArg(platform)
  const zeroFocusWindowViaCdp = !input.headless && input.zeroFocusStartup
  const baseOptions: Record<string, unknown> = {
    headless: input.headless,
    chromiumSandbox: true,
    serviceWorkers: 'block',
    acceptDownloads: input.downloadPolicy === 'isolated-dir',
    ...(input.downloadPolicy === 'isolated-dir' &&
    input.downloadsDir !== undefined
      ? { downloadsPath: input.downloadsDir }
      : {}),
    ...(input.executablePath !== undefined
      ? { executablePath: input.executablePath }
      : { channel: 'chrome' }),
  }

  if (zeroFocusWindowViaCdp) {
    const args = [
      ...AUDITED_ZERO_FOCUS_CHROME_ARGS,
      disabledFeaturesArg,
      ...(input.allowExtensions ? [] : ['--disable-extensions']),
      `--user-data-dir=${input.userDataDir}`,
      '--remote-debugging-pipe',
      '--no-startup-window',
    ]
    return {
      zeroFocusWindowViaCdp: true,
      playwrightOptions: {
        ...baseOptions,
        ignoreDefaultArgs: true,
        args,
      } as Parameters<typeof chromium.launchPersistentContext>[1],
    }
  }

  const ignoreDefaultArgs = ['--use-mock-keychain', '--password-store=basic']
  if (input.allowExtensions) {
    ignoreDefaultArgs.push('--disable-extensions')
  }

  return {
    zeroFocusWindowViaCdp: false,
    playwrightOptions: {
      ...baseOptions,
      ignoreDefaultArgs,
      args: [
        '--disable-blink-features=AutomationControlled',
        ...(platform === 'darwin' ? [disabledFeaturesArg] : []),
      ],
    } as Parameters<typeof chromium.launchPersistentContext>[1],
  }
}

async function ensureInitialPage(
  context: BrowserContext,
  zeroFocusWindowViaCdp: boolean,
): Promise<Page> {
  const existing = context.pages().find((p) => !p.isClosed())
  if (existing) return existing

  if (zeroFocusWindowViaCdp) {
    const browser = context.browser()
    if (browser) {
      const cdp = await browser.newBrowserCDPSession()
      try {
        const pagePromise = context.waitForEvent('page', { timeout: 10_000 })
        await cdp.send('Target.createTarget', {
          url: 'about:blank',
          newWindow: true,
          background: true,
        })
        return await pagePromise
      } finally {
        await cdp.detach().catch(() => {})
      }
    }
  }
  return await context.newPage()
}

function validateHandoffOrigins(
  rawOrigins: readonly string[] | undefined,
  extraDeniedOrigins: readonly string[],
): ReadonlySet<string> {
  const out = new Set<string>()
  for (const raw of rawOrigins ?? []) {
    const canonical = parseCanonicalOrigin(raw)
    if (canonical === null) {
      throw new DesktopBrokerError(
        'origin_denied',
        `Handoff origin "${raw}" must be a canonical HTTP(S) origin.`,
      )
    }
    const deny = checkNonGrantableTarget(canonical, extraDeniedOrigins)
    if (deny.denied) {
      throw new DesktopBrokerError('origin_denied', deny.reason)
    }
    out.add(canonical)
  }
  return out
}

interface ListenerCountable {
  listenerCount(event: string): number
}

function getListenerCount(target: object, event: string): number {
  const candidate = target as Partial<ListenerCountable>
  return typeof candidate.listenerCount === 'function'
    ? candidate.listenerCount(event)
    : 0
}

class PlaywrightDesktopBrokerSession implements DesktopBrokerSession {
  readonly grantId: string
  readonly persona: string
  readonly backend: VerifiedBackendAttestation

  private readonly context: BrowserContext
  private readonly personaLock: PersonaLockHandle
  private readonly originFence: BrowserOriginFence
  private readonly audit: GrantAuditLog
  private readonly handoffOrigins: ReadonlySet<string>
  private readonly userDataDir: string
  private readonly headless: boolean
  private readonly outputBaseDir: string
  private readonly ownsOutputBaseDir: boolean
  private readonly redactPaths: readonly string[]
  private readonly onSessionClosed: () => void

  private originatingPage: Page | null
  private mcpClient: InProcessMcpClient | null = null
  private sessionState: DesktopBrokerSessionState = 'ready'
  private currentEpoch = 0
  private admissionGeneration = 0
  private baselineListeners = 0
  private readonly activeCalls = new Set<Promise<unknown>>()
  private revokePromise: Promise<DesktopGrantAuditSummary> | null = null
  private cachedTools: readonly DesktopMcpToolDefinition[] | null = null

  constructor(init: {
    readonly grantId: string
    readonly persona: string
    readonly backend: VerifiedBackendAttestation
    readonly context: BrowserContext
    readonly personaLock: PersonaLockHandle
    readonly originFence: BrowserOriginFence
    readonly audit: GrantAuditLog
    readonly handoffOrigins: ReadonlySet<string>
    readonly userDataDir: string
    readonly headless: boolean
    readonly outputBaseDir: string
    readonly ownsOutputBaseDir: boolean
    readonly redactPaths: readonly string[]
    readonly initialPage: Page
    readonly onSessionClosed: () => void
  }) {
    this.grantId = init.grantId
    this.persona = init.persona
    this.backend = init.backend
    this.context = init.context
    this.personaLock = init.personaLock
    this.originFence = init.originFence
    this.audit = init.audit
    this.handoffOrigins = init.handoffOrigins
    this.userDataDir = init.userDataDir
    this.headless = init.headless
    this.outputBaseDir = init.outputBaseDir
    this.ownsOutputBaseDir = init.ownsOutputBaseDir
    this.redactPaths = init.redactPaths
    this.originatingPage = init.initialPage
    this.onSessionClosed = init.onSessionClosed

    this.context.on('close', () => {
      if (this.sessionState !== 'revoked' && this.revokePromise === null) {
        this.sessionState = 'revoked'
        this.admissionGeneration += 1
        void this.revoke('backend_crashed').catch(() => {})
      }
    })
  }

  private countUpstreamListeners(): number {
    let total = getListenerCount(this.context, 'page')
    for (const page of this.context.pages()) {
      if (!page.isClosed()) {
        total += getListenerCount(page, 'download')
      }
    }
    return total
  }

  async connectInitialUpstream(): Promise<void> {
    this.baselineListeners = this.countUpstreamListeners()
    await this.attachFreshUpstream()
  }

  private async attachFreshUpstream(): Promise<void> {
    const nextEpoch = this.currentEpoch + 1
    const epochDir = join(this.outputBaseDir, `epoch-${String(nextEpoch)}`)
    await mkdir(epochDir, { recursive: true, mode: 0o700 })

    const mcp = loadPlaywrightMcp()
    const server = await mcp.createConnection(
      {
        capabilities: ['core'],
        webmcp: false,
        outputDir: epochDir,
        ignoreRoots: true,
      },
      async () => this.context,
    )
    const client = await InProcessMcpClient.connect(server, {
      name: '@gladeai/glade-board-desktop',
      version: this.backend.version,
    })
    this.mcpClient = client
    this.currentEpoch = nextEpoch
    this.cachedTools = null
  }

  private async disconnectUpstreamAndDrain(): Promise<void> {
    const old = this.mcpClient
    this.mcpClient = null
    if (!old) return

    await old.close()

    // Upstream `@playwright/mcp` starts `BrowserBackend.dispose()` from
    // `transport.onclose` without awaiting it. Explicitly wait until context
    // `page` and page `download` listeners drain back to baseline before
    // handing Chrome to the human.
    const deadline = performance.now() + DISPOSAL_DRAIN_TIMEOUT_MS
    while (this.countUpstreamListeners() > this.baselineListeners) {
      if (performance.now() >= deadline) {
        throw new DesktopBrokerError(
          'internal_error',
          'Timed out waiting for upstream @playwright/mcp listeners to drain during suspension.',
        )
      }
      await sleep(DISPOSAL_DRAIN_POLL_MS)
    }
  }

  private async awaitInFlightQuiescence(): Promise<void> {
    if (this.activeCalls.size === 0) return
    const pending = Array.from(this.activeCalls)
    await Promise.race([
      Promise.allSettled(pending),
      sleep(INFLIGHT_QUIESCE_TIMEOUT_MS),
    ])
  }

  private activePage(): Page | null {
    if (this.originatingPage && !this.originatingPage.isClosed()) {
      return this.originatingPage
    }
    const fallback = this.context.pages().find((p) => !p.isClosed()) ?? null
    this.originatingPage = fallback
    return fallback
  }

  state(): DesktopBrokerSessionState {
    return this.sessionState
  }

  epoch(): number {
    return this.currentEpoch
  }

  allowedOrigins(): readonly string[] {
    return this.originFence.allowedOriginsList()
  }

  lastBlockedMainFrameNavigation(): DesktopBlockedNavigationProvenance | null {
    return this.originFence.lastBlockedMainFrameNavigation()
  }

  originatingPageUrl(): string | null {
    const page = this.activePage()
    return page ? page.url() : null
  }

  async listTools(): Promise<readonly DesktopMcpToolDefinition[]> {
    if (this.cachedTools !== null) {
      return this.cachedTools
    }
    if (this.sessionState === 'revoked') {
      throw new DesktopBrokerError('grant_revoked', 'Desktop grant is revoked.')
    }
    if (this.sessionState === 'suspended' || !this.mcpClient) {
      throw new DesktopBrokerError(
        'handoff_suspended',
        'Desktop session is suspended for human handoff.',
      )
    }
    const upstream = await this.mcpClient.listTools()
    this.cachedTools = filterUpstreamToolDefinitions(upstream)
    return this.cachedTools
  }

  async callTool(
    name: string,
    args?: Readonly<Record<string, unknown>>,
  ): Promise<DesktopMcpToolResult> {
    if (this.sessionState === 'revoked') {
      this.audit.record({
        event: 'tool_call',
        tool: name,
        outcome: 'denied',
        code: 'grant_revoked',
      })
      throw new DesktopBrokerError('grant_revoked', 'Desktop grant is revoked.')
    }
    if (this.sessionState === 'suspended' || !this.mcpClient) {
      this.audit.record({
        event: 'tool_call',
        tool: name,
        outcome: 'denied',
        code: 'handoff_suspended',
      })
      throw new DesktopBrokerError(
        'handoff_suspended',
        'Desktop session is suspended for human handoff.',
      )
    }

    const callEpoch = this.currentEpoch
    const callGeneration = this.admissionGeneration
    const client = this.mcpClient

    let validated: ReturnType<typeof validateBrowserToolCall>
    try {
      validated = validateBrowserToolCall(name, args, {
        epoch: callEpoch,
        allowedOrigins: this.originFence.allowedOriginsSet(),
        extraDeniedOrigins: this.originFence.extraDeniedOriginsList(),
      })
    } catch (error) {
      this.audit.record({
        event: 'tool_denied',
        tool: name,
        outcome: 'denied',
        code: isDesktopBrokerError(error) ? error.code : 'tool_denied',
      })
      throw error
    }

    // Pre-call main-frame scope verification for non-navigation tools so an
    // observation tool cannot read a page that somehow drifted out of scope.
    if (validated.name !== 'browser_navigate') {
      const currentPage = this.activePage()
      if (currentPage) {
        this.originFence.verifyPageMainFrameInScope(currentPage)
      }
    }

    const blockedSeqBefore = this.originFence.blockedMainFrameNavigationSeq()
    const preCallPage = this.activePage()
    let sawErrorPageCommit = false
    const onFrameNav = (frame: unknown): void => {
      if (
        preCallPage &&
        frame === preCallPage.mainFrame() &&
        preCallPage.url().startsWith('chrome-error://')
      ) {
        sawErrorPageCommit = true
      }
    }
    preCallPage?.on('framenavigated', onFrameNav)

    const pending = client.callTool(validated.name, validated.arguments)
    this.activeCalls.add(pending)
    try {
      const rawResult = await pending

      // Suppress response if handoff or revocation fenced admission while
      // this call was in flight (never return post-fence observation data).
      if (this.admissionGeneration !== callGeneration) {
        const code =
          this.state() === 'revoked' ? 'grant_revoked' : 'handoff_suspended'
        this.audit.record({
          event: 'tool_suppressed',
          tool: validated.name,
          outcome: 'denied',
          code,
        })
        throw new DesktopBrokerError(
          code,
          code === 'grant_revoked'
            ? 'Tool call aborted because grant was revoked.'
            : 'Tool call suppressed because human handoff began.',
        )
      }

      // If upstream failed a navigation because the broker's CDP Fetch fence
      // blocked a main-frame hop (e.g. pre-hop 302/307 to an unapproved
      // origin), wait briefly for Chromium's asynchronous `chrome-error://`
      // commit to settle so the next navigation never races it, then surface
      // a structured `origin_denied` error without leaking query parameters.
      if (
        rawResult.isError === true &&
        this.originFence.blockedMainFrameNavigationSeq() > blockedSeqBefore
      ) {
        const currentPage = this.activePage()
        if (currentPage && !currentPage.isClosed() && !sawErrorPageCommit) {
          await currentPage
            .waitForEvent('framenavigated', {
              predicate: (frame) => frame === currentPage.mainFrame(),
              timeout: 500,
            })
            .catch(() => {})
        }
        const prov = this.originFence.lastBlockedMainFrameNavigation()
        this.audit.record({
          event: 'tool_blocked',
          tool: validated.name,
          outcome: 'blocked',
          urlOrOrigin: prov?.targetOrigin,
          code: 'origin_denied',
        })
        throw new DesktopBrokerError(
          'origin_denied',
          `Navigation blocked by origin fence (${prov?.targetOrigin ?? 'disallowed origin'}).`,
          prov
            ? {
                provenance: {
                  kind: prov.kind,
                  targetOrigin: prov.targetOrigin,
                  ...(prov.statusCode !== undefined
                    ? { statusCode: prov.statusCode }
                    : {}),
                },
              }
            : undefined,
        )
      }

      // Pre-response main-frame origin verification before returning any
      // observation to the worker.
      const currentPage = this.activePage()
      if (currentPage) {
        try {
          this.originFence.verifyPageMainFrameInScope(currentPage)
        } catch (error) {
          this.audit.record({
            event: 'tool_blocked',
            tool: validated.name,
            outcome: 'blocked',
            code: isDesktopBrokerError(error) ? error.code : 'origin_denied',
          })
          throw error
        }
      }

      const sanitized = sanitizeToolResult(rawResult, {
        epoch: callEpoch,
        allowedOrigins: this.originFence.allowedOriginsSet(),
        extraDeniedOrigins: this.originFence.extraDeniedOriginsList(),
        redactPaths: this.redactPaths,
      })
      this.audit.record({
        event: 'tool_call',
        tool: validated.name,
        outcome: sanitized.isError ? 'error' : 'allowed',
        urlOrOrigin:
          validated.targetUrl ??
          (currentPage && !currentPage.isClosed()
            ? currentPage.url()
            : undefined),
      })
      return sanitized
    } finally {
      preCallPage?.off('framenavigated', onFrameNav)
      this.activeCalls.delete(pending)
    }
  }

  expandOrigins(addOrigins: readonly string[]): readonly string[] {
    if (this.sessionState === 'revoked') {
      throw new DesktopBrokerError('grant_revoked', 'Desktop grant is revoked.')
    }
    const updated = this.originFence.expandOrigins(addOrigins)
    this.audit.record({
      event: 'origin_expanded',
      outcome: 'lifecycle',
    })
    return updated
  }

  private isAutoNavigateUrlAuthorized(rawUrl: string): boolean {
    const deny = checkNonGrantableTarget(
      rawUrl,
      this.originFence.extraDeniedOriginsList(),
    )
    if (deny.denied) return false

    const lastBlocked = this.originFence.lastBlockedMainFrameNavigation()
    if (
      lastBlocked !== null &&
      lastBlocked.kind === 'server-3xx-from-allowed' &&
      lastBlocked.targetUrl === rawUrl
    ) {
      return true
    }

    const origin = extractCanonicalOriginFromUrl(rawUrl)
    return origin !== null && this.handoffOrigins.has(origin)
  }

  async beginHandoff(options?: {
    readonly autoNavigateUrl?: string | undefined
  }): Promise<void> {
    if (this.sessionState === 'revoked') {
      throw new DesktopBrokerError('grant_revoked', 'Desktop grant is revoked.')
    }

    const alreadySuspended = this.sessionState === 'suspended'
    if (!alreadySuspended) {
      // 1. Synchronous admission fence & in-flight suppression.
      this.sessionState = 'suspended'
      this.admissionGeneration += 1
      this.originatingPage = this.activePage()

      // 2. Quiesce in-flight calls and drain upstream MCP backend listeners
      //    while keeping the broker-owned BrowserContext open.
      await this.awaitInFlightQuiescence()
      await this.disconnectUpstreamAndDrain()

      // 3. Switch CDP origin fence to human-passthrough mode.
      this.originFence.setMode('human-passthrough')
      this.audit.record({
        event: 'handoff_begin',
        outcome: 'lifecycle',
      })
    }

    if (options?.autoNavigateUrl !== undefined) {
      if (this.isAutoNavigateUrlAuthorized(options.autoNavigateUrl)) {
        const page = this.activePage()
        if (page && !page.isClosed()) {
          await page.goto(options.autoNavigateUrl, {
            waitUntil: 'domcontentloaded',
          })
          this.audit.record({
            event: 'handoff_auto_nav',
            outcome: 'allowed',
            urlOrOrigin: options.autoNavigateUrl,
          })
        }
      } else {
        this.audit.record({
          event: 'handoff_auto_nav_denied',
          outcome: 'denied',
          urlOrOrigin: options.autoNavigateUrl,
        })
      }
    }

    // Bring the dedicated Chrome window to the foreground for human auth.
    await this.focusWindow().catch(() => {})
  }

  async focusWindow(): Promise<DesktopFocusWindowResult> {
    if (this.headless || this.sessionState === 'revoked') {
      return {
        activated: false,
        detail: this.headless
          ? 'Browser session is running headless.'
          : 'Desktop grant is already revoked.',
      }
    }
    const page =
      this.originatingPage && !this.originatingPage.isClosed()
        ? this.originatingPage
        : this.activePage()
    if (page && !page.isClosed()) {
      await page.bringToFront().catch(() => {})
      try {
        const browser = this.context.browser()
        if (browser) {
          const cdp = await browser.newBrowserCDPSession()
          try {
            const { targetInfos } = (await cdp.send('Target.getTargets')) as {
              targetInfos?: { targetId: string; type: string; url?: string }[]
            }
            const pageUrl = page.url()
            const target =
              targetInfos?.find(
                (t) => t.type === 'page' && t.url === pageUrl,
              ) ?? targetInfos?.find((t) => t.type === 'page')
            if (target) {
              const { windowId } = (await cdp.send(
                'Browser.getWindowForTarget',
                { targetId: target.targetId },
              )) as { windowId?: number }
              if (typeof windowId === 'number') {
                await cdp
                  .send('Browser.setWindowBounds', {
                    windowId,
                    bounds: { windowState: 'normal' },
                  })
                  .catch(() => {})
              }
            }
          } finally {
            await cdp.detach().catch(() => {})
          }
        }
      } catch {
        // Best-effort un-minimize via CDP.
      }
    }
    if (process.platform === 'darwin') {
      const pid = await findDedicatedChromePid(this.userDataDir)
      if (pid === null) {
        return {
          activated: false,
          detail: 'Could not locate the dedicated Chrome process to activate.',
        }
      }
      return activateMacOsPid(pid)
    }
    if (process.platform === 'win32') {
      return activateWindowsChromeWindow(this.userDataDir)
    }
    return { activated: true }
  }

  async resumeHandoff(
    postcondition: HandoffPostcondition,
    options?: { readonly rotatePage?: boolean | undefined },
  ): Promise<DesktopBrokerHandoffResumeResult> {
    if (this.sessionState === 'revoked') {
      throw new DesktopBrokerError('grant_revoked', 'Desktop grant is revoked.')
    }
    if (this.sessionState !== 'suspended') {
      throw new DesktopBrokerError(
        'internal_error',
        'Cannot resume handoff when session is not suspended.',
      )
    }

    const originating = this.originatingPage
    if (!originating || originating.isClosed()) {
      this.audit.record({
        event: 'handoff_resume_unsatisfied',
        outcome: 'denied',
        code: 'originating_page_closed',
      })
      return {
        status: 'unsatisfied',
        reason: 'Originating page was closed during handoff.',
      }
    }

    const currentUrl = originating.url()
    const currentOrigin = extractCanonicalOriginFromUrl(currentUrl) ?? undefined
    const check = evaluateBrowserHandoffPostcondition(
      postcondition,
      currentUrl,
      this.originFence.allowedOriginsSet(),
      this.originFence.extraDeniedOriginsList(),
    )
    if (!check.ok) {
      this.audit.record({
        event: 'handoff_resume_unsatisfied',
        outcome: 'denied',
        code: 'handoff_postcondition_unsatisfied',
        ...(currentOrigin !== undefined ? { urlOrOrigin: currentOrigin } : {}),
      })
      return {
        status: 'unsatisfied',
        reason: check.reason,
        ...(currentOrigin !== undefined ? { currentOrigin } : {}),
      }
    }

    // Close any lingering out-of-scope transient tabs/popups before lifting freeze.
    for (const page of this.context.pages()) {
      if (page === originating || page.isClosed()) continue
      const tabUrl = page.url()
      const tabDeny = checkNonGrantableTarget(
        tabUrl,
        this.originFence.extraDeniedOriginsList(),
      )
      if (
        tabUrl !== 'about:blank' &&
        (tabDeny.denied ||
          !this.originFence.allowedOriginsSet().has(tabDeny.origin))
      ) {
        await page.close().catch(() => {})
      }
    }

    // Return origin fence to strict enforcement before rotating & re-attaching.
    this.originFence.setMode('strict')

    let activeLandingPage = originating
    const shouldRotate = options?.rotatePage !== false
    if (shouldRotate) {
      const cleanPage = await this.context.newPage()
      try {
        await cleanPage.goto(currentUrl, { waitUntil: 'domcontentloaded' })
      } catch (error) {
        await cleanPage.close().catch(() => {})
        this.originFence.setMode('human-passthrough')
        const message =
          error instanceof Error
            ? error.message
            : 'Clean page navigation failed.'
        this.audit.record({
          event: 'handoff_resume_unsatisfied',
          outcome: 'error',
          code: 'handoff_postcondition_unsatisfied',
        })
        return {
          status: 'unsatisfied',
          reason: `Clean page rotation failed: ${message}`,
          ...(currentOrigin !== undefined ? { currentOrigin } : {}),
        }
      }

      const rotatedUrl = cleanPage.url()
      const rotatedCheck = evaluateBrowserHandoffPostcondition(
        postcondition,
        rotatedUrl,
        this.originFence.allowedOriginsSet(),
        this.originFence.extraDeniedOriginsList(),
      )
      if (!rotatedCheck.ok) {
        await cleanPage.close().catch(() => {})
        this.originFence.setMode('human-passthrough')
        const rotatedOrigin =
          extractCanonicalOriginFromUrl(rotatedUrl) ?? undefined
        this.audit.record({
          event: 'handoff_resume_unsatisfied',
          outcome: 'denied',
          code: 'handoff_postcondition_unsatisfied',
          ...(rotatedOrigin !== undefined
            ? { urlOrOrigin: rotatedOrigin }
            : {}),
        })
        return {
          status: 'unsatisfied',
          reason: rotatedCheck.reason,
          ...(rotatedOrigin !== undefined
            ? { currentOrigin: rotatedOrigin }
            : {}),
        }
      }

      await originating.close().catch(() => {})
      this.originatingPage = cleanPage
      activeLandingPage = cleanPage
    }

    const landedUrl = activeLandingPage.url()
    const landedOrigin =
      extractCanonicalOriginFromUrl(landedUrl) ?? currentOrigin ?? ''

    // Re-snapshot listener baseline after clean-page rotation and connect a
    // brand-new @playwright/mcp session with a fresh per-epoch outputDir.
    this.baselineListeners = this.countUpstreamListeners()
    await this.attachFreshUpstream()
    this.originFence.clearLastBlockedMainFrameNavigation()
    this.sessionState = 'ready'
    this.audit.record({
      event: 'handoff_resume',
      outcome: 'lifecycle',
      urlOrOrigin: landedUrl,
    })

    return {
      status: 'satisfied',
      landedUrl,
      landedOrigin,
      epoch: this.currentEpoch,
    }
  }

  async auditSummary(): Promise<DesktopGrantAuditSummary> {
    return this.audit.summary()
  }

  revoke(reason: DesktopGrantEndReason): Promise<DesktopGrantAuditSummary> {
    if (this.revokePromise !== null) {
      return this.revokePromise
    }

    // Synchronous admission fence before any async teardown awaits.
    this.sessionState = 'revoked'
    this.admissionGeneration += 1

    this.revokePromise = (async () => {
      try {
        await this.awaitInFlightQuiescence()
        const old = this.mcpClient
        this.mcpClient = null
        if (old) {
          await old.close().catch(() => {})
        }
        await this.originFence.detach().catch(() => {})
        await this.context.close().catch(() => {})
      } finally {
        await this.personaLock.release().catch(() => {})
        if (this.ownsOutputBaseDir) {
          await rm(this.outputBaseDir, {
            recursive: true,
            force: true,
            maxRetries: 3,
          }).catch(() => {})
        }
        this.onSessionClosed()
      }
      this.audit.record({
        event: 'grant_end',
        outcome: 'lifecycle',
        code: reason,
      })
      return this.audit.summary()
    })()

    return this.revokePromise
  }
}

export function createPlaywrightDesktopBroker(): DesktopBroker {
  const mcpVersion = readPlaywrightMcpVersion()
  const backend: VerifiedBackendAttestation = Object.freeze({
    name: '@playwright/mcp',
    version: mcpVersion,
    verifiedFeatures: REQUIRED_BROWSER_FEATURES,
  })
  const openSessions = new Set<DesktopBrokerSession>()

  return {
    backend,

    async openBrowserSession(
      options: DesktopBrokerOpenBrowserSessionOptions,
    ): Promise<DesktopBrokerSession> {
      const validatedScope = validateDesktopGrantScope(options.scope)
      if (
        typeof validatedScope === 'string' ||
        validatedScope.surface !== 'browser-origin'
      ) {
        throw new DesktopBrokerError(
          'origin_denied',
          typeof validatedScope === 'string'
            ? validatedScope
            : 'Browser broker requires surface "browser-origin".',
        )
      }

      const extraDeniedOrigins = options.extraDeniedOrigins ?? []
      const handoffOrigins = validateHandoffOrigins(
        options.handoffOrigins,
        extraDeniedOrigins,
      )
      const paths = resolvePersonaPaths({
        profileRoot: options.profileRoot,
        project: options.project,
        persona: options.persona,
      })
      const personaLock = await acquirePersonaLock(paths, {
        grantId: options.grantId,
      })

      const downloadPolicy = validatedScope.downloadPolicy ?? 'isolated-dir'
      const ownsOutputBaseDir = options.outputBaseDir === undefined
      let outputBaseDir: string | null = null
      let context: BrowserContext | null = null
      let originFence: BrowserOriginFence | null = null

      try {
        outputBaseDir =
          options.outputBaseDir ??
          (await mkdtemp(join(tmpdir(), 'glade-desktop-mcp-')))
        await mkdir(outputBaseDir, { recursive: true, mode: 0o700 })

        const downloadsDir =
          downloadPolicy === 'isolated-dir'
            ? (options.downloadsDir ?? join(outputBaseDir, 'downloads'))
            : undefined
        if (downloadsDir !== undefined) {
          await mkdir(downloadsDir, { recursive: true, mode: 0o700 })
        }

        const headless = options.headless ?? false
        const zeroFocusStartup =
          options.zeroFocusStartup ?? defaultZeroFocusStartup(headless)
        const launch = buildChromeLaunchOptions({
          userDataDir: paths.userDataDir,
          headless,
          zeroFocusStartup,
          allowExtensions: options.allowExtensions ?? !headless,
          downloadPolicy,
          downloadsDir,
          executablePath: options.executablePath,
        })

        context = await chromium.launchPersistentContext(
          paths.userDataDir,
          launch.playwrightOptions,
        )

        const audit = new GrantAuditLog(options.grantId)
        originFence = new BrowserOriginFence({
          context,
          allowedOrigins: validatedScope.allowedOrigins,
          extraDeniedOrigins,
          callbacks: {
            onBlockedNavigation: (prov) => {
              audit.record({
                event: 'blocked_navigation',
                outcome: 'blocked',
                urlOrOrigin: prov.targetOrigin,
                code: prov.kind,
              })
            },
            onBlockedRequest: (info) => {
              audit.record({
                event: 'blocked_request',
                outcome: 'blocked',
                urlOrOrigin: info.url,
                code: info.reason,
              })
            },
          },
        })
        await originFence.attach()

        const initialPage = await ensureInitialPage(
          context,
          launch.zeroFocusWindowViaCdp,
        )

        let sessionRef: DesktopBrokerSession | null = null
        const session = new PlaywrightDesktopBrokerSession({
          grantId: options.grantId,
          persona: paths.persona,
          backend,
          context,
          personaLock,
          originFence,
          audit,
          handoffOrigins,
          userDataDir: paths.userDataDir,
          headless,
          outputBaseDir,
          ownsOutputBaseDir,
          redactPaths: [
            paths.personaDir,
            paths.userDataDir,
            outputBaseDir,
            ...(downloadsDir !== undefined ? [downloadsDir] : []),
          ],
          initialPage,
          onSessionClosed: () => {
            if (sessionRef) {
              openSessions.delete(sessionRef)
            }
          },
        })
        sessionRef = session
        await session.connectInitialUpstream()
        audit.record({ event: 'grant_start', outcome: 'lifecycle' })
        openSessions.add(session)
        return session
      } catch (error) {
        await originFence?.detach().catch(() => {})
        await context?.close().catch(() => {})
        await personaLock.release().catch(() => {})
        if (ownsOutputBaseDir && outputBaseDir !== null) {
          await rm(outputBaseDir, { recursive: true, force: true }).catch(
            () => {},
          )
        }
        throw error
      }
    },

    async closeAll(
      reason: DesktopGrantEndReason = 'worker_aborted',
    ): Promise<void> {
      const sessions = Array.from(openSessions)
      await Promise.allSettled(sessions.map((s) => s.revoke(reason)))
    },
  }
}
