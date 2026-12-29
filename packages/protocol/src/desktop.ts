import type { BoardAuthor } from './board.ts'
import {
  defineProtocol,
  formatProtocolFrame,
  protocolBoardSchemas,
  type ProtocolSchema,
} from './protocol.ts'

// ---------------------------------------------------------------------------
// Constants, channel isolation, and idempotency keys (RFC 0008)
// ---------------------------------------------------------------------------

export const DESKTOP_CONTROL_CHANNEL = 'desktop/control' as const
export const GLADE_DESKTOP_PROTOCOL_NAME = 'glade-desktop' as const

export const GLADE_DESKTOP_REQUEST_SCHEMA = 'glade-desktop.request@1' as const
export const GLADE_DESKTOP_DECISION_SCHEMA = 'glade-desktop.decision@1' as const
export const GLADE_DESKTOP_GRANT_SCHEMA = 'glade-desktop.grant@1' as const
export const GLADE_DESKTOP_GRANT_END_SCHEMA =
  'glade-desktop.grant-end@1' as const

export const DESKTOP_MAX_PENDING_REQUESTS_PER_ATTEMPT = 1
export const DESKTOP_MAX_TOTAL_REQUESTS_PER_ATTEMPT = 8
export const DESKTOP_LEAD_MAX_REQUESTS = 64
export const DESKTOP_REQUEST_TTL_MS = 5 * 60 * 1000
export const DESKTOP_DECISION_FRESHNESS_MS = 2 * 60 * 1000
export const DESKTOP_DEFAULT_GRANT_TTL_MS = 15 * 60 * 1000
export const DESKTOP_LEAD_IDLE_TTL_MS = 15 * 60 * 1000
export const DESKTOP_LEAD_MAX_TTL_MS = 60 * 60 * 1000
export const DESKTOP_MIN_WAIT_SLICE_MS = 100
export const DESKTOP_MAX_WAIT_SLICE_MS = 25_000

export function desktopRequestIdempotencyKey(parts: {
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly requestId: string
}): string {
  return `${parts.threadId}:${parts.assignmentId}:${parts.attemptId}:desktop:${parts.requestId}`
}

export function desktopDecisionIdempotencyKey(parts: {
  readonly requestMessageId: string
  readonly brokerNonce: string
}): string {
  return `${parts.requestMessageId}:decision:${parts.brokerNonce}`
}

export function desktopGrantStartIdempotencyKey(grantId: string): string {
  return `${grantId}:start`
}

export function desktopGrantEndIdempotencyKey(grantId: string): string {
  return `${grantId}:end`
}

// ---------------------------------------------------------------------------
// Discriminated grant scopes, request/decision/grant wire types (RFC 0008)
// ---------------------------------------------------------------------------

export type BrowserProfileTier = 'dedicated'

export type BrowserDownloadPolicy = 'isolated-dir' | 'disabled'

export interface BrowserOriginGrantScope {
  readonly surface: 'browser-origin'
  readonly profileTier: BrowserProfileTier
  readonly allowedOrigins: readonly string[]
  readonly downloadPolicy?: BrowserDownloadPolicy | undefined
}

export type NativeDesktopGrantMode = 'background-ax' | 'foreground-bounded'

export interface NativeDesktopGrantScope {
  readonly surface: 'desktop'
  readonly mode: NativeDesktopGrantMode
  readonly allowedBundleIds: readonly string[]
  readonly manifestDigest: string
}

export type DesktopGrantScope =
  | BrowserOriginGrantScope
  | NativeDesktopGrantScope

export type DesktopSurface = DesktopGrantScope['surface']

export type DesktopRequestKind = 'handoff' | 'expand' | 'foreground'

export type HandoffPostcondition =
  | { readonly type: 'url_matches'; readonly pattern: string }
  | { readonly type: 'origin_matches'; readonly origin: string }
  | {
      readonly type: 'ax_present'
      readonly bundleId: string
      readonly role: string
      readonly label?: string | undefined
    }

export type DesktopDecisionOutcome = 'approved' | 'denied' | 'resumed'

export type DesktopConfirmationSurface =
  | 'workbench-local'
  | 'inspector-local'
  | 'cli-local'

export type DesktopWaitStatus =
  | 'pending'
  | 'satisfied'
  | 'unsatisfied'
  | 'timeout'
  | 'declined'
  | 'revoked'
  | 'lease_lost'

export interface GladeDesktopRequestV1 {
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly leaseEpoch: number
  readonly requestId: string
  readonly kind: DesktopRequestKind
  readonly surface: DesktopSurface
  /** Untrusted worker explanation; local UI must visually separate from broker facts. */
  readonly reason: string
  readonly addOrigins?: readonly string[] | undefined
  readonly postcondition?: HandoffPostcondition | undefined
  readonly requestedAt: string
  readonly expiresAt: string
}

export interface GladeDesktopDecisionV1 {
  readonly requestMessageId: string
  /** SHA-256 hex of RFC 8785 (JCS) canonical JSON of GladeDesktopRequestV1. */
  readonly requestDigest: string
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly leaseEpoch: number
  readonly decision: DesktopDecisionOutcome
  readonly confirmationSurface: DesktopConfirmationSurface
  readonly decidedAt: string
  readonly notes?: string | undefined
}

export interface VerifiedBackendAttestation {
  readonly name: string
  readonly version: string
  readonly verifiedFeatures: readonly string[]
}

export type DesktopGrantAuthorization =
  | { readonly kind: 'standing_policy'; readonly policyId: string }
  | { readonly kind: 'decision'; readonly decisionMessageId: string }

export interface GladeDesktopGrantV1 {
  readonly grantId: string
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly leaseEpoch: number
  readonly scope: DesktopGrantScope
  readonly backend: VerifiedBackendAttestation
  readonly authorization: DesktopGrantAuthorization
  readonly issuedAt: string
  readonly ttlMs: number
}

export type DesktopGrantEndReason =
  | 'turn_ended'
  | 'lease_lost'
  | 'task_canceled'
  | 'worker_aborted'
  | 'ttl_expired'
  | 'human_revoked'
  | 'agent_canceled'
  | 'surface_switch'
  | 'backend_crashed'

export interface GladeDesktopGrantEndV1 {
  readonly grantId: string
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly leaseEpoch: number
  readonly endReason: DesktopGrantEndReason
  readonly endedAt: string
  readonly actionCounts: Readonly<Record<string, number>>
  /** SHA-256 hex of local redacted action log; never screenshots or typed text. */
  readonly auditDigest: string
}

// ---------------------------------------------------------------------------
// Canonical origins & compiled-in permanent non-grantable denylist
// ---------------------------------------------------------------------------

export const NON_GRANTABLE_SCHEMES: readonly string[] = Object.freeze([
  'chrome:',
  'chrome-untrusted:',
  'edge:',
  'about:',
  'chrome-extension:',
  'moz-extension:',
  'devtools:',
  'view-source:',
  'file:',
  'data:',
  'javascript:',
  'blob:',
])

const NON_GRANTABLE_SCHEME_SET = new Set<string>(NON_GRANTABLE_SCHEMES)

export const NON_GRANTABLE_HOSTNAMES: readonly string[] = Object.freeze([
  'workbench.localhost',
  '1password.com',
  '1password.eu',
  '1password.ca',
  'vault.bitwarden.com',
  'vault.bitwarden.eu',
  'passwords.google.com',
])

export const NON_GRANTABLE_DESKTOP_BUNDLE_IDS: readonly string[] =
  Object.freeze([
    'com.apple.systempreferences',
    'com.apple.SecurityAgent',
    'com.apple.CoreAuthUI',
    'com.apple.coreautha',
    'com.apple.Passwords',
    'com.apple.keychainaccess',
    'com.1password.1password',
    'com.bitwarden.desktop',
    'org.keepassxc.keepassxc',
  ])

const NON_GRANTABLE_BUNDLE_ID_SET = new Set<string>(
  NON_GRANTABLE_DESKTOP_BUNDLE_IDS.map((id) => id.toLowerCase()),
)

const SCHEME_PREFIX_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

function hasControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function extractRawAuthority(raw: string, protocol: string): string | null {
  const prefix = `${protocol}//`
  if (!raw.toLowerCase().startsWith(prefix)) return null
  const afterScheme = raw.slice(prefix.length)
  const sepIdx = afterScheme.search(/[/?#\\]/)
  return sepIdx === -1 ? afterScheme : afterScheme.slice(0, sepIdx)
}

/**
 * Parse a strict canonical HTTP(S) origin (`scheme://host[:port]`) with no
 * trailing slash, path, query, hash, control characters, or embedded
 * credentials. Returns the normalized lowercase origin (stripping default
 * ports).
 */
export function parseCanonicalOrigin(raw: string): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw !== raw.trim() ||
    hasControlChar(raw)
  ) {
    return null
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username !== '' || url.password !== '') return null
  if (url.origin === 'null') return null
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return null
  const prefix = `${url.protocol}//`
  if (!raw.toLowerCase().startsWith(prefix)) return null
  const authority = raw.slice(prefix.length)
  if (authority.length === 0 || /[/?#@\\]/.test(authority)) return null
  return url.origin
}

/**
 * Extract the canonical HTTP(S) origin (`scheme://host[:port]`) from a full
 * URL, rejecting non-HTTP(S) schemes, control characters, and embedded
 * credentials.
 */
export function extractCanonicalOriginFromUrl(raw: string): string | null {
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw !== raw.trim() ||
    hasControlChar(raw)
  ) {
    return null
  }
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username !== '' || url.password !== '') return null
  if (url.origin === 'null') return null
  const authority = extractRawAuthority(raw, url.protocol)
  if (authority === null || authority.length === 0 || authority.includes('@')) {
    return null
  }
  return url.origin
}

