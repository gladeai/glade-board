import { execFile } from 'node:child_process'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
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
}): string {
  const modeFlag = opts.remote ? '--remote' : '--with-workers'
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${MAC_LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(opts.nodePath)}</string>
    <string>${xmlEscape(opts.cliPath)}</string>
    <string>up</string>
    <string>${modeFlag}</string>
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

export async function installWindowsBoardService(
  opts: {
    readonly rootDir: string
    readonly startupDir: string
    readonly configPath?: string | undefined
    readonly remote: boolean
  },
  runPowerShell = runWindowsPowerShell,
) {
  const root = resolve(opts.rootDir)
  const launcher = join(root, 'supervisor.vbs')
  const startup = join(opts.startupDir, 'glade-board.vbs')
  // Set the log directory outside cmd's command line so spaces, %, and &
  // in a profile path remain literal. WScript.Quit propagates failures to
  // Task Scheduler. The BOM selects Windows Script Host's Unicode encoding.
  const modeFlag = opts.remote ? '--remote' : '--with-workers'
  const vbs = Buffer.from(
    [
      '\uFEFFSet WshShell = CreateObject("WScript.Shell")',
      `WshShell.CurrentDirectory = "${root.replaceAll('"', '""')}"`,
      'Set env = WshShell.Environment("Process")',
      'env("GLADE_BOARD_HOME") = WshShell.CurrentDirectory',
      ...(opts.configPath
        ? [
            `env("AGENT_DELEGATION_CONFIG") = "${opts.configPath.replaceAll('"', '""')}"`,
          ]
        : []),
      `WScript.Quit WshShell.Run("cmd.exe /d /c npx -y @gladeai/agent-plugins-board up ${modeFlag} >> ""supervisor.log"" 2>&1", 0, True)`,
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
  const state =
    await runPowerShell(`if ((Get-ScheduledTask -TaskName ${name}).State -in 'Running', 'Queued') {
  Stop-ScheduledTask -TaskName ${name}
}
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -match 'agent-plugins-board' -and $_.CommandLine -match '(?:^|\\s)"?up"?(?:\\s|$)' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-ScheduledTask -TaskName ${name}
foreach ($attempt in 1..10) {
  Start-Sleep -Milliseconds 200
  $state = (Get-ScheduledTask -TaskName ${name}).State
  if ($state -eq 'Running') { break }
}
$state.ToString()`)
  return {
    installed: true,
    location: `Scheduled Task: ${WIN_TASK_NAME}`,
    label:
      state === 'Running'
        ? 'Scheduled Task running'
        : `Scheduled Task installed (state: ${state || 'unknown'}). See glade-board logs.`,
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
