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
} from '../src/service.ts'
import { initTargetsToml, seedBoardProjectPolicies } from '../src/setup.ts'
import { loadTargetsConfig, resolveColleagueViaWorker } from '../src/targets.ts'

async function fixture(t: TestContext) {
  const rootDir = await mkdtemp(join(tmpdir(), "Board's test & "))
  t.after(() => rm(rootDir, { recursive: true, force: true }))
  return { rootDir, startupDir: join(rootDir, 'Startup'), remote: true }
}

it('migrates the Startup launcher to a limited, interactive task and restarts the supervisor', async (t) => {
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
  const launcher = join(opts.rootDir, 'supervisor.vbs')
  const vbs = await readFile(launcher, 'utf16le')
  assert.ok(vbs.includes(`env("AGENT_DELEGATION_CONFIG") = "${configPath}"`))
  assert.ok(vbs.includes(`WshShell.CurrentDirectory = "${opts.rootDir}"`))
  assert.match(
    vbs,
    /exitCode = WshShell\.Run\("cmd\.exe .* up --remote >> ""supervisor\.log"" 2>&1", 0, True\)/,
  )
  assert.ok(vbs.includes('Loop While exitCode = 75'))
  assert.ok(vbs.includes('WScript.Quit exitCode'))
  assert.equal(scripts.length, 2)
  const [registration, restart] = scripts as [string, string]
  assert.ok(
    registration.includes(
      `-Execute 'wscript.exe' -Argument '"${launcher.replaceAll("'", "''")}"'`,
    ),
  )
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
    /Stop-ScheduledTask.*Get-CimInstance.*node\.exe.*glade-board\|agent-plugins-board.*up.*Stop-Process.*Start-ScheduledTask.*Get-ScheduledTask/s,
  )
})

