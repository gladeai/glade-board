import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { parseSha256Sums, platformReleaseAsset } from '../src/provision.ts'
import { buildMacLaunchdPlist } from '../src/service.ts'
import {
  alignTargetsToml,
  initTargetsToml,
  setBoardConnection,
} from '../src/setup.ts'
import { classifyTargetDomain, parseTargetsConfig } from '../src/targets.ts'
import { renderBoardSummary } from '../src/ui.ts'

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

  it('automatically aligns legacy personal target names and adds canonical aliases', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-board-align-'))
    const configPath = join(dir, 'targets.toml')
    try {
      const { writeFile } = await import('node:fs/promises')
      await writeFile(
        configPath,
        `[targets.legacy-claude]
backend = "claude"
model = "claude-opus-4-6"

[targets.personal-old]
backend = "google"
model = "gemini-2.5-pro"
`,
      )
      const res = await alignTargetsToml({ configPath })
      assert.equal(res.changed, true)
      assert.deepEqual(res.renames, [
        { from: 'legacy-claude', to: 'personal-claude' },
        { from: 'personal-old', to: 'personal-gemini' },
      ])
      const parsed = parseTargetsConfig(await readFile(configPath, 'utf8'))
      assert.deepEqual(parsed.targets.map((t) => t.name).sort(), [
        'personal-claude',
        'personal-gemini',
      ])
      assert.ok(parsed.aliases.some((a) => a.alias === 'claude'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('renders responsive Work/Personal colleague summary across narrow and wide terminals', () => {
    const workers = [
      {
        machineId: 'mac:Studio',
        platform: 'darwin',
        targets: [
          {
            name: 'work-reviewer',
            backend: 'ahp',
            domain: 'work',
            ready: true,
            status: 'ready' as const,
          },
          {
            name: 'personal-claude',
            backend: 'claude',
            domain: 'personal',
            ready: false,
            status: 'degraded' as const,
            reason: 'auth_method_mismatch:expected=claude.ai',
          },
        ],
      },
      {
        machineId: 'win:Laptop',
        platform: 'win32',
        targets: [
          {
            name: 'personal-claude',
            backend: 'claude',
            domain: 'personal',
            ready: true,
            status: 'ready' as const,
          },
        ],
      },
    ]

    const wide = renderBoardSummary({
      mode: 'setup',
      boardLabel: 'connected to demo-team',
      inspectorUrl: 'https://vercel.com/demo-team/~/board',
      workers,
      thisMachineId: 'win:Laptop',
      serviceLabel: 'Login service running locally',
      updates: ['Downloaded agent-delegation v0.4.3'],
      columns: 80,
      color: false,
    })
    assert.match(wide, /Work\s+reviewer\s+\(Mac\)/)
    assert.match(wide, /Personal\s+claude\s+\(Windows\)/)
    assert.doesNotMatch(wide, /Needs attention/)
    assert.match(wide, /Login service running locally \(Windows\)/)
    assert.match(wide, /Downloaded agent-delegation v0\.4\.3/)
    assert.ok(wide.endsWith('\n\n'))

    const narrow = renderBoardSummary({
      mode: 'status',
      boardLabel: 'connected to demo-team-with-long-name',
      inspectorUrl: 'https://vercel.com/demo-team/~/board',
      workers,
      columns: 44,
      color: false,
    })
    // Wrapped header must complete before the intact URL appears.
    assert.ok(
      narrow.indexOf('demo-team-with-long-name') <
        narrow.indexOf('https://vercel.com/demo-team/~/board'),
    )
    assert.match(narrow, /reviewer\s+\(Mac\)/)
    assert.match(narrow, /claude\s+\(Windows\)/)
  })

  it('classifies explicit billing domain ahead of name prefix consistently across routing and UI', () => {
    assert.equal(
      classifyTargetDomain({ name: 'work-example', domain: 'personal' }),
      'personal',
    )
    assert.equal(
      classifyTargetDomain({ name: 'personal-example', domain: 'work' }),
      'work',
    )
    assert.equal(classifyTargetDomain({ name: 'work-astra' }), 'work')
    assert.equal(classifyTargetDomain({ name: 'personal-claude' }), 'personal')
    assert.equal(classifyTargetDomain({ name: 'custom-bot' }), undefined)

    const summary = renderBoardSummary({
      mode: 'status',
      boardLabel: 'connected to demo-team',
      inspectorUrl: 'https://vercel.com/demo-team/~/board',
      workers: [
        {
          machineId: 'mac:Studio',
          platform: 'darwin',
          targets: [
            {
              name: 'work-example',
              backend: 'claude',
              domain: 'personal',
              ready: true,
              status: 'ready',
            },
          ],
        },
      ],
      columns: 80,
      color: false,
    })
    assert.doesNotMatch(summary, /\bWork\b/)
    assert.match(summary, /Personal\s+work-example\s+\(Mac\)/)
  })
})
