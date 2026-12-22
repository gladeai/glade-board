import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { board as createBoard } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { publishWorkerPresence, readWorkerPresence } from '../src/presence.ts'
import { buildMacLaunchdPlist } from '../src/service.ts'
import {
  addProjectPolicy,
  alignTargetsToml,
  initTargetsToml,
  parseDelegateCliArgs,
  parseGitRemoteProject,
  resolveProjectAddArgs,
  setBoardConnection,
} from '../src/setup.ts'
import { isScrubbedEnvKey, sanitizedEnv } from '../src/subprocess.ts'
import {
  classifyTargetDomain,
  loadTargetsConfig,
  resolveColleagueViaWorker,
} from '../src/targets.ts'
import { renderBoardSummary } from '../src/ui.ts'
import {
  findWorkerBinarySync,
  platformPackageName,
  workerBinaryFilename,
} from '../src/worker-bin.ts'

describe('one-command setup primitives', () => {
  it('maps OS/arch to expected lockstep npm platform packages and binary filenames', () => {
    assert.equal(
      platformPackageName('darwin', 'arm64'),
      '@gladeai/glade-board-darwin-arm64',
    )
    assert.equal(
      platformPackageName('darwin', 'x64'),
      '@gladeai/glade-board-darwin-x64',
    )
    assert.equal(
      platformPackageName('linux', 'x64'),
      '@gladeai/glade-board-linux-x64',
    )
    assert.equal(
      platformPackageName('win32', 'x64'),
      '@gladeai/glade-board-win32-x64',
    )
    assert.equal(
      platformPackageName('win32', 'arm64'),
      '@gladeai/glade-board-win32-arm64',
    )
    assert.equal(platformPackageName('freebsd', 'x64'), null)
    assert.equal(workerBinaryFilename('win32'), 'glade-worker.exe')
    assert.equal(workerBinaryFilename('darwin'), 'glade-worker')
    assert.equal(workerBinaryFilename('linux'), 'glade-worker')
  })

  it('persists [board] team in targets.toml cleanly and parses it back', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-board-conn-'))
    const configPath = join(dir, 'targets.toml')
    try {
      await initTargetsToml({ configPath })
      await setBoardConnection({ configPath, team: 'example-team' })
      const parsed = await loadTargetsConfig(configPath)
      assert.deepEqual(parsed.board, { team: 'example-team' })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('parses a name-only board and keeps the name and connection across setup updates', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-board-name-'))
    const configPath = join(dir, 'targets.toml')
    const readBoard = async () => (await loadTargetsConfig(configPath)).board
    try {
      await setBoardConnection({ configPath, name: 'Office PC' })
      assert.equal((await readBoard())?.name, 'Office PC')
      await setBoardConnection({ configPath, url: 'http://localhost:4090' })
      await setBoardConnection({ configPath, name: 'Desktop' })
      assert.deepEqual(await readBoard(), {
        name: 'Desktop',
        url: 'http://localhost:4090',
      })
      await setBoardConnection({ configPath, team: 'new-team' })
      assert.deepEqual(await readBoard(), {
        name: 'Desktop',
        team: 'new-team',
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('round-trips named and legacy worker presence under their stable IDs', async () => {
    const board = createBoard({ backend: local({ memory: true }) })
    const worker = {
      schemaVersion: 1 as const,
      machineId: 'win:Office',
      platform: 'win32',
      updatedAt: new Date().toISOString(),
      targets: [],
    }
    await publishWorkerPresence(board, worker)
    await publishWorkerPresence(board, {
      ...worker,
      machineId: 'win:Mobile',
      machineName: 'Laptop',
    })
    const workers = await readWorkerPresence(board)
    assert.deepEqual(workers.map((w) => [w.machineId, w.machineName]).sort(), [
      ['win:Mobile', 'Laptop'],
      ['win:Office', undefined],
    ])
  })

  it('renders a valid macOS LaunchAgent plist for remote or local mode', () => {
    const plist = buildMacLaunchdPlist({
      nodePath: '/usr/local/bin/node',
      configPath: '/tmp/work & home/targets.toml',
      cliPath: '/opt/glade-board/cli.js',
      remote: true,
      stdoutLog: '/tmp/out.log',
      stderrLog: '/tmp/err.log',
      pathEnv: '/usr/local/bin:/usr/bin',
      homeDir: '/tmp/home',
      workingDir: '/tmp/home',
    })
    assert.ok(plist.includes('work &amp; home/targets.toml'))
    assert.match(plist, /<string>--remote<\/string>/)
    assert.match(plist, /<string>com\.gladeai\.glade-board<\/string>/)

    const managedPlist = buildMacLaunchdPlist({
      nodePath: '/usr/local/bin/node',
      cliPath: '/opt/glade-board/cli.js',
      launcherPath: '/tmp/home/.local/bin/glade-board',
      gladeBoardHome: '/tmp/custom & board',
      remote: true,
      stdoutLog: '/tmp/out.log',
      stderrLog: '/tmp/err.log',
      pathEnv: '/usr/local/bin:/usr/bin',
      homeDir: '/tmp/home',
      workingDir: '/tmp/home',
    })
    assert.match(
      managedPlist,
      /<key>ProgramArguments<\/key>\s*<array>\s*<string>\/tmp\/home\/\.local\/bin\/glade-board<\/string>\s*<string>up<\/string>\s*<string>--remote<\/string>\s*<\/array>/,
    )
    assert.doesNotMatch(managedPlist, /\/opt\/glade-board\/cli\.js/)
    assert.ok(
      managedPlist.includes(
        '<key>GLADE_BOARD_HOME</key>\n    <string>/tmp/custom &amp; board</string>',
      ),
    )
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
      const parsed = await loadTargetsConfig(configPath)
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
      updates: ['Installed @gladeai/glade-board 0.1.0'],
      columns: 80,
      color: false,
    })
    assert.match(wide, /Work\s+reviewer\s+\(Mac\)/)
    assert.match(wide, /Personal\s+claude\s+\(Windows\)/)
    assert.doesNotMatch(wide, /Needs attention/)
    assert.match(wide, /Login service running locally \(Windows\)/)
    assert.match(wide, /Installed @gladeai\/glade-board 0\.1\.0/)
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

  it('fits a multi-Windows colleague row at 96 columns and preserves full IDs in verbose output', () => {
    const targets = [
      {
        name: 'work-senior-application-architecture-reviewer',
        backend: 'ahp',
        ready: true,
        status: 'ready' as const,
      },
    ]
    const options = {
      mode: 'setup' as const,
      boardLabel: 'connected',
      inspectorUrl: 'http://localhost',
      workers: [
        { machineId: 'win:Office.local', platform: 'win32', targets },
        {
          machineId: 'win:NB1234',
          machineName: 'Travel Laptop',
          platform: 'win32',
          targets,
        },
      ],
      thisMachineId: 'win:Office.local',
      serviceLabel: 'Service installed',
      columns: 96,
      color: false,
    }
    const summary = renderBoardSummary(options)
    assert.match(
      summary,
      /Work +senior-application-architecture-reviewer +\(Office, Travel Laptop\)/,
    )
    assert.match(summary, /Service installed \(Office\)/)
    assert.doesNotMatch(summary, /win:/)
    const verbose = renderBoardSummary({ ...options, verbose: true })
    assert.match(verbose, /win:Office\.local/)
    assert.match(verbose, /win:NB1234/)
    const unnamed = renderBoardSummary({
      ...options,
      workers: options.workers.map((w) => ({ ...w, machineName: undefined })),
    })
    assert.match(unnamed, /\(Office, NB1234\)/)
    const duplicates = renderBoardSummary({
      ...options,
      workers: options.workers.map((w) => ({ ...w, machineName: 'Desktop' })),
    })
    assert.match(duplicates, /win:Office\.local/)
    assert.match(duplicates, /win:NB1234/)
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

  it('parses SSH, HTTPS, and ssh:// Git remote URLs into org/repo', () => {
    assert.equal(
      parseGitRemoteProject('git@github.com:gladeai/agent-plugins.git'),
      'gladeai/agent-plugins',
    )
    assert.equal(
      parseGitRemoteProject('https://github.com/example/app.git'),
      'example/app',
    )
    assert.equal(
      parseGitRemoteProject('https://github.com/example/app/'),
      'example/app',
    )
    assert.equal(
      parseGitRemoteProject('ssh://git@github.com/acme/tools.git'),
      'acme/tools',
    )
    assert.equal(parseGitRemoteProject('/local/bare/repo'), undefined)
  })

  it('resolves zero-flag project add from Git origin and Board-synced billing policy', () => {
    const git = { repoRoot: '/projects/app', project: 'example/app' }

    // Machine 1: `--personal` shorthand infers org/repo + workspace from git.
    const first = resolveProjectAddArgs({
      personalFlag: true,
      detectedGit: git,
    })
    assert.equal(first.ok, true)
    if (first.ok) {
      assert.equal(first.pattern, 'example/app')
      assert.equal(first.workspace, '/projects/app')
      assert.deepEqual(first.allowedDomains, ['personal'])
      assert.equal(first.preferDomain, 'personal')
      assert.equal(first.billingSource, 'flags')
      assert.equal(first.shouldSyncPolicy, true)
    }

    // Machine 2: zero flags inherits billing policy from Board and records local workspace.
    const second = resolveProjectAddArgs({
      detectedGit: { repoRoot: 'C:\\projects\\app', project: 'example/app' },
      boardPolicies: [
        {
          pattern: 'example/*',
          allowedDomains: ['personal', 'work'],
          preferDomain: 'personal',
        },
      ],
    })
    assert.equal(second.ok, true)
    if (second.ok) {
      assert.equal(second.pattern, 'example/app')
      assert.equal(second.workspace, 'C:\\projects\\app')
      assert.deepEqual(second.allowedDomains, ['personal', 'work'])
      assert.equal(second.preferDomain, 'personal')
      assert.equal(second.billingSource, 'board')
      assert.equal(second.shouldSyncPolicy, false)
    }

    // Explicit wildcard pattern never attaches a single repo's workspace path automatically.
    const wildcard = resolveProjectAddArgs({
      explicitPattern: 'example/*',
      workFlag: true,
      detectedGit: git,
    })
    assert.equal(wildcard.ok, true)
    if (wildcard.ok) {
      assert.equal(wildcard.workspace, undefined)
      assert.deepEqual(wildcard.allowedDomains, ['work'])
    }

    // No policy yet and no flags asks for domain choice instead of silently defaulting to work.
    const unknown = resolveProjectAddArgs({ detectedGit: git })
    assert.equal(unknown.ok, false)
    if (!unknown.ok) {
      assert.equal(unknown.needsDomainChoice, true)
      assert.equal(unknown.pattern, 'example/app')
    }
  })

  it('preserves existing publish policy when updating a project entry with addProjectPolicy', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-board-proj-'))
    const configPath = join(dir, 'targets.toml')
    try {
      const { writeFile } = await import('node:fs/promises')
      await writeFile(
        configPath,
        `[projects."example/app"]
allowed_domains = ["personal"]
prefer_domain = "personal"
publish = "never"
`,
      )
      await addProjectPolicy({
        configPath,
        pattern: 'example/app',
        allowedDomains: ['personal'],
        preferDomain: 'personal',
        workspace: '/projects/app',
      })
      const parsed = await loadTargetsConfig(configPath)
      assert.deepEqual(parsed.projects[0], {
        pattern: 'example/app',
        allowedDomains: ['personal'],
        preferDomain: 'personal',
        workspace: '/projects/app',
        publish: 'never',
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('parses both positional shorthand and explicit flags in parseDelegateCliArgs', () => {
    assert.deepEqual(
      parseDelegateCliArgs(
        [
          'personal-codex',
          'Check Windows path edge cases',
          '--workspace-mode',
          'none',
        ],
        'example/app',
      ),
      {
        project: 'example/app',
        colleague: 'personal-codex',
        summary: 'Check Windows path edge cases',
        summaryFile: undefined,
      },
    )
    assert.deepEqual(
      parseDelegateCliArgs(
        [
          '--project',
          'acme/api',
          '--colleague',
          'reviewer',
          '--summary-file',
          'brief.txt',
        ],
        'example/app',
      ),
      {
        project: 'acme/api',
        colleague: 'reviewer',
        summary: undefined,
        summaryFile: 'brief.txt',
      },
    )
    assert.deepEqual(
      parseDelegateCliArgs(
        [
          'personal-codex',
          'Ship the dirty patch',
          '--dirty',
          '--tracked-only',
          '--repo',
          '/srv/demo-repo',
        ],
        'example/app',
      ),
      {
        project: 'example/app',
        colleague: 'personal-codex',
        summary: 'Ship the dirty patch',
        summaryFile: undefined,
      },
    )
  })

  it('delegates loadTargetsConfig, resolveColleagueViaWorker, and env scrubbing consistently with glade-worker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-board-rust-bridge-'))
    const configPath = join(dir, 'targets.toml')
    try {
      const workerBin = findWorkerBinarySync()
      assert.ok(workerBin, 'expected freshly built glade-worker binary')

      await initTargetsToml({ configPath })
      await addProjectPolicy({
        configPath,
        pattern: 'acme/widget',
        allowedDomains: ['personal', 'work'],
        preferDomain: 'personal',
        publish: 'never',
        defaultColleague: 'personal-claude',
        allowedColleagues: ['personal-claude'],
      })

      const loaded = await loadTargetsConfig(configPath)
      const proj = loaded.projects.find((p) => p.pattern === 'acme/widget')
      assert.equal(proj?.publish, 'never')
      assert.equal(proj?.defaultColleague, 'personal-claude')
      assert.deepEqual(proj?.allowedColleagues, ['personal-claude'])

      const okRes = await resolveColleagueViaWorker({
        configPath,
        project: 'acme/widget',
        colleague: 'reviewer',
      })
      assert.equal(okRes.ok, true)
      if (okRes.ok) {
        assert.equal(okRes.targetName, 'personal-claude')
        assert.equal(okRes.resolvedViaAlias, true)
        assert.equal(okRes.domain, 'personal')
      }

      const deniedRes = await resolveColleagueViaWorker({
        configPath,
        project: 'acme/widget',
        colleague: 'personal-gemini',
      })
      assert.equal(deniedRes.ok, false)
      if (!deniedRes.ok) {
        assert.equal(deniedRes.code, 'domain_not_allowed')
      }

      // Unified env scrubbing matches Rust env.rs prefixes & keys
      assert.equal(isScrubbedEnvKey('AGY_LLM_GATEWAY_URL'), true)
      assert.equal(isScrubbedEnvKey('openai_api_key'), true)
      assert.equal(isScrubbedEnvKey('ANTHROPIC_CUSTOM_HEADER'), true)
      assert.equal(isScrubbedEnvKey('GEMINI_API_KEY'), true)
      assert.equal(isScrubbedEnvKey('GOOGLE_API_KEY'), true)
      assert.equal(isScrubbedEnvKey('PATH'), false)

      const prevGw = process.env.AGY_LLM_GATEWAY_URL
      process.env.AGY_LLM_GATEWAY_URL = 'https://gw.invalid'
      try {
        const clean = sanitizedEnv()
        assert.equal(clean.AGY_LLM_GATEWAY_URL, undefined)
      } finally {
        if (prevGw === undefined) delete process.env.AGY_LLM_GATEWAY_URL
        else process.env.AGY_LLM_GATEWAY_URL = prevGw
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