function matchesHostnameOrSubdomain(hostname: string, suffix: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, '')
  const target = suffix.toLowerCase()
  return host === target || host.endsWith(`.${target}`)
}

export type NonGrantableTargetCheck =
  | { readonly denied: true; readonly reason: string }
  | { readonly denied: false; readonly origin: string }

/**
 * Check a browser URL or origin against the permanent non-grantable denylist
 * plus optional broker-supplied extra denied origins (such as the local
 * inspector loopback listener or `targets.toml` `extra_denied_origins`).
 */
export function checkNonGrantableTarget(
  urlOrOrigin: string,
  extraDeniedOrigins?: readonly string[],
): NonGrantableTargetCheck {
  if (
    typeof urlOrOrigin !== 'string' ||
    urlOrOrigin.length === 0 ||
    urlOrOrigin !== urlOrOrigin.trim() ||
    hasControlChar(urlOrOrigin)
  ) {
    return {
      denied: true,
      reason:
        'Target URL or origin must be non-empty without control characters.',
    }
  }
  const schemeMatch = SCHEME_PREFIX_RE.exec(urlOrOrigin)
  if (!schemeMatch) {
    return { denied: true, reason: 'Target must include an explicit scheme.' }
  }
  const scheme = `${schemeMatch[1]!.toLowerCase()}:`
  if (NON_GRANTABLE_SCHEME_SET.has(scheme)) {
    return {
      denied: true,
      reason: `Scheme "${scheme}" is permanently non-grantable.`,
    }
  }
  if (scheme !== 'http:' && scheme !== 'https:') {
    return {
      denied: true,
      reason: `Scheme "${scheme}" is not an allowed HTTP(S) origin scheme.`,
    }
  }
  let url: URL
  try {
    url = new URL(urlOrOrigin)
  } catch {
    return { denied: true, reason: 'Target is not a valid URL.' }
  }
  if (url.username !== '' || url.password !== '') {
    return {
      denied: true,
      reason: 'Embedded URL credentials are not permitted.',
    }
  }
  const authority = extractRawAuthority(urlOrOrigin, url.protocol)
  if (authority === null || authority.length === 0 || authority.includes('@')) {
    return {
      denied: true,
      reason: 'Target URL authority is malformed or contains credentials.',
    }
  }
  if (url.origin === 'null') {
    return { denied: true, reason: 'Opaque origin is not grantable.' }
  }
  for (const suffix of NON_GRANTABLE_HOSTNAMES) {
    if (matchesHostnameOrSubdomain(url.hostname, suffix)) {
      return {
        denied: true,
        reason: `Host "${url.hostname}" matches non-grantable target "${suffix}".`,
      }
    }
  }
  if (extraDeniedOrigins && extraDeniedOrigins.length > 0) {
    for (const extra of extraDeniedOrigins) {
      const normalized = extractCanonicalOriginFromUrl(extra)
      if (normalized !== null && normalized === url.origin) {
        return {
          denied: true,
          reason: `Origin "${url.origin}" is explicitly denied by policy.`,
        }
      }
    }
  }
  return { denied: false, origin: url.origin }
}

export type NonGrantableBundleCheck =
  | { readonly denied: true; readonly reason: string }
  | { readonly denied: false }

/**
 * Check a Phase 2 native desktop bundle identifier against the compiled-in
 * non-grantable denylist plus optional extra denied bundle identifiers.
 */
export function checkNonGrantableDesktopBundleId(
  bundleId: string,
  extraDeniedBundleIds?: readonly string[],
): NonGrantableBundleCheck {
  if (typeof bundleId !== 'string' || bundleId.trim().length === 0) {
    return { denied: true, reason: 'Bundle ID must be non-empty.' }
  }
  const normalized = bundleId.trim().toLowerCase()
  if (NON_GRANTABLE_BUNDLE_ID_SET.has(normalized)) {
    return {
      denied: true,
      reason: `Bundle ID "${bundleId}" is permanently non-grantable.`,
    }
  }
  if (extraDeniedBundleIds) {
    for (const extra of extraDeniedBundleIds) {
      if (extra.trim().toLowerCase() === normalized) {
        return {
          denied: true,
          reason: `Bundle ID "${bundleId}" is explicitly denied by policy.`,
        }
      }
    }
  }
  return { denied: false }
}

// ---------------------------------------------------------------------------
// RFC 8785 (JCS) canonical JSON serialization & SHA-256 request digesting
// ---------------------------------------------------------------------------

function serializeJcs(value: unknown, seen: Set<object>): string {
  if (value === null) return 'null'
  const kind = typeof value
  if (kind === 'boolean') return value ? 'true' : 'false'
  if (kind === 'string') return JSON.stringify(value)
  if (kind === 'number') {
    if (!Number.isFinite(value as number)) {
      throw new TypeError(
        'RFC 8785 JCS cannot serialize non-finite numbers (NaN/Infinity).',
      )
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value)
  }
  if (kind !== 'object') {
    throw new TypeError(
      `RFC 8785 JCS cannot serialize value of type "${kind}".`,
    )
  }
  const obj = value as object
  if (seen.has(obj)) {
    throw new TypeError('RFC 8785 JCS cannot serialize circular references.')
  }
  seen.add(obj)
  try {
    if (Array.isArray(obj)) {
      const items: string[] = []
      for (let i = 0; i < obj.length; i++) {
        items.push(serializeJcs(obj[i], seen))
      }
      return `[${items.join(',')}]`
    }
    const record = obj as Record<string, unknown>
    const keys = Object.keys(record).filter((k) => record[k] !== undefined)
    // RFC 8785 §3.2.3: sort property names by UTF-16 code unit values.
    keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const pairs: string[] = []
    for (const k of keys) {
      pairs.push(`${JSON.stringify(k)}:${serializeJcs(record[k], seen)}`)
    }
    return `{${pairs.join(',')}}`
  } finally {
    seen.delete(obj)
  }
}

/**
 * Serialize a JSON-compatible value according to RFC 8785 (JSON
 * Canonicalization Scheme / JCS). Object properties with `undefined` values
 * are omitted; remaining object keys are sorted strictly by UTF-16 code unit.
 */
export function canonicalizeJsonJcs(value: unknown): string {
  return serializeJcs(value, new Set<object>())
}

async function sha256HexUtf8(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text)
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  const view = new Uint8Array(digest)
  let hex = ''
  for (let i = 0; i < view.length; i++) {
    hex += view[i]!.toString(16).padStart(2, '0')
  }
  return hex
}

/**
 * Validate `request` against `gladeDesktopRequestSchema` and compute its
 * lowercase 64-char SHA-256 hex digest over RFC 8785 (JCS) canonical JSON.
 */
export async function computeDesktopRequestDigest(
  request: GladeDesktopRequestV1,
): Promise<string> {
  const validated = gladeDesktopRequestSchema['~standard'].validate(request)
  if ('then' in validated) {
    throw new Error('Desktop request schema validator must be synchronous.')
  }
  if (validated.issues !== undefined) {
    const details = validated.issues.map((i) => i.message).join('; ')
    throw new Error(`Invalid glade-desktop.request@1: ${details}`)
  }
  return sha256HexUtf8(canonicalizeJsonJcs(validated.value))
}

export async function verifyDesktopRequestDigest(
  request: GladeDesktopRequestV1,
  expectedDigest: string,
): Promise<boolean> {
  if (!SHA256_HEX_RE.test(expectedDigest)) return false
  const actual = await computeDesktopRequestDigest(request)
  if (actual.length !== expectedDigest.length) return false
  let diff = 0
  for (let i = 0; i < actual.length; i++) {
    diff |= actual.charCodeAt(i) ^ expectedDigest.charCodeAt(i)
  }
  return diff === 0
}

// ---------------------------------------------------------------------------
// Schema helpers & strict runtime validators (zero external dependencies)
// ---------------------------------------------------------------------------

function makeSchema<T>(
  jsonSchema: Readonly<Record<string, unknown>>,
  validate: (input: unknown) => T | string,
): ProtocolSchema<T> {
  return {
    '~standard': {
      version: 1,
      vendor: '@gladeai/glade-board-protocol',
      validate(value: unknown) {
        const res = validate(value)
        if (typeof res === 'string') {
          return { issues: [{ message: res }] }
        }
        return { value: res }
      },
      jsonSchema: {
        input: () => ({ ...jsonSchema }),
        output: () => ({ ...jsonSchema }),
      },
    },
  }
}

function asObj(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  label: string,
): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return `Unexpected property "${key}" on ${label}.`
    }
  }
  return null
}

function reqStr(
  obj: Record<string, unknown>,
  key: string,
  maxLen = 256,
): string | null {
  const v = obj[key]
  if (typeof v !== 'string') return null
  if (v.trim().length === 0 || v.length > maxLen) return null
  return v
}

function reqPositiveInt(
  obj: Record<string, unknown>,
  key: string,
): number | null {
  const v = obj[key]
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) return null
  return v
}

