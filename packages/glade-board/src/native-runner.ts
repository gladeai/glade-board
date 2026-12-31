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
  readonly nativeWarmResumeDir?: string | undefined
  readonly desktopMcpPath?: string | undefined
  readonly env: NodeJS.ProcessEnv
  readonly signal: AbortSignal
}): Promise<TurnExecutionResult> {
  const {
    target,
    binaryPath,
    runDir,
    safeAssignment,
    safeAttempt,
    taskFile,
    assignment,
    workspace,
    workspaceSource,
    codexResume,
    nativeWarmResumeDir,
    desktopMcpPath,
    env,
    signal,
  } = opts

  const subRunDir = join(runDir, 'runner')
  const opaqueRunRef = `glade-run-v1:${safeAssignment}/${safeAttempt}`

  const isColdStart = assignment.predecessor?.mode === 'cold_start'
  const cliArgs: string[] = [target.backend, 'run']
  const resumeDir = isColdStart
    ? undefined
    : target.backend === 'codex'
      ? codexResume?.directory
      : nativeWarmResumeDir
  if (assignment.predecessor && !isColdStart && !resumeDir) {
    return {
      kind: 'not_sent',
      outcome: 'failed',
      hasWrittenReply: false,
      summary: `${target.backend} warm continuation requires a verified predecessor run directory (fail-closed).`,
      error: 'missing_or_malformed_predecessor_ref',
    }
  }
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
    let errorDetail = res.stderr.trim() || res.stdout.trim()
    if (!errorDetail) {
      const completionRaw = await readTextIfExists(
        join(subRunDir, 'completion.json'),
      )
      if (completionRaw) {
        try {
          const parsed = JSON.parse(completionRaw) as {
            readonly toolErrors?: unknown
            readonly failures?: unknown
          }
          if (
            Array.isArray(parsed.toolErrors) &&
            parsed.toolErrors.length > 0
          ) {
            errorDetail = parsed.toolErrors
              .filter((e): e is string => typeof e === 'string' && e.length > 0)
              .join('; ')
          } else if (
            Array.isArray(parsed.failures) &&
            parsed.failures.length > 0
          ) {
            errorDetail = parsed.failures
              .map((f) => {
                if (typeof f === 'string') return f
                if (f && typeof f === 'object') {
                  const rec = f as {
                    readonly code?: unknown
                    readonly detail?: unknown
                  }
                  const parts = [rec.code, rec.detail].filter(
                    (p): p is string => typeof p === 'string' && p.length > 0,
                  )
                  return parts.join(': ')
                }
                return ''
              })
              .filter((s) => s.length > 0)
              .join('; ')
          }
        } catch {
          // Ignore malformed completion.json and fall back to exit code.
        }
      }
    }
    return {
      kind: 'terminal',
      outcome: 'failed',
      hasWrittenReply: Boolean(finalText && finalText.length > 0),
      summary:
        finalText ??
        `glade-worker ${target.backend} exited with code ${String(res.code)}.`,
      conversationRef: opaqueRunRef,
      error:
        errorDetail ||
        `glade-worker ${target.backend} exited with code ${String(res.code)}.`,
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
