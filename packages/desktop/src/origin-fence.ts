import {
  checkNonGrantableTarget,
  extractCanonicalOriginFromUrl,
  NON_GRANTABLE_HOSTNAMES,
  parseCanonicalOrigin,
  type DesktopBlockedNavigationProvenance,
} from '@gladeai/glade-board-protocol/desktop'
import type {
  BrowserContext,
  CDPSession,
  Page,
  WebSocketRoute,
} from 'playwright-core'
import { DesktopBrokerError } from './errors.ts'

export type OriginFenceMode = 'strict' | 'human-passthrough'

export interface CdpFetchRequestPattern {
  readonly urlPattern?: string
  readonly resourceType?: string
  readonly requestStage: 'Request' | 'Response'
}

export interface FetchPolicyDecision {
  readonly allow: boolean
  readonly reason:
    | 'allowed_origin'
    | 'allowed_passive_subresource'
    | 'allowed_internal_blank'
    | 'allowed_human_passthrough'
    | 'denylisted'
    | 'origin_not_allowed'
  readonly origin?: string | undefined
}

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])

const NETWORK_DENIED_SCHEMES = [
  'file:',
  'chrome:',
  'chrome-untrusted:',
  'edge:',
  'chrome-extension:',
  'moz-extension:',
  'devtools:',
  'view-source:',
] as const

const PASSTHROUGH_HARD_DENY_HOSTS = ['workbench.localhost'] as const

const MAX_REDIRECT_ENTRIES = 256

interface RedirectProvenanceRecord {
  readonly sourceUrl: string
  readonly sourceOrigin: string | null
  readonly statusCode: number
}

interface FetchRequestPausedEvent {
  readonly requestId: string
  readonly request: { readonly url: string }
  readonly frameId?: string
  readonly resourceType?: string
  readonly responseStatusCode?: number
  readonly responseErrorReason?: string
  readonly redirectedRequestId?: string
  readonly networkId?: string
}

interface TargetCreatedEvent {
  readonly targetInfo: {
    readonly targetId: string
    readonly type: string
  }
}

interface TargetDestroyedEvent {
  readonly targetId: string
}

function matchesHostSuffix(hostname: string, suffix: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, '')
  const target = suffix.toLowerCase()
  return host === target || host.endsWith(`.${target}`)
}

function isHardDeniedInPassthrough(
  url: string,
  extraDeniedOrigins: ReadonlySet<string>,
): boolean {
  const origin = extractCanonicalOriginFromUrl(url)
  if (origin === null) return false
  if (extraDeniedOrigins.has(origin)) return true
  try {
    const parsed = new URL(url)
    return PASSTHROUGH_HARD_DENY_HOSTS.some((suffix) =>
      matchesHostSuffix(parsed.hostname, suffix),
    )
  } catch {
    return false
  }
}

export function websocketUrlToHttpUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) return null
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol === 'ws:') {
      parsed.protocol = 'http:'
      return parsed.href
    }
    if (parsed.protocol === 'wss:') {
      parsed.protocol = 'https:'
      return parsed.href
    }
    return null
  } catch {
    return null
  }
}

/**
 * Pure policy evaluation for a browser network request under the broker's
 * document/navigation origin fence + all-resource non-grantable denylist.
 */
