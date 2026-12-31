import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Board } from '@vercel/board'
import {
  installWindowsBoardService,
  restartBoardService,
  syncBoardServiceRegistration,
} from '../src/service.ts'
import { initTargetsToml, seedBoardProjectPolicies } from '../src/setup.ts'
import {
  buildWindowsCmdInvocation,
  quoteWindowsCmdArg,
  runSubprocess,
} from '../src/subprocess.ts'
import { loadTargetsConfig, resolveColleagueViaWorker } from '../src/targets.ts'
import { resolveGladeWorkerBinary } from '../src/worker-bin.ts'

async function fixture(t: TestContext) {
  const rootDir = await mkdtemp(join(tmpdir(), "Board's test & "))
  t.after(() => rm(rootDir, { recursive: true, force: true }))
  return { rootDir, startupDir: join(rootDir, 'Startup'), remote: true }
}

it('migrates the Startup launcher to a limited, interactive task backed by native glade-worker run-supervisor', async (t) => {
  const opts = await fixture(t)
  const legacy = join(opts.startupDir, 'glade-board.vbs')
  await mkdir(opts.startupDir)
  await writeFile(legacy, 'old')
  const scripts: string[] = []
  const configPath = join(opts.rootDir, 'targets.toml')
  const service = await installWindowsBoardService(
    { ...opts, configPath },
    async (script) => {
      scripts.push(script)
      return scripts.length === 2 ? 'Running' : ''
    },
  )
  assert.equal(service.label, 'Scheduled Task running')
  await assert.rejects(access(legacy), { code: 'ENOENT' })
  await assert.rejects(access(join(opts.rootDir, 'supervisor.vbs')), {
    code: 'ENOENT',
  })

  const manifest = JSON.parse(
    await readFile(join(opts.rootDir, 'service.json'), 'utf8'),
  ) as {
    version: number
    kind: string
    rootDir: string
    configPath?: string
    remote: boolean
  }
  assert.equal(manifest.version, 2)
  assert.equal(manifest.kind, 'native-supervisor')
  assert.equal(manifest.rootDir, opts.rootDir)
  assert.equal(manifest.configPath, configPath)
  assert.equal(manifest.remote, true)

  assert.equal(scripts.length, 2)
  const [registration, restart] = scripts as [string, string]
  assert.ok(registration.includes('service run-supervisor'))
  assert.ok(!registration.includes('wscript.exe'))
  for (const setting of [
    '$user = "$env:USERDOMAIN\\$env:USERNAME"',
    '-AtLogOn -User $user',
    '-UserId $user -LogonType Interactive -RunLevel Limited',
    '-AllowStartIfOnBatteries -DontStopIfGoingOnBatteries',
    '-RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)',
    '-ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances IgnoreNew',
    "Register-ScheduledTask -TaskName 'GladeBoardSupervisor'",
  ])
    assert.ok(registration.includes(setting), setting)
  assert.match(
    restart,
    /Stop-ScheduledTask.*Get-CimInstance.*glade-worker\.exe.*run-supervisor.*Stop-Process.*Start-ScheduledTask.*Get-ScheduledTask/s,
  )
})

it('migrates legacy npx-based service.json onto launcherPath on restart and skips migration thereafter', async (t) => {
  const opts = await fixture(t)
  const managedLauncher = join(opts.rootDir, 'bin', 'glade-board.cmd')
  const scripts: string[] = []
  const runPs = async (script: string) => {
    scripts.push(script)
    return 'Running'
  }
  // 1. Install native supervisor without a launcherPath first.
  await installWindowsBoardService(opts, runPs)
  const initialManifest = JSON.parse(
    await readFile(join(opts.rootDir, 'service.json'), 'utf8'),
  ) as { launcherPath?: string }
  assert.equal(initialManifest.launcherPath, undefined)

  // 2. restartBoardService with launcherPath should migrate service.json and re-register task.
  scripts.length = 0
  const restarted = await restartBoardService({
    rootDir: opts.rootDir,
    launcherPath: managedLauncher,
    platform: 'win32',
    runPowerShell: runPs,
  })
  assert.equal(restarted.restarted, true)
  assert.equal(restarted.migrated, true)
  const migratedManifest = JSON.parse(
    await readFile(join(opts.rootDir, 'service.json'), 'utf8'),
  ) as { launcherPath?: string; remote: boolean }
  assert.equal(migratedManifest.launcherPath, managedLauncher)
  assert.equal(migratedManifest.remote, true)
  assert.equal(scripts.length, 2, 'migration registers + restarts task')

  // 3. Subsequent restartBoardService calls only restart without re-registering.
  scripts.length = 0
  const second = await restartBoardService({
    rootDir: opts.rootDir,
    launcherPath: managedLauncher,
    platform: 'win32',
    runPowerShell: runPs,
  })
  assert.equal(second.restarted, true)
  assert.equal(second.migrated, false)
  assert.equal(scripts.length, 1, 'already-migrated service only restarts')
  assert.match(scripts[0]!, /Start-ScheduledTask/)
})

