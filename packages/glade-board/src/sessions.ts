export * from '@gladeai/glade-board-protocol/sessions'
export {
  IncrementalJsonlStore,
  type IncrementalParser,
  type IndexedTurn,
} from './sessions/jsonl-tail.ts'
export {
  isInsideRoot,
  parseGitHubSlugFromOriginUrl,
  resolveGitRepoSlugFromDir,
} from './sessions/paths.ts'
export {
  cleanAntigravityUserInput,
  createAntigravityProvider,
  hasPendingAskQuestionInTail,
  parseAntigravityTranscriptJsonl,
  parseAntigravityUserInput,
  parseAntigravityWorkspaceUris,
  type AntigravityProviderOptions,
} from './sessions/antigravity.ts'
export {
  createClaudeCodeProvider,
  inspectClaudeCodeTailStatus,
  parseClaudeCodeJsonl,
  type ClaudeCodeProviderOptions,
} from './sessions/claude-code.ts'
export {
  createCodexProvider,
  parseCodexRolloutJsonl,
  type CodexProviderOptions,
} from './sessions/codex.ts'
export {
  createCopilotProvider,
  inspectCopilotTailStatus,
  parseCopilotEventsJsonl,
  type CopilotProviderOptions,
} from './sessions/copilot.ts'
export {
  createBoardSessionBridge,
  createSessionRegistry,
  DEFAULT_SESSION_PRESENCE_TTL_MS,
  DEFAULT_SESSION_RPC_TIMEOUT_MS,
  handlePendingSessionRpcRequests,
  publishMachineSessionPresence,
  scrubSecretsFromText,
  scrubTranscriptPage,
  type BoardSessionBridgeOptions,
  type CreateSessionRegistryOptions,
  type RemoteSessionBridge,
  type ServeSessionRpcOptions,
} from './sessions/registry.ts'
