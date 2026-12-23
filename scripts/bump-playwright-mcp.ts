// Check for or apply a verified `@playwright/mcp` version bump across:
//   - packages/desktop/package.json (exact `@playwright/mcp` & `playwright-core` pins)
//   - crates/glade-worker/src/doctor.rs (`VERIFIED_PLAYWRIGHT_MCP_VERSIONS`)
//
// Usage:
//   node scripts/bump-playwright-mcp.ts --check [--target <version>]
//   node scripts/bump-playwright-mcp.ts --apply <version>
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const desktopPkgPath = join(repoRoot, 'packages', 'desktop', 'package.json')
const doctorRsPath = join(
  repoRoot,
  'crates',
  'glade-worker',
  'src',
  'doctor.rs',
)

interface NpmPackageVersionMeta {
  readonly version: string
  readonly dependencies?: Readonly<Record<string, string>>
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  if (idx === -1) return undefined
  const val = args[idx + 1]
  if (!val || val.startsWith('--')) {
    throw new Error(`Flag ${flag} requires a value`)
  }
  return val
}

async function fetchNpmJson<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
  })
  if (!res.ok) {
    throw new Error(`GET ${url} failed with HTTP ${String(res.status)}`)
  }
  return (await res.json()) as T
}

function stripRangePrefix(spec: string): string {
  return spec.replace(/^[~^=v]+/, '').trim()
}

async function resolvePlaywrightCoreVersion(
  mcpVersion: string,
): Promise<string> {
  const mcpMeta = await fetchNpmJson<NpmPackageVersionMeta>(
    `https://registry.npmjs.org/@playwright%2Fmcp/${encodeURIComponent(mcpVersion)}`,
  )
  const directCore = mcpMeta.dependencies?.['playwright-core']
  if (directCore) {
    return stripRangePrefix(directCore)
  }
  const playwrightSpec = mcpMeta.dependencies?.playwright
  if (!playwrightSpec) {
    throw new Error(
      `@playwright/mcp@${mcpVersion} declares neither playwright-core nor playwright dependency.`,
    )
  }
  const playwrightVersion = stripRangePrefix(playwrightSpec)
  const pwMeta = await fetchNpmJson<NpmPackageVersionMeta>(
    `https://registry.npmjs.org/playwright/${encodeURIComponent(playwrightVersion)}`,
  )
  const coreSpec = pwMeta.dependencies?.['playwright-core']
  if (!coreSpec) {
    throw new Error(
      `playwright@${playwrightVersion} does not declare a playwright-core dependency.`,
    )
  }
  return stripRangePrefix(coreSpec)
}

async function fetchLatestMcpVersion(): Promise<string> {
  const latest = await fetchNpmJson<{ readonly version: string }>(
    'https://registry.npmjs.org/@playwright%2Fmcp/latest',
  )
  return latest.version
}

function updateDoctorAllowlist(
  doctorSource: string,
  nextVersion: string,
): string {
  const pattern =
    /(pub const VERIFIED_PLAYWRIGHT_MCP_VERSIONS: &\[&str\] = &\[)([^\]]*)(\];)/
  if (!pattern.test(doctorSource)) {
    throw new Error(
      `Could not find VERIFIED_PLAYWRIGHT_MCP_VERSIONS in ${doctorRsPath}`,
    )
  }
  return doctorSource.replace(pattern, `$1"${nextVersion}"$3`)
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const desktopPkg = JSON.parse(await readFile(desktopPkgPath, 'utf8')) as {
    dependencies: Record<string, string>
    [key: string]: unknown
  }
  const currentVersion = desktopPkg.dependencies['@playwright/mcp'] ?? ''

  if (args.includes('--check')) {
    const targetOverride = flagValue(args, '--target')
    const latestVersion = targetOverride ?? (await fetchLatestMcpVersion())
    const updateAvailable = latestVersion !== currentVersion
    const playwrightCoreVersion = updateAvailable
      ? await resolvePlaywrightCoreVersion(latestVersion)
      : (desktopPkg.dependencies['playwright-core'] ?? '')
    console.log(
      JSON.stringify({
        currentVersion,
        latestVersion,
        updateAvailable,
        playwrightCoreVersion,
      }),
    )
    return
  }

  const applyVersion = flagValue(args, '--apply')
  if (!applyVersion) {
    console.error(
      'Usage:\n  node scripts/bump-playwright-mcp.ts --check [--target <version>]\n  node scripts/bump-playwright-mcp.ts --apply <version>',
    )
    process.exit(1)
  }

  const coreVersion = await resolvePlaywrightCoreVersion(applyVersion)
  desktopPkg.dependencies['@playwright/mcp'] = applyVersion
  desktopPkg.dependencies['playwright-core'] = coreVersion
  await writeFile(desktopPkgPath, `${JSON.stringify(desktopPkg, null, 2)}\n`)

  const doctorSource = await readFile(doctorRsPath, 'utf8')
  const updatedDoctor = updateDoctorAllowlist(doctorSource, applyVersion)
  await writeFile(doctorRsPath, updatedDoctor)

  console.log(
    `Updated @playwright/mcp to ${applyVersion} (playwright-core ${coreVersion}) and synced doctor.rs allowlist.`,
  )
}

await main()