it('migrates a legacy single-shot supervisor.vbs onto native service.json while preserving launcher and config', async (t) => {
  const opts = await fixture(t)
  const managedLauncher = join(opts.rootDir, 'bin', 'glade-board.cmd')
  const configPath = join(opts.rootDir, 'targets.toml')
  const vbsPath = join(opts.rootDir, 'supervisor.vbs')
  await writeFile(
    vbsPath,
    Buffer.from(
      [
        '\uFEFFSet WshShell = CreateObject("WScript.Shell")',
        `WshShell.CurrentDirectory = "${opts.rootDir}"`,
        'Set env = WshShell.Environment("Process")',
        'env("GLADE_BOARD_HOME") = WshShell.CurrentDirectory',
        `env("GLADE_BOARD_LAUNCHER") = "${managedLauncher}"`,
        `env("AGENT_DELEGATION_CONFIG") = "${configPath}"`,
        'WScript.Quit WshShell.Run("cmd.exe /d /c call ""%GLADE_BOARD_LAUNCHER%"" up --remote >> ""supervisor.log"" 2>&1", 0, True)',
        '',
      ].join('\r\n'),
      'utf16le',
    ),
  )

  const scripts: string[] = []
  const runPs = async (script: string) => {
    scripts.push(script)
    return 'Running'
  }
  const migrated = await restartBoardService({
    rootDir: opts.rootDir,
    platform: 'win32',
    runPowerShell: runPs,
  })
  assert.equal(migrated.restarted, true)
  assert.equal(migrated.migrated, true)
  assert.equal(scripts.length, 2, 'migrates legacy VBS and restarts task')
  await assert.rejects(access(vbsPath), { code: 'ENOENT' })

  const manifest = JSON.parse(
    await readFile(join(opts.rootDir, 'service.json'), 'utf8'),
  ) as {
    version: number
    kind: string
    launcherPath?: string
    configPath?: string
    remote: boolean
  }
  assert.equal(manifest.version, 2)
  assert.equal(manifest.kind, 'native-supervisor')
  assert.equal(manifest.launcherPath, managedLauncher)
  assert.equal(manifest.configPath, configPath)
  assert.equal(manifest.remote, true)
})

it('non-disruptively migrates a versioned Windows service.json onto stable outer glade-boardw.exe', async (t) => {
  const opts = await fixture(t)
  const binDir = join(opts.rootDir, 'bin')
  const launcherPath = join(binDir, 'glade-board.exe')
  const stableHeadless = join(binDir, 'glade-boardw.exe')
  const versionedHeadless = join(
    opts.rootDir,
    'versions',
    '0.5.1',
    'bin',
    'glade-boardw.exe',
  )
  await mkdir(binDir, { recursive: true })
  await writeFile(launcherPath, 'cli')
  await writeFile(stableHeadless, 'gui')
  await writeFile(
    join(opts.rootDir, 'service.json'),
    JSON.stringify(
      {
        version: 2,
        kind: 'native-supervisor',
        workerBin: versionedHeadless,
        rootDir: opts.rootDir,
        launcherPath,
        remote: true,
        logFile: join(opts.rootDir, 'supervisor.log'),
      },
      null,
      2,
    ),
  )

  const scripts: string[] = []
  const synced = await syncBoardServiceRegistration({
    rootDir: opts.rootDir,
    launcherPath,
    platform: 'win32',
    runPowerShell: async (script) => {
      scripts.push(script)
      return ''
    },
  })
  assert.equal(synced.synced, true)
  assert.equal(synced.updated, true)
  assert.equal(scripts.length, 1, 'runs only Register-ScheduledTask')
  assert.match(scripts[0]!, /Register-ScheduledTask/)
  assert.doesNotMatch(scripts[0]!, /Stop-ScheduledTask|Stop-Process/)

  const saved = JSON.parse(
    await readFile(join(opts.rootDir, 'service.json'), 'utf8'),
  ) as { workerBin: string; remote: boolean }
  assert.equal(saved.workerBin, stableHeadless)
  assert.equal(saved.remote, true)

  const second = await syncBoardServiceRegistration({
    rootDir: opts.rootDir,
    launcherPath,
    platform: 'win32',
    runPowerShell: async (script) => {
      scripts.push(script)
      return ''
    },
  })
  assert.equal(second.synced, true)
  assert.equal(second.updated, false)
  assert.equal(scripts.length, 1, 'idempotent second sync runs no PowerShell')
})

