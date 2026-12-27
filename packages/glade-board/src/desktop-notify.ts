import { execFile } from 'node:child_process'
import type { DesktopPendingRequestSnapshot } from '@gladeai/glade-board-protocol/desktop'

const MACOS_NOTIFICATION_SCRIPT = [
  'on run argv',
  '  display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)',
  'end run',
].join('\n')

const MAX_SEEN_IDS = 512

export interface DesktopLocalNotifier {
  notify(request: DesktopPendingRequestSnapshot): void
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

export function createMacOsDesktopNotifier(options?: {
  readonly platform?: NodeJS.Platform | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly runOsascript?: ((args: readonly string[]) => void) | undefined
}): DesktopLocalNotifier {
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

  return {
    notify(request: DesktopPendingRequestSnapshot): void {
      if (platform !== 'darwin') return
      // Opt-in while Workbench is the primary local confirmation surface:
      // osascript banners attribute to Script Editor and cannot deep-link.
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
        runOsascript([
          '-e',
          MACOS_NOTIFICATION_SCRIPT,
          '--',
          body,
          title,
          subtitle,
        ])
      } catch {
        // Never disrupt confirmation flow if Notification Center fails.
      }
    },
  }
}