function parseIsoUtcMs(raw: string): number | null {
  // Require strict ISO-8601 UTC timestamp (`...Z` or explicit offset).
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      raw,
    )
  ) {
    return null
  }
  const ms = Date.parse(raw)
  return Number.isFinite(ms) ? ms : null
}

function validateCanonicalOriginList(
  raw: unknown,
  label: string,
  allowEmpty: boolean,
): readonly string[] | string {
  if (!Array.isArray(raw)) return `${label} must be an array.`
  if (!allowEmpty && raw.length === 0) {
    return `${label} must contain at least one origin.`
  }
  if (raw.length > 64) return `${label} may contain at most 64 origins.`
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string') return `${label} entries must be strings.`
    const canonical = parseCanonicalOrigin(item)
    if (canonical === null || canonical !== item) {
      return `${label} entry "${item}" must be a canonical lowercase http(s) origin (scheme://host[:port]).`
    }
    const deny = checkNonGrantableTarget(canonical)
    if (deny.denied) {
      return `${label} entry "${item}" rejected: ${deny.reason}`
    }
    if (seen.has(canonical)) {
      return `${label} contains duplicate origin "${canonical}".`
    }
    seen.add(canonical)
    out.push(canonical)
  }
  return out
}

const BROWSER_SCOPE_KEYS = new Set([
  'surface',
  'profileTier',
  'allowedOrigins',
  'downloadPolicy',
])

const DESKTOP_SCOPE_KEYS = new Set([
  'surface',
  'mode',
  'allowedBundleIds',
  'manifestDigest',
])

export function validateDesktopGrantScope(
  input: unknown,
): DesktopGrantScope | string {
  const o = asObj(input)
  if (!o) return 'Expected DesktopGrantScope object.'
  if (o.surface === 'browser-origin') {
    const extra = checkAllowedKeys(
      o,
      BROWSER_SCOPE_KEYS,
      'BrowserOriginGrantScope (surface no-mix)',
    )
    if (extra) return extra
    if (o.profileTier !== 'dedicated') {
      return 'BrowserOriginGrantScope.profileTier must be "dedicated" in v1.'
    }
    const allowedOrigins = validateCanonicalOriginList(
      o.allowedOrigins,
      'allowedOrigins',
      false,
    )
    if (typeof allowedOrigins === 'string') return allowedOrigins
    let downloadPolicy: BrowserDownloadPolicy | undefined
    if (o.downloadPolicy !== undefined) {
      if (
        o.downloadPolicy !== 'isolated-dir' &&
        o.downloadPolicy !== 'disabled'
      ) {
        return 'downloadPolicy must be "isolated-dir" or "disabled".'
      }
      downloadPolicy = o.downloadPolicy
    }
    return {
      surface: 'browser-origin',
      profileTier: 'dedicated',
      allowedOrigins,
      ...(downloadPolicy !== undefined ? { downloadPolicy } : {}),
    }
  }
  if (o.surface === 'desktop') {
    const extra = checkAllowedKeys(
      o,
      DESKTOP_SCOPE_KEYS,
      'NativeDesktopGrantScope (surface no-mix)',
    )
    if (extra) return extra
    if (o.mode !== 'background-ax' && o.mode !== 'foreground-bounded') {
      return 'NativeDesktopGrantScope.mode must be "background-ax" or "foreground-bounded".'
    }
    if (
      !Array.isArray(o.allowedBundleIds) ||
      o.allowedBundleIds.length === 0 ||
      o.allowedBundleIds.length > 64
    ) {
      return 'allowedBundleIds must contain 1..64 bundle identifiers.'
    }
    const bundleIds: string[] = []
    const seenBundleIds = new Set<string>()
    for (const rawId of o.allowedBundleIds) {
      if (
        typeof rawId !== 'string' ||
        rawId.length === 0 ||
        rawId !== rawId.trim() ||
        hasControlChar(rawId)
      ) {
        return 'allowedBundleIds entries must be trimmed non-empty strings.'
      }
      const deny = checkNonGrantableDesktopBundleId(rawId)
      if (deny.denied) return deny.reason
      const lower = rawId.toLowerCase()
      if (seenBundleIds.has(lower)) {
        return `allowedBundleIds contains duplicate bundle ID "${rawId}".`
      }
      seenBundleIds.add(lower)
      bundleIds.push(rawId)
    }
    const manifestDigest = reqStr(o, 'manifestDigest', 128)
    if (!manifestDigest || !SHA256_HEX_RE.test(manifestDigest)) {
      return 'manifestDigest must be a 64-character lowercase SHA-256 hex digest.'
    }
    return {
      surface: 'desktop',
      mode: o.mode,
      allowedBundleIds: bundleIds,
      manifestDigest,
    }
  }
  return 'DesktopGrantScope.surface must be "browser-origin" or "desktop".'
}

const URL_MATCHES_KEYS = new Set(['type', 'pattern'])
const ORIGIN_MATCHES_KEYS = new Set(['type', 'origin'])
const AX_PRESENT_KEYS = new Set(['type', 'bundleId', 'role', 'label'])

function validateHandoffPostcondition(
  input: unknown,
  surface: DesktopSurface,
): HandoffPostcondition | string {
  const o = asObj(input)
  if (!o) return 'Expected HandoffPostcondition object.'
  if (o.type === 'url_matches') {
    if (surface !== 'browser-origin') {
      return 'url_matches postcondition requires surface "browser-origin".'
    }
    const extra = checkAllowedKeys(o, URL_MATCHES_KEYS, 'url_matches')
    if (extra) return extra
    const pattern = reqStr(o, 'pattern', 2048)
    if (!pattern) return 'url_matches.pattern is required.'
    const parsed = parseUrlMatchesPattern(pattern)
    if (typeof parsed === 'string') return parsed
    return { type: 'url_matches', pattern }
  }
  if (o.type === 'origin_matches') {
    if (surface !== 'browser-origin') {
      return 'origin_matches postcondition requires surface "browser-origin".'
    }
    const extra = checkAllowedKeys(o, ORIGIN_MATCHES_KEYS, 'origin_matches')
    if (extra) return extra
    const rawOrigin = reqStr(o, 'origin', 512)
    if (!rawOrigin) return 'origin_matches.origin is required.'
    const canonical = parseCanonicalOrigin(rawOrigin)
    if (canonical === null || canonical !== rawOrigin) {
      return `origin_matches.origin "${rawOrigin}" must be a canonical lowercase http(s) origin.`
    }
    const deny = checkNonGrantableTarget(canonical)
    if (deny.denied) return deny.reason
    return { type: 'origin_matches', origin: canonical }
  }
  if (o.type === 'ax_present') {
    if (surface !== 'desktop') {
      return 'ax_present postcondition requires surface "desktop".'
    }
    const extra = checkAllowedKeys(o, AX_PRESENT_KEYS, 'ax_present')
    if (extra) return extra
    const bundleId = reqStr(o, 'bundleId', 256)
    const role = reqStr(o, 'role', 128)
    if (!bundleId || !role) {
      return 'ax_present requires non-empty bundleId and role.'
    }
    const deny = checkNonGrantableDesktopBundleId(bundleId)
    if (deny.denied) return deny.reason
    let label: string | undefined
    if (o.label !== undefined) {
      const parsedLabel = reqStr(o, 'label', 256)
      if (!parsedLabel) {
        return 'ax_present.label must be a non-empty string when provided.'
      }
      label = parsedLabel
    }
    return {
      type: 'ax_present',
      bundleId,
      role,
      ...(label !== undefined ? { label } : {}),
    }
  }
  return 'HandoffPostcondition.type must be "url_matches", "origin_matches", or "ax_present".'
}

// ---------------------------------------------------------------------------
// Postcondition parsing, scope checks, and linear wildcard evaluation
// ---------------------------------------------------------------------------

interface ParsedUrlPattern {
  readonly origin: string
  readonly pathAndQueryPattern: string
}

