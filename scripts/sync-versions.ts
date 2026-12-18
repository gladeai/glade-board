// Synchronize or verify lockstep versions across:
//   - crates/glade-worker/Cargo.toml
//   - Cargo.lock (glade-worker package version)
//   - packages/protocol/package.json
//   - packages/glade-board/package.json (version + optionalDependencies)
//   - packages/npm-platforms/*/package.json
//   - pnpm-lock.yaml (optionalDependencies specifiers)
//   - packages/glade-board/src/mcp.ts (serverInfo.version)
//
// Usage:
//   node scripts/sync-versions.ts --version <x.y.z>    # bump all packages in lockstep
//   node scripts/sync-versions.ts --check [<x.y.z>]    # verify lockstep consistency
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLATFORM_KEYS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
  'win32-x64',
  'win32-arm64',
] as const

const STRICT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)

const checkIdx = args.indexOf('--check')
const versionIdx = args.indexOf('--version')

const checkMode = checkIdx !== -1
const rawTarget =
  versionIdx !== -1
    ? args[versionIdx + 1]
    : checkMode && args[checkIdx + 1] && !args[checkIdx + 1]!.startsWith('--')
      ? args[checkIdx + 1]
      : undefined

const cargoTomlPath = join(repoRoot, 'crates', 'glade-worker', 'Cargo.toml')
const cargoLockPath = join(repoRoot, 'Cargo.lock')
const pnpmLockPath = join(repoRoot, 'pnpm-lock.yaml')
const protocolPkgPath = join(repoRoot, 'packages', 'protocol', 'package.json')
const mainPkgPath = join(repoRoot, 'packages', 'glade-board', 'package.json')
const mcpTsPath = join(repoRoot, 'packages', 'glade-board', 'src', 'mcp.ts')
const platformPkgPaths = PLATFORM_KEYS.map((key) => ({
  key,
  name: `@gladeai/glade-board-${key}`,
  path: join(repoRoot, 'packages', 'npm-platforms', key, 'package.json'),
}))

function readCargoLockVersion(lockText: string): string {
  const match =
    /\[\[package\]\]\r?\nname = "glade-worker"\r?\nversion = "([^"]+)"/.exec(
      lockText,
    )
  if (!match) {
    throw new Error(
      `Could not find glade-worker package version in ${cargoLockPath}`,
    )
  }
  return match[1]!
}

function replaceCargoLockVersion(lockText: string, version: string): string {
  const pattern =
    /(\[\[package\]\]\r?\nname = "glade-worker"\r?\nversion = )"[^"]+"/
  if (!pattern.test(lockText)) {
    throw new Error(
      `Could not find glade-worker package version in ${cargoLockPath}`,
    )
  }
  return lockText.replace(pattern, `$1"${version}"`)
}

function readPnpmLockPlatformSpecifier(
  lockText: string,
  pkgName: string,
): string | undefined {
  const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(
    `'${escaped}':\\r?\\n\\s+specifier:\\s*([^\\r\\n]+)`,
  ).exec(lockText)
  return match?.[1]?.trim()
}

function replacePnpmLockPlatformSpecifiers(
  lockText: string,
  version: string,
): string {
  let updated = lockText
  for (const p of platformPkgPaths) {
    const escaped = p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp(
      `('${escaped}':\\r?\\n\\s+specifier:\\s*)([^\\r\\n]+)`,
    )
    if (!pattern.test(updated)) {
      throw new Error(`Could not find ${p.name} specifier in ${pnpmLockPath}`)
    }
    updated = updated.replace(pattern, `$1${version}`)
  }
  return updated
}

function readCargoVersion(tomlText: string): string {
  const pkgSection = /\[package\]([\s\S]*?)(?:\n\[|$)/.exec(tomlText)
  const match = pkgSection
    ? /\nversion\s*=\s*"([^"]+)"/.exec(pkgSection[1]!)
    : null
  if (!match) {
    throw new Error(`Could not find [package].version in ${cargoTomlPath}`)
  }
  return match[1]!
}

function replaceCargoVersion(tomlText: string, version: string): string {
  const pkgSection = /\[package\]([\s\S]*?)(?:\n\[|$)/.exec(tomlText)
  if (!pkgSection) {
    throw new Error(`Could not find [package] section in ${cargoTomlPath}`)
  }
  const updatedSection = pkgSection[1]!.replace(
    /(\nversion\s*=\s*)"[^"]+"/,
    `$1"${version}"`,
  )
  return (
    tomlText.slice(0, pkgSection.index + '[package]'.length) +
    updatedSection +
    tomlText.slice(
      pkgSection.index + '[package]'.length + pkgSection[1]!.length,
    )
  )
}

