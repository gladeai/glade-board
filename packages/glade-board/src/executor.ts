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

      if (target.backend === 'ahp' && target.kind === 'colleague') {
        const codeBin = target.code ?? 'code'
        const psArgs = ['agent', 'ps', '--all', '--json']
        if (target.userDataDir) {
          psArgs.push('--user-data-dir', target.userDataDir)
        }
        const psRes = await runSubprocess(codeBin, psArgs, {
          cwd: workspace,
          env,
          signal,
        })
        if (psRes.code !== 0) {
          return {
            outcome: 'failed',
            hasWrittenReply: false,
            summary: 'Failed to discover live VS Code AHP host.',
            error: psRes.stderr.trim() || psRes.stdout.trim(),
          }
        }
        let instanceId: string | undefined
        try {
          const hosts = JSON.parse(psRes.stdout) as {
            readonly host?: { readonly instanceId?: string }
          }[]
          instanceId = hosts[0]?.host?.instanceId
        } catch {
          instanceId = undefined
        }
        if (!instanceId) {
          return {
            outcome: 'failed',
            hasWrittenReply: false,
            summary: 'No live VS Code AHP editor instance found.',
            error: 'code agent ps returned no host instanceId.',
          }
        }

        const actionStore = join(runDir, 'ahp-action-store')
        await mkdir(actionStore, { recursive: true, mode: 0o700 })
        const routePath = join(runDir, 'route.json')
        if (!target.model) {
          return {
            outcome: 'failed',
            hasWrittenReply: false,
            summary: `AHP colleague target "${target.name}" must specify an explicit model ID.`,
            error: 'Missing required model ID on AHP colleague target.',
          }
        }
        const route = {
          cli: codeBin,
          ...(target.userDataDir ? { profile: target.userDataDir } : {}),
          instanceId,
          workspace: workspace ?? process.cwd(),
          provider: target.provider ?? 'copilotcli',
          model: {
            id: target.model,
            ...(target.reasoning ? { thinkingLevel: target.reasoning } : {}),
          },
          sessionPolicy: {
            isolation: 'folder',
            mode: 'interactive',
            autoApprove: target.autoApprove ?? 'default',
          },
        }
        await writeFile(routePath, JSON.stringify(route, null, 2) + '\n', {
          mode: 0o600,
        })

        const original = {
          reference: { runId: safeAssignment, stepId: safeAttempt },
          submissionId: safeAssignment,
          callId: safeAttempt,
          recordedInput: { [target.name]: assignment.brief.summary },
        }
        const preparePath = join(runDir, 'prepare.json')
        const launchPath = join(runDir, 'launch.json')
        const resultReqPath = join(runDir, 'result-req.json')
        const promptText = `${assignment.brief.summary}${artifactLines}\n`
        await writeFile(
          preparePath,
          JSON.stringify({ original, keys: [target.name] }) + '\n',
          { mode: 0o600 },
        )
        await writeFile(
          launchPath,
          JSON.stringify({
            original,
            key: target.name,
            kind: 'start',
            target: target.name,
            config: routePath,
            prompt: promptText,
          }) + '\n',
          { mode: 0o600 },
        )
        await writeFile(
          resultReqPath,
          JSON.stringify({ original, key: target.name }) + '\n',
          { mode: 0o600 },
        )

        const prepRes = await runSubprocess(
          binaryPath,
          ['action', 'prepare', actionStore, preparePath],
          { cwd: workspace, env, signal },
        )
        if (prepRes.code !== 0) {
          return {
            outcome: 'failed',
            hasWrittenReply: false,
            summary: 'AHP action prepare failed.',
            error: prepRes.stderr.trim() || prepRes.stdout.trim(),
          }
        }
        const launchRes = await runSubprocess(
          binaryPath,
          ['action', 'launch', actionStore, launchPath],
          { cwd: workspace, env, signal },
        )
        if (launchRes.code !== 0) {
          return {
            outcome: 'failed',
            hasWrittenReply: false,
            summary: 'AHP action launch failed.',
            error: launchRes.stderr.trim() || launchRes.stdout.trim(),
          }
        }

        let assignmentRef: Record<string, unknown> | undefined
        try {
          const launched = JSON.parse(launchRes.stdout) as {
            readonly status?: string
            readonly assignment?: Record<string, unknown>
            readonly reason?: string
          }
          if (launched.status !== 'accepted' || !launched.assignment) {
            return {
              outcome: 'failed',
              hasWrittenReply: false,
              summary:
                launched.reason ??
                `AHP action launch returned status "${String(launched.status)}".`,
              conversationRef: actionStore,
              error: launched.reason,
            }
          }
          assignmentRef = launched.assignment
        } catch {
          return {
            outcome: 'failed',
            hasWrittenReply: false,
            summary: 'Failed to parse AHP action launch response.',
            error: launchRes.stdout.trim(),
          }
        }

        await writeFile(
          resultReqPath,
          JSON.stringify({ assignment: assignmentRef }) + '\n',
          { mode: 0o600 },
        )

        // Wait for exact terminal result via `action result`
        const deadline = Date.now() + 15 * 60_000
        while (!signal.aborted && Date.now() < deadline) {
          const checkRes = await runSubprocess(
            binaryPath,
            ['action', 'result', actionStore, resultReqPath],
            { cwd: workspace, env, signal },
          )
          if (checkRes.code === 0 && checkRes.stdout.trim()) {
            try {
              const parsed = JSON.parse(checkRes.stdout) as {
                readonly status?: string
                readonly turn?: {
                  readonly state?: string
                  readonly responseParts?: readonly {
                    readonly kind?: string
                    readonly content?: string
                    readonly error?: { readonly message?: string }
                  }[]
                }
              }
              if (parsed.status === 'terminal' && parsed.turn) {
                const parts = parsed.turn.responseParts ?? []
                if (parsed.turn.state === 'complete') {
                  const reply = parts
                    .filter(
                      (p) =>
                        p.kind === 'markdown' && typeof p.content === 'string',
                    )
                    .map((p) => p.content!)
                    .join('\n\n')
                    .trim()
                  return {
                    outcome: 'completed_turn',
                    hasWrittenReply: reply.length > 0,
                    summary: reply || 'AHP colleague turn completed.',
                    conversationRef: actionStore,
                  }
                }
                const errPart = parts.find((p) => p.kind === 'error')
                const errMsg =
                  errPart?.error?.message ??
                  `AHP colleague turn ended in state "${String(parsed.turn.state)}".`
                return {
                  outcome: 'failed',
                  hasWrittenReply: false,
                  summary: errMsg,
                  conversationRef: actionStore,
                  error: errMsg,
                }
              }
            } catch {
              // keep waiting
            }
          }
          await new Promise((r) => setTimeout(r, 3000))
        }

        return {
          outcome: 'interrupted',
          hasWrittenReply: false,
          summary:
            'AHP colleague turn interrupted or timed out waiting for result.',
          conversationRef: actionStore,
        }
      }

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