function parseUrlMatchesPattern(pattern: string): ParsedUrlPattern | string {
  if (
    pattern !== pattern.trim() ||
    pattern.length === 0 ||
    hasControlChar(pattern)
  ) {
    return 'url_matches.pattern must be a trimmed non-empty URL pattern without control characters.'
  }
  const schemeMatch = SCHEME_PREFIX_RE.exec(pattern)
  if (!schemeMatch) {
    return 'url_matches.pattern must include an explicit http:// or https:// scheme.'
  }
  const scheme = `${schemeMatch[1]!.toLowerCase()}:`
  if (scheme !== 'http:' && scheme !== 'https:') {
    return `url_matches.pattern scheme "${scheme}" is not permitted.`
  }
  const prefix = `${scheme}//`
  if (!pattern.toLowerCase().startsWith(prefix)) {
    return 'url_matches.pattern must use standard http:// or https:// authority syntax.'
  }
  const afterScheme = pattern.slice(prefix.length)
  const pathStart = afterScheme.search(/[/?#\\]/)
  const rawAuthority =
    pathStart === -1 ? afterScheme : afterScheme.slice(0, pathStart)
  if (
    rawAuthority.length === 0 ||
    rawAuthority.includes('*') ||
    rawAuthority.includes('@') ||
    (pathStart !== -1 && afterScheme[pathStart] === '\\')
  ) {
    return 'url_matches.pattern may not use wildcards, backslashes, or credentials in the origin authority.'
  }
  let url: URL
  try {
    url = new URL(pattern)
  } catch {
    return 'url_matches.pattern must be a valid URL with optional "*" wildcards in path/query.'
  }
  if (url.hash !== '') {
    return 'url_matches.pattern must not include a URL fragment (#...).'
  }
  if (
    !pattern.startsWith(url.origin) ||
    (pattern.length > url.origin.length &&
      pattern[url.origin.length] !== '/' &&
      pattern[url.origin.length] !== '?')
  ) {
    return `url_matches.pattern must begin with canonical lowercase origin "${url.origin}".`
  }
  const deny = checkNonGrantableTarget(url.origin)
  if (deny.denied) return deny.reason
  return {
    origin: url.origin,
    pathAndQueryPattern: `${url.pathname}${url.search}`,
  }
}

/** Linear-time two-pointer wildcard `*` matcher (no regex backtracking). */
function matchWildcardGlob(pattern: string, text: string): boolean {
  let p = 0
  let t = 0
  let starIdx = -1
  let matchIdx = 0
  while (t < text.length) {
    if (p < pattern.length && pattern.charCodeAt(p) === text.charCodeAt(t)) {
      p++
      t++
    } else if (p < pattern.length && pattern.charCodeAt(p) === 42 /* '*' */) {
      starIdx = p
      matchIdx = t
      p++
    } else if (starIdx !== -1) {
      p = starIdx + 1
      matchIdx++
      t = matchIdx
    } else {
      return false
    }
  }
  while (p < pattern.length && pattern.charCodeAt(p) === 42 /* '*' */) {
    p++
  }
  return p === pattern.length
}

export type PostconditionCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

/**
 * Verify that a browser handoff postcondition targets strictly an origin
 * within `allowedOrigins` and outside the permanent + extra denylist,
 * preventing out-of-scope postcondition probing.
 */
export function validateBrowserPostconditionScope(
  postcondition: HandoffPostcondition,
  allowedOrigins: ReadonlySet<string> | readonly string[],
  extraDeniedOrigins?: readonly string[],
): PostconditionCheckResult {
  const allowed =
    allowedOrigins instanceof Set ? allowedOrigins : new Set(allowedOrigins)
  if (postcondition.type === 'ax_present') {
    return {
      ok: false,
      reason: 'ax_present is only valid for native desktop grants.',
    }
  }
  const targetOrigin =
    postcondition.type === 'origin_matches'
      ? parseCanonicalOrigin(postcondition.origin)
      : (() => {
          const parsed = parseUrlMatchesPattern(postcondition.pattern)
          return typeof parsed === 'string' ? null : parsed.origin
        })()
  if (targetOrigin === null) {
    return { ok: false, reason: 'Postcondition target origin is invalid.' }
  }
  const deny = checkNonGrantableTarget(targetOrigin, extraDeniedOrigins)
  if (deny.denied) return { ok: false, reason: deny.reason }
  if (!allowed.has(targetOrigin)) {
    return {
      ok: false,
      reason: `Postcondition origin "${targetOrigin}" is outside active allowedOrigins.`,
    }
  }
  return { ok: true }
}

/**
 * Evaluate a browser handoff postcondition against the originating page's
 * actual URL without exposing page contents. Both the postcondition scope and
 * the live page URL must reside inside `allowedOrigins` and outside the
 * non-grantable denylist.
 */
export function evaluateBrowserHandoffPostcondition(
  postcondition: HandoffPostcondition,
  actualUrl: string,
  allowedOrigins: ReadonlySet<string> | readonly string[],
  extraDeniedOrigins?: readonly string[],
): PostconditionCheckResult {
  const allowed =
    allowedOrigins instanceof Set ? allowedOrigins : new Set(allowedOrigins)
  const scopeCheck = validateBrowserPostconditionScope(
    postcondition,
    allowed,
    extraDeniedOrigins,
  )
  if (!scopeCheck.ok) return scopeCheck
  const actualDeny = checkNonGrantableTarget(actualUrl, extraDeniedOrigins)
  if (actualDeny.denied) {
    return {
      ok: false,
      reason: `Originating page URL is denied: ${actualDeny.reason}`,
    }
  }
  if (!allowed.has(actualDeny.origin)) {
    return {
      ok: false,
      reason: `Originating page origin "${actualDeny.origin}" is outside active allowedOrigins.`,
    }
  }
  if (postcondition.type === 'origin_matches') {
    const expected = parseCanonicalOrigin(postcondition.origin)
    if (expected === null || actualDeny.origin !== expected) {
      return {
        ok: false,
        reason: `Originating page origin "${actualDeny.origin}" did not match "${postcondition.origin}".`,
      }
    }
    return { ok: true }
  }
  if (postcondition.type === 'url_matches') {
    const parsedPattern = parseUrlMatchesPattern(postcondition.pattern)
    if (typeof parsedPattern === 'string') {
      return { ok: false, reason: parsedPattern }
    }
    let parsedActual: URL
    try {
      parsedActual = new URL(actualUrl)
    } catch {
      return { ok: false, reason: 'Originating page URL could not be parsed.' }
    }
    if (parsedActual.origin !== parsedPattern.origin) {
      return {
        ok: false,
        reason: `Originating page origin "${parsedActual.origin}" did not match pattern origin "${parsedPattern.origin}".`,
      }
    }
    const candidate = `${parsedActual.pathname}${parsedActual.search}`
    if (!matchWildcardGlob(parsedPattern.pathAndQueryPattern, candidate)) {
      return {
        ok: false,
        reason: `Originating page URL did not match pattern "${postcondition.pattern}".`,
      }
    }
    return { ok: true }
  }
  return {
    ok: false,
    reason: 'Unsupported postcondition for browser-origin grant.',
  }
}

// ---------------------------------------------------------------------------
// Decision validity, rate limits, and clock invariants
// ---------------------------------------------------------------------------

/**
 * Verify that `decision` is semantically valid for `requestKind`:
 * - `handoff` accepts `'resumed' | 'denied'`
 * - `expand` and `foreground` accept `'approved' | 'denied'`
 */
export function isValidDecisionForRequestKind(
  requestKind: DesktopRequestKind,
  decision: DesktopDecisionOutcome,
): boolean {
  if (requestKind === 'handoff') {
    return decision === 'resumed' || decision === 'denied'
  }
  return decision === 'approved' || decision === 'denied'
}

export interface DesktopAttemptBudgetState {
  readonly pendingRequestCount: number
  readonly totalRequestCount: number
  readonly revokedForAttempt: boolean
}

export type DesktopRequestAdmissionResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false
      readonly code:
        | 'attempt_revoked'
        | 'pending_request_exists'
        | 'request_budget_exhausted'
      readonly reason: string
    }

export function evaluateDesktopRequestAdmission(
  state: DesktopAttemptBudgetState,
): DesktopRequestAdmissionResult {
  if (state.revokedForAttempt) {
    return {
      allowed: false,
      code: 'attempt_revoked',
      reason:
        'Desktop authority was human-revoked and latched for the remainder of this attempt.',
    }
  }
  if (state.pendingRequestCount >= DESKTOP_MAX_PENDING_REQUESTS_PER_ATTEMPT) {
    return {
      allowed: false,
      code: 'pending_request_exists',
      reason: `At most ${DESKTOP_MAX_PENDING_REQUESTS_PER_ATTEMPT} pending desktop request may be active per attempt.`,
    }
  }
  if (state.totalRequestCount >= DESKTOP_MAX_TOTAL_REQUESTS_PER_ATTEMPT) {
    return {
      allowed: false,
      code: 'request_budget_exhausted',
      reason: `Maximum of ${DESKTOP_MAX_TOTAL_REQUESTS_PER_ATTEMPT} desktop requests reached for this attempt.`,
    }
  }
  return { allowed: true }
}

export function isMonotonicDeadlineExpired(
  deadlineMonotonicMs: number,
  nowMonotonicMs: number,
): boolean {
  if (
    !Number.isFinite(deadlineMonotonicMs) ||
    !Number.isFinite(nowMonotonicMs)
  ) {
    return true
  }
  return nowMonotonicMs >= deadlineMonotonicMs
}

/**
 * Evaluate decision freshness by comparing server-issued timestamps on the
 * request and decision messages (avoiding cross-clock skew against client
 * `decidedAt`).
 */
export function isDecisionFresh(
  requestServerAtIso: string,
  decisionServerAtIso: string,
  maxFreshnessMs = DESKTOP_DECISION_FRESHNESS_MS,
): boolean {
  const reqMs = parseIsoUtcMs(requestServerAtIso)
  const decMs = parseIsoUtcMs(decisionServerAtIso)
  if (reqMs === null || decMs === null) return false
  if (!Number.isFinite(maxFreshnessMs) || maxFreshnessMs <= 0) return false
  const delta = decMs - reqMs
  // Allow tiny sub-second server clock jitter (-1000ms), reject ancient or future mismatches.
  return delta >= -1000 && delta <= maxFreshnessMs
}

export function clampDesktopWaitSliceMs(waitMs?: number): number {
  if (waitMs === undefined || !Number.isFinite(waitMs)) {
    return DESKTOP_MAX_WAIT_SLICE_MS
  }
  const rounded = Math.trunc(waitMs)
  if (rounded < DESKTOP_MIN_WAIT_SLICE_MS) return DESKTOP_MIN_WAIT_SLICE_MS
  if (rounded > DESKTOP_MAX_WAIT_SLICE_MS) return DESKTOP_MAX_WAIT_SLICE_MS
  return rounded
}

// ---------------------------------------------------------------------------
// Standard Schema + JSON Schema definitions for `glade-desktop.*@1`
// ---------------------------------------------------------------------------

const browserOriginScopeJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['surface', 'profileTier', 'allowedOrigins'],
  properties: {
    surface: { const: 'browser-origin' },
    profileTier: { const: 'dedicated' },
    allowedOrigins: {
      type: 'array',
      minItems: 1,
      maxItems: 64,
      items: { type: 'string', minLength: 8, maxLength: 512 },
    },
    downloadPolicy: { type: 'string', enum: ['isolated-dir', 'disabled'] },
  },
} as const

const nativeDesktopScopeJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['surface', 'mode', 'allowedBundleIds', 'manifestDigest'],
  properties: {
    surface: { const: 'desktop' },
    mode: { type: 'string', enum: ['background-ax', 'foreground-bounded'] },
    allowedBundleIds: {
      type: 'array',
      minItems: 1,
      maxItems: 64,
      items: { type: 'string', minLength: 1, maxLength: 256 },
    },
    manifestDigest: { type: 'string', minLength: 64, maxLength: 64 },
  },
} as const

const postconditionJsonSchema = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'pattern'],
      properties: {
        type: { const: 'url_matches' },
        pattern: { type: 'string', minLength: 8, maxLength: 2048 },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'origin'],
      properties: {
        type: { const: 'origin_matches' },
        origin: { type: 'string', minLength: 8, maxLength: 512 },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'bundleId', 'role'],
      properties: {
        type: { const: 'ax_present' },
        bundleId: { type: 'string', minLength: 1, maxLength: 256 },
        role: { type: 'string', minLength: 1, maxLength: 128 },
        label: { type: 'string', minLength: 1, maxLength: 256 },
      },
    },
  ],
} as const

const REQUEST_KEYS = new Set([
  'threadId',
  'assignmentId',
  'attemptId',
  'leaseEpoch',
  'requestId',
  'kind',
  'surface',
  'reason',
  'addOrigins',
  'postcondition',
  'requestedAt',
  'expiresAt',
])

export const gladeDesktopRequestSchema = makeSchema<GladeDesktopRequestV1>(
  {
    type: 'object',
    additionalProperties: false,
    required: [
      'threadId',
      'assignmentId',
      'attemptId',
      'leaseEpoch',
      'requestId',
      'kind',
      'surface',
      'reason',
      'requestedAt',
      'expiresAt',
    ],
    properties: {
      threadId: { type: 'string', minLength: 1, maxLength: 256 },
      assignmentId: { type: 'string', minLength: 1, maxLength: 256 },
      attemptId: { type: 'string', minLength: 1, maxLength: 256 },
      leaseEpoch: { type: 'integer', minimum: 1 },
      requestId: { type: 'string', minLength: 1, maxLength: 128 },
      kind: { type: 'string', enum: ['handoff', 'expand', 'foreground'] },
      surface: { type: 'string', enum: ['browser-origin', 'desktop'] },
      reason: { type: 'string', minLength: 1, maxLength: 2000 },
      addOrigins: {
        type: 'array',
        minItems: 1,
        maxItems: 64,
        items: { type: 'string', minLength: 8, maxLength: 512 },
      },
      postcondition: postconditionJsonSchema,
      requestedAt: { type: 'string', minLength: 20, maxLength: 64 },
      expiresAt: { type: 'string', minLength: 20, maxLength: 64 },
    },
  },
  (input) => {
    const o = asObj(input)
    if (!o) return 'Expected glade-desktop.request@1 object.'
    const extra = checkAllowedKeys(o, REQUEST_KEYS, 'glade-desktop.request@1')
    if (extra) return extra
    const threadId = reqStr(o, 'threadId')
    const assignmentId = reqStr(o, 'assignmentId')
    const attemptId = reqStr(o, 'attemptId')
    const leaseEpoch = reqPositiveInt(o, 'leaseEpoch')
    const requestId = reqStr(o, 'requestId', 128)
    const reason = reqStr(o, 'reason', 2000)
    const requestedAt = reqStr(o, 'requestedAt', 64)
    const expiresAt = reqStr(o, 'expiresAt', 64)
    if (
      !threadId ||
      !assignmentId ||
      !attemptId ||
      leaseEpoch === null ||
      !requestId ||
      !reason ||
      !requestedAt ||
      !expiresAt
    ) {
      return 'Missing or invalid required fields on glade-desktop.request@1.'
    }
    const kind = o.kind
    if (kind !== 'handoff' && kind !== 'expand' && kind !== 'foreground') {
      return 'kind must be "handoff", "expand", or "foreground".'
    }
    const surface = o.surface
    if (surface !== 'browser-origin' && surface !== 'desktop') {
      return 'surface must be "browser-origin" or "desktop".'
    }
    const reqMs = parseIsoUtcMs(requestedAt)
    const expMs = parseIsoUtcMs(expiresAt)
    if (reqMs === null || expMs === null) {
      return 'requestedAt and expiresAt must be valid ISO-8601 UTC timestamps.'
    }
    if (expMs <= reqMs) {
      return 'expiresAt must be strictly after requestedAt.'
    }
    if (expMs - reqMs > DESKTOP_REQUEST_TTL_MS) {
      return `Request TTL may not exceed ${DESKTOP_REQUEST_TTL_MS}ms (5 minutes).`
    }

    let addOrigins: readonly string[] | undefined
    let postcondition: HandoffPostcondition | undefined

    if (kind === 'expand') {
      if (surface !== 'browser-origin') {
        return 'expand requests require surface "browser-origin".'
      }
      if (o.postcondition !== undefined) {
        return 'expand requests must not specify postcondition.'
      }
      const origins = validateCanonicalOriginList(
        o.addOrigins,
        'addOrigins',
        false,
      )
      if (typeof origins === 'string') return origins
      addOrigins = origins
    } else if (kind === 'handoff') {
      if (o.addOrigins !== undefined) {
        return 'handoff requests must not specify addOrigins.'
      }
      if (o.postcondition === undefined) {
        return 'handoff requests require a postcondition.'
      }
      const parsedPost = validateHandoffPostcondition(o.postcondition, surface)
      if (typeof parsedPost === 'string') return parsedPost
      postcondition = parsedPost
    } else {
      // kind === 'foreground' (Phase 2 native desktop only)
      if (surface !== 'desktop') {
        return 'foreground requests require surface "desktop" (Phase 2).'
      }
      if (o.addOrigins !== undefined || o.postcondition !== undefined) {
        return 'foreground requests must not specify addOrigins or postcondition.'
      }
    }

    return {
      threadId,
      assignmentId,
      attemptId,
      leaseEpoch,
      requestId,
      kind,
      surface,
      reason,
      ...(addOrigins !== undefined ? { addOrigins } : {}),
      ...(postcondition !== undefined ? { postcondition } : {}),
      requestedAt,
      expiresAt,
    }
  },
)

const DECISION_KEYS = new Set([
  'requestMessageId',
  'requestDigest',
  'threadId',
  'assignmentId',
  'attemptId',
  'leaseEpoch',
  'decision',
  'confirmationSurface',
  'decidedAt',
  'notes',
])

export const gladeDesktopDecisionSchema = makeSchema<GladeDesktopDecisionV1>(
  {
    type: 'object',
    additionalProperties: false,
    required: [
      'requestMessageId',
      'requestDigest',
      'threadId',
      'assignmentId',
      'attemptId',
      'leaseEpoch',
      'decision',
      'confirmationSurface',
      'decidedAt',
    ],
    properties: {
      requestMessageId: { type: 'string', minLength: 1, maxLength: 256 },
      requestDigest: { type: 'string', minLength: 64, maxLength: 64 },
      threadId: { type: 'string', minLength: 1, maxLength: 256 },
      assignmentId: { type: 'string', minLength: 1, maxLength: 256 },
      attemptId: { type: 'string', minLength: 1, maxLength: 256 },
      leaseEpoch: { type: 'integer', minimum: 1 },
      decision: { type: 'string', enum: ['approved', 'denied', 'resumed'] },
      confirmationSurface: {
        type: 'string',
        enum: ['workbench-local', 'inspector-local', 'cli-local'],
      },
      decidedAt: { type: 'string', minLength: 20, maxLength: 64 },
      notes: { type: 'string', maxLength: 2000 },
    },
  },
  (input) => {
    const o = asObj(input)
    if (!o) return 'Expected glade-desktop.decision@1 object.'
    const extra = checkAllowedKeys(o, DECISION_KEYS, 'glade-desktop.decision@1')
    if (extra) return extra
    const requestMessageId = reqStr(o, 'requestMessageId')
    const requestDigest = reqStr(o, 'requestDigest', 64)
    const threadId = reqStr(o, 'threadId')
    const assignmentId = reqStr(o, 'assignmentId')
    const attemptId = reqStr(o, 'attemptId')
    const leaseEpoch = reqPositiveInt(o, 'leaseEpoch')
    const decidedAt = reqStr(o, 'decidedAt', 64)
    if (
      !requestMessageId ||
      !requestDigest ||
      !SHA256_HEX_RE.test(requestDigest) ||
      !threadId ||
      !assignmentId ||
      !attemptId ||
      leaseEpoch === null ||
      !decidedAt ||
      parseIsoUtcMs(decidedAt) === null
    ) {
      return 'Missing or invalid required fields on glade-desktop.decision@1.'
    }
    const decision = o.decision
    if (
      decision !== 'approved' &&
      decision !== 'denied' &&
      decision !== 'resumed'
    ) {
      return 'decision must be "approved", "denied", or "resumed".'
    }
    const confirmationSurface = o.confirmationSurface
    if (
      confirmationSurface !== 'workbench-local' &&
      confirmationSurface !== 'inspector-local' &&
      confirmationSurface !== 'cli-local'
    ) {
      return 'confirmationSurface must be "workbench-local", "inspector-local", or "cli-local".'
    }
    let notes: string | undefined
    if (o.notes !== undefined) {
      if (typeof o.notes !== 'string' || o.notes.length > 2000) {
        return 'notes must be a string up to 2000 characters.'
      }
      notes = o.notes
    }
    return {
      requestMessageId,
      requestDigest,
      threadId,
      assignmentId,
      attemptId,
      leaseEpoch,
      decision,
      confirmationSurface,
      decidedAt,
      ...(notes !== undefined ? { notes } : {}),
    }
  },
)

