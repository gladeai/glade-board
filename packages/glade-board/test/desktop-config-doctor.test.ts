import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { runAgentDelegationDoctor } from '../src/executor.ts'
import { toWorkerDesktopPresence } from '../src/presence.ts'
import {
  loadTargetsConfig,
  resolveDesktopPersona,
  resolveDesktopStandingGrant,
} from '../src/targets.ts'
import { resolveGladeWorkerBinary } from '../src/worker-bin.ts'

const execFileAsync = promisify(execFile)

const DESKTOP_PKG_JSON = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../../desktop/package.json', import.meta.url)),
    'utf8',
  ),
) as { readonly dependencies: Readonly<Record<string, string>> }
const PINNED_PLAYWRIGHT_MCP_VERSION =
  DESKTOP_PKG_JSON.dependencies['@playwright/mcp']!
const PINNED_PLAYWRIGHT_CORE_VERSION =
  DESKTOP_PKG_JSON.dependencies['playwright-core']!

const REQUIRED_BROWSER_FEATURES = [
  'playwright-mcp-embed',
  'private-pipe-launch',
  'cdp-fetch-origin-fence',
  'tool-and-arg-allowlist',
  'blind-handoff',
] as const

async function createDesktopFixture(opts: {
  readonly root: string
  readonly features?: readonly string[] | undefined
  readonly mcpVersion?: string | undefined
  readonly includeCreateConnection?: boolean | undefined
  readonly includePlaywrightCore?: boolean | undefined
  readonly createChrome?: boolean | undefined
}): Promise<{ readonly pkgDir: string; readonly chromeBin: string }> {
  const pkgDir = join(opts.root, 'desktop-pkg')
  await mkdir(join(pkgDir, 'dist'), { recursive: true })
  await writeFile(join(pkgDir, 'dist', 'index.js'), 'export const ok = true\n')
  await writeFile(
    join(pkgDir, 'package.json'),
    JSON.stringify(
      {
        name: '@gladeai/glade-board-desktop',
        version: '0.1.0',
        exports: { '.': { import: './dist/index.js' } },
        gladeDesktop: {
          verifiedFeatures: opts.features ?? REQUIRED_BROWSER_FEATURES,
        },
      },
      null,
      2,
    ),
  )

  const mcpDir = join(pkgDir, 'node_modules', '@playwright', 'mcp')
  await mkdir(mcpDir, { recursive: true })
  await writeFile(
    join(mcpDir, 'package.json'),
    JSON.stringify(
      {
        name: '@playwright/mcp',
        version: opts.mcpVersion ?? PINNED_PLAYWRIGHT_MCP_VERSION,
        main: 'index.js',
      },
      null,
      2,
    ),
  )
  await writeFile(
    join(mcpDir, 'index.js'),
    opts.includeCreateConnection === false
      ? 'module.exports = {}\n'
      : 'module.exports = { createConnection: () => null }\n',
  )

  if (opts.includePlaywrightCore !== false) {
    const pwCoreDir = join(pkgDir, 'node_modules', 'playwright-core')
    await mkdir(pwCoreDir, { recursive: true })
    await writeFile(
      join(pwCoreDir, 'package.json'),
      JSON.stringify(
        {
          name: 'playwright-core',
          version: PINNED_PLAYWRIGHT_CORE_VERSION,
        },
        null,
        2,
      ),
    )
  }

  const chromeBin = join(
    opts.root,
    process.platform === 'win32' ? 'fake-chrome.exe' : 'fake-chrome',
  )
  if (opts.createChrome !== false) {
    await writeFile(chromeBin, '#!/bin/sh\nexit 0\n')
    if (process.platform !== 'win32') {
      await chmod(chromeBin, 0o755)
    }
  }

  return { pkgDir, chromeBin }
}

