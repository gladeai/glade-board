import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { resolveLocalBoardPaths } from './local.ts'

const execFileAsync = promisify(execFile)

export const DEFAULT_AGENT_DELEGATION_REPO = 'wycats/agent-delegation'
export const DEFAULT_AGENT_DELEGATION_VERSION = 'v0.4.6'

export function managedAgentDelegationPath(rootDir?: string): string {
  const paths = resolveLocalBoardPaths(rootDir)
  const exe =
    process.platform === 'win32' ? 'agent-delegation.exe' : 'agent-delegation'
  return join(paths.rootDir, 'bin', exe)
}

export function platformReleaseAsset(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  if (platform === 'darwin' && arch === 'arm64') {
    return 'agent-delegation-macos-arm64.tar.gz'
  }
  if (platform === 'darwin' && arch === 'x64') {
    return 'agent-delegation-macos-x64.tar.gz'
  }
  if (platform === 'linux' && arch === 'x64') {
    return 'agent-delegation-linux-x64.tar.gz'
  }
  if (platform === 'win32' && (arch === 'x64' || arch === 'arm64')) {
    return 'agent-delegation-windows-x64.zip'
  }
  return null
}

export function parseSha256Sums(
  content: string,
  assetName: string,
): string | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line)
    if (match && match[2]!.trim() === assetName) {
      return match[1]!.toLowerCase()
    }
  }
  return null
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

export async function extractReleaseArchive(
  archivePath: string,
  stageDir: string,
): Promise<void> {
  // Windows ships bsdtar, which reads ZIP directly without importing modules
  // from the invoking PowerShell installation.
  const tar =
    process.platform === 'win32'
      ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
      : 'tar'
  await execFileAsync(
    tar,
    [
      archivePath.endsWith('.zip') ? '-xf' : '-xzf',
      archivePath,
      '-C',
      stageDir,
    ],
    { windowsHide: true },
  )
}

/**
 * Ensure the matching OS/arch `agent-delegation` native binary is installed in
 * glade-board's private bin directory, downloading and SHA-256 verifying it
 * from GitHub Releases when missing (or when `force` is set).
 */
export async function ensureAgentDelegationBinary(
  opts: {
    readonly rootDir?: string | undefined
    readonly version?: string | undefined
    readonly repo?: string | undefined
    readonly force?: boolean | undefined
  } = {},
): Promise<{
  readonly path: string
  readonly downloaded: boolean
  readonly version: string
}> {
  const dest = managedAgentDelegationPath(opts.rootDir)
  const version = opts.version ?? DEFAULT_AGENT_DELEGATION_VERSION
  if (!opts.force && (await fileExists(dest))) {
    // Re-provision automatically if the installed managed binary lags behind the pinned version.
    try {
      const { stdout } = await execFileAsync(dest, ['--version'])
      const expectedNum = version.replace(/^v/, '')
      if (stdout.includes(expectedNum)) {
        return { path: dest, downloaded: false, version }
      }
    } catch {
      // Fall through to re-download
    }
  }

  const asset = platformReleaseAsset()
  if (!asset) {
    throw new Error(
      `No prebuilt agent-delegation binary available for ${process.platform}/${process.arch}. Install agent-delegation on PATH manually.`,
    )
  }

  const repo = opts.repo ?? DEFAULT_AGENT_DELEGATION_REPO
  const baseUrl = `https://github.com/${repo}/releases/download/${version}`

  const sumsRes = await fetch(`${baseUrl}/SHA256SUMS`)
  if (!sumsRes.ok) {
    throw new Error(
      `Failed to fetch ${baseUrl}/SHA256SUMS (HTTP ${String(sumsRes.status)}).`,
    )
  }
  const sumsText = await sumsRes.text()
  const expectedSha = parseSha256Sums(sumsText, asset)
  if (!expectedSha) {
    throw new Error(`Asset "${asset}" not found in SHA256SUMS for ${version}.`)
  }

  const assetRes = await fetch(`${baseUrl}/${asset}`)
  if (!assetRes.ok) {
    throw new Error(
      `Failed to download ${baseUrl}/${asset} (HTTP ${String(assetRes.status)}).`,
    )
  }
  const bytes = Buffer.from(await assetRes.arrayBuffer())
  const actualSha = createHash('sha256').update(bytes).digest('hex')
  if (actualSha !== expectedSha) {
    throw new Error(
      `SHA-256 mismatch for ${asset}: expected ${expectedSha}, got ${actualSha}.`,
    )
  }

  const binDir = join(resolveLocalBoardPaths(opts.rootDir).rootDir, 'bin')
  await mkdir(binDir, { recursive: true, mode: 0o700 })
  const stageDir = await mkdtemp(join(tmpdir(), 'glade-board-dl-'))
  try {
    const archivePath = join(stageDir, asset)
    await writeFile(archivePath, bytes)
    await extractReleaseArchive(archivePath, stageDir)
    const exeName =
      process.platform === 'win32' ? 'agent-delegation.exe' : 'agent-delegation'
    const extracted = await readFile(join(stageDir, exeName))
    const tmpDest = `${dest}.tmp-${String(process.pid)}`
    await writeFile(tmpDest, extracted, { mode: 0o755 })
    if (process.platform !== 'win32') {
      await chmod(tmpDest, 0o755)
    }
    try {
      await rename(tmpDest, dest)
    } catch {
      // On Windows, renaming over an open running executable can fail; fall
      // back to remove + rename, leaving the prior binary intact if remove fails.
      await rm(dest, { force: true })
      await rename(tmpDest, dest)
    } finally {
      await rm(tmpDest, { force: true }).catch(() => undefined)
    }
    return { path: dest, downloaded: true, version }
  } finally {
    await rm(stageDir, { recursive: true, force: true })
  }
}
