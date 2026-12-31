import { execFile } from 'node:child_process'
import type { DesktopPendingRequestSnapshot } from '@gladeai/glade-board-protocol/desktop'

const MACOS_NOTIFICATION_SCRIPT = [
  'on run argv',
  '  display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)',
  'end run',
].join('\n')

const WINDOWS_TOAST_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
  '$title = [System.Security.SecurityElement]::Escape($env:GLADE_TOAST_TITLE)',
  '$subtitle = [System.Security.SecurityElement]::Escape($env:GLADE_TOAST_SUBTITLE)',
  '$body = [System.Security.SecurityElement]::Escape($env:GLADE_TOAST_BODY)',
  '$xml = "<toast><visual><binding template=`"ToastText02`"><text id=`"1`">$title</text><text id=`"2`">$subtitle — $body</text></binding></visual></toast>"',
  '$doc = New-Object Windows.Data.Xml.Dom.XmlDocument',
  '$doc.LoadXml($xml)',
  '$toast = [Windows.UI.Notifications.ToastNotification]::new($doc)',
  '$appId = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe"',
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)',
].join('\n')

const MAX_SEEN_IDS = 512

export interface DesktopLocalNotifier {
  notify(request: DesktopPendingRequestSnapshot): void
}

export interface DesktopLocalNotifierOptions {
  readonly platform?: NodeJS.Platform | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly runOsascript?: ((args: readonly string[]) => void) | undefined
  readonly runPowerShell?:
    | ((args: readonly string[], env: NodeJS.ProcessEnv) => void)
    | undefined
}

/**
 * Format a concise local OS notification strictly from broker-derived facts.
 * Untrusted agent reason text is intentionally excluded from OS notifications.
 */
export function formatDesktopNotification(
  request: DesktopPendingRequestSnapshot,
): {
  readonly title: string
  readonly subtitle: string
  readonly body: string
} {
  if (request.kind === 'handoff') {
    return {
      title: 'Glade Desktop · Sign-in Needed',
      subtitle: `${request.project} · persona ${request.persona}`,
      body: `${request.colleague} is waiting for local sign-in. Open Workbench or Chrome to resume.`,
    }
  }
  const origins =
    request.addOrigins && request.addOrigins.length > 0
      ? request.addOrigins.join(', ')
      : 'browser access'
  return {
    title: 'Glade Desktop · Approval Needed',
    subtitle: `${request.project} · ${request.colleague}`,
    body: `Requested origin access: ${origins}`,
  }
}

export function createDesktopLocalNotifier(
  options?: DesktopLocalNotifierOptions,
): DesktopLocalNotifier {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const notifiedIds = new Set<string>()
  const runOsascript =
    options?.runOsascript ??
    ((args: readonly string[]) => {
      const child = execFile(
        'osascript',
        [...args],
        { timeout: 3_000, windowsHide: true },
        () => {
          // Best-effort local notification; ignore delivery errors.
        },
      )
      child.unref?.()
    })
  const runPowerShell =
    options?.runPowerShell ??
    ((args: readonly string[], childEnv: NodeJS.ProcessEnv) => {
      const child = execFile(
        'powershell.exe',
        [...args],
        { timeout: 4_000, windowsHide: true, env: childEnv },
        () => {
          // Best-effort local toast notification; ignore delivery errors.
        },
      )
      child.unref?.()
    })

  return {
    notify(request: DesktopPendingRequestSnapshot): void {
      if (platform !== 'darwin' && platform !== 'win32') return
      // Opt-in while Workbench is the primary local confirmation surface.
      if (
        env.GLADE_DESKTOP_NOTIFICATIONS !== '1' ||
        env.GLADE_DISABLE_DESKTOP_NOTIFICATIONS === '1' ||
        env.CI === 'true' ||
        env.CI === '1' ||
        env.NODE_ENV === 'test'
      ) {
        return
      }
      if (notifiedIds.has(request.requestId)) return
      if (notifiedIds.size >= MAX_SEEN_IDS) {
        const oldest = notifiedIds.values().next().value
        if (oldest !== undefined) notifiedIds.delete(oldest)
      }
      notifiedIds.add(request.requestId)

      const { title, subtitle, body } = formatDesktopNotification(request)
      try {
        if (platform === 'darwin') {
          runOsascript([
            '-e',
            MACOS_NOTIFICATION_SCRIPT,
            '--',
            body,
            title,
            subtitle,
          ])
        } else {
          runPowerShell(
            ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_TOAST_SCRIPT],
            {
              ...env,
              GLADE_TOAST_TITLE: title,
              GLADE_TOAST_SUBTITLE: subtitle,
              GLADE_TOAST_BODY: body,
            },
          )
        }
      } catch {
        // Never disrupt confirmation flow if local OS notifications fail.
      }
    },
  }
}

export function createMacOsDesktopNotifier(
  options?: DesktopLocalNotifierOptions,
): DesktopLocalNotifier {
  return createDesktopLocalNotifier(options)
}