describe('[desktop] config parsing, persona resolution, and doctor probes (RFC 0008)', () => {
  it('round-trips [desktop] config from glade-worker to TS and matches Rust resolve-desktop', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-desktop-cfg-'))
    const configPath = join(dir, 'targets.toml')
    const binaryPath = await resolveGladeWorkerBinary({ managedRoot: null })
    try {
      await writeFile(
        configPath,
        `
[desktop]
mode = "browser"
confirmation = "local-only"
default_grant_ttl_seconds = 1200
profile_root = "custom-desktop-profiles"
extra_denied_origins = ["HTTPS://Admin.Internal.Example:443"]

[[desktop.profile_rules]]
project = "acme/*"
profile = "acme-work"

[[desktop.profile_rules]]
project = "acme/billing"
profile = "acme-billing"

[[desktop.standing_grants]]
id = "acme-dev"
project = "acme/*"
surface = "browser-origin"
profile_tier = "dedicated"
allowed_origins = ["HTTP://LOCALHOST:3000", "https://staging.acme.example:443"]
handoff_origins = ["https://sso.acme.example"]
download_policy = "isolated-dir"
ttl_seconds = 600

[[desktop.standing_grants]]
id = "acme-exact"
project = "acme/portal"
profile = "portal-override"
surface = "browser-origin"
allowed_origins = ["https://portal.acme.example"]
download_policy = "disabled"
`,
      )

      const cfg = await loadTargetsConfig(configPath, { binaryPath })
      assert.ok(cfg.desktop)
      assert.equal(cfg.desktop.mode, 'browser')
      assert.equal(cfg.desktop.confirmation, 'local-only')
      assert.equal(cfg.desktop.defaultGrantTtlSeconds, 1200)
      assert.equal(cfg.desktop.profileRoot, 'custom-desktop-profiles')
      assert.deepEqual(cfg.desktop.extraDeniedOrigins, [
        'https://admin.internal.example',
      ])
      assert.equal(cfg.desktop.standingGrants.length, 2)
      assert.deepEqual(cfg.desktop.standingGrants[0]?.allowedOrigins, [
        'http://localhost:3000',
        'https://staging.acme.example',
      ])

      for (const project of [
        'acme/web',
        'acme/billing',
        'acme/portal',
        'other/repo',
      ]) {
        const tsGrant = resolveDesktopStandingGrant(cfg.desktop, project)
        const tsPersona = resolveDesktopPersona(cfg.desktop, project, tsGrant)
        const { stdout } = await execFileAsync(binaryPath, [
          'config',
          'resolve-desktop',
          '--config',
          configPath,
          '--project',
          project,
          '--json',
        ])
        const rustResolved = JSON.parse(stdout) as {
          readonly standingGrant: unknown
          readonly persona: string | null
        }
        assert.deepEqual(tsGrant, rustResolved.standingGrant)
        assert.equal(tsPersona, rustResolved.persona)
      }

      assert.equal(
        resolveDesktopPersona(
          cfg.desktop,
          'acme/portal',
          resolveDesktopStandingGrant(cfg.desktop, 'acme/portal'),
        ),
        'portal-override',
      )
      assert.equal(
        resolveDesktopPersona(
          cfg.desktop,
          'acme/billing',
          resolveDesktopStandingGrant(cfg.desktop, 'acme/billing'),
        ),
        'acme-billing',
      )
      assert.equal(
        resolveDesktopPersona(
          cfg.desktop,
          'acme/web',
          resolveDesktopStandingGrant(cfg.desktop, 'acme/web'),
        ),
        'acme-work',
      )
      assert.equal(
        resolveDesktopPersona(
          cfg.desktop,
          'other/repo',
          resolveDesktopStandingGrant(cfg.desktop, 'other/repo'),
        ),
        null,
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects denylisted origins, elevated profile tiers, and unknown fields fail-closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-desktop-bad-'))
    const binaryPath = await resolveGladeWorkerBinary({ managedRoot: null })
    try {
      const cases: readonly { readonly name: string; readonly toml: string }[] =
        [
          {
            name: '1password denylist',
            toml: `
[desktop]
mode = "browser"
[[desktop.standing_grants]]
id = "bad-1p"
project = "org/app"
surface = "browser-origin"
allowed_origins = ["https://vault.1password.com"]
`,
          },
          {
            name: 'chrome scheme denylist',
            toml: `
[desktop]
mode = "browser"
[[desktop.standing_grants]]
id = "bad-scheme"
project = "org/app"
surface = "browser-origin"
allowed_origins = ["chrome://settings"]
`,
          },
          {
            name: 'elevated profile tier',
            toml: `
[desktop]
mode = "browser"
[[desktop.standing_grants]]
id = "bad-tier"
project = "org/app"
surface = "browser-origin"
profile_tier = "main-copy"
allowed_origins = ["http://localhost:3000"]
`,
          },
          {
            name: 'unknown field',
            toml: `
[desktop]
mode = "browser"
remote_confirm = true
`,
          },
        ]

      for (const tc of cases) {
        const path = join(dir, `${tc.name.replace(/\s+/g, '-')}.toml`)
        await writeFile(path, tc.toml)
        await assert.rejects(
          loadTargetsConfig(path, { binaryPath }),
          /Invalid|permanently non-grantable|unknown field|not permitted/i,
          `expected fail-closed error for ${tc.name}`,
        )
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('probes disabled, ready, degraded, and invalid desktop states via glade-worker doctor without leaking paths', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-desktop-doc-'))
    const binaryPath = await resolveGladeWorkerBinary({ managedRoot: null })
    try {
      // 1. Disabled when [desktop] is omitted
      const offPath = join(dir, 'off.toml')
      await writeFile(offPath, '')
      const offReport = await runAgentDelegationDoctor({
        binaryPath,
        configPath: offPath,
      })
      assert.equal(offReport.desktop?.status, 'disabled')
      assert.equal(offReport.desktop?.ready, false)
      assert.equal(offReport.desktop?.mode, 'off')
      assert.equal(offReport.desktop?.reason, 'desktop_disabled')

      // 2. Ready with verified @playwright/mcp fixture and branded Chrome
      const readyDir = join(dir, 'ready-fixture')
      const { pkgDir, chromeBin } = await createDesktopFixture({
        root: readyDir,
      })
      const browserPath = join(dir, 'browser.toml')
      const sensitiveRoot = join(dir, 'super-secret-profile-root')
      await writeFile(
        browserPath,
        `
[desktop]
mode = "browser"
confirmation = "local-only"
profile_root = ${JSON.stringify(sensitiveRoot)}

[[desktop.standing_grants]]
id = "dev"
project = "org/app"
surface = "browser-origin"
allowed_origins = ["http://localhost:3000"]
`,
      )

      const readyReport = await runAgentDelegationDoctor({
        binaryPath,
        configPath: browserPath,
        env: {
          ...process.env,
          GLADE_DESKTOP_PACKAGE_DIR: pkgDir,
          GLADE_CHROME_BIN: chromeBin,
        },
      })
      assert.equal(readyReport.configError, null)
      assert.ok(readyReport.desktop)
      assert.equal(readyReport.desktop.ready, true)
      assert.equal(readyReport.desktop.status, 'ready')
      assert.equal(readyReport.desktop.backend?.name, '@playwright/mcp')
      assert.equal(
        readyReport.desktop.backend?.version,
        PINNED_PLAYWRIGHT_MCP_VERSION,
      )
      assert.deepEqual(
        readyReport.desktop.verifiedFeatures,
        REQUIRED_BROWSER_FEATURES,
      )

      const desktopJson = JSON.stringify(readyReport.desktop)
      assert.ok(!desktopJson.includes(sensitiveRoot))
      assert.ok(!desktopJson.includes('super-secret-profile-root'))
      assert.ok(!desktopJson.includes(pkgDir))
      assert.ok(!desktopJson.includes('desktop-pkg'))
      assert.ok(!desktopJson.includes(chromeBin))
      assert.ok(!desktopJson.includes('fake-chrome'))

      const presenceDesktop = toWorkerDesktopPresence(readyReport.desktop)
      assert.deepEqual(presenceDesktop, {
        mode: 'browser',
        ready: true,
        status: 'ready',
        backend: {
          name: '@playwright/mcp',
          version: PINNED_PLAYWRIGHT_MCP_VERSION,
          verifiedFeatures: [...REQUIRED_BROWSER_FEATURES],
        },
        verifiedFeatures: [...REQUIRED_BROWSER_FEATURES],
      })

      // 3. Degraded on unverified @playwright/mcp version
      const unverifiedDir = join(dir, 'unverified-fixture')
      const unverifiedFixture = await createDesktopFixture({
        root: unverifiedDir,
        mcpVersion: '99.0.0-unverified',
      })
      const unverifiedReport = await runAgentDelegationDoctor({
        binaryPath,
        configPath: browserPath,
        env: {
          ...process.env,
          GLADE_DESKTOP_PACKAGE_DIR: unverifiedFixture.pkgDir,
          GLADE_CHROME_BIN: unverifiedFixture.chromeBin,
        },
      })
      assert.equal(unverifiedReport.desktop?.ready, false)
      assert.equal(unverifiedReport.desktop?.status, 'degraded')
      assert.equal(
        unverifiedReport.desktop?.reason,
        'playwright_mcp_version_unverified:99.0.0-unverified',
      )

      // 4. Degraded on missing Chrome
      const noChromeReport = await runAgentDelegationDoctor({
        binaryPath,
        configPath: browserPath,
        env: {
          ...process.env,
          GLADE_DESKTOP_PACKAGE_DIR: pkgDir,
          GLADE_CHROME_BIN: join(dir, 'missing-chrome'),
        },
      })
      assert.equal(noChromeReport.desktop?.ready, false)
      assert.equal(noChromeReport.desktop?.reason, 'branded_chrome_missing')

      // 5. Fail-closed on invalid [desktop] config
      const invalidPath = join(dir, 'invalid.toml')
      await writeFile(
        invalidPath,
        `
[desktop]
mode = "browser"
[[desktop.standing_grants]]
id = "bad"
project = "org/app"
surface = "browser-origin"
allowed_origins = ["https://workbench.localhost"]
`,
      )
      const invalidReport = await runAgentDelegationDoctor({
        binaryPath,
        configPath: invalidPath,
      })
      assert.ok(invalidReport.configError?.includes('workbench.localhost'))
      assert.equal(invalidReport.desktop?.ready, false)
      assert.equal(invalidReport.desktop?.status, 'degraded')
      assert.equal(invalidReport.desktop?.reason, 'desktop_config_invalid')

      // 6. Real workspace `packages/desktop` package passes doctor's static feature probe
      const realDesktopPkgDir = fileURLToPath(
        new URL('../../desktop', import.meta.url),
      )
      const realReport = await runAgentDelegationDoctor({
        binaryPath,
        configPath: browserPath,
        env: {
          ...process.env,
          GLADE_DESKTOP_PACKAGE_DIR: realDesktopPkgDir,
          GLADE_CHROME_BIN: chromeBin,
        },
      })
      assert.equal(realReport.configError, null)
      assert.equal(realReport.desktop?.ready, true)
      assert.equal(realReport.desktop?.status, 'ready')
      assert.equal(realReport.desktop?.backend?.name, '@playwright/mcp')
      assert.equal(
        realReport.desktop?.backend?.version,
        PINNED_PLAYWRIGHT_MCP_VERSION,
      )
      assert.deepEqual(
        realReport.desktop?.verifiedFeatures,
        REQUIRED_BROWSER_FEATURES,
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
