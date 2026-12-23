import type { DesktopBrokerErrorCode } from '@gladeai/glade-board-protocol/desktop'

export class DesktopBrokerError extends Error {
  readonly code: DesktopBrokerErrorCode
  readonly details?: Readonly<Record<string, unknown>> | undefined

  constructor(
    code: DesktopBrokerErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message)
    this.name = 'DesktopBrokerError'
    this.code = code
    if (details !== undefined) {
      this.details = details
    }
  }
}

export function isDesktopBrokerError(
  error: unknown,
): error is DesktopBrokerError {
  return error instanceof DesktopBrokerError
}
