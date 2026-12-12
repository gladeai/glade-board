import { spawn } from 'node:child_process'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { AttestedWorker } from '@gladeai/agent-plugins/collaboration'
import type { DelegationTarget } from './targets.ts'
import type { DelegationExecutor, TurnExecutionResult } from './worker.ts'

export interface AgentDelegationExecutorOptions {
  readonly target: DelegationTarget
  readonly binaryPath: string
  readonly runsDir: string
  readonly configPath?: string | undefined
  readonly accountPrincipal?: string | undefined
  readonly defaultWorkspace?: string | undefined
}

const STRIPPED_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
] as const

function sanitizedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of STRIPPED_ENV_KEYS) {
    delete env[key]
  }
  return env
}

export async function resolveAgentDelegationBinary(
  explicitPath?: string,
): Promise<string> {
  const candidates = [
    explicitPath,
    process.env.AGENT_DELEGATION_BIN,
    'agent-delegation',
  ].filter((v): v is string => typeof v === 'string' && v.length > 0)

  for (const candidate of candidates) {
    if (candidate === 'agent-delegation') return candidate
    try {
      await access(candidate)
      return candidate
    } catch {
      // try next
    }
  }
  return 'agent-delegation'
}

interface ExecResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
}

function runSubprocess(
  command: string,
  args: readonly string[],
  opts: {
    readonly cwd?: string | undefined
    readonly env: NodeJS.ProcessEnv
    readonly signal: AbortSignal
  },
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })

    const onAbort = () => {
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
    }
    if (opts.signal.aborted) {
      onAbort()
    } else {
      opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (err) => {
      opts.signal.removeEventListener('abort', onAbort)
      reject(err)
    })
    child.on('close', (code, signal) => {
      opts.signal.removeEventListener('abort', onAbort)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

async function readTextIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

function buildAttestedWorker(
  target: DelegationTarget,
  accountPrincipal: string,
): AttestedWorker {
  if (target.backend === 'claude') {
    return {
      host: 'claude',
      accountPrincipal,
      model:
        target.kind === 'colleague' ? (target.model ?? 'claude') : 'claude',
      modelAttestation: 'per_turn',
      reasoning: target.kind === 'colleague' ? target.reasoning : undefined,
      capabilities: {
        streaming: true,
        steering: true,
        liveSkillServing: false,
      },
    }
  }
  if (target.backend === 'google') {
    return {
      host: 'google',
      accountPrincipal,
      model:
        target.kind === 'colleague' ? (target.model ?? 'google') : 'google',
      modelAttestation: 'host_selected',
      reasoning: target.kind === 'colleague' ? target.reasoning : undefined,
      capabilities: {
        streaming: false,
        steering: false,
        liveSkillServing: false,
      },
    }
  }
  return {
    host: 'ahp',
    accountPrincipal,
    model: target.kind === 'colleague' ? (target.model ?? 'ahp') : target.name,
    modelAttestation: 'catalog',
    reasoning: target.kind === 'colleague' ? target.reasoning : undefined,
    capabilities: {
      streaming: true,
      steering: true,
      liveSkillServing: true,
    },
  }
}

/**
 * Create a fail-closed `DelegationExecutor` backed by the cross-platform
 * `agent-delegation` executable (`claude`, `google`, or `ahp` targets).
 */
export function createAgentDelegationExecutor(
  options: AgentDelegationExecutorOptions,
): DelegationExecutor {
  const { target, binaryPath, runsDir, configPath, defaultWorkspace } = options
  const accountPrincipal =
    options.accountPrincipal ??
    (target.kind === 'colleague' && target.account
      ? target.account
      : (process.env.USER ?? process.env.USERNAME ?? 'local'))
  const profile =
    target.kind === 'colleague' && target.profile ? target.profile : target.name
  const attested = buildAttestedWorker(target, accountPrincipal)

  return {
    profile,
    attested,
    allowedProjects: target.kind === 'colleague' ? target.projects : undefined,
    async executeTurn({
      assignment,
      attemptId,
      signal,
    }): Promise<TurnExecutionResult> {
      const safeAssignment = assignment.assignmentId.replace(
        /[^a-zA-Z0-9_-]/g,
        '_',
      )
      const safeAttempt = attemptId.replace(/[^a-zA-Z0-9_-]/g, '_')
      const runDir = join(runsDir, safeAssignment, safeAttempt)
      await mkdir(runDir, { recursive: true, mode: 0o700 })

      const taskFile = join(runDir, 'task.txt')
      const artifactLines = assignment.brief.artifactRefs?.length
        ? `\n\nReferenced artifacts:\n${assignment.brief.artifactRefs.map((r) => `- ${r}`).join('\n')}`
        : ''
      await writeFile(
        taskFile,
        `${assignment.brief.summary}${artifactLines}\n`,
        { mode: 0o600 },
      )

      const env = sanitizedEnv()
      const workspace = assignment.project.workspace ?? defaultWorkspace

      if (target.backend === 'ahp' && target.kind === 'saved_assignment') {
        const cliArgs: string[] = []
        if (configPath) cliArgs.push('--config', configPath)
        cliArgs.push('--target', target.name, 'submit', taskFile)
        const res = await runSubprocess(binaryPath, cliArgs, {
          cwd: workspace,
          env,
          signal,
        })
        if (signal.aborted) {
          return {
            outcome: 'interrupted',
            hasWrittenReply: false,
            summary: 'AHP turn interrupted.',
            error: res.stderr.trim() || 'Interrupted',
          }
        }
        if (res.code !== 0) {
          return {
            outcome: 'failed',
            hasWrittenReply: false,
            summary: `agent-delegation exited with code ${String(res.code)}.`,
            error: res.stderr.trim() || res.stdout.trim(),
          }
        }
        const reply = res.stdout.trim()
        return {
          outcome: 'completed_turn',
          hasWrittenReply: reply.length > 0,
          summary: reply || 'AHP turn completed without written stdout.',
          conversationRef: target.receiptPath,
        }
      }

      if (target.backend === 'claude' || target.backend === 'google') {
        const subRunDir = join(runDir, 'runner')
        const cliArgs: string[] = [target.backend, 'run']
        const resumeFrom = assignment.predecessor?.conversationRef
        if (resumeFrom) {
          cliArgs.push('--resume-from', resumeFrom)
        } else {
          if (target.kind === 'colleague' && target.model) {
            cliArgs.push('--model', target.model)
          }
          if (workspace) {
            cliArgs.push('--cwd', workspace)
          }
        }
        cliArgs.push('--task', taskFile, '--run-dir', subRunDir)

        const res = await runSubprocess(binaryPath, cliArgs, {
          cwd: workspace,
          env,
          signal,
        })
        const finalText = (
          await readTextIfExists(join(subRunDir, 'final.txt'))
        )?.trim()

        if (signal.aborted) {
          return {
            outcome: 'interrupted',
            hasWrittenReply: Boolean(finalText && finalText.length > 0),
            summary: finalText ?? 'Turn interrupted.',
            conversationRef: subRunDir,
            error: res.stderr.trim() || 'Interrupted',
          }
        }
        if (res.code !== 0) {
          return {
            outcome: 'failed',
            hasWrittenReply: Boolean(finalText && finalText.length > 0),
            summary:
              finalText ??
              `agent-delegation ${target.backend} exited with code ${String(res.code)}.`,
            conversationRef: subRunDir,
            error: res.stderr.trim() || res.stdout.trim(),
          }
        }
        return {
          outcome: 'completed_turn',
          hasWrittenReply: Boolean(finalText && finalText.length > 0),
          summary:
            finalText ||
            res.stdout.trim() ||
            'Turn completed with empty final.txt.',
          conversationRef: subRunDir,
        }
      }

      return {
        outcome: 'failed',
        hasWrittenReply: false,
        summary: `Unsupported target configuration for "${target.name}".`,
        error: `Backend "${target.backend}" with kind "${target.kind}" is not executable by this adapter.`,
      }
    },
  }
}
