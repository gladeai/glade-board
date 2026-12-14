import { execFile, spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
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
  <key>StandardOutPath</key>
  <string>${xmlEscape(opts.stdoutLog)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(opts.stderrLog)}</string>
</dict>
</plist>
`
}

/**
 * Install and start the background login supervisor service for the current OS:
 * - macOS: user LaunchAgent (`~/Library/LaunchAgents/com.gladeai.glade-board.plist`)
 * - Windows: user Scheduled Task (`GladeBoardSupervisor`) triggered at logon
 */
export async function installBoardService(opts: {
  readonly remote: boolean
  readonly rootDir?: string | undefined
  readonly cliPath?: string | undefined
}): Promise<{
  readonly installed: boolean
  readonly location: string
  readonly note?: string
}> {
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
    return { installed: true, location: plistPath }
  }

  if (process.platform === 'win32') {
    const modeFlag = opts.remote ? '--remote' : '--with-workers'
    // Stop any previous background glade-board supervisor so upgrades take
    // effect immediately instead of leaving an older version claiming tasks.
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" | Where-Object { $_.CommandLine -match 'agent-plugins-board' -and $_.CommandLine -match '\\bup\\b' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
      ],
      { windowsHide: true },
    ).catch(() => undefined)
    const appData = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
    const startupDir = join(
      appData,
      'Microsoft',
      'Windows',
      'Start Menu',
      'Programs',
      'Startup',
    )
    await mkdir(startupDir, { recursive: true })
    const vbsPath = join(startupDir, 'glade-board.vbs')
    const vbs = `Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run "cmd.exe /c npx -y @gladeai/agent-plugins-board up ${modeFlag}", 0, False\r\n`
    await writeFile(vbsPath, vbs, 'utf8')
    const child = spawn('wscript.exe', [vbsPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
    return { installed: true, location: vbsPath }
  }

  return {
    installed: false,
    location: 'manual',
    note: `Run in background: glade-board up ${opts.remote ? '--remote' : '--with-workers'}`,
  }
}
