import { join } from 'node:path'
import type { GladeAssignmentV1 } from '@gladeai/glade-board-protocol/collaboration'
import type { CodexResume } from './codex-predecessor.ts'
import { readTextIfExists, runSubprocess } from './subprocess.ts'
import type { DelegationTarget } from './targets.ts'
import type { TurnExecutionResult } from './worker.ts'

export async function runNativeProviderTurn(opts: {
  readonly target: DelegationTarget & {
    readonly backend: 'claude' | 'google' | 'codex'
  }
  readonly binaryPath: string
  readonly runsDir: string
  readonly runDir: string
  readonly safeAssignment: string
  readonly safeAttempt: string
  readonly taskFile: string
  readonly assignment: GladeAssignmentV1
  readonly workspace: string
  readonly workspaceSource:
    | 'project_policy'
    | 'assignment'
    | 'default'
    | 'scratch'
  readonly codexResume?: CodexResume | undefined
  readonly desktopMcpPath?: string | undefined
  readonly env: NodeJS.ProcessEnv
  readonly signal: AbortSignal
}): Promise<TurnExecutionResult> {
  const {
    target,
    binaryPath,
    runsDir,
    runDir,
    safeAssignment,
    safeAttempt,
    taskFile,
    assignment,
    workspace,
    workspaceSource,
    codexResume,
    desktopMcpPath,
    env,
    signal,
  } = opts

  const subRunDir = join(runDir, 'runner')
  const opaqueRunRef = `glade-run-v1:${safeAssignment}/${safeAttempt}`
  const resolveResumeDir = (ref: string | undefined): string | null => {
    if (!ref) return null
    if (ref.startsWith('glade-run-v1:')) {
      const rel = ref.slice('glade-run-v1:'.length)
      const [prevAssign, prevAttempt] = rel.split('/')
      if (!prevAssign || !prevAttempt) return null
      return join(runsDir, prevAssign, prevAttempt, 'runner')
    }
    // Backwards compatibility for legacy local-path refs on the same machine.
    return ref
  }

  const cliArgs: string[] = [target.backend, 'run']
  const resumeDir =
    target.backend === 'codex'
      ? codexResume?.directory
      : resolveResumeDir(assignment.predecessor?.conversationRef)
  if (resumeDir) {
    cliArgs.push('--resume-from', resumeDir)
    if (codexResume?.reviewedFailure) cliArgs.push('--reviewed-tool-failure')
    if (codexResume && workspaceSource === 'scratch') {
      cliArgs.push('--fresh-scratch')
    }
  }
  if (target.backend === 'codex' || !resumeDir) {
    if (target.kind === 'colleague' && target.model) {
      cliArgs.push('--model', target.model)
    }
    if (
      target.backend === 'codex' &&
      target.kind === 'colleague' &&
      target.codexHome
    ) {
      cliArgs.push('--codex-home', target.codexHome)
    }
    if (workspace) {
      cliArgs.push('--cwd', workspace)
    }
  }
  cliArgs.push('--task', taskFile, '--run-dir', subRunDir)
  if (desktopMcpPath) {
    cliArgs.push('--desktop-mcp', desktopMcpPath)
  }

  if (signal.aborted) {
    return {
      kind: 'not_sent',
      outcome: 'interrupted',
      hasWrittenReply: false,
      retryable: true,
      summary: 'Turn aborted before invoking native runner.',
    }
  }

  const res = await runSubprocess(binaryPath, cliArgs, {
    cwd: workspace,
    env,
    signal,
  })
  if (codexResume && (signal.aborted || res.code !== 0)) {
    const detail =
      res.stderr.trim() || `glade-worker exited with code ${String(res.code)}.`
    if (signal.aborted) {
      return {
        kind: 'uncertain',
        outcome: 'interrupted',
        hasWrittenReply: false,
        summary: `Codex continuation did not complete: ${detail}`,
        error: detail,
      }
    }
    return {
      kind: 'terminal',
      outcome: 'failed',
      hasWrittenReply: false,
      summary: `Codex continuation did not complete: ${detail}`,
      error: detail,
    }
  }

  const finalText = (
    await readTextIfExists(join(subRunDir, 'final.txt'))
  )?.trim()

  if (signal.aborted) {
    if (finalText && finalText.length > 0) {
      return {
        kind: 'terminal',
        outcome: 'interrupted',
        hasWrittenReply: true,
        summary: finalText,
        conversationRef: opaqueRunRef,
        error: res.stderr.trim() || 'Interrupted',
      }
    }
    return {
      kind: 'uncertain',
      outcome: 'interrupted',
      hasWrittenReply: false,
      summary: 'Turn interrupted before a final reply was confirmed.',
      conversationRef: opaqueRunRef,
      error: res.stderr.trim() || 'Interrupted',
    }
  }
  if (res.code !== 0) {
    return {
      kind: 'terminal',
      outcome: 'failed',
      hasWrittenReply: Boolean(finalText && finalText.length > 0),
      summary:
        finalText ??
        `glade-worker ${target.backend} exited with code ${String(res.code)}.`,
      conversationRef: opaqueRunRef,
      error: res.stderr.trim() || res.stdout.trim(),
    }
  }
  return {
    kind: 'terminal',
    outcome: 'completed_turn',
    hasWrittenReply: Boolean(finalText && finalText.length > 0),
    summary:
      finalText || res.stdout.trim() || 'Turn completed with empty final.txt.',
    conversationRef: opaqueRunRef,
  }
}