export function evaluateFetchRequestPolicy(input: {
  readonly url: string
  readonly resourceType: string
  readonly mode: OriginFenceMode
  readonly allowedOrigins: ReadonlySet<string>
  readonly extraDeniedOrigins: ReadonlySet<string>
}): FetchPolicyDecision {
  const { url, resourceType, mode, allowedOrigins, extraDeniedOrigins } = input

  if (url === 'about:blank' || url === 'about:srcdoc') {
    return { allow: true, reason: 'allowed_internal_blank' }
  }

  if (mode === 'human-passthrough') {
    if (isHardDeniedInPassthrough(url, extraDeniedOrigins)) {
      return { allow: false, reason: 'denylisted' }
    }
    return { allow: true, reason: 'allowed_human_passthrough' }
  }

  const denyCheck = checkNonGrantableTarget(url, Array.from(extraDeniedOrigins))
  if (denyCheck.denied) {
    return { allow: false, reason: 'denylisted' }
  }

  const isDocument = resourceType.toLowerCase() === 'document'
  if (isDocument) {
    if (allowedOrigins.has(denyCheck.origin)) {
      return {
        allow: true,
        reason: 'allowed_origin',
        origin: denyCheck.origin,
      }
    }
    return {
      allow: false,
      reason: 'origin_not_allowed',
      origin: denyCheck.origin,
    }
  }

  return {
    allow: true,
    reason: 'allowed_passive_subresource',
    origin: denyCheck.origin,
  }
}

/**
 * Pure policy evaluation for a WebSocket (`ws://` / `wss://`) upgrade.
 */
export function evaluateWebSocketPolicy(input: {
  readonly url: string
  readonly mode: OriginFenceMode
  readonly allowedOrigins: ReadonlySet<string>
  readonly extraDeniedOrigins: ReadonlySet<string>
}): FetchPolicyDecision {
  const httpUrl = websocketUrlToHttpUrl(input.url)
  if (httpUrl === null) {
    return { allow: false, reason: 'denylisted' }
  }
  if (input.mode === 'human-passthrough') {
    if (isHardDeniedInPassthrough(httpUrl, input.extraDeniedOrigins)) {
      return { allow: false, reason: 'denylisted' }
    }
    return { allow: true, reason: 'allowed_human_passthrough' }
  }
  const denyCheck = checkNonGrantableTarget(
    httpUrl,
    Array.from(input.extraDeniedOrigins),
  )
  if (denyCheck.denied) {
    return { allow: false, reason: 'denylisted' }
  }
  if (input.allowedOrigins.has(denyCheck.origin)) {
    return {
      allow: true,
      reason: 'allowed_origin',
      origin: denyCheck.origin,
    }
  }
  return {
    allow: false,
    reason: 'origin_not_allowed',
    origin: denyCheck.origin,
  }
}

/**
 * Build browser-level CDP `Fetch.enable` request patterns covering:
 *  - All `Document` requests & responses (for origin allowlist + pre-hop 3xx correlation)
 *  - All-resource `Request` patterns for every non-grantable scheme, hostname,
 *    and configured `extraDeniedOrigins`.
 */
export function buildFetchEnablePatterns(
  extraDeniedOrigins: readonly string[],
): readonly CdpFetchRequestPattern[] {
  const patterns: CdpFetchRequestPattern[] = [
    { requestStage: 'Request', resourceType: 'Document' },
    { requestStage: 'Response', resourceType: 'Document' },
  ]
  const seenUrlPatterns = new Set<string>()
  const addDeniedPattern = (urlPattern: string): void => {
    if (seenUrlPatterns.has(urlPattern)) return
    seenUrlPatterns.add(urlPattern)
    patterns.push({ requestStage: 'Request', urlPattern })
  }

  for (const scheme of NETWORK_DENIED_SCHEMES) {
    addDeniedPattern(`${scheme}*`)
  }
  for (const host of NON_GRANTABLE_HOSTNAMES) {
    addDeniedPattern(`*://${host}/*`)
    addDeniedPattern(`*://${host}:*/*`)
    addDeniedPattern(`*://*.${host}/*`)
    addDeniedPattern(`*://*.${host}:*/*`)
  }
  for (const rawExtra of extraDeniedOrigins) {
    const canonical = extractCanonicalOriginFromUrl(rawExtra)
    if (canonical !== null) {
      addDeniedPattern(`${canonical}/*`)
      addDeniedPattern(canonical)
    }
  }
  return patterns
}