if (checkMode) {
  const mainPkg = JSON.parse(await readFile(mainPkgPath, 'utf8')) as {
    readonly version: string
    readonly optionalDependencies?: Readonly<Record<string, string>>
  }
  const expected = (rawTarget ?? mainPkg.version).replace(/^v/, '')
  if (!STRICT_SEMVER.test(expected)) {
    throw new Error(
      `Expected strict major.minor.patch version, got "${expected}"`,
    )
  }
  const mismatches: string[] = []
  if (mainPkg.version !== expected) {
    mismatches.push(
      `packages/glade-board/package.json: ${mainPkg.version} !== ${expected}`,
    )
  }
  const protocolPkg = JSON.parse(await readFile(protocolPkgPath, 'utf8')) as {
    readonly version: string
  }
  if (protocolPkg.version !== expected) {
    mismatches.push(
      `packages/protocol/package.json: ${protocolPkg.version} !== ${expected}`,
    )
  }
  for (const p of platformPkgPaths) {
    const pkg = JSON.parse(await readFile(p.path, 'utf8')) as {
      readonly version: string
    }
    if (pkg.version !== expected) {
      mismatches.push(
        `packages/npm-platforms/${p.key}/package.json: ${pkg.version} !== ${expected}`,
      )
    }
    const optVer = mainPkg.optionalDependencies?.[p.name]
    if (optVer !== expected) {
      mismatches.push(
        `packages/glade-board/package.json optionalDependencies["${p.name}"]: ${String(optVer)} !== ${expected}`,
      )
    }
  }
  const cargoVersion = readCargoVersion(await readFile(cargoTomlPath, 'utf8'))
  if (cargoVersion !== expected) {
    mismatches.push(
      `crates/glade-worker/Cargo.toml: ${cargoVersion} !== ${expected}`,
    )
  }
  const cargoLockVersion = readCargoLockVersion(
    await readFile(cargoLockPath, 'utf8'),
  )
  if (cargoLockVersion !== expected) {
    mismatches.push(`Cargo.lock (glade-worker): ${cargoLockVersion} !== ${expected}`)
  }
  const pnpmLockText = await readFile(pnpmLockPath, 'utf8')
  for (const p of platformPkgPaths) {
    const spec = readPnpmLockPlatformSpecifier(pnpmLockText, p.name)
    if (spec !== expected) {
      mismatches.push(
        `pnpm-lock.yaml optionalDependencies["${p.name}"]: ${String(spec)} !== ${expected}`,
      )
    }
  }
  const mcpText = await readFile(mcpTsPath, 'utf8')
  const mcpMatch =
    /serverInfo:\s*\{\s*name:\s*'@gladeai\/glade-board',\s*version:\s*'([^']+)'/.exec(
      mcpText,
    )
  if (!mcpMatch || mcpMatch[1] !== expected) {
    mismatches.push(
      `packages/glade-board/src/mcp.ts serverInfo.version: ${String(mcpMatch?.[1])} !== ${expected}`,
    )
  }

  if (mismatches.length > 0) {
    console.error('Lockstep version check failed:')
    for (const m of mismatches) console.error(`  - ${m}`)
    process.exit(1)
  }
  console.log(`All lockstep package versions match ${expected}`)
  process.exit(0)
}

if (!rawTarget) {
  console.error(
    'Usage:\n  node scripts/sync-versions.ts --version <x.y.z>\n  node scripts/sync-versions.ts --check [<x.y.z>]',
  )
  process.exit(1)
}

const nextVersion = rawTarget.replace(/^v/, '')
if (!STRICT_SEMVER.test(nextVersion)) {
  throw new Error(
    `Invalid version "${rawTarget}": expected strict major.minor.patch (e.g. 0.2.0).`,
  )
}

// 1. crates/glade-worker/Cargo.toml + Cargo.lock
const cargoText = await readFile(cargoTomlPath, 'utf8')
await writeFile(cargoTomlPath, replaceCargoVersion(cargoText, nextVersion))
const cargoLockText = await readFile(cargoLockPath, 'utf8')
await writeFile(
  cargoLockPath,
  replaceCargoLockVersion(cargoLockText, nextVersion),
)

// 2. packages/protocol/package.json
const protocolPkg = JSON.parse(
  await readFile(protocolPkgPath, 'utf8'),
) as Record<string, unknown>
protocolPkg.version = nextVersion
await writeFile(protocolPkgPath, `${JSON.stringify(protocolPkg, null, 2)}\n`)

// 3. packages/glade-board/package.json + optionalDependencies
const mainPkg = JSON.parse(await readFile(mainPkgPath, 'utf8')) as Record<
  string,
  unknown
>
mainPkg.version = nextVersion
const optDeps = (mainPkg.optionalDependencies ?? {}) as Record<string, string>
for (const p of platformPkgPaths) {
  optDeps[p.name] = nextVersion
}
mainPkg.optionalDependencies = optDeps
await writeFile(mainPkgPath, `${JSON.stringify(mainPkg, null, 2)}\n`)

// 4. packages/npm-platforms/*/package.json + pnpm-lock.yaml
for (const p of platformPkgPaths) {
  const pkg = JSON.parse(await readFile(p.path, 'utf8')) as Record<
    string,
    unknown
  >
  pkg.version = nextVersion
  await writeFile(p.path, `${JSON.stringify(pkg, null, 2)}\n`)
}
const pnpmLockText = await readFile(pnpmLockPath, 'utf8')
await writeFile(
  pnpmLockPath,
  replacePnpmLockPlatformSpecifiers(pnpmLockText, nextVersion),
)

// 5. packages/glade-board/src/mcp.ts
const mcpText = await readFile(mcpTsPath, 'utf8')
const updatedMcp = mcpText.replace(
  /(serverInfo:\s*\{\s*name:\s*'@gladeai\/glade-board',\s*version:\s*')[^']+(')/,
  `$1${nextVersion}$2`,
)
await writeFile(mcpTsPath, updatedMcp)

console.log(
  `Synced all lockstep packages, Cargo.toml, Cargo.lock, and pnpm-lock.yaml to ${nextVersion}`,
)
