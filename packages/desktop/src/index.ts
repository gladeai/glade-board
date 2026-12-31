export { GrantAuditLog } from './audit.ts'
export type { RedactedAuditEntry, RedactedAuditOutcome } from './audit.ts'
export {
  activateWindowsChromeWindow,
  buildChromeLaunchOptions,
  createPlaywrightDesktopBroker,
  defaultZeroFocusStartup,
  REQUIRED_BROWSER_FEATURES,
} from './broker.ts'
export type { BuiltChromeLaunchOptions } from './broker.ts'
export { DesktopBrokerError, isDesktopBrokerError } from './errors.ts'
export {
  BrowserOriginFence,
  buildFetchEnablePatterns,
  evaluateFetchRequestPolicy,
  evaluateWebSocketPolicy,
  websocketUrlToHttpUrl,
} from './origin-fence.ts'
export type {
  BrowserOriginFenceCallbacks,
  CdpFetchRequestPattern,
  FetchPolicyDecision,
  OriginFenceMode,
} from './origin-fence.ts'
export {
  acquirePersonaLock,
  deriveFallbackProjectSlug,
  resolvePersonaPaths,
  validatePersonaSlug,
} from './persona-lock.ts'
export type {
  PersonaLockHandle,
  PersonaOwnerMetadata,
  PersonaPaths,
} from './persona-lock.ts'
export {
  ALLOWED_BROWSER_TOOLS,
  filterUpstreamToolDefinitions,
  sanitizeToolResult,
  unwrapGenerationRef,
  validateBrowserToolCall,
} from './tool-policy.ts'
export type { ToolValidationContext, ValidatedToolCall } from './tool-policy.ts'
export {
  InProcessMcpClient,
  loadPlaywrightMcp,
  readPlaywrightMcpVersion,
} from './transport.ts'
export type {
  JsonRpcMessage,
  PlainMcpTransport,
  PlaywrightMcpConfig,
  PlaywrightMcpModule,
  UpstreamMcpServer,
} from './transport.ts'
