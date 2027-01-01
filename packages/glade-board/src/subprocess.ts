import { spawn } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'

const STRIPPED_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_ORG_ID',
  'OPENAI_ORGANIZATION',
  'OPENAI_PROJECT',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'AGY_ADC_AUTH',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
] as const

const STRIPPED_ENV_PREFIXES = [
  'AGY_LLM_GATEWAY_',
  'ANTHROPIC_',
  'OPENAI_',
  'GEMINI_',
] as const

const STRIPPED_ENV_SET = new Set<string>(STRIPPED_ENV_KEYS)

export function isScrubbedEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  if (STRIPPED_ENV_SET.has(upper)) return true
  return STRIPPED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
}

const INTERNAL_LAUNCHER_ENV_SET = new Set<string>([
  'GLADE_LAUNCHER_WORKER_BIN',
  'GLADE_BOARD_DISPATCHED',
])

const AUTOMATION_SCRUBBED_ENV_KEYS = new Set<string>([
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GIT_ASKPASS',
  'SSH_AUTH_SOCK',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'PNPM_AUTH_TOKEN',
  'YARN_NPM_AUTH_TOKEN',
  'CARGO_REGISTRY_TOKEN',
  'PYPI_API_TOKEN',
  'TWINE_PASSWORD',
  'DOCKER_PASSWORD',
  'VERCEL_TOKEN',
  'VERCEL_OIDC_TOKEN',
  'TURBO_TOKEN',
  'NETLIFY_AUTH_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'BOARD_TOKEN',
  'GLADE_BOARD_TOKEN',
  'DATABASE_URL',
  'POSTGRES_URL',
  'NEON_API_KEY',
  'SLACK_TOKEN',
  'SLACK_BOT_TOKEN',
  'NOTION_TOKEN',
  'NOTION_API_KEY',
  'LINEAR_API_KEY',
  'STRIPE_API_KEY',
  'STRIPE_SECRET_KEY',
])

const AUTOMATION_SCRUBBED_ENV_PREFIXES = [
  'AWS_',
  'AZURE_',
  'GCP_',
  'GH_',
  'GITHUB_',
  'NPM_',
  'VERCEL_',
  'TURBO_',
  'STRIPE_',
  'SLACK_',
  'NOTION_',
  'LINEAR_',
  'NETLIFY_',
  'CLOUDFLARE_',
] as const

export function isScrubbedAutomationEnvKey(key: string): boolean {
  if (isScrubbedEnvKey(key)) return true
  const upper = key.toUpperCase()
  if (AUTOMATION_SCRUBBED_ENV_KEYS.has(upper)) return true
  return AUTOMATION_SCRUBBED_ENV_PREFIXES.some((prefix) =>
    upper.startsWith(prefix),
  )
}

export function sanitizedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (
      !isScrubbedEnvKey(key) &&
      !INTERNAL_LAUNCHER_ENV_SET.has(key.toUpperCase())
    ) {
      env[key] = value
    }
  }
  env.GLADE_ORIGIN_KIND = 'agent'
  return env
}

/**
 * Environment sanitizer for unattended automation `pre_steps` (RFC 0011 §4).
 * Inherits all `sanitizedEnv()` strips and additionally scrubs ambient cloud,
 * git, package-registry, database, and Board tokens unless explicitly listed
 * in `preserveKeys` by an approved credential binding.
 */
export function sanitizedAutomationEnv(
  options: {
    readonly baseEnv?: NodeJS.ProcessEnv | undefined
    readonly preserveKeys?: readonly string[] | undefined
    readonly runDir?: string | undefined
  } = {},
): NodeJS.ProcessEnv {
  const source = options.baseEnv ?? process.env
  const preserve = new Set(
    (options.preserveKeys ?? []).map((k) => k.toUpperCase()),
  )
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(source)) {
    const upper = key.toUpperCase()
    if (INTERNAL_LAUNCHER_ENV_SET.has(upper)) continue
    if (!preserve.has(upper) && isScrubbedAutomationEnvKey(key)) continue
    env[key] = value
  }
  env.GLADE_AUTOMATION_RUN = '1'
  env.GLADE_ORIGIN_KIND = 'automation'
  if (options.runDir) {
    env.GLADE_RUN_DIR = options.runDir
  }
  return env
}

