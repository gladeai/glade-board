import { chmod, mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { PlanRunUsage } from '@gladeai/glade-board-protocol/plan'
import {
  classifyAuthRequiredFailure,
  type AutomationAgentTurnInput,
  type AutomationAgentTurnOutput,
} from './plan-runner.ts'
import {
  readTextIfExists,
  runSubprocess,
  sanitizedAutomationEnv,
  sanitizedEnv,
} from './subprocess.ts'
import {
  loadTargetsConfig,
  type DelegationTarget,
  type TargetsConfig,
} from './targets.ts'
import { resolveGladeWorkerBinary } from './worker-bin.ts'
import { materializeAttemptWorktree } from './worktree.ts'

export const DEFAULT_AUTOMATION_TURN_TIMEOUT_SECONDS = 900

export interface LocalPlanAgentExecutorOptions {
  readonly binaryPath?: string | undefined
  readonly configPath?: string | undefined
  readonly getTargetsConfig?: (() => TargetsConfig | undefined) | undefined
  readonly timeoutSeconds?: number | undefined
  readonly runSubprocessFn?: typeof runSubprocess | undefined
}

async function writePrivateFile(
  filePath: string,
  content: string,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.tmp.${String(process.pid)}`
  const fh = await open(tmpPath, 'w', 0o600)
  try {
    await fh.writeFile(content, 'utf8')
    await fh.sync()
  } finally {
    await fh.close()
  }
  if (process.platform !== 'win32') {
    await chmod(tmpPath, 0o600).catch(() => undefined)
  }
  await rename(tmpPath, filePath)
}

async function readJsonSafe(
  filePath: string,
): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

function asFiniteNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
}

async function extractUsageFromEvents(
  eventsPath: string,
): Promise<PlanRunUsage | undefined> {
  const raw = await readTextIfExists(eventsPath)
  if (!raw) return undefined
  let costUsd: number | undefined
  let inputTokens: number | undefined
  let outputTokens: number | undefined
  let turns: number | undefined

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let ev: Record<string, unknown>
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        continue
      }
      ev = parsed as Record<string, unknown>
    } catch {
      continue
    }

    if (ev.type === 'result') {
      const c = asFiniteNumber(ev.total_cost_usd)
      if (c !== undefined) costUsd = c
      const t = asFiniteNumber(ev.num_turns)
      if (t !== undefined) turns = Math.trunc(t)
      const usageObj =
        typeof ev.usage === 'object' &&
        ev.usage !== null &&
        !Array.isArray(ev.usage)
          ? (ev.usage as Record<string, unknown>)
          : null
      if (usageObj) {
        const inp = asFiniteNumber(usageObj.input_tokens)
        const cacheRead = asFiniteNumber(usageObj.cache_read_input_tokens) ?? 0
        const cacheCreate =
          asFiniteNumber(usageObj.cache_creation_input_tokens) ?? 0
        if (inp !== undefined) {
          inputTokens = Math.trunc(inp + cacheRead + cacheCreate)
        }
        const out = asFiniteNumber(usageObj.output_tokens)
        if (out !== undefined) {
          outputTokens = Math.trunc(out)
        }
      }
    }
  }

  if (
    costUsd === undefined &&
    inputTokens === undefined &&
    outputTokens === undefined &&
    turns === undefined
  ) {
    return undefined
  }
  return {
    ...(costUsd !== undefined ? { costUsd } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(turns !== undefined ? { turns } : {}),
  }
}

function summarizeCompletionFailures(
  completion: Record<string, unknown> | null,
): string | undefined {
  if (!completion) return undefined
  const parts: string[] = []
  const failures = completion.failures
  if (Array.isArray(failures)) {
    for (const item of failures) {
      if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
        const f = item as Record<string, unknown>
        const code = typeof f.code === 'string' ? f.code : 'error'
        const detail = typeof f.detail === 'string' ? f.detail : ''
        parts.push(detail ? `${code}: ${detail}` : code)
      }
    }
  }
  const toolErrors = completion.toolErrors
  if (Array.isArray(toolErrors)) {
    for (const item of toolErrors) {
      if (typeof item === 'string' && item.trim().length > 0) {
        parts.push(item.trim())
      }
    }
  }
  if (
    typeof completion.error === 'string' &&
    completion.error.trim().length > 0
  ) {
    parts.push(completion.error.trim())
  }
  return parts.length > 0 ? parts.join('; ').slice(0, 1024) : undefined
}

async function resolveTargetForColleague(
  colleague: string,
  options: LocalPlanAgentExecutorOptions,
  resolvedBinaryPath: string,
): Promise<DelegationTarget> {
  const cached = options.getTargetsConfig?.()
  const foundCached = cached?.targets.find((t) => t.name === colleague)
  if (foundCached) return foundCached
  const loaded = await loadTargetsConfig(options.configPath, {
    binaryPath: resolvedBinaryPath,
  })
  const foundLoaded = loaded.targets.find((t) => t.name === colleague)
  if (!foundLoaded) {
    throw new Error(
      `Colleague "${colleague}" not found in targets.toml for automation execution.`,
    )
  }
  return foundLoaded
}

/**
 * Default local `glade-worker` automation agent executor for RFC 0011 Slice 1
 * (`host-narrowed` across `claude`, `codex`, and `google` backends).
 */
export function createLocalPlanAgentExecutor(
  options: LocalPlanAgentExecutorOptions = {},
): (input: AutomationAgentTurnInput) => Promise<AutomationAgentTurnOutput> {
  const runProc = options.runSubprocessFn ?? runSubprocess
  const timeoutSeconds =
    options.timeoutSeconds ?? DEFAULT_AUTOMATION_TURN_TIMEOUT_SECONDS

  return async (
    input: AutomationAgentTurnInput,
  ): Promise<AutomationAgentTurnOutput> => {
    const def = input.definition
    if (!def.agent?.promptText) {
      return {
        status: 'failed',
        summary: `Automation "${def.slug}" has no [agent] prompt configured.`,
        errorMessage: `Automation "${def.slug}" has no [agent] prompt configured.`,
      }
    }
    if (def.enforcement.tier !== 'host-narrowed') {
      const msg = `Local Plan agent executor does not support enforcement.tier="${def.enforcement.tier}" in Slice 1.`
      return { status: 'failed', summary: msg, errorMessage: msg }
    }
    if (!input.harnessInvocation) {
      const msg = `Missing compiled host-narrowed harness invocation for automation "${def.slug}".`
      return { status: 'failed', summary: msg, errorMessage: msg }
    }

    const binaryPath = await resolveGladeWorkerBinary({
      explicitPath: options.binaryPath,
    })
    const target = await resolveTargetForColleague(
      def.enforcement.colleague,
      options,
      binaryPath,
    )

    if (target.backend === 'ahp') {
      const msg = `VS Code AHP colleague "${target.name}" is not supported for unattended local automation turns in Slice 1; use a claude, codex, or google colleague.`
      return { status: 'failed', summary: msg, errorMessage: msg }
    }

    let effectiveCwd: string
    if (def.enforcement.workspaceMode === 'none') {
      effectiveCwd = join(input.runDir, 'scratch')
      await mkdir(effectiveCwd, { recursive: true, mode: 0o700 })
    } else {
      if (!input.workspaceDir) {
        const msg = `Automation "${def.slug}" requires workspaceMode="${def.enforcement.workspaceMode}" for project "${def.project}", but no local workspace path is configured in targets.toml.`
        return { status: 'failed', summary: msg, errorMessage: msg }
      }
      effectiveCwd = input.workspaceDir
    }

    const taskFile = join(input.runDir, 'task.md')
    await writePrivateFile(taskFile, `${def.agent.promptText.trimEnd()}\n`)

    const runnerDir = join(input.runDir, 'runner')
    const cliArgs: string[] = [target.backend, 'run']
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
    cliArgs.push(
      '--cwd',
      effectiveCwd,
      '--task',
      taskFile,
      '--run-dir',
      runnerDir,
    )
    if (target.backend === 'claude' || target.backend === 'google') {
      cliArgs.push('--timeout-seconds', String(timeoutSeconds))
    }
    cliArgs.push(...input.harnessInvocation.args)

    const env: NodeJS.ProcessEnv = {
      ...sanitizedAutomationEnv(),
      ...input.harnessInvocation.envOverrides,
      GLADE_PLAN_RUN_DIR: input.runDir,
      GLADE_PLAN_RUN_ID: input.runId,
      GLADE_PLAN_SLUG: def.slug,
    }

    if (input.signal?.aborted) {
      return {
        status: 'degraded',
        summary: 'Automation turn aborted before launch.',
        errorMessage: 'Automation turn aborted before launch.',
      }
    }

    const turnController = new AbortController()
    let timedOut = false
    const onParentAbort = () => turnController.abort()
    input.signal?.addEventListener('abort', onParentAbort, { once: true })
    const timeoutMs = Math.max(1000, timeoutSeconds * 1000)
    const timer = setTimeout(() => {
      timedOut = true
      turnController.abort()
    }, timeoutMs)
    timer.unref?.()

    let res
    try {
      res = await runProc(binaryPath, cliArgs, {
        cwd: effectiveCwd,
        env,
        signal: turnController.signal,
      })
    } finally {
      clearTimeout(timer)
      input.signal?.removeEventListener('abort', onParentAbort)
    }

    const finalText = (
      await readTextIfExists(join(runnerDir, 'final.txt'))
    )?.trim()
    const runnerStderr = (
      await readTextIfExists(join(runnerDir, 'stderr.txt'))
    )?.trim()
    const completion = await readJsonSafe(join(runnerDir, 'completion.json'))
    const usage = await extractUsageFromEvents(join(runnerDir, 'events.jsonl'))

    if (timedOut) {
      const msg = `Automation turn timed out after ${String(timeoutSeconds)}s.`
      return {
        status: 'degraded',
        summary: finalText || msg,
        ...(usage !== undefined ? { usage } : {}),
        errorMessage: msg,
      }
    }

    if (input.signal?.aborted) {
      const msg =
        res.stderr.trim() || runnerStderr || 'Automation turn aborted.'
      return {
        status: 'degraded',
        summary: finalText || msg,
        ...(usage !== undefined ? { usage } : {}),
        errorMessage: msg,
      }
    }

    if (res.code !== 0) {
      const completionDetail = summarizeCompletionFailures(completion)
      const stderrDetail = (runnerStderr || res.stderr.trim()).slice(0, 1024)
      const errorMessage =
        completionDetail ||
        stderrDetail ||
        `glade-worker ${target.backend} run exited with code ${String(res.code ?? 'signal')}.`
      const authCheck = classifyAuthRequiredFailure(
        `${errorMessage}\n${stderrDetail}`,
        def,
      )
      return {
        status: authCheck.isAuthRequired ? 'auth_required' : 'failed',
        summary: finalText || errorMessage,
        ...(usage !== undefined ? { usage } : {}),
        errorMessage,
      }
    }

    return {
      status: 'ok',
      summary: finalText || 'Automation agent turn completed.',
      ...(usage !== undefined ? { usage } : {}),
    }
  }
}

export interface AutomationWorktreePreparerOptions {
  readonly gladeRootDir: string
  readonly projectName: string
  readonly sourceRepoPath: string
  readonly slug: string
  readonly runId: string
  readonly binaryPath?: string | undefined
  readonly signal?: AbortSignal | undefined
}

/**
 * Create a disposable isolated worktree callback for `workspace_mode = "worktree"`
 * automations using `glade-worker worktree materialize`.
 */
export function createAutomationWorktreePreparer(
  options: AutomationWorktreePreparerOptions,
): () => Promise<{
  readonly worktreeDir: string
  readonly baseOid?: string | undefined
  readonly dispose: () => Promise<void>
}> {
  return async () => {
    const attemptKey = `plan-${options.slug}-${options.runId}`
    const materialized = await materializeAttemptWorktree({
      gladeRootDir: options.gladeRootDir,
      projectName: options.projectName,
      sourceRepoPath: options.sourceRepoPath,
      attemptKey,
      binaryPath: options.binaryPath,
      signal: options.signal,
    })
    return {
      worktreeDir: materialized.worktreeDir,
      baseOid: materialized.baseOid,
      dispose: async () => {
        await runSubprocess(
          'git',
          [
            '-C',
            materialized.bareDir,
            'worktree',
            'remove',
            '--force',
            materialized.worktreeDir,
          ],
          { env: sanitizedEnv() },
        ).catch(() => undefined)
        await rm(materialized.worktreeDir, {
          recursive: true,
          force: true,
        }).catch(() => undefined)
      },
    }
  }
}
