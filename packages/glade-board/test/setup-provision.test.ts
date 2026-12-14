import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { parseSha256Sums, platformReleaseAsset } from '../src/provision.ts'
import { buildMacLaunchdPlist } from '../src/service.ts'
import { initTargetsToml, setBoardConnection } from '../src/setup.ts'
import { parseTargetsConfig } from '../src/targets.ts'

describe('one-command setup primitives', () => {
  it('maps OS/arch to expected agent-delegation release assets and parses SHA256SUMS', () => {
    assert.equal(
      platformReleaseAsset('darwin', 'arm64'),
      'agent-delegation-macos-arm64.tar.gz',
    )
    assert.equal(
      platformReleaseAsset('win32', 'x64'),
      'agent-delegation-windows-x64.zip',
    )
    assert.equal(
      platformReleaseAsset('win32', 'arm64'),
      'agent-delegation-windows-x64.zip',
    )
    assert.equal(
      platformReleaseAsset('linux', 'x64'),
      'agent-delegation-linux-x64.tar.gz',
    )
    const sums = `
0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  agent-delegation-windows-x64.zip
fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210 *agent-delegation-macos-arm64.tar.gz
`
    assert.equal(
      parseSha256Sums(sums, 'agent-delegation-windows-x64.zip'),
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    )
    assert.equal(
      parseSha256Sums(sums, 'agent-delegation-macos-arm64.tar.gz'),
      'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    )
  })

  it('persists [board] team in targets.toml cleanly and parses it back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-board-conn-'))
    const configPath = join(dir, 'targets.toml')
    try {
      await initTargetsToml({ configPath })
      await setBoardConnection({ configPath, team: 'example-team' })
      const parsed = parseTargetsConfig(await readFile(configPath, 'utf8'))
      assert.deepEqual(parsed.board, { team: 'example-team', url: undefined })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('renders a valid macOS LaunchAgent plist for remote or local mode', () => {
    const plist = buildMacLaunchdPlist({
      nodePath: '/usr/local/bin/node',
      cliPath: '/opt/glade-board/cli.js',
      remote: true,
      stdoutLog: '/tmp/out.log',
      stderrLog: '/tmp/err.log',
      pathEnv: '/usr/local/bin:/usr/bin',
      homeDir: '/tmp/home',
      workingDir: '/tmp/home',
    })
    assert.match(plist, /<string>--remote<\/string>/)
    assert.match(plist, /<string>com\.gladeai\.glade-board<\/string>/)
  })
})