export interface ExecResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
}

export function quoteWindowsCmdArg(arg: string): string {
  if (arg.length > 0 && !/[\s"&|<>()^%!;,=]/.test(arg)) {
    return arg
  }
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')
  return `"${escaped}"`
}

export function buildWindowsCmdInvocation(
  command: string,
  args: readonly string[],
): { readonly command: string; readonly args: readonly string[] } {
  const quotedCommand = `"${command.replace(/"/g, '""')}"`
  const commandLine = [quotedCommand, ...args.map(quoteWindowsCmdArg)].join(' ')
  return {
    command: process.env.ComSpec || 'cmd.exe',
    // /s strips the single outer pair of quotes and executes commandLine verbatim.
    args: ['/d', '/s', '/c', `"${commandLine}"`],
  }
}

export function runSubprocess(
  command: string,
  args: readonly string[],
  opts: {
    readonly cwd?: string | undefined
    readonly env: NodeJS.ProcessEnv
    readonly signal?: AbortSignal | undefined
  },
): Promise<ExecResult> {
  if (opts.signal?.aborted) {
    return Promise.resolve({
      code: null,
      signal: 'SIGTERM',
      stdout: '',
      stderr: 'Aborted before spawning subprocess.',
    })
  }
  return new Promise((resolve, reject) => {
    const isWinCmd =
      process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)
    const useProcessGroup = process.platform !== 'win32'
    const invocation = isWinCmd
      ? buildWindowsCmdInvocation(command, args)
      : { command, args }
    const child = spawn(invocation.command, [...invocation.args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(useProcessGroup ? { detached: true } : {}),
      ...(isWinCmd ? { windowsVerbatimArguments: true } : {}),
    })
    let stdout = ''
    let stderr = ''
    let killTimer: ReturnType<typeof setTimeout> | undefined
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk
    })

    const terminateTree = (sig: 'SIGTERM' | 'SIGKILL') => {
      if (process.platform === 'win32') {
        if (child.pid && sig === 'SIGKILL') {
          try {
            const killer = spawn(
              'taskkill',
              ['/T', '/F', '/PID', String(child.pid)],
              { stdio: 'ignore', windowsHide: true },
            )
            killer.unref()
          } catch {
            // fallback below
          }
        }
        try {
          child.kill(sig)
        } catch {
          // ignore
        }
        return
      }
      if (useProcessGroup && child.pid) {
        try {
          process.kill(-child.pid, sig)
          return
        } catch {
          // Fall back to direct child kill if group already exited.
        }
      }
      try {
        child.kill(sig)
      } catch {
        // ignore
      }
    }

    const onAbort = () => {
      terminateTree('SIGTERM')
      if (!killTimer) {
        killTimer = setTimeout(() => {
          terminateTree('SIGKILL')
        }, 3_000)
        killTimer.unref()
      }
    }
    const cleanup = () => {
      opts.signal?.removeEventListener('abort', onAbort)
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = undefined
      }
    }
    if (opts.signal?.aborted) {
      onAbort()
    } else if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (err) => {
      cleanup()
      reject(err)
    })
    child.on('close', (code, signal) => {
      cleanup()
      resolve({ code, signal, stdout, stderr })
    })
  })
}

export async function readTextIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

export async function resolveAbsoluteCliPath(
  cli: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  if (isAbsolute(cli)) return cli
  const lookupCmd = process.platform === 'win32' ? 'where' : 'which'
  try {
    const res = await runSubprocess(lookupCmd, [cli], { env })
    const first = res.stdout.trim().split(/\r?\n/)[0]?.trim()
    if (res.code === 0 && first && isAbsolute(first)) {
      return first
    }
  } catch {
    // fallback below
  }
  if (process.platform === 'darwin' && cli === 'code') {
    const macDefault =
      '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code'
    try {
      await access(macDefault)
      return macDefault
    } catch {
      // ignore
    }
  }
  return cli
}
