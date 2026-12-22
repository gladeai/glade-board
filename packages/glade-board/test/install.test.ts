import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import {
  classifyRuntimeOrigin,
  compareVersions,
  displayPath,
  ensureManagedInstall,
  fetchLatestReleaseVersion,
  formatStatusUpdateHint,
  isStrictSemver,
  managedInstallStatus,
  PackageManagerManagedError,
  readManagedInstallState,
  resolveManagedInstallPaths,
  resolveTargetVersion,
  upgradeManagedBoard,
} from '../src/install.ts'
import { releasePlatformKey } from '../src/worker-bin.ts'

/**
 * Minimal pure-JS USTAR tar.gz creator (zero external shell/tar dependency) so
 * release-archive tests run deterministically offline on every platform.
 */
function buildTarGz(
  entries: ReadonlyArray<{
    readonly path: string
    readonly content: string | Buffer
    readonly mode?: number
  }>,
): Buffer {
  const blocks: Buffer[] = []
  for (const entry of entries) {
    const body = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, 'utf8')
    const header = Buffer.alloc(512, 0)
    const nameBytes = Buffer.from(entry.path, 'utf8')
    nameBytes.copy(header, 0, 0, Math.min(nameBytes.length, 100))
    const modeOctal = (entry.mode ?? 0o644).toString(8).padStart(7, '0')
    Buffer.from(`${modeOctal}\0`, 'ascii').copy(header, 100)
    Buffer.from('0000000\0', 'ascii').copy(header, 108)
    Buffer.from('0000000\0', 'ascii').copy(header, 116)
    const sizeOctal = body.length.toString(8).padStart(11, '0')
    Buffer.from(`${sizeOctal}\0`, 'ascii').copy(header, 124)
    Buffer.from('00000000000\0', 'ascii').copy(header, 136)
    // Checksum placeholder: 8 spaces
    Buffer.from('        ', 'ascii').copy(header, 148)
    header[156] = '0'.charCodeAt(0)
    Buffer.from('ustar\0', 'ascii').copy(header, 257)
    Buffer.from('00', 'ascii').copy(header, 263)

    let sum = 0
    for (let i = 0; i < 512; i += 1) sum += header[i]!
    const checksumOctal = sum.toString(8).padStart(6, '0')
    Buffer.from(`${checksumOctal}\0 `, 'ascii').copy(header, 148)

    blocks.push(header)
    if (body.length > 0) {
      blocks.push(body)
      const rem = body.length % 512
      if (rem !== 0) {
        blocks.push(Buffer.alloc(512 - rem, 0))
      }
    }
  }
  blocks.push(Buffer.alloc(1024, 0))
  return gzipSync(Buffer.concat(blocks))
}

async function createFakeReleaseFixture(
  releaseBaseDir: string,
  version: string,
  platform: string,
  opts: { readonly corruptChecksum?: boolean } = {},
): Promise<{ readonly archiveName: string; readonly releaseBaseUrl: string }> {
  const versionDir = join(releaseBaseDir, `v${version}`)
  await mkdir(versionDir, { recursive: true })
  const archiveName = `glade-board-v${version}-${platform}.tar.gz`
  const archiveBytes = buildTarGz([
    {
      path: 'bin/glade-board',
      content: `#!/bin/sh\necho "glade-board ${version}"\n`,
      mode: 0o755,
    },
    {
      path: 'runtime/node',
      content: '#!/bin/sh\necho "v24.24.0"\n',
      mode: 0o755,
    },
    {
      path: 'runtime/cli.mjs',
      content: `console.log("glade-board ${version}")\n`,
      mode: 0o644,
    },
  ])
  await writeFile(join(versionDir, archiveName), archiveBytes)
  const sha = opts.corruptChecksum
    ? '0'.repeat(64)
    : createHash('sha256').update(archiveBytes).digest('hex')
  await writeFile(
    join(versionDir, 'SHA256SUMS'),
    `${sha}  ${archiveName}\n`,
    'utf8',
  )
  await writeFile(
    join(releaseBaseDir, 'latest.json'),
    JSON.stringify({ tag_name: `v${version}` }),
    'utf8',
  )
  return {
    archiveName,
    releaseBaseUrl: pathToFileURL(releaseBaseDir).href,
  }
}

function testUnixPlatform(): string {
  const host = releasePlatformKey(process.platform, process.arch)
  if (host && !host.startsWith('win32-')) return host
  return 'linux-x64'
}