it('warns when the Windows launcher directory is persisted in user PATH but missing from the current process PATH', async (t) => {
  const opts = await fixture(t)
  const launcherPath = join(opts.rootDir, 'bin', 'glade-board.cmd')
  const launcherDir = join(opts.rootDir, 'bin')
  const service = await installWindowsBoardService(
    {
      ...opts,
      launcherPath,
      processPath: 'C:\\Windows\\System32',
      userPath: `C:\\Tools;${launcherDir}`,
    },
    async () => 'Running',
  )
  assert.match(service.warning ?? '', /persisted user PATH/)
  assert.match(service.warning ?? '', /missing from this terminal's PATH/)

  const clean = await installWindowsBoardService(
    {
      ...opts,
      launcherPath,
      processPath: `C:\\Windows\\System32;${launcherDir}`,
      userPath: `C:\\Tools;${launcherDir}`,
    },
    async () => 'Running',
  )
  assert.equal(clean.warning, undefined)
})

it('installs a native Startup .cmd fallback for next logon when registration is denied', async (t) => {
  const opts = await fixture(t)
  let calls = 0
  const service = await installWindowsBoardService(
    { ...opts, remote: false },
    async () => {
      calls++
      throw new Error('Access denied')
    },
  )
  assert.equal(calls, 1)
  assert.match(
    service.label,
    /Startup folder fallback installed for next logon/,
  )
  assert.match(service.note!, /Access denied/)
  assert.equal(service.location, join(opts.startupDir, 'glade-board.cmd'))
  const fallback = await readFile(service.location, 'utf8')
  assert.match(fallback, /service run-supervisor.*--with-workers/)
})

it(
  'relaunches the managed launcher on crash and fleet restart code 75 via native run-supervisor',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const opts = await fixture(t)
    const workerBin = await resolveGladeWorkerBinary()
    const managedDir = join(opts.rootDir, 'bin')
    const managedLauncher = join(managedDir, 'glade-board.cmd')
    const counter = join(opts.rootDir, 'runs.txt')
    const log = join(opts.rootDir, 'supervisor.log')
    await mkdir(managedDir, { recursive: true })
    await writeFile(
      managedLauncher,
      [
        '@echo off',
        `if not exist "${counter}" (`,
        `  echo 1 > "${counter}"`,
        '  echo run 1 crashing',
        '  exit /b 19',
        ')',
        `findstr /c:"2" "${counter}" >nul`,
        'if errorlevel 1 (',
        `  echo 2 >> "${counter}"`,
        '  echo run 2 exiting 75',
        '  exit /b 75',
        ')',
        'echo run 3 succeeded',
        'exit /b 0',
        '',
      ].join('\r\n'),
    )
    await promisify(execFile)(
      workerBin,
      [
        'service',
        'run-supervisor',
        '--dir',
        opts.rootDir,
        '--launcher',
        managedLauncher,
        '--remote',
        '--restart-delay-ms',
        '50',
        '--update-delay-ms',
        '50',
        '--max-restarts',
        '5',
      ],
      { timeout: 15000, windowsHide: true },
    )
    const logText = await readFile(log, 'utf8')
    assert.match(logText, /run 1 crashing/)
    assert.match(logText, /run 2 exiting 75/)
    assert.match(logText, /run 3 succeeded/)
  },
)

it('reports the observed task state and surfaces restart failures after registration', async (t) => {
  const opts = await fixture(t)
  const service = await installWindowsBoardService(opts, async () => 'Ready')
  assert.match(service.label, /Scheduled Task installed \(state: Ready\)/)
  await assert.rejects(
    installWindowsBoardService(opts, async (script) => {
      if (script.includes('Start-ScheduledTask'))
        throw new Error('Cannot start task')
      return ''
    }),
    /Cannot start task/,
  )
  await assert.rejects(access(join(opts.startupDir, 'glade-board.cmd')), {
    code: 'ENOENT',
  })
})