const BACKEND_KEYS = new Set(['name', 'version', 'verifiedFeatures'])
const STANDING_AUTH_KEYS = new Set(['kind', 'policyId'])
const DECISION_AUTH_KEYS = new Set(['kind', 'decisionMessageId'])
const GRANT_KEYS = new Set([
  'grantId',
  'threadId',
  'assignmentId',
  'attemptId',
  'leaseEpoch',
  'scope',
  'backend',
  'authorization',
  'issuedAt',
  'ttlMs',
])

export const gladeDesktopGrantSchema = makeSchema<GladeDesktopGrantV1>(
  {
    type: 'object',
    additionalProperties: false,
    required: [
      'grantId',
      'threadId',
      'assignmentId',
      'attemptId',
      'leaseEpoch',
      'scope',
      'backend',
      'authorization',
      'issuedAt',
      'ttlMs',
    ],
    properties: {
      grantId: { type: 'string', minLength: 1, maxLength: 128 },
      threadId: { type: 'string', minLength: 1, maxLength: 256 },
      assignmentId: { type: 'string', minLength: 1, maxLength: 256 },
      attemptId: { type: 'string', minLength: 1, maxLength: 256 },
      leaseEpoch: { type: 'integer', minimum: 1 },
      scope: {
        oneOf: [browserOriginScopeJsonSchema, nativeDesktopScopeJsonSchema],
      },
      backend: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'version', 'verifiedFeatures'],
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 128 },
          version: { type: 'string', minLength: 1, maxLength: 64 },
          verifiedFeatures: {
            type: 'array',
            maxItems: 32,
            items: { type: 'string', minLength: 1, maxLength: 128 },
          },
        },
      },
      authorization: {
        oneOf: [
          {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'policyId'],
            properties: {
              kind: { const: 'standing_policy' },
              policyId: { type: 'string', minLength: 1, maxLength: 128 },
            },
          },
          {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'decisionMessageId'],
            properties: {
              kind: { const: 'decision' },
              decisionMessageId: {
                type: 'string',
                minLength: 1,
                maxLength: 256,
              },
            },
          },
        ],
      },
      issuedAt: { type: 'string', minLength: 20, maxLength: 64 },
      ttlMs: { type: 'integer', minimum: 1000, maximum: 86_400_000 },
    },
  },
  (input) => {
    const o = asObj(input)
    if (!o) return 'Expected glade-desktop.grant@1 object.'
    const extra = checkAllowedKeys(o, GRANT_KEYS, 'glade-desktop.grant@1')
    if (extra) return extra
    const grantId = reqStr(o, 'grantId', 128)
    const threadId = reqStr(o, 'threadId')
    const assignmentId = reqStr(o, 'assignmentId')
    const attemptId = reqStr(o, 'attemptId')
    const leaseEpoch = reqPositiveInt(o, 'leaseEpoch')
    const issuedAt = reqStr(o, 'issuedAt', 64)
    const ttlMs = reqPositiveInt(o, 'ttlMs')
    if (
      !grantId ||
      !threadId ||
      !assignmentId ||
      !attemptId ||
      leaseEpoch === null ||
      !issuedAt ||
      parseIsoUtcMs(issuedAt) === null ||
      ttlMs === null ||
      ttlMs < 1000 ||
      ttlMs > 86_400_000
    ) {
      return 'Missing or invalid required fields on glade-desktop.grant@1.'
    }
    const scope = validateDesktopGrantScope(o.scope)
    if (typeof scope === 'string') return scope

    const backendObj = asObj(o.backend)
    if (!backendObj) return 'backend object is required.'
    const backendExtra = checkAllowedKeys(
      backendObj,
      BACKEND_KEYS,
      'VerifiedBackendAttestation',
    )
    if (backendExtra) return backendExtra
    const backendName = reqStr(backendObj, 'name', 128)
    const backendVersion = reqStr(backendObj, 'version', 64)
    if (
      !backendName ||
      !backendVersion ||
      !Array.isArray(backendObj.verifiedFeatures) ||
      backendObj.verifiedFeatures.length > 32
    ) {
      return 'backend requires name, version, and verifiedFeatures.'
    }
    const verifiedFeatures: string[] = []
    for (const feat of backendObj.verifiedFeatures) {
      if (typeof feat !== 'string' || feat.trim().length === 0) {
        return 'verifiedFeatures entries must be non-empty strings.'
      }
      verifiedFeatures.push(feat)
    }

    const authObj = asObj(o.authorization)
    if (!authObj) return 'authorization object is required.'
    let authorization: DesktopGrantAuthorization
    if (authObj.kind === 'standing_policy') {
      const authExtra = checkAllowedKeys(
        authObj,
        STANDING_AUTH_KEYS,
        'standing_policy authorization',
      )
      if (authExtra) return authExtra
      const policyId = reqStr(authObj, 'policyId', 128)
      if (!policyId) return 'standing_policy authorization requires policyId.'
      authorization = { kind: 'standing_policy', policyId }
    } else if (authObj.kind === 'decision') {
      const authExtra = checkAllowedKeys(
        authObj,
        DECISION_AUTH_KEYS,
        'decision authorization',
      )
      if (authExtra) return authExtra
      const decisionMessageId = reqStr(authObj, 'decisionMessageId', 256)
      if (!decisionMessageId) {
        return 'decision authorization requires decisionMessageId.'
      }
      authorization = { kind: 'decision', decisionMessageId }
    } else {
      return 'authorization.kind must be "standing_policy" or "decision".'
    }

    return {
      grantId,
      threadId,
      assignmentId,
      attemptId,
      leaseEpoch,
      scope,
      backend: {
        name: backendName,
        version: backendVersion,
        verifiedFeatures,
      },
      authorization,
      issuedAt,
      ttlMs,
    }
  },
)

const GRANT_END_REASONS = new Set<DesktopGrantEndReason>([
  'turn_ended',
  'lease_lost',
  'task_canceled',
  'worker_aborted',
  'ttl_expired',
  'human_revoked',
  'agent_canceled',
  'surface_switch',
  'backend_crashed',
])

const GRANT_END_KEYS = new Set([
  'grantId',
  'threadId',
  'assignmentId',
  'attemptId',
  'leaseEpoch',
  'endReason',
  'endedAt',
  'actionCounts',
  'auditDigest',
])

export const gladeDesktopGrantEndSchema = makeSchema<GladeDesktopGrantEndV1>(
  {
    type: 'object',
    additionalProperties: false,
    required: [
      'grantId',
      'threadId',
      'assignmentId',
      'attemptId',
      'leaseEpoch',
      'endReason',
      'endedAt',
      'actionCounts',
      'auditDigest',
    ],
    properties: {
      grantId: { type: 'string', minLength: 1, maxLength: 128 },
      threadId: { type: 'string', minLength: 1, maxLength: 256 },
      assignmentId: { type: 'string', minLength: 1, maxLength: 256 },
      attemptId: { type: 'string', minLength: 1, maxLength: 256 },
      leaseEpoch: { type: 'integer', minimum: 1 },
      endReason: {
        type: 'string',
        enum: Array.from(GRANT_END_REASONS),
      },
      endedAt: { type: 'string', minLength: 20, maxLength: 64 },
      actionCounts: {
        type: 'object',
        additionalProperties: { type: 'integer', minimum: 0 },
      },
      auditDigest: { type: 'string', minLength: 64, maxLength: 64 },
    },
  },
  (input) => {
    const o = asObj(input)
    if (!o) return 'Expected glade-desktop.grant-end@1 object.'
    const extra = checkAllowedKeys(
      o,
      GRANT_END_KEYS,
      'glade-desktop.grant-end@1',
    )
    if (extra) return extra
    const grantId = reqStr(o, 'grantId', 128)
    const threadId = reqStr(o, 'threadId')
    const assignmentId = reqStr(o, 'assignmentId')
    const attemptId = reqStr(o, 'attemptId')
    const leaseEpoch = reqPositiveInt(o, 'leaseEpoch')
    const endedAt = reqStr(o, 'endedAt', 64)
    const auditDigest = reqStr(o, 'auditDigest', 64)
    if (
      !grantId ||
      !threadId ||
      !assignmentId ||
      !attemptId ||
      leaseEpoch === null ||
      !endedAt ||
      parseIsoUtcMs(endedAt) === null ||
      !auditDigest ||
      !SHA256_HEX_RE.test(auditDigest)
    ) {
      return 'Missing or invalid required fields on glade-desktop.grant-end@1.'
    }
    const endReason = o.endReason
    if (
      typeof endReason !== 'string' ||
      !GRANT_END_REASONS.has(endReason as DesktopGrantEndReason)
    ) {
      return 'Invalid endReason on glade-desktop.grant-end@1.'
    }
    const countsObj = asObj(o.actionCounts)
    if (!countsObj) return 'actionCounts must be an object.'
    const actionCounts: Record<string, number> = {}
    for (const [k, v] of Object.entries(countsObj)) {
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
        return `actionCounts["${k}"] must be a non-negative integer.`
      }
      actionCounts[k] = v
    }
    return {
      grantId,
      threadId,
      assignmentId,
      attemptId,
      leaseEpoch,
      endReason: endReason as DesktopGrantEndReason,
      endedAt,
      actionCounts,
      auditDigest,
    }
  },
)