export interface BrowserOriginFenceCallbacks {
  readonly onBlockedNavigation?:
    | ((provenance: DesktopBlockedNavigationProvenance) => void)
    | undefined
  readonly onBlockedRequest?:
    | ((info: {
        readonly url: string
        readonly resourceType: string
        readonly reason: string
      }) => void)
    | undefined
}

/**
 * Broker-owned browser-level CDP `Fetch` + `routeWebSocket` origin fence.
 *
 * Uses Playwright's public `browser.newBrowserCDPSession()` with
 * `Fetch.enable` + `Target.setDiscoverTargets` so every main tab, `window.open`
 * popup, `3xx` redirect hop, and iframe/OOPIF is intercepted inside Chrome's
 * TLS boundary before its first network byte — without racing `context.on('page')`.
 */
export class BrowserOriginFence {
  private readonly context: BrowserContext
  private readonly allowedOrigins: Set<string>
  private readonly extraDeniedOrigins: Set<string>
  private readonly callbacks: BrowserOriginFenceCallbacks
  private readonly pageTargetIds = new Set<string>()
  private readonly redirectsByRequestId = new Map<
    string,
    RedirectProvenanceRecord
  >()
  private readonly redirectsByNetworkId = new Map<
    string,
    RedirectProvenanceRecord
  >()
  private cdp: CDPSession | null = null
  private mode: OriginFenceMode = 'strict'
  private lastBlocked: DesktopBlockedNavigationProvenance | null = null
  private blockedSeq = 0
  private detached = false

  constructor(options: {
    readonly context: BrowserContext
    readonly allowedOrigins: readonly string[]
    readonly extraDeniedOrigins?: readonly string[] | undefined
    readonly callbacks?: BrowserOriginFenceCallbacks | undefined
  }) {
    this.context = options.context
    this.callbacks = options.callbacks ?? {}
    this.extraDeniedOrigins = new Set<string>()
    for (const raw of options.extraDeniedOrigins ?? []) {
      const canonical = extractCanonicalOriginFromUrl(raw)
      if (canonical !== null) {
        this.extraDeniedOrigins.add(canonical)
      }
    }
    this.allowedOrigins = new Set<string>()
    for (const raw of options.allowedOrigins) {
      const canonical = parseCanonicalOrigin(raw)
      if (canonical === null) {
        throw new DesktopBrokerError(
          'origin_denied',
          `Allowed origin "${raw}" is not a valid canonical HTTP(S) origin.`,
        )
      }
      const deny = checkNonGrantableTarget(
        canonical,
        Array.from(this.extraDeniedOrigins),
      )
      if (deny.denied) {
        throw new DesktopBrokerError('origin_denied', deny.reason)
      }
      this.allowedOrigins.add(canonical)
    }
  }

  async attach(): Promise<void> {
    const browser = this.context.browser()
    if (!browser) {
      throw new DesktopBrokerError(
        'browser_crashed',
        'Persistent BrowserContext has no backing Browser handle.',
      )
    }
    const cdp = await browser.newBrowserCDPSession()
    this.cdp = cdp

    cdp.on('Target.targetCreated', (rawEvent: unknown) => {
      const ev = rawEvent as TargetCreatedEvent
      if (ev.targetInfo?.type === 'page') {
        this.pageTargetIds.add(ev.targetInfo.targetId)
      }
    })
    cdp.on('Target.targetDestroyed', (rawEvent: unknown) => {
      const ev = rawEvent as TargetDestroyedEvent
      if (typeof ev.targetId === 'string') {
        this.pageTargetIds.delete(ev.targetId)
      }
    })
    cdp.on('Fetch.requestPaused', (rawEvent: unknown) => {
      void this.handleRequestPaused(cdp, rawEvent as FetchRequestPausedEvent)
    })

    const targets = (await cdp.send('Target.getTargets')) as {
      readonly targetInfos?: readonly {
        readonly targetId: string
        readonly type: string
      }[]
    }
    for (const info of targets.targetInfos ?? []) {
      if (info.type === 'page') {
        this.pageTargetIds.add(info.targetId)
      }
    }
    await cdp.send('Target.setDiscoverTargets', { discover: true })
    const fetchPatterns = buildFetchEnablePatterns(
      Array.from(this.extraDeniedOrigins),
    ).map((pattern) => ({
      requestStage: pattern.requestStage,
      ...(pattern.urlPattern !== undefined
        ? { urlPattern: pattern.urlPattern }
        : {}),
      ...(pattern.resourceType !== undefined
        ? { resourceType: pattern.resourceType as 'Document' }
        : {}),
    }))
    await cdp.send('Fetch.enable', { patterns: fetchPatterns })

    await this.context.routeWebSocket('**/*', (ws: WebSocketRoute) => {
      const decision = evaluateWebSocketPolicy({
        url: ws.url(),
        mode: this.mode,
        allowedOrigins: this.allowedOrigins,
        extraDeniedOrigins: this.extraDeniedOrigins,
      })
      if (decision.allow) {
        ws.connectToServer()
      } else {
        this.callbacks.onBlockedRequest?.({
          url: ws.url(),
          resourceType: 'WebSocket',
          reason: decision.reason,
        })
        void ws.close({ code: 1008, reason: 'origin_denied' }).catch(() => {})
      }
    })
  }

