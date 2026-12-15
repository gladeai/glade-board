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
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
] as const

export function sanitizedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of STRIPPED_ENV_KEYS) {
    delete env[key]
  }
  return env
}

export interface ExecResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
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
    const child = spawn(command, [...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(isWinCmd ? { shell: true } : {}),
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
    if (opts.signal?.aborted) {
      onAbort()
    } else if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (err) => {
      opts.signal?.removeEventListener('abort', onAbort)
      reject(err)
    })
    child.on('close', (code, signal) => {
      opts.signal?.removeEventListener('abort', onAbort)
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