// ---------------------------------------------------------------------------
// Separate `glade-desktop` protocol definition & pure reducer (RFC 0008)
// ---------------------------------------------------------------------------

export interface DesktopRecordedFrame<T> {
  readonly messageId: string
  readonly by: BoardAuthor
  readonly noSync: boolean
  readonly data: T
}

export interface DesktopProtocolState {
  readonly requests: readonly DesktopRecordedFrame<GladeDesktopRequestV1>[]
  readonly decisions: readonly DesktopRecordedFrame<GladeDesktopDecisionV1>[]
  readonly grants: readonly DesktopRecordedFrame<GladeDesktopGrantV1>[]
  readonly grantEnds: readonly DesktopRecordedFrame<GladeDesktopGrantEndV1>[]
  /** First-decision-wins map keyed by `requestMessageId`. */
  readonly settledDecisionsByRequestMessageId: Readonly<
    Record<string, DesktopRecordedFrame<GladeDesktopDecisionV1>>
  >
  /** Active grant IDs indexed by `${assignmentId}:${attemptId}`. */
  readonly activeGrantIdByAttempt: Readonly<Record<string, string>>
  /** Attempts where `human_revoked` latched for the remainder of the attempt. */
  readonly revokedAttempts: readonly string[]
}

export function desktopAttemptKey(
  assignmentId: string,
  attemptId: string,
): string {
  return `${assignmentId}:${attemptId}`
}

export type GrantIssuanceCheck =
  | { readonly allowed: true }
  | {
      readonly allowed: false
      readonly code: 'active_grant_exists' | 'attempt_revoked'
      readonly reason: string
    }

/**
 * Enforce RFC 0008's single-live-grant-per-attempt and human-revocation
 * latching invariants against reduced `glade-desktop` protocol state.
 */
export function canIssueGrantForAttempt(
  state: DesktopProtocolState,
  assignmentId: string,
  attemptId: string,
): GrantIssuanceCheck {
  const key = desktopAttemptKey(assignmentId, attemptId)
  if (state.revokedAttempts.includes(key)) {
    return {
      allowed: false,
      code: 'attempt_revoked',
      reason: `Attempt ${key} has latched human_revoked status; no new grant may be issued.`,
    }
  }
  const activeGrantId = state.activeGrantIdByAttempt[key]
  if (activeGrantId !== undefined) {
    return {
      allowed: false,
      code: 'active_grant_exists',
      reason: `Attempt ${key} already holds live grant "${activeGrantId}"; end it before issuing another grant.`,
    }
  }
  return { allowed: true }
}

export const gladeDesktopProtocol = defineProtocol({
  name: GLADE_DESKTOP_PROTOCOL_NAME,
  version: 1,
  frames: {
    request: {
      description:
        'Lease-fenced desktop grant handoff, expansion, or foreground request.',
      by: ['worker'] as const,
      noSync: true,
      schema: gladeDesktopRequestSchema,
    },
    decision: {
      description:
        'Single-use, JCS-digest-bound local human decision recorded on desktop/control.',
      by: ['owner'] as const,
      noSync: true,
      schema: gladeDesktopDecisionSchema,
    },
    grant: {
      description:
        'Single-shot desktop grant start audit record bound to an attempt lease epoch.',
      by: ['owner'] as const,
      noSync: true,
      schema: gladeDesktopGrantSchema,
    },
    'grant-end': {
      description:
        'Terminal desktop grant audit record with endReason, actionCounts, and redacted auditDigest.',
      by: ['owner'] as const,
      noSync: true,
      schema: gladeDesktopGrantEndSchema,
    },
  },
  initial: (): DesktopProtocolState => ({
    requests: [],
    decisions: [],
    grants: [],
    grantEnds: [],
    settledDecisionsByRequestMessageId: {},
    activeGrantIdByAttempt: {},
    revokedAttempts: [],
  }),
  reduce(state, frame): DesktopProtocolState {
    const entry = {
      messageId: frame.messageId,
      by: frame.by,
      noSync: frame.noSync,
    }
    switch (frame.kind) {
      case 'request':
        return {
          ...state,
          requests: [...state.requests, { ...entry, data: frame.data }],
        }
      case 'decision': {
        const recorded: DesktopRecordedFrame<GladeDesktopDecisionV1> = {
          ...entry,
          data: frame.data,
        }
        const alreadySettled =
          state.settledDecisionsByRequestMessageId[
            frame.data.requestMessageId
          ] !== undefined
        return {
          ...state,
          decisions: [...state.decisions, recorded],
          settledDecisionsByRequestMessageId: alreadySettled
            ? state.settledDecisionsByRequestMessageId
            : {
                ...state.settledDecisionsByRequestMessageId,
                [frame.data.requestMessageId]: recorded,
              },
        }
      }
      case 'grant': {
        const key = desktopAttemptKey(
          frame.data.assignmentId,
          frame.data.attemptId,
        )
        return {
          ...state,
          grants: [...state.grants, { ...entry, data: frame.data }],
          activeGrantIdByAttempt: {
            ...state.activeGrantIdByAttempt,
            [key]: frame.data.grantId,
          },
        }
      }
      case 'grant-end': {
        const key = desktopAttemptKey(
          frame.data.assignmentId,
          frame.data.attemptId,
        )
        const nextActive = { ...state.activeGrantIdByAttempt }
        if (nextActive[key] === frame.data.grantId) {
          delete nextActive[key]
        }
        const nextRevoked =
          frame.data.endReason === 'human_revoked' &&
          !state.revokedAttempts.includes(key)
            ? [...state.revokedAttempts, key]
            : state.revokedAttempts
        return {
          ...state,
          grantEnds: [...state.grantEnds, { ...entry, data: frame.data }],
          activeGrantIdByAttempt: nextActive,
          revokedAttempts: nextRevoked,
        }
      }
    }
  },
})

export const DESKTOP_BOARD_SCHEMAS = protocolBoardSchemas(gladeDesktopProtocol)

export function formatDesktopRequestBlock(data: GladeDesktopRequestV1): string {
  return formatProtocolFrame(gladeDesktopProtocol, 'request', data)
}

export function formatDesktopDecisionBlock(
  data: GladeDesktopDecisionV1,
): string {
  return formatProtocolFrame(gladeDesktopProtocol, 'decision', data)
}

export function formatDesktopGrantBlock(data: GladeDesktopGrantV1): string {
  return formatProtocolFrame(gladeDesktopProtocol, 'grant', data)
}

export function formatDesktopGrantEndBlock(
  data: GladeDesktopGrantEndV1,
): string {
  return formatProtocolFrame(gladeDesktopProtocol, 'grant-end', data)
}

// ---------------------------------------------------------------------------
// Narrow acyclic DesktopBroker port (RFC 0008, browser-safe contract)
// ---------------------------------------------------------------------------

export interface DesktopMcpToolDefinition {
  readonly name: string
  readonly description?: string | undefined
  readonly inputSchema: Readonly<Record<string, unknown>>
}

export type DesktopMcpContentItem =
  | { readonly type: 'text'; readonly text: string }
  | {
      readonly type: 'image'
      readonly data: string
      readonly mimeType: string
    }
  | {
      readonly type: string
      readonly [key: string]: unknown
    }

export interface DesktopMcpToolResult {
  readonly content: readonly DesktopMcpContentItem[]
  readonly isError?: boolean | undefined
}

export type DesktopBlockedNavigationKind =
  | 'server-3xx-from-allowed'
  | 'agent-direct-navigation'

export interface DesktopBlockedNavigationProvenance {
  readonly kind: DesktopBlockedNavigationKind
  readonly sourceUrl?: string | undefined
  readonly targetUrl: string
  readonly targetOrigin: string
  readonly statusCode?: number | undefined
  readonly observedAt: string
}

export type DesktopBrokerErrorCode =
  | 'no_active_grant'
  | 'handoff_suspended'
  | 'grant_revoked'
  | 'tool_denied'
  | 'origin_denied'
  | 'stale_ref'
  | 'persona_locked'
  | 'handoff_postcondition_unsatisfied'
  | 'originating_page_closed'
  | 'browser_crashed'
  | 'internal_error'

export type DesktopBrokerSessionState = 'ready' | 'suspended' | 'revoked'

export interface DesktopGrantAuditSummary {
  readonly actionCounts: Readonly<Record<string, number>>
  readonly auditDigest: string
}