  private rememberRedirect(
    requestId: string,
    networkId: string | undefined,
    record: RedirectProvenanceRecord,
  ): void {
    if (this.redirectsByRequestId.size >= MAX_REDIRECT_ENTRIES) {
      const oldest = this.redirectsByRequestId.keys().next().value
      if (oldest !== undefined) this.redirectsByRequestId.delete(oldest)
    }
    this.redirectsByRequestId.set(requestId, record)
    if (networkId !== undefined) {
      if (this.redirectsByNetworkId.size >= MAX_REDIRECT_ENTRIES) {
        const oldest = this.redirectsByNetworkId.keys().next().value
        if (oldest !== undefined) this.redirectsByNetworkId.delete(oldest)
      }
      this.redirectsByNetworkId.set(networkId, record)
    }
  }

  private async handleRequestPaused(
    cdp: CDPSession,
    ev: FetchRequestPausedEvent,
  ): Promise<void> {
    if (this.detached) return
    const isResponseStage =
      ev.responseStatusCode !== undefined ||
      ev.responseErrorReason !== undefined
    try {
      if (isResponseStage) {
        if (
          ev.responseStatusCode !== undefined &&
          REDIRECT_STATUS_CODES.has(ev.responseStatusCode)
        ) {
          this.rememberRedirect(ev.requestId, ev.networkId, {
            sourceUrl: ev.request.url,
            sourceOrigin: extractCanonicalOriginFromUrl(ev.request.url),
            statusCode: ev.responseStatusCode,
          })
        }
        await cdp.send('Fetch.continueResponse', { requestId: ev.requestId })
        return
      }

      const resourceType = ev.resourceType ?? 'Other'
      const decision = evaluateFetchRequestPolicy({
        url: ev.request.url,
        resourceType,
        mode: this.mode,
        allowedOrigins: this.allowedOrigins,
        extraDeniedOrigins: this.extraDeniedOrigins,
      })
      if (decision.allow) {
        await cdp.send('Fetch.continueRequest', { requestId: ev.requestId })
        return
      }

      const isDocument = resourceType.toLowerCase() === 'document'
      const isMainFrame =
        ev.frameId !== undefined && this.pageTargetIds.has(ev.frameId)
      if (isDocument && isMainFrame) {
        const redirectRecord =
          (ev.redirectedRequestId !== undefined
            ? this.redirectsByRequestId.get(ev.redirectedRequestId)
            : undefined) ??
          (ev.networkId !== undefined
            ? this.redirectsByNetworkId.get(ev.networkId)
            : undefined)
        const targetOrigin =
          decision.origin ??
          extractCanonicalOriginFromUrl(ev.request.url) ??
          'opaque'
        const fromAllowedServerRedirect =
          redirectRecord !== undefined &&
          redirectRecord.sourceOrigin !== null &&
          this.allowedOrigins.has(redirectRecord.sourceOrigin)
        const provenance: DesktopBlockedNavigationProvenance =
          fromAllowedServerRedirect
            ? {
                kind: 'server-3xx-from-allowed',
                sourceUrl: redirectRecord.sourceUrl,
                targetUrl: ev.request.url,
                targetOrigin,
                statusCode: redirectRecord.statusCode,
                observedAt: new Date().toISOString(),
              }
            : {
                kind: 'agent-direct-navigation',
                targetUrl: ev.request.url,
                targetOrigin,
                observedAt: new Date().toISOString(),
              }
        this.lastBlocked = provenance
        this.blockedSeq += 1
        this.callbacks.onBlockedNavigation?.(provenance)
      } else {
        this.callbacks.onBlockedRequest?.({
          url: ev.request.url,
          resourceType,
          reason: decision.reason,
        })
      }

      await cdp.send('Fetch.failRequest', {
        requestId: ev.requestId,
        errorReason: 'BlockedByClient',
      })
    } catch {
      // Target or browser may have closed concurrently during teardown.
    }
  }

