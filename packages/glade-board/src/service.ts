import { execFile } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { FLEET_UPDATE_RESTART_EXIT_CODE } from './fleet.ts'
import { resolveLocalBoardPaths } from './local.ts'

const execFileAsync = promisify(execFile)

export const MAC_LAUNCHD_LABEL = 'com.gladeai.glade-board'
export const WIN_TASK_NAME = 'GladeBoardSupervisor'

function xmlEscape(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export function buildMacLaunchdPlist(opts: {
  readonly nodePath: string
  readonly cliPath: string
  readonly configPath?: string | undefined
  readonly remote: boolean
  readonly stdoutLog: string
  readonly stderrLog: string
  readonly pathEnv: string
  readonly homeDir: string
  readonly workingDir: string
  /**
   * Managed launcher that always resolves to the active installed version.
   *
   * Pointing the LaunchAgent at the launcher rather than at a version-specific
   * `cli.js` is what makes updates invisible to launchd: `glade-board update`
   * rewrites the launcher, the service restarts, and the plist never changes.
   */
  readonly launcherPath?: string | undefined
}): string {
  const modeFlag = opts.remote ? '--remote' : '--with-workers'
  const program = opts.launcherPath
    ? `    <string>${xmlEscape(opts.launcherPath)}</string>
    <string>up</string>
    <string>${modeFlag}</string>`
    : `    <string>${xmlEscape(opts.nodePath)}</string>
    <string>${xmlEscape(opts.cliPath)}</string>
    <string>up</string>
    <string>${modeFlag}</string>`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MAC_LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${program}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${xmlEscape(opts.pathEnv)}</string>
    ${opts.configPath ? `<key>AGENT_DELEGATION_CONFIG</key><string>${xmlEscape(opts.configPath)}</string>` : ''}
    <key>HOME</key>
    <string>${xmlEscape(opts.homeDir)}</string>
  </dict>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(opts.workingDir)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ExitTimeOut</key>
  <integer>300</integer>
  <key>StandardOutPath</key>
  <string>${xmlEscape(opts.stdoutLog)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(opts.stderrLog)}</string>
</dict>
</plist>
`
}

async function runWindowsPowerShell(script: string): Promise<string> {
  // Windows PowerShell 5.1 should discover its own system modules even when
  // setup was invoked from pwsh 7.
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'psmodulepath') delete env[key]
  }
  const command = Buffer.from(
    "$ErrorActionPreference = 'Stop'\n" + script,
    'utf16le',
  ).toString('base64')
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', command],
      { env, windowsHide: true },
    )
    return stdout.trim()
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim()
    if (stderr) throw new Error(stderr, { cause: err })
    throw err
  }
}

/**
 * Escape a value for embedding inside a VBScript double-quoted string literal.
 */
function escapeVbsString(value: string): string {
  return value.replaceAll('"', '""')
}

function buildWindowsRestartScript(name: string): string {
  return `if ((Get-ScheduledTask -TaskName ${name}).State -in 'Running', 'Queued') {
  Stop-ScheduledTask -TaskName ${name}
}
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -match 'glade-board|agent-plugins-board' -and $_.CommandLine -match '(?:^|\\s)"?up"?(?:\\s|$)' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-ScheduledTask -TaskName ${name}
foreach ($attempt in 1..10) {
  Start-Sleep -Milliseconds 200
  $state = (Get-ScheduledTask -TaskName ${name}).State
  if ($state -eq 'Running') { break }
}
$state.ToString()`
}

export async function installWindowsBoardService(
  opts: {
    readonly rootDir: string
    readonly startupDir: string
    readonly configPath?: string | undefined
    readonly remote: boolean
    /** Managed launcher; keeps the task off the evictable `_npx` cache. */
    readonly launcherPath?: string | undefined
  },
  runPowerShell = runWindowsPowerShell,
) {
  const root = resolve(opts.rootDir)
  const launcher = join(root, 'supervisor.vbs')
  const startup = join(opts.startupDir, 'glade-board.vbs')
  // Set the log directory and launcher path via process environment outside
  // cmd's command line so spaces, %, &, and quotes in a profile path remain
  // literal. WScript.Quit propagates failures to Task Scheduler. The BOM
  // selects Windows Script Host's Unicode encoding.
  const modeFlag = opts.remote ? '--remote' : '--with-workers'
  // Prefer the managed launcher so the task survives npm cache eviction. Only
  // fall back to npx when setup ran without a managed install.
  // Note: `call "%GLADE_BOARD_LAUNCHER%"` keeps cmd.exe /d /c on a single
  // command line with no nested-quote stripping and passes the launcher path
  // safely through the process environment rather than inline cmd parsing.
  const command = opts.launcherPath
    ? `call ""%GLADE_BOARD_LAUNCHER%"" up ${modeFlag} >> ""supervisor.log"" 2>&1`
    : `npx -y @gladeai/glade-board up ${modeFlag} >> ""supervisor.log"" 2>&1`
  // Windows Task Scheduler treats any process exit (even non-zero) as a
  // completed run rather than a launch failure, so RestartOnFailure does not
  // relaunch the task after a fleet self-update exits with
  // FLEET_UPDATE_RESTART_EXIT_CODE (75). Loop inside WSH on that exit code so
  // `%GLADE_BOARD_LAUNCHER%` immediately relaunches onto the newly promoted
  // version while still propagating all other exit codes via WScript.Quit.
  const restartCode = String(FLEET_UPDATE_RESTART_EXIT_CODE)
  const vbs = Buffer.from(
    [
      '\uFEFFSet WshShell = CreateObject("WScript.Shell")',
      `WshShell.CurrentDirectory = "${escapeVbsString(root)}"`,
      'Set env = WshShell.Environment("Process")',
      'env("GLADE_BOARD_HOME") = WshShell.CurrentDirectory',
      ...(opts.launcherPath
        ? [
            `env("GLADE_BOARD_LAUNCHER") = "${escapeVbsString(resolve(opts.launcherPath))}"`,
          ]
        : []),
      ...(opts.configPath
        ? [
            `env("AGENT_DELEGATION_CONFIG") = "${escapeVbsString(opts.configPath)}"`,
          ]
        : []),
      'Dim exitCode',
      'Do',
      `  exitCode = WshShell.Run("cmd.exe /d /c ${command}", 0, True)`,
      `  If exitCode = ${restartCode} Then WScript.Sleep 1000`,
      `Loop While exitCode = ${restartCode}`,
      'WScript.Quit exitCode',
      '',
    ].join('\r\n'),
    'utf16le',
  )
  await mkdir(root, { recursive: true })
  await writeFile(launcher, vbs)

  const name = `'${WIN_TASK_NAME}'`
  try {
    await runPowerShell(`$user = "$env:USERDOMAIN\\$env:USERNAME"
$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument '"${launcher.replaceAll("'", "''")}"'
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit (New-TimeSpan -Seconds 0) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName ${name} -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null`)
  } catch (err) {
    await mkdir(opts.startupDir, { recursive: true })
    await writeFile(startup, vbs)
    return {
      installed: true,
      location: startup,
      label: 'Startup folder fallback installed for next logon',
      note: `Scheduled Task registration failed: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  await rm(startup, { force: true })
  // Stopping the task alone leaves its node.exe supervisor behind.
  const state = await runPowerShell(buildWindowsRestartScript(name))
  return {
    installed: true,
    location: `Scheduled Task: ${WIN_TASK_NAME}`,
    label:
      state === 'Running'
        ? 'Scheduled Task running'
        : `Scheduled Task installed (state: ${state || 'unknown'}). See glade-board logs.`,
  }
}

export interface RestartBoardServiceResult {
  readonly restarted: boolean
  readonly migrated: boolean
  readonly detail: string
}

/**
 * Restart the installed login service so it picks up the active managed
 * version, migrating legacy direct-`cli.js` / `npx` service definitions onto
 * `launcherPath` first when detected.
 */
export async function restartBoardService(
  opts: {
    readonly rootDir?: string | undefined
    readonly configPath?: string | undefined
    readonly launcherPath?: string | undefined
    readonly platform?: NodeJS.Platform | undefined
    readonly runPowerShell?: ((script: string) => Promise<string>) | undefined
  } = {},
): Promise<RestartBoardServiceResult> {
  const platform = opts.platform ?? process.platform
  const paths = resolveLocalBoardPaths(opts.rootDir)

  if (platform === 'darwin') {
    const plistPath = join(
      homedir(),
      'Library',
      'LaunchAgents',
      `${MAC_LAUNCHD_LABEL}.plist`,
    )
    let existingPlist: string | null = null
    try {
      existingPlist = await readFile(plistPath, 'utf8')
    } catch {
      return {
        restarted: false,
        migrated: false,
        detail: 'no LaunchAgent installed (run `glade-board setup` to install)',
      }
    }
    const uid =
      typeof process.getuid === 'function' ? String(process.getuid()) : ''
    if (!uid) {
      return { restarted: false, migrated: false, detail: 'no uid available' }
    }

    // If a legacy LaunchAgent still targets a direct `cli.js` (e.g. an old
    // `_npx` cache path or manual `releases/board-*` path) instead of the
    // stable managed launcher, rewrite and reload it so updates take effect.
    const needsMigration =
      Boolean(opts.launcherPath) &&
      !existingPlist.includes(
        `<string>${xmlEscape(opts.launcherPath!)}</string>`,
      )
    if (needsMigration) {
      const remote = existingPlist.includes('<string>--remote</string>')
      await installBoardService({
        remote,
        rootDir: opts.rootDir,
        configPath: opts.configPath,
        launcherPath: opts.launcherPath,
      })
      return {
        restarted: true,
        migrated: true,
        detail: 'LaunchAgent migrated to managed launcher and reloaded',
      }
    }

    try {
      await execFileAsync('launchctl', [
        'kickstart',
        '-k',
        `gui/${uid}/${MAC_LAUNCHD_LABEL}`,
      ])
      return {
        restarted: true,
        migrated: false,
        detail: 'launchd kickstart',
      }
    } catch (err) {
      return {
        restarted: false,
        migrated: false,
        detail: err instanceof Error ? err.message : String(err),
      }
    }
  }

  if (platform === 'win32') {
    const runPowerShell = opts.runPowerShell ?? runWindowsPowerShell
    const vbsPath = join(resolve(paths.rootDir), 'supervisor.vbs')
    let existingVbs: string | null = null
    try {
      existingVbs = await readFile(vbsPath, 'utf16le')
    } catch {
      return {
        restarted: false,
        migrated: false,
        detail: 'no Windows login service installed',
      }
    }

    const expectedLauncher = opts.launcherPath
      ? escapeVbsString(resolve(opts.launcherPath))
      : undefined
    const hasRestartLoop = existingVbs.includes(
      `Loop While exitCode = ${String(FLEET_UPDATE_RESTART_EXIT_CODE)}`,
    )
    const needsLauncherMigration =
      Boolean(expectedLauncher) &&
      !existingVbs.includes(
        `env("GLADE_BOARD_LAUNCHER") = "${expectedLauncher}"`,
      )
    const needsMigration = needsLauncherMigration || !hasRestartLoop

    if (needsMigration) {
      const remote = existingVbs.includes('up --remote')
      const existingLauncherMatch = existingVbs.match(
        /^env\("GLADE_BOARD_LAUNCHER"\) = "(.+)"$/m,
      )
      const existingConfigMatch = existingVbs.match(
        /^env\("AGENT_DELEGATION_CONFIG"\) = "(.+)"$/m,
      )
      const resolvedLauncherPath =
        opts.launcherPath ?? existingLauncherMatch?.[1]?.replaceAll('""', '"')
      const resolvedConfigPath =
        opts.configPath ?? existingConfigMatch?.[1]?.replaceAll('""', '"')
      const appData =
        process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
      const res = await installWindowsBoardService(
        {
          rootDir: paths.rootDir,
          launcherPath: resolvedLauncherPath,
          startupDir: join(
            appData,
            'Microsoft',
            'Windows',
            'Start Menu',
            'Programs',
            'Startup',
          ),
          remote,
          configPath: resolvedConfigPath,
        },
        runPowerShell,
      )
      return {
        restarted: res.label === 'Scheduled Task running',
        migrated: true,
        detail: `Windows service migrated (${res.label})`,
      }
    }

    try {
      const state = await runPowerShell(
        buildWindowsRestartScript(`'${WIN_TASK_NAME}'`),
      )
      return {
        restarted: state === 'Running',
        migrated: false,
        detail: `Scheduled Task ${state || 'unknown'}`,
      }
    } catch (err) {
      return {
        restarted: false,
        migrated: false,
        detail: err instanceof Error ? err.message : String(err),
      }
    }
  }

  return {
    restarted: false,
    migrated: false,
    detail: 'manual service mode: restart `glade-board up` to apply',
  }
}

/**
 * Install and start the background login supervisor service for the current OS:
 * - macOS: user LaunchAgent (`~/Library/LaunchAgents/com.gladeai.glade-board.plist`)
 * - Windows: user Scheduled Task (`GladeBoardSupervisor`) triggered at logon
 */
export async function installBoardService(opts: {
  readonly configPath?: string | undefined
  readonly remote: boolean
  readonly rootDir?: string | undefined
  readonly cliPath?: string | undefined
  /**
   * Stable managed launcher to run the service through.
   *
   * Without it the LaunchAgent or Scheduled Task would point at whichever
   * `cli.js` happened to run `setup`, including npm's `_npx` cache entry that
   * npm is free to evict. The service survives updates only when it targets the
   * launcher, which is rewritten in place by `glade-board update`.
   */
  readonly launcherPath?: string | undefined
}): Promise<{
  readonly installed: boolean
  readonly location: string
  readonly label: string
  readonly note?: string
}> {
  const configPath = opts.configPath ? resolve(opts.configPath) : undefined
  const paths = resolveLocalBoardPaths(opts.rootDir)
  await mkdir(paths.rootDir, { recursive: true, mode: 0o700 })
  const cliPath =
    opts.cliPath ?? fileURLToPath(new URL('./cli.js', import.meta.url))

  if (process.platform === 'darwin') {
    const plistPath = join(
      homedir(),
      'Library',
      'LaunchAgents',
      `${MAC_LAUNCHD_LABEL}.plist`,
    )
    await mkdir(dirname(plistPath), { recursive: true })
    const plist = buildMacLaunchdPlist({
      nodePath: process.execPath,
      cliPath,
      ...(opts.launcherPath !== undefined
        ? { launcherPath: opts.launcherPath }
        : {}),
      remote: opts.remote,
      configPath,
      stdoutLog: join(paths.rootDir, 'supervisor.stdout.log'),
      stderrLog: join(paths.rootDir, 'supervisor.stderr.log'),
      pathEnv: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      homeDir: homedir(),
      workingDir: homedir(),
    })
    await writeFile(plistPath, plist, 'utf8')
    const uid =
      typeof process.getuid === 'function' ? String(process.getuid()) : ''
    if (uid) {
      await execFileAsync('launchctl', [
        'bootout',
        `gui/${uid}/${MAC_LAUNCHD_LABEL}`,
      ]).catch(() => undefined)
      await new Promise((r) => setTimeout(r, 750))
      try {
        await execFileAsync('launchctl', ['bootstrap', `gui/${uid}`, plistPath])
      } catch {
        await new Promise((r) => setTimeout(r, 1000))
        await execFileAsync('launchctl', ['bootstrap', `gui/${uid}`, plistPath])
      }
    }
    return {
      installed: true,
      location: plistPath,
      label: 'Login service installed',
    }
  }

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
    return installWindowsBoardService({
      rootDir: paths.rootDir,
      ...(opts.launcherPath !== undefined
        ? { launcherPath: opts.launcherPath }
        : {}),
      startupDir: join(
        appData,
        'Microsoft',
        'Windows',
        'Start Menu',
        'Programs',
        'Startup',
      ),
      remote: opts.remote,
      configPath,
    })
  }

  return {
    installed: false,
    location: 'manual',
    label: 'Manual service mode',
    note: `Run in background: glade-board up ${opts.remote ? '--remote' : '--with-workers'}`,
  }
}