export type DesktopBrokerHandoffResumeResult =
  | {
      readonly status: 'satisfied'
      readonly landedUrl: string
      readonly landedOrigin: string
      readonly epoch: number
    }
  | {
      readonly status: 'unsatisfied'
      readonly reason: string
      readonly currentOrigin?: string | undefined
    }

export interface DesktopBrokerOpenBrowserSessionOptions {
  readonly grantId: string
  readonly project: string
  readonly profileRoot: string
  readonly persona?: string | undefined
  readonly scope: BrowserOriginGrantScope
  readonly handoffOrigins?: readonly string[] | undefined
  readonly extraDeniedOrigins?: readonly string[] | undefined
  readonly allowExtensions?: boolean | undefined
  readonly headless?: boolean | undefined
  readonly zeroFocusStartup?: boolean | undefined
  readonly executablePath?: string | undefined
  readonly outputBaseDir?: string | undefined
  readonly downloadsDir?: string | undefined
}

export interface DesktopFocusWindowResult {
  readonly activated: boolean
  readonly detail?: string | undefined
}

export interface DesktopBrokerSession {
  readonly grantId: string
  readonly persona: string
  readonly backend: VerifiedBackendAttestation
  state(): DesktopBrokerSessionState
  epoch(): number
  allowedOrigins(): readonly string[]
  lastBlockedMainFrameNavigation(): DesktopBlockedNavigationProvenance | null
  originatingPageUrl(): string | null
  listTools(): Promise<readonly DesktopMcpToolDefinition[]>
  callTool(
    name: string,
    args?: Readonly<Record<string, unknown>>,
  ): Promise<DesktopMcpToolResult>
  expandOrigins(addOrigins: readonly string[]): readonly string[]
  beginHandoff(options?: {
    readonly autoNavigateUrl?: string | undefined
  }): Promise<void>
  focusWindow?(): Promise<void | DesktopFocusWindowResult>
  resumeHandoff(
    postcondition: HandoffPostcondition,
    options?: { readonly rotatePage?: boolean | undefined },
  ): Promise<DesktopBrokerHandoffResumeResult>
  auditSummary(): Promise<DesktopGrantAuditSummary>
  revoke(reason: DesktopGrantEndReason): Promise<DesktopGrantAuditSummary>
}

export interface DesktopBroker {
  readonly backend: VerifiedBackendAttestation
  openBrowserSession(
    options: DesktopBrokerOpenBrowserSessionOptions,
  ): Promise<DesktopBrokerSession>
  closeAll(reason?: DesktopGrantEndReason): Promise<void>
}

// ---------------------------------------------------------------------------
// Local confirmation inbox & IPC DTOs (RFC 0008, browser-safe contract)
// ---------------------------------------------------------------------------

export const DESKTOP_SAME_USER_NARROWING_NOTICE =
  'Same-user narrowed browser session (not an OS sandbox).' as const

export type DesktopSessionKind = 'delegated' | 'lead'

export interface DesktopActiveGrantSnapshot {
  readonly grantId: string
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly leaseEpoch: number
  readonly project: string
  readonly colleague: string
  readonly sessionKind?: DesktopSessionKind | undefined
  readonly originHost?: string | undefined
  readonly originSessionId?: string | undefined
  readonly originLabel?: string | undefined
  readonly persona: string
  readonly surface: DesktopSurface
  readonly profileTier: BrowserProfileTier
  readonly state: DesktopBrokerSessionState
  readonly epoch: number
  readonly allowedOrigins: readonly string[]
  readonly originatingPageUrl: string | null
  readonly issuedAt: string
  readonly expiresAt: string
  readonly remainingMs: number
  readonly backend: VerifiedBackendAttestation
}

export interface DesktopPendingRequestProvisioningState {
  readonly decision: 'approved' | 'resumed'
  readonly startedAt: string
}

export interface DesktopPendingRequestSnapshot {
  readonly requestMessageId: string
  readonly requestId: string
  readonly requestDigest: string
  /**
   * Unguessable per-request broker nonce held strictly in broker memory and
   * served only over the mode-0600 local confirmation socket.
   */
  readonly brokerNonce: string
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly leaseEpoch: number
  readonly kind: DesktopRequestKind
  readonly surface: DesktopSurface
  readonly project: string
  readonly colleague: string
  readonly sessionKind?: DesktopSessionKind | undefined
  readonly originHost?: string | undefined
  readonly originSessionId?: string | undefined
  readonly originLabel?: string | undefined
  readonly persona: string
  readonly originatingPageUrl: string | null
  readonly blockedNavigation: DesktopBlockedNavigationProvenance | null
  readonly addOrigins?: readonly string[] | undefined
  readonly postcondition?: HandoffPostcondition | undefined
  readonly requestedAt: string
  readonly expiresAt: string
  readonly remainingMs: number
  /**
   * Set while a confirmed approval/resume is asynchronously provisioning Chrome
   * or rotating to a clean landing page.
   */
  readonly provisioning?: DesktopPendingRequestProvisioningState | undefined
  /**
   * Untrusted agent-supplied explanation. Confirmation UIs and CLIs MUST render
   * this visually separated from broker-derived facts and explicitly labeled as
   * untrusted agent text.
   */
  readonly untrustedAgentReason: string
}

export interface DesktopEndedGrantReceipt {
  readonly id: string
  readonly kind: 'grant_ended' | 'request_declined' | 'provisioning_failed'
  readonly grantId?: string | undefined
  readonly requestId?: string | undefined
  readonly threadId: string
  readonly assignmentId: string
  readonly attemptId: string
  readonly project: string
  readonly colleague: string
  readonly sessionKind?: DesktopSessionKind | undefined
  readonly originHost?: string | undefined
  readonly originSessionId?: string | undefined
  readonly originLabel?: string | undefined
  readonly persona: string
  readonly allowedOrigins: readonly string[]
  readonly endReason: string
  readonly endedAt: string
  readonly totalActions: number
  readonly actionCounts: Readonly<Record<string, number>>
  readonly auditDigestPrefix?: string | undefined
  readonly rememberedProject?: string | undefined
}

export interface DesktopStandingGrantSnapshot {
  readonly id: string
  readonly project: string
  readonly profile?: string | undefined
  readonly surface: DesktopSurface
  readonly profileTier: BrowserProfileTier
  readonly allowedOrigins: readonly string[]
  readonly handoffOrigins?: readonly string[] | undefined
  readonly downloadPolicy?: BrowserDownloadPolicy | undefined
  readonly ttlSeconds?: number | undefined
}

export interface DesktopHandoffInboxSnapshot {
  readonly narrowingNotice: string
  readonly grants: readonly DesktopActiveGrantSnapshot[]
  readonly requests: readonly DesktopPendingRequestSnapshot[]
  readonly recentlyEnded?: readonly DesktopEndedGrantReceipt[] | undefined
  readonly standingGrants?: readonly DesktopStandingGrantSnapshot[] | undefined
}

/**
 * Local human-only instruction to persist an approved `expand` origin set as a
 * standing grant in `targets.toml` (written strictly via `glade-worker config
 * desktop-allow`). Agents can never request or set this field.
 */
export interface DesktopRememberStandingGrantInput {
  readonly scope: 'project'
  readonly profile?: string | undefined
}

export interface DesktopRememberedStandingGrantSummary {
  readonly path: string
  readonly id: string
  readonly project: string
  readonly profile?: string | undefined
  readonly allowedOrigins: readonly string[]
  readonly created: boolean
}

export interface DesktopLocalDecisionInput {
  readonly requestMessageId: string
  readonly requestDigest: string
  readonly brokerNonce: string
  readonly decision: DesktopDecisionOutcome
  readonly confirmationSurface: DesktopConfirmationSurface
  readonly notes?: string | undefined
  readonly remember?: DesktopRememberStandingGrantInput | undefined
}

export type DesktopLocalDecisionResult =
  | {
      readonly status: 'satisfied'
      readonly decision: DesktopDecisionOutcome
      readonly requestId: string
      readonly requestMessageId: string
      readonly decisionMessageId: string | null
      readonly outboxQueued: boolean
      readonly landedUrl?: string | undefined
      readonly landedOrigin?: string | undefined
      readonly epoch?: number | undefined
      readonly allowedOrigins?: readonly string[] | undefined
      readonly remembered?: DesktopRememberedStandingGrantSummary | undefined
    }
  | {
      readonly status: 'provisioning'
      readonly decision: 'approved' | 'resumed'
      readonly requestId: string
      readonly requestMessageId: string
      readonly decisionMessageId: string | null
      readonly outboxQueued: boolean
      readonly remembered?: DesktopRememberedStandingGrantSummary | undefined
    }
  | {
      readonly status: 'declined'
      readonly decision: 'denied'
      readonly requestId: string
      readonly requestMessageId: string
      readonly decisionMessageId: string | null
      readonly outboxQueued: boolean
    }
  | {
      readonly status: 'unsatisfied'
      readonly requestId: string
      readonly requestMessageId: string
      readonly reason: string
      readonly currentOrigin?: string | undefined
    }

export interface DesktopLocalRevokeResult {
  readonly grantId: string
  readonly endReason: 'human_revoked'
  readonly grantEndMessageId: string | null
  readonly outboxQueued: boolean
  readonly auditSummary: DesktopGrantAuditSummary
}
