// Stage a compiled glade-worker native binary into its lockstep npm platform
// package (`packages/npm-platforms/<platform>/bin/glade-worker[.exe]`) and
// verify that the platform package version matches `packages/glade-board/package.json`
// (and an optional `--expect-version` release tag).
//
// Usage:
//   node scripts/stage-platform-package.ts --platform darwin-arm64 --binary /path/to/glade-worker [--expect-version 0.1.0]
import { chmod, copyFile, mkdir, readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLATFORMS = new Map<string, { readonly binName: string }>([
  ['darwin-arm64', { binName: 'glade-worker' }],
  ['darwin-x64', { binName: 'glade-worker' }],
  ['linux-x64', { binName: 'glade-worker' }],
  ['win32-x64', { binName: 'glade-worker.exe' }],
  ['win32-arm64', { binName: 'glade-worker.exe' }],
])

function flagValue(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name)
  if (idx === -1) return undefined
  const next = args[idx + 1]
  if (!next || next.startsWith('--')) {
    throw new Error(`Flag "${name}" requires a value.`)
  }
  return next
}

const args = process.argv.slice(2)
const platform = flagValue(args, '--platform')
const binaryInput = flagValue(args, '--binary')
const expectVersion = flagValue(args, '--expect-version')?.replace(/^v/, '')

if (!platform || !binaryInput) {
  console.error(
    'Usage: node scripts/stage-platform-package.ts --platform <darwin-arm64|darwin-x64|linux-x64|win32-x64|win32-arm64> --binary <path> [--expect-version <x.y.z>]',
  )
  process.exit(1)
}

const spec = PLATFORMS.get(platform)
if (!spec) {
  throw new Error(
    `Unsupported platform "${platform}". Expected one of: ${[...PLATFORMS.keys()].join(', ')}`,
  )
}

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const mainPkgPath = join(repoRoot, 'packages', 'glade-board', 'package.json')
const platformPkgDir = join(repoRoot, 'packages', 'npm-platforms', platform)
const platformPkgPath = join(platformPkgDir, 'package.json')

const mainPkg = JSON.parse(await readFile(mainPkgPath, 'utf8')) as {
  readonly name: string
  readonly version: string
  readonly optionalDependencies?: Readonly<Record<string, string>>
}
const platformPkg = JSON.parse(await readFile(platformPkgPath, 'utf8')) as {
  readonly name: string
  readonly version: string
}

if (platformPkg.version !== mainPkg.version) {
  throw new Error(
    `Version mismatch: ${platformPkg.name}@${platformPkg.version} !== ${mainPkg.name}@${mainPkg.version}. Run scripts/sync-versions.ts first.`,
  )
}
if (expectVersion && mainPkg.version !== expectVersion) {
  throw new Error(
    `Version mismatch: ${mainPkg.name}@${mainPkg.version} !== expected release version ${expectVersion}.`,
  )
}
const optDepVersion = mainPkg.optionalDependencies?.[platformPkg.name]
if (optDepVersion !== mainPkg.version) {
  throw new Error(
    `optionalDependencies["${platformPkg.name}"] is "${String(optDepVersion)}", expected exact lockstep version "${mainPkg.version}".`,
  )
}

const binarySource = resolve(binaryInput)
const srcStat = await stat(binarySource)
if (!srcStat.isFile() || srcStat.size === 0) {
  throw new Error(`Binary "${binarySource}" is missing or empty.`)
}

const binDir = join(platformPkgDir, 'bin')
const destPath = join(binDir, spec.binName)
await mkdir(binDir, { recursive: true })
await copyFile(binarySource, destPath)
if (!spec.binName.endsWith('.exe')) {
  await chmod(destPath, 0o755)
}

console.log(
  `Staged ${platformPkg.name}@${platformPkg.version} -> ${destPath} (${String(srcStat.size)} bytes)`,
)