it('writes a Windows launcher using GLADE_BOARD_LAUNCHER when launcherPath is provided and migrates legacy npx VBS on restart', async (t) => {
  const opts = await fixture(t)
  const managedLauncher = join(opts.rootDir, 'bin', 'glade-board.cmd')
  const scripts: string[] = []
  const runPs = async (script: string) => {
    scripts.push(script)
    return 'Running'
  }
  // 1. Seed a legacy npx-based supervisor.vbs first.
  await installWindowsBoardService(opts, runPs)
  const legacyVbs = await readFile(
    join(opts.rootDir, 'supervisor.vbs'),
    'utf16le',
  )
  assert.match(legacyVbs, /npx -y @gladeai\/glade-board up --remote/)

  // 2. restartBoardService with launcherPath should migrate supervisor.vbs and restart.
  scripts.length = 0
  const restarted = await restartBoardService({
    rootDir: opts.rootDir,
    launcherPath: managedLauncher,
    platform: 'win32',
    runPowerShell: runPs,
  })
  assert.equal(restarted.restarted, true)
  assert.equal(restarted.migrated, true)
  const migratedVbs = await readFile(
    join(opts.rootDir, 'supervisor.vbs'),
    'utf16le',
  )
  assert.ok(
    migratedVbs.includes(`env("GLADE_BOARD_LAUNCHER") = "${managedLauncher}"`),
  )
  assert.match(
    migratedVbs,
    /exitCode = WshShell\.Run\("cmd\.exe \/d \/c call ""%GLADE_BOARD_LAUNCHER%"" up --remote >> ""supervisor\.log"" 2>&1", 0, True\)/,
  )
  assert.ok(migratedVbs.includes('Loop While exitCode = 75'))
  assert.ok(migratedVbs.includes('WScript.Quit exitCode'))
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

it('migrates a single-shot managed supervisor.vbs onto the exit-75 restart loop while preserving launcher and config', async (t) => {
  const opts = await fixture(t)
  const managedLauncher = join(opts.rootDir, 'bin', 'glade-board.cmd')
  const configPath = join(opts.rootDir, 'targets.toml')
  const vbsPath = join(opts.rootDir, 'supervisor.vbs')
  // Seed a pre-fix single-shot managed supervisor.vbs (no Loop While exitCode = 75).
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
  assert.equal(scripts.length, 2, 'migrates single-shot VBS and restarts task')

  const updatedVbs = await readFile(vbsPath, 'utf16le')
  assert.ok(
    updatedVbs.includes(`env("GLADE_BOARD_LAUNCHER") = "${managedLauncher}"`),
  )
  assert.ok(
    updatedVbs.includes(`env("AGENT_DELEGATION_CONFIG") = "${configPath}"`),
  )
  assert.ok(updatedVbs.includes('Loop While exitCode = 75'))
  assert.ok(updatedVbs.includes('WScript.Quit exitCode'))
})

it('installs a logging Startup fallback for next logon when registration is denied', async (t) => {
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
  assert.equal(service.location, join(opts.startupDir, 'glade-board.vbs'))
  const launcher = await readFile(service.location, 'utf16le')
  assert.match(
    launcher,
    /up --with-workers >> ""supervisor\.log"" 2>&1", 0, True/,
  )
})

it(
  'propagates the supervisor exit code through WSH and appends both output streams',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const opts = await fixture(t)
    await installWindowsBoardService(opts, async () => 'Ready')
    const systemRoot = process.env.SystemRoot!
    const system32 = join(systemRoot, 'System32')
    const wscript = join(system32, 'wscript.exe')
    const log = join(opts.rootDir, 'supervisor.log')
    // cmd finds this fixture in the launcher's working directory.
    await writeFile(
      join(opts.rootDir, 'npx.cmd'),
      '@echo off\r\necho %*\r\necho supervisor failed 1>&2\r\nexit /b 19\r\n',
    )
    await writeFile(log, 'prior run\r\n')
    await assert.rejects(
      promisify(execFile)(
        wscript,
        ['//B', '//NoLogo', join(opts.rootDir, 'supervisor.vbs')],
        {
          timeout: 10000,
          env: {
            SystemRoot: systemRoot,
            Path: `${opts.rootDir};${system32}`,
            PATHEXT: '.EXE;.CMD',
          },
        },
      ),
      { code: 19 },
    )
    assert.deepEqual(
      (await readFile(log, 'utf8'))
        .trimEnd()
        .split(/\r?\n/)
        .map((line) => line.trimEnd()),
      ['prior run', '-y @gladeai/glade-board up --remote', 'supervisor failed'],
    )
  },
)

it(
  'propagates the supervisor exit code through WSH and appends both output streams via managed launcher',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const opts = await fixture(t)
    const managedDir = join(opts.rootDir, 'bin')
    const managedLauncher = join(managedDir, 'glade-board.cmd')
    await mkdir(managedDir, { recursive: true })
    await writeFile(
      managedLauncher,
      '@echo off\r\necho %*\r\necho managed failed 1>&2\r\nexit /b 23\r\n',
    )
    await installWindowsBoardService(
      { ...opts, launcherPath: managedLauncher },
      async () => 'Ready',
    )
    const systemRoot = process.env.SystemRoot!
    const system32 = join(systemRoot, 'System32')
    const wscript = join(system32, 'wscript.exe')
    const log = join(opts.rootDir, 'supervisor.log')
    await writeFile(log, 'prior managed run\r\n')
    await assert.rejects(
      promisify(execFile)(
        wscript,
        ['//B', '//NoLogo', join(opts.rootDir, 'supervisor.vbs')],
        {
          timeout: 10000,
          env: {
            SystemRoot: systemRoot,
            Path: system32,
            PATHEXT: '.EXE;.CMD',
          },
        },
      ),
      { code: 23 },
    )
    assert.deepEqual(
      (await readFile(log, 'utf8'))
        .trimEnd()
        .split(/\r?\n/)
        .map((line) => line.trimEnd()),
      ['prior managed run', 'up --remote', 'managed failed'],
    )
  },
)

it(
  'relaunches the managed launcher inside supervisor.vbs when it exits with fleet restart code 75',
  { skip: process.platform !== 'win32' },
  async (t) => {
    const opts = await fixture(t)
    const managedDir = join(opts.rootDir, 'bin')
    const managedLauncher = join(managedDir, 'glade-board.cmd')
    const marker = join(opts.rootDir, 'restarted.flag')
    await mkdir(managedDir, { recursive: true })
    await writeFile(
      managedLauncher,
      [
        '@echo off',
        `if exist "${marker}" goto second`,
        `echo first > "${marker}"`,
        'echo run 1 exiting 75',
        'exit /b 75',
        ':second',
        'echo run 2 succeeded',
        'exit /b 0',
        '',
      ].join('\r\n'),
    )
    await installWindowsBoardService(
      { ...opts, launcherPath: managedLauncher },
      async () => 'Ready',
    )
    const systemRoot = process.env.SystemRoot!
    const system32 = join(systemRoot, 'System32')
    const wscript = join(system32, 'wscript.exe')
    const log = join(opts.rootDir, 'supervisor.log')
    await promisify(execFile)(
      wscript,
      ['//B', '//NoLogo', join(opts.rootDir, 'supervisor.vbs')],
      {
        timeout: 15000,
        env: {
          SystemRoot: systemRoot,
          Path: system32,
          PATHEXT: '.EXE;.CMD',
        },
      },
    )
    assert.deepEqual(
      (await readFile(log, 'utf8'))
        .trimEnd()
        .split(/\r?\n/)
        .map((line) => line.trimEnd()),
      ['run 1 exiting 75', 'run 2 succeeded'],
    )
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
  await assert.rejects(access(join(opts.startupDir, 'glade-board.vbs')), {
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
