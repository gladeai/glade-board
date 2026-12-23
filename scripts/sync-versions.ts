// Synchronize or verify lockstep versions across:
//   - crates/glade-worker/Cargo.toml
//   - crates/glade-boardw/Cargo.toml
//   - Cargo.lock (glade-worker and glade-boardw package versions)
//   - packages/protocol/package.json
//   - packages/desktop/package.json
//   - packages/glade-board/package.json
//   - packages/glade-board/src/mcp.ts (serverInfo.version)
//
// Usage:
//   node scripts/sync-versions.ts --version <x.y.z>    # bump all packages in lockstep
//   node scripts/sync-versions.ts --check [<x.y.z>]    # verify lockstep consistency
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
const boardwCargoTomlPath = join(
  repoRoot,
  'crates',
  'glade-boardw',
  'Cargo.toml',
)
const cargoLockPath = join(repoRoot, 'Cargo.lock')
const protocolPkgPath = join(repoRoot, 'packages', 'protocol', 'package.json')
const desktopPkgPath = join(repoRoot, 'packages', 'desktop', 'package.json')
const mainPkgPath = join(repoRoot, 'packages', 'glade-board', 'package.json')
const mcpTsPath = join(repoRoot, 'packages', 'glade-board', 'src', 'mcp.ts')

function readCargoLockVersion(lockText: string, pkgName: string): string {
  const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(
    `\\[\\[package\\]\\]\\r?\\nname = "${escaped}"\\r?\\nversion = "([^"]+)"`,
  ).exec(lockText)
  if (!match) {
    throw new Error(
      `Could not find ${pkgName} package version in ${cargoLockPath}`,
    )
  }
  return match[1]!
}

function replaceCargoLockVersion(
  lockText: string,
  pkgName: string,
  version: string,
): string {
  const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(
    `(\\[\\[package\\]\\]\\r?\\nname = "${escaped}"\\r?\\nversion = )"[^"]+"`,
  )
  if (!pattern.test(lockText)) {
    throw new Error(
      `Could not find ${pkgName} package version in ${cargoLockPath}`,
    )
  }
  return lockText.replace(pattern, `$1"${version}"`)
}

function readCargoVersion(tomlText: string, tomlPath: string): string {
  const pkgSection = /\[package\]([\s\S]*?)(?:\n\[|$)/.exec(tomlText)
  const match = pkgSection
    ? /\nversion\s*=\s*"([^"]+)"/.exec(pkgSection[1]!)
    : null
  if (!match) {
    throw new Error(`Could not find [package].version in ${tomlPath}`)
  }
  return match[1]!
}

function replaceCargoVersion(
  tomlText: string,
  tomlPath: string,
  version: string,
): string {
  const pkgSection = /\[package\]([\s\S]*?)(?:\n\[|$)/.exec(tomlText)
  if (!pkgSection) {
    throw new Error(`Could not find [package] section in ${tomlPath}`)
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
  const desktopPkg = JSON.parse(await readFile(desktopPkgPath, 'utf8')) as {
    readonly version: string
  }
  if (desktopPkg.version !== expected) {
    mismatches.push(
      `packages/desktop/package.json: ${desktopPkg.version} !== ${expected}`,
    )
  }
  const cargoVersion = readCargoVersion(
    await readFile(cargoTomlPath, 'utf8'),
    cargoTomlPath,
  )
  if (cargoVersion !== expected) {
    mismatches.push(
      `crates/glade-worker/Cargo.toml: ${cargoVersion} !== ${expected}`,
    )
  }
  const boardwCargoVersion = readCargoVersion(
    await readFile(boardwCargoTomlPath, 'utf8'),
    boardwCargoTomlPath,
  )
  if (boardwCargoVersion !== expected) {
    mismatches.push(
      `crates/glade-boardw/Cargo.toml: ${boardwCargoVersion} !== ${expected}`,
    )
  }
  const cargoLockTextForCheck = await readFile(cargoLockPath, 'utf8')
  const cargoLockVersion = readCargoLockVersion(
    cargoLockTextForCheck,
    'glade-worker',
  )
  if (cargoLockVersion !== expected) {
    mismatches.push(
      `Cargo.lock (glade-worker): ${cargoLockVersion} !== ${expected}`,
    )
  }
  const boardwLockVersion = readCargoLockVersion(
    cargoLockTextForCheck,
    'glade-boardw',
  )
  if (boardwLockVersion !== expected) {
    mismatches.push(
      `Cargo.lock (glade-boardw): ${boardwLockVersion} !== ${expected}`,
    )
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
    `Invalid version "${rawTarget}": expected strict major.minor.patch (e.g. 0.5.0).`,
  )
}

// 1. crates/glade-worker/Cargo.toml + crates/glade-boardw/Cargo.toml + Cargo.lock
const cargoText = await readFile(cargoTomlPath, 'utf8')
await writeFile(
  cargoTomlPath,
  replaceCargoVersion(cargoText, cargoTomlPath, nextVersion),
)
const boardwCargoText = await readFile(boardwCargoTomlPath, 'utf8')
await writeFile(
  boardwCargoTomlPath,
  replaceCargoVersion(boardwCargoText, boardwCargoTomlPath, nextVersion),
)
let cargoLockText = await readFile(cargoLockPath, 'utf8')
cargoLockText = replaceCargoLockVersion(
  cargoLockText,
  'glade-worker',
  nextVersion,
)
cargoLockText = replaceCargoLockVersion(
  cargoLockText,
  'glade-boardw',
  nextVersion,
)
await writeFile(cargoLockPath, cargoLockText)

// 2. packages/protocol/package.json
const protocolPkg = JSON.parse(
  await readFile(protocolPkgPath, 'utf8'),
) as Record<string, unknown>
protocolPkg.version = nextVersion
await writeFile(protocolPkgPath, `${JSON.stringify(protocolPkg, null, 2)}\n`)

// 3. packages/desktop/package.json
const desktopPkg = JSON.parse(await readFile(desktopPkgPath, 'utf8')) as Record<
  string,
  unknown
>
desktopPkg.version = nextVersion
await writeFile(desktopPkgPath, `${JSON.stringify(desktopPkg, null, 2)}\n`)

// 4. packages/glade-board/package.json
const mainPkg = JSON.parse(await readFile(mainPkgPath, 'utf8')) as Record<
  string,
  unknown
>
mainPkg.version = nextVersion
await writeFile(mainPkgPath, `${JSON.stringify(mainPkg, null, 2)}\n`)

// 5. packages/glade-board/src/mcp.ts
const mcpText = await readFile(mcpTsPath, 'utf8')
const updatedMcp = mcpText.replace(
  /(serverInfo:\s*\{\s*name:\s*'@gladeai\/glade-board',\s*version:\s*')[^']+(')/,
  `$1${nextVersion}$2`,
)
await writeFile(mcpTsPath, updatedMcp)

console.log(
  `Synced all lockstep packages, Cargo.toml, and Cargo.lock to ${nextVersion}`,
)