describe('managed install helpers (Rust GitHub Releases model)', () => {
  it('validates strict semver and compares versions accurately', () => {
    assert.equal(isStrictSemver('0.4.0'), true)
    assert.equal(isStrictSemver('1.12.3'), true)
    assert.equal(isStrictSemver('v0.4.0'), false)
    assert.equal(isStrictSemver('0.4.0-beta.1'), false)
    assert.equal(isStrictSemver('latest'), false)
    assert.equal(compareVersions('0.5.0', '0.4.9') > 0, true)
    assert.equal(compareVersions('0.4.0', '0.4.0'), 0)
    assert.equal(compareVersions('0.4.0', '0.5.0') < 0, true)
  })

  it('classifies runtime origin and formats update hints for managed and package-manager installs', () => {
    const paths = resolveManagedInstallPaths('/tmp/gb-home', {
      launcherDir: '/tmp/gb-bin',
    })
    assert.equal(
      classifyRuntimeOrigin(
        '/tmp/gb-home/versions/0.5.0/runtime/dist/cli.js',
        paths,
      ),
      'managed',
    )
    assert.equal(
      classifyRuntimeOrigin('/tmp/_npx/abc/node_modules/cli.js', paths),
      'npx',
    )
    assert.equal(
      classifyRuntimeOrigin('/repo/packages/glade-board/dist/cli.js', paths),
      'checkout',
    )
    assert.equal(classifyRuntimeOrigin('/opt/other/cli.js', paths), 'external')

    assert.equal(
      formatStatusUpdateHint({
        currentVersion: '0.4.0',
        latestVersion: '0.5.0',
        origin: 'managed',
      }),
      '0.4.0 → 0.5.0 available (glade-board update)',
    )
    assert.equal(
      formatStatusUpdateHint({
        currentVersion: '0.4.0',
        latestVersion: '0.5.0',
        origin: 'package-manager',
        upgradeHint: 'brew upgrade glade-board',
      }),
      '0.4.0 → 0.5.0 available (brew upgrade glade-board)',
    )
    assert.equal(
      formatStatusUpdateHint({
        currentVersion: '0.5.0',
        latestVersion: '0.5.0',
      }),
      undefined,
    )
    assert.equal(
      displayPath('/srv/demo-user/.glade-board', '/srv/demo-user'),
      '~/.glade-board',
    )
  })

  it('resolves target version via explicit semver or offline latest.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-install-latest-'))
    try {
      const platform = testUnixPlatform()
      const { releaseBaseUrl } = await createFakeReleaseFixture(
        dir,
        '0.7.2',
        platform,
      )
      assert.equal(await resolveTargetVersion({ requested: '0.6.1' }), '0.6.1')
      await assert.rejects(
        () => resolveTargetVersion({ requested: 'latest' }),
        /Invalid version/,
      )
      assert.equal(await fetchLatestReleaseVersion({ releaseBaseUrl }), '0.7.2')
      assert.equal(await resolveTargetVersion({ releaseBaseUrl }), '0.7.2')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('installs, verifies SHA-256, guards downgrades, prunes old versions keeping 3 newest, and preserves targets.toml', async () => {
    const base = await mkdtemp(join(tmpdir(), 'glade-install-e2e-'))
    const rootDir = join(base, 'home')
    const launcherDir = join(base, 'bin')
    const releasesDir = join(base, 'releases')
    const platform = testUnixPlatform()

    try {
      await mkdir(rootDir, { recursive: true })
      const targetsFile = join(rootDir, 'targets.toml')
      await writeFile(targetsFile, '[board]\nname = "Studio"\n', 'utf8')

      const r1 = await createFakeReleaseFixture(releasesDir, '0.5.0', platform)
      const before = await managedInstallStatus({
        rootDir,
        launcherDir,
        platform,
      })
      assert.equal(before.active, null)
      assert.equal(before.origin, 'managed')

      // Initial install
      const first = await upgradeManagedBoard({
        rootDir,
        launcherDir,
        requestedVersion: '0.5.0',
        releaseBaseUrl: r1.releaseBaseUrl,
        platform,
      })
      assert.equal(first.changed, true)
      assert.equal(first.version, '0.5.0')
      assert.equal(first.origin, 'managed')

      const paths = resolveManagedInstallPaths(rootDir, { launcherDir })
      const state1 = await readManagedInstallState(paths)
      assert.equal(state1?.version, '0.5.0')
      assert.equal(state1?.origin, 'managed')
      assert.equal(
        await readFile(targetsFile, 'utf8'),
        '[board]\nname = "Studio"\n',
      )

      // Idempotent re-run on same version
      const same = await upgradeManagedBoard({
        rootDir,
        launcherDir,
        requestedVersion: '0.5.0',
        releaseBaseUrl: r1.releaseBaseUrl,
        platform,
      })
      assert.equal(same.changed, false)
      assert.equal(same.version, '0.5.0')

      // Corrupt SHA-256 fails strictly without altering current.json
      await createFakeReleaseFixture(releasesDir, '0.5.1', platform, {
        corruptChecksum: true,
      })
      await assert.rejects(
        () =>
          upgradeManagedBoard({
            rootDir,
            launcherDir,
            requestedVersion: '0.5.1',
            releaseBaseUrl: r1.releaseBaseUrl,
            platform,
          }),
        /SHA-256 mismatch/i,
      )
      assert.equal((await readManagedInstallState(paths))?.version, '0.5.0')

      // Install 3 more versions -> total 4 installed -> oldest pruned (keeps 3 newest)
      await createFakeReleaseFixture(releasesDir, '0.5.2', platform)
      await createFakeReleaseFixture(releasesDir, '0.5.3', platform)
      await createFakeReleaseFixture(releasesDir, '0.5.4', platform)

      await upgradeManagedBoard({
        rootDir,
        launcherDir,
        requestedVersion: '0.5.2',
        releaseBaseUrl: r1.releaseBaseUrl,
        platform,
      })
      await upgradeManagedBoard({
        rootDir,
        launcherDir,
        requestedVersion: '0.5.3',
        releaseBaseUrl: r1.releaseBaseUrl,
        platform,
      })
      const fourth = await upgradeManagedBoard({
        rootDir,
        launcherDir,
        requestedVersion: '0.5.4',
        releaseBaseUrl: r1.releaseBaseUrl,
        platform,
      })
      assert.deepEqual(fourth.pruned, ['0.5.0'])
      const remaining = (await readdir(paths.versionsDir)).sort()
      assert.deepEqual(remaining, ['0.5.2', '0.5.3', '0.5.4'])

      // Downgrade refused unless --allow-downgrade is set
      await assert.rejects(
        () =>
          upgradeManagedBoard({
            rootDir,
            launcherDir,
            requestedVersion: '0.5.2',
            releaseBaseUrl: r1.releaseBaseUrl,
            platform,
          }),
        /downgrade/i,
      )
      const downgraded = await upgradeManagedBoard({
        rootDir,
        launcherDir,
        requestedVersion: '0.5.2',
        allowDowngrade: true,
        releaseBaseUrl: r1.releaseBaseUrl,
        platform,
      })
      assert.equal(downgraded.changed, true)
      assert.equal(downgraded.version, '0.5.2')
      assert.equal(downgraded.reusedExisting, true)

      // ensureManagedInstall upgrades when below minimumVersion
      const ensured = await ensureManagedInstall({
        rootDir,
        launcherDir,
        minimumVersion: '0.5.4',
        releaseBaseUrl: r1.releaseBaseUrl,
        platform,
      })
      assert.equal(ensured.ensured, true)
      assert.equal(ensured.version, '0.5.4')
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('refuses self-mutation and throws PackageManagerManagedError when install origin is package-manager', async () => {
    const base = await mkdtemp(join(tmpdir(), 'glade-install-pm-'))
    const rootDir = join(base, 'home')
    const launcherDir = join(base, 'bin')
    const releasesDir = join(base, 'releases')
    const platform = testUnixPlatform()
    try {
      const { releaseBaseUrl } = await createFakeReleaseFixture(
        releasesDir,
        '0.6.0',
        platform,
      )
      const status = await managedInstallStatus({
        rootDir,
        launcherDir,
        platform,
        origin: 'package-manager',
        packageManager: 'homebrew',
        upgradeHint: 'brew upgrade glade-board',
      })
      assert.equal(status.origin, 'package-manager')
      assert.equal(status.packageManager, 'homebrew')
      assert.equal(status.upgradeHint, 'brew upgrade glade-board')

      await assert.rejects(
        () =>
          upgradeManagedBoard({
            rootDir,
            launcherDir,
            requestedVersion: '0.6.0',
            releaseBaseUrl,
            platform,
            origin: 'package-manager',
            packageManager: 'homebrew',
            upgradeHint: 'brew upgrade glade-board',
          }),
        (err) =>
          err instanceof PackageManagerManagedError &&
          err.code === 'package_manager_managed' &&
          err.packageManager === 'homebrew' &&
          err.upgradeHint === 'brew upgrade glade-board',
      )
    } finally {
      await rm(base, { recursive: true, force: true })
    }
  })

  it('keeps install.ps1 pure ASCII without a UTF-8 BOM or BOM-writing Set-Content -Encoding UTF8', async () => {
    const repoRoot = join(import.meta.dirname, '..', '..', '..')
    const bytes = await readFile(join(repoRoot, 'install.ps1'))
    assert.equal(
      bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
      false,
      'install.ps1 must not start with a UTF-8 BOM (breaks Windows PowerShell 5.1 irm | iex)',
    )
    for (let i = 0; i < bytes.length; i++) {
      assert.ok(
        bytes[i]! < 0x80,
        `install.ps1 must stay pure ASCII for Windows PowerShell 5.1 compatibility (found 0x${bytes[i]!.toString(16)} at byte ${i})`,
      )
    }
    const text = bytes.toString('utf8')
    assert.equal(
      /Set-Content[^\n]*-Encoding\s+UTF8/i.test(text),
      false,
      'install.ps1 must not use Set-Content -Encoding UTF8 (writes a UTF-8 BOM in Windows PowerShell 5.1 that breaks serde_json)',
    )
  })
})