it('keeps starter policies local on first setup and reruns, while seeding real policies', async (t) => {
  const { rootDir } = await fixture(t)
  const configPath = join(rootDir, 'targets.toml')
  const posts: {
    id: string
    text: string
    by: { actor: string; principal: string; profile: null }
    from: null
    editedAt: null
    re: null
    deleted: boolean
  }[] = []
  const board = {
    me: async () => ({
      actor: 'user:owner',
      principal: 'user:owner',
      kind: 'person',
      profile: null,
    }),
    channel: () => ({ messages: async () => ({ messages: posts }) }),
    post: async (_channel: string, message: { text: string }) =>
      posts.push({
        id: `msg_${posts.length + 1}`,
        text: message.text,
        by: { actor: 'user:owner', principal: 'user:owner', profile: null },
        from: null,
        editedAt: null,
        re: null,
        deleted: false,
      }),
  } as unknown as Board
  await initTargetsToml({ configPath })
  const config = await loadTargetsConfig(configPath)
  for (const target of ['reviewer', 'personal-claude']) {
    assert.equal(
      (
        await resolveColleagueViaWorker({
          configPath,
          project: 'acme/private',
          colleague: target,
        })
      ).ok,
      false,
    )
  }
  await seedBoardProjectPolicies(board, config.projects)
  assert.equal(posts.length, 0)
  const edited = [
    ...config.projects,
    {
      pattern: 'example-labs/*',
      allowedDomains: ['work'] as const,
      preferDomain: 'work' as const,
      workspace: 'machine-private',
    },
  ]
  await seedBoardProjectPolicies(board, edited)
  await seedBoardProjectPolicies(board, edited)
  assert.equal(posts.length, 1)
  assert.match(posts[0]!.text, /example-labs/)
  assert.doesNotMatch(posts[0]!.text, /machine-private/)
})

it('prints per-file tails for service and local logs from the CLI', async (t) => {
  const { rootDir } = await fixture(t)
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
  const logs = async () =>
    (
      await promisify(execFile)(process.execPath, [
        cli,
        'logs',
        '--dir',
        rootDir,
        '--lines',
        '1',
      ])
    ).stdout
  assert.match(await logs(), /no Board or supervisor logs/)
  const board = join(rootDir, 'board.log')
  await writeFile(board, 'old\nlocal\n')
  assert.equal(await logs(), 'local\n')
  await rm(board)
  await writeFile(join(rootDir, 'supervisor.log'), 'old\r\nservice\r\n')
  assert.equal(await logs(), 'service\r\n')
  await writeFile(board, 'local\n')
  for (const source of ['stdout', 'stderr']) {
    await writeFile(join(rootDir, `supervisor.${source}.log`), `old\n${source}`)
  }
  const combined = await logs()
  for (const [file, line] of [
    ['board.log', 'local'],
    ['supervisor.log', 'service'],
    ['supervisor.stdout.log', 'stdout'],
    ['supervisor.stderr.log', 'stderr'],
  ]) {
    assert.ok(combined.includes(`==> ${file} <==\n${line}`))
  }
  assert.doesNotMatch(combined, /old/)
})

it('quotes Windows .cmd/.bat arguments without shell-splitting spaces or metacharacters', async (t) => {
  assert.equal(quoteWindowsCmdArg('worktree'), 'worktree')
  assert.equal(quoteWindowsCmdArg(''), '""')
  assert.equal(
    quoteWindowsCmdArg('glade-board checkpoint assign-late (att-late)'),
    '"glade-board checkpoint assign-late (att-late)"',
  )
  assert.equal(quoteWindowsCmdArg('a\\b\\'), 'a\\b\\')
  assert.equal(quoteWindowsCmdArg('a b\\'), '"a b\\\\"')
  assert.equal(quoteWindowsCmdArg('say "hi"'), '"say \\"hi\\""')

  const inv = buildWindowsCmdInvocation('C:\\Temp\\Board & Test\\shim.cmd', [
    'worktree',
    'export',
    '--message',
    'glade-board checkpoint assign-late (att-late)',
  ])
  assert.deepEqual(inv.args.slice(0, 3), ['/d', '/s', '/c'])
  assert.equal(
    inv.args[3],
    '""C:\\Temp\\Board & Test\\shim.cmd" worktree export --message "glade-board checkpoint assign-late (att-late)""',
  )

  if (process.platform === 'win32') {
    const { rootDir } = await fixture(t)
    const script = join(rootDir, 'echo-args.mjs')
    const cmd = join(rootDir, 'echo-args.cmd')
    await writeFile(
      script,
      'process.stdout.write(JSON.stringify(process.argv.slice(2)))\n',
    )
    await writeFile(
      cmd,
      `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`,
    )
    const expected = [
      'worktree',
      'export',
      '--message',
      'glade-board checkpoint assign-late (att-late)',
      'a & b',
    ]
    const res = await runSubprocess(cmd, expected, { env: process.env })
    assert.equal(res.code, 0, res.stderr)
    assert.deepEqual(JSON.parse(res.stdout), expected)
  }
})