  getMode(): OriginFenceMode {
    return this.mode
  }

  setMode(mode: OriginFenceMode): void {
    this.mode = mode
  }

  allowedOriginsList(): readonly string[] {
    return Array.from(this.allowedOrigins)
  }

  allowedOriginsSet(): ReadonlySet<string> {
    return this.allowedOrigins
  }

  extraDeniedOriginsList(): readonly string[] {
    return Array.from(this.extraDeniedOrigins)
  }

  lastBlockedMainFrameNavigation(): DesktopBlockedNavigationProvenance | null {
    return this.lastBlocked
  }

  blockedMainFrameNavigationSeq(): number {
    return this.blockedSeq
  }

  clearLastBlockedMainFrameNavigation(): void {
    this.lastBlocked = null
  }

  expandOrigins(addOrigins: readonly string[]): readonly string[] {
    const validated: string[] = []
    for (const raw of addOrigins) {
      const canonical = parseCanonicalOrigin(raw)
      if (canonical === null) {
        throw new DesktopBrokerError(
          'origin_denied',
          `Cannot expand to invalid origin "${raw}".`,
        )
      }
      const deny = checkNonGrantableTarget(
        canonical,
        Array.from(this.extraDeniedOrigins),
      )
      if (deny.denied) {
        throw new DesktopBrokerError('origin_denied', deny.reason)
      }
      validated.push(canonical)
    }
    for (const origin of validated) {
      this.allowedOrigins.add(origin)
    }
    return this.allowedOriginsList()
  }

  /**
   * Verify that a live Page's main-frame URL is either `about:blank` or
   * inside `allowedOrigins` and outside the permanent + extra denylist.
   */
  verifyPageMainFrameInScope(page: Page): void {
    if (page.isClosed()) {
      throw new DesktopBrokerError(
        'originating_page_closed',
        'Active browser page is closed.',
      )
    }
    const url = page.url()
    if (url === 'about:blank' || url === '') return
    const deny = checkNonGrantableTarget(
      url,
      Array.from(this.extraDeniedOrigins),
    )
    if (deny.denied) {
      throw new DesktopBrokerError(
        'origin_denied',
        `Main frame URL is denied: ${deny.reason}`,
      )
    }
    if (!this.allowedOrigins.has(deny.origin)) {
      throw new DesktopBrokerError(
        'origin_denied',
        `Main frame origin "${deny.origin}" is outside active allowedOrigins.`,
      )
    }
  }

  async detach(): Promise<void> {
    if (this.detached) return
    this.detached = true
    const cdp = this.cdp
    this.cdp = null
    if (cdp) {
      await cdp.send('Fetch.disable').catch(() => {})
      await cdp.detach().catch(() => {})
    }
  }
}
