import type {
  DesktopHandoffInboxSnapshot,
  DesktopLocalDecisionResult,
  DesktopLocalRevokeResult,
  DesktopPendingRequestSnapshot,
} from '@gladeai/glade-board-protocol/desktop'
import {
  createDesktopControlIpcClient,
  DesktopControlIpcError,
  type DesktopControlIpcClient,
} from './desktop-ipc.ts'

export interface HandoffCliOptions {
  readonly rootDir?: string | undefined
  readonly socketPath?: string | undefined
  readonly client?: DesktopControlIpcClient | undefined
  readonly isInteractiveTty?: boolean | undefined
  readonly stdout?: ((line: string) => void) | undefined
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name)
  if (idx === -1) return undefined
  const next = args[idx + 1]
  if (next === undefined || next.startsWith('--')) {
    throw new Error(`Flag "${name}" requires a value.`)
  }
  return next
}

function formatDuration(ms: number): string {
  const secs = Math.max(0, Math.ceil(ms / 1_000))
  if (secs < 60) return `${String(secs)}s`
  const mins = Math.floor(secs / 60)
  const rem = secs % 60
  return rem === 0 ? `${String(mins)}m` : `${String(mins)}m ${String(rem)}s`
}

function formatPostcondition(
  postcondition: DesktopPendingRequestSnapshot['postcondition'],
): string {
  if (!postcondition) return '(none)'
  switch (postcondition.type) {
    case 'url_matches':
      return `url_matches ${postcondition.pattern}`
    case 'origin_matches':
      return `origin_matches ${postcondition.origin}`
    case 'ax_present':
      return `ax_present ${postcondition.bundleId} (${postcondition.role})`
  }
}

/**
 * Format the local desktop confirmation inbox for terminal operators.
 * Broker-derived facts are always rendered first; untrusted agent text is
 * visually separated and labeled explicitly.
 */
export function formatHandoffInboxText(
  inbox: DesktopHandoffInboxSnapshot,
): string {
  const lines: string[] = []
  lines.push(`Desktop Handoff Inbox · ${inbox.narrowingNotice}`)
  lines.push('')

  if (inbox.requests.length === 0) {
    lines.push('Pending requests: (none)')
  } else {
    lines.push(`Pending requests (${String(inbox.requests.length)}):`)
    for (const req of inbox.requests) {
      lines.push(`  [${req.kind.toUpperCase()}] ${req.requestId}`)
      lines.push(
        `    Broker facts: project=${req.project} · persona=${req.persona} · colleague=${req.colleague}`,
      )
      lines.push(
        `    Attempt:      thread=${req.threadId} · assignment=${req.assignmentId} · attempt=${req.attemptId} · leaseEpoch=${String(req.leaseEpoch)}`,
      )
      lines.push(
        `    Originating:  ${req.originatingPageUrl ?? '(no active page)'}`,
      )
      if (req.blockedNavigation) {
        const nav = req.blockedNavigation
        const via =
          nav.kind === 'server-3xx-from-allowed'
            ? `verified server ${String(nav.statusCode ?? '3xx')} redirect: ${nav.sourceUrl ?? '(allowed)'} -> ${nav.targetUrl}`
            : `agent-direct navigation (blocked): ${nav.targetUrl}`
        lines.push(`    Redirect:     ${via}`)
      }
      if (req.addOrigins && req.addOrigins.length > 0) {
        lines.push(`    Add origins:  ${req.addOrigins.join(', ')}`)
      }
      if (req.postcondition) {
        lines.push(
          `    Postcondition:${' '}${formatPostcondition(req.postcondition)}`,
        )
      }
      lines.push(`    Expires in:   ${formatDuration(req.remainingMs)}`)
      lines.push(`    [UNTRUSTED AGENT REASON]`)
      lines.push(`      ${req.untrustedAgentReason}`)
      if (req.kind === 'handoff') {
        lines.push(
          `    Actions:      glade-board handoff resume ${req.requestId}  |  glade-board handoff deny ${req.requestId}`,
        )
      } else if (req.kind === 'expand') {
        lines.push(
          `    Actions:      glade-board handoff approve ${req.requestId}  |  glade-board handoff deny ${req.requestId}`,
        )
      }
    }
  }

  lines.push('')
  if (inbox.grants.length === 0) {
    lines.push('Active grants: (none)')
  } else {
    lines.push(`Active grants (${String(inbox.grants.length)}):`)
    for (const grant of inbox.grants) {
      lines.push(
        `  [${grant.state.toUpperCase()}] ${grant.grantId} · project=${grant.project} · persona=${grant.persona} · epoch=${String(grant.epoch)}`,
      )
      lines.push(`    Origins:      ${grant.allowedOrigins.join(', ')}`)
      lines.push(
        `    Current URL:  ${grant.originatingPageUrl ?? '(none)'} · TTL left: ${formatDuration(grant.remainingMs)}`,
      )
      lines.push(
        `    Revoke:       glade-board handoff revoke ${grant.grantId}`,
      )
    }
  }

  return lines.join('\n')
}

export function formatHandoffUsage(): string {
  return [
    'Usage:',
    '  glade-board handoff list [--json] [--dir <home>] [--socket <path>]',
    '  glade-board handoff approve <requestId> [--remember] [--profile <persona>] [--notes <text>] [--json] [--dir <home>] [--socket <path>]',
    '  glade-board handoff deny <requestId> [--notes <text>] [--json] [--dir <home>] [--socket <path>]',
    '  glade-board handoff resume <requestId> [--notes <text>] [--json] [--dir <home>] [--socket <path>]',
    '  glade-board handoff revoke <grantId> [--notes <text>] [--json] [--dir <home>] [--socket <path>]',
  ].join('\n')
}

function requireInteractiveTty(
  subcommand: string,
  isInteractiveTty: boolean,
): void {
  if (!isInteractiveTty) {
    throw new DesktopControlIpcError(
      403,
      'tty_required',
      `glade-board handoff ${subcommand} requires an interactive TTY for local human confirmation.`,
    )
  }
}

function findPendingRequest(
  inbox: DesktopHandoffInboxSnapshot,
  idOrMessageId: string,
): DesktopPendingRequestSnapshot {
  const match = inbox.requests.find(
    (r) =>
      r.requestId === idOrMessageId || r.requestMessageId === idOrMessageId,
  )
  if (!match) {
    throw new DesktopControlIpcError(
      404,
      'request_not_found',
      `No pending desktop request matches "${idOrMessageId}". Run \`glade-board handoff list\` to see active requests.`,
    )
  }
  return match
}

export type HandoffCliResult =
  | { readonly action: 'list'; readonly inbox: DesktopHandoffInboxSnapshot }
  | {
      readonly action: 'approve' | 'deny' | 'resume'
      readonly result: DesktopLocalDecisionResult
    }
  | { readonly action: 'revoke'; readonly result: DesktopLocalRevokeResult }

/**
 * Execute `glade-board handoff <subcommand> ...` against the local mode-0600
 * confirmation socket.
 */
export async function runHandoffCliCommand(
  subArgs: readonly string[],
  options: HandoffCliOptions = {},
): Promise<HandoffCliResult> {
  const sub = subArgs[0]
  const jsonOutput = subArgs.includes('--json')
  const write = options.stdout ?? ((line: string) => console.log(line))
  const isTty =
    options.isInteractiveTty ??
    Boolean(process.stdin.isTTY && process.stdout.isTTY)

  if (!sub || sub === '--help' || sub === '-h') {
    throw new Error(formatHandoffUsage())
  }

  const rootDir = flagValue(subArgs, '--dir') ?? options.rootDir
  const socketPath = flagValue(subArgs, '--socket') ?? options.socketPath
  const client =
    options.client ?? createDesktopControlIpcClient({ rootDir, socketPath })

  if (sub === 'list') {
    const inbox = await client.getInbox()
    if (jsonOutput) {
      // Never print raw brokerNonce values in `handoff list --json` output so
      // non-interactive readers cannot scrape nonces from stdout logs.
      const redacted: DesktopHandoffInboxSnapshot = {
        narrowingNotice: inbox.narrowingNotice,
        grants: inbox.grants,
        requests: inbox.requests.map((r) => ({
          ...r,
          brokerNonce: '<redacted>',
        })),
      }
      write(JSON.stringify(redacted, null, 2))
    } else {
      write(formatHandoffInboxText(inbox))
    }
    return { action: 'list', inbox }
  }

  if (sub === 'approve' || sub === 'deny' || sub === 'resume') {
    requireInteractiveTty(sub, isTty)
    const targetId = subArgs[1]
    if (!targetId || targetId.startsWith('--')) {
      throw new Error(
        `Usage: glade-board handoff ${sub} <requestId> [--notes <text>] [--json]`,
      )
    }
    const notes = flagValue(subArgs, '--notes')
    const rememberFlag = subArgs.includes('--remember')
    const rememberProfile = flagValue(subArgs, '--profile')
    if ((rememberFlag || rememberProfile !== undefined) && sub !== 'approve') {
      throw new DesktopControlIpcError(
        400,
        'remember_not_allowed',
        '--remember and --profile are only supported with `glade-board handoff approve`.',
      )
    }
    const inbox = await client.getInbox()
    const req = findPendingRequest(inbox, targetId)

    if (sub === 'approve' && req.kind !== 'expand') {
      throw new DesktopControlIpcError(
        400,
        'decision_kind_mismatch',
        `Request "${req.requestId}" has kind "${req.kind}". Use \`glade-board handoff resume ${req.requestId}\` for handoff requests.`,
      )
    }
    if (sub === 'resume' && req.kind !== 'handoff') {
      throw new DesktopControlIpcError(
        400,
        'decision_kind_mismatch',
        `Request "${req.requestId}" has kind "${req.kind}". Use \`glade-board handoff approve ${req.requestId}\` for expand requests.`,
      )
    }

    const decision =
      sub === 'approve' ? 'approved' : sub === 'resume' ? 'resumed' : 'denied'
    const result = await client.submitDecision({
      requestMessageId: req.requestMessageId,
      requestDigest: req.requestDigest,
      brokerNonce: req.brokerNonce,
      decision,
      confirmationSurface: 'cli-local',
      ...(notes !== undefined ? { notes } : {}),
      ...(rememberFlag || rememberProfile !== undefined
        ? {
            remember: {
              scope: 'project' as const,
              ...(rememberProfile !== undefined
                ? { profile: rememberProfile }
                : {}),
            },
          }
        : {}),
    })

    if (jsonOutput) {
      write(JSON.stringify(result, null, 2))
    } else if (result.status === 'unsatisfied') {
      write(
        `Handoff "${result.requestId}" NOT resumed (postcondition unsatisfied): ${result.reason}`,
      )
      if (result.currentOrigin) {
        write(`  Current originating origin: ${result.currentOrigin}`)
      }
      write(
        '  Handoff freeze remains active. Complete the step in Chrome and run `glade-board handoff resume` again.',
      )
    } else if (result.status === 'declined') {
      write(
        `Denied desktop request "${result.requestId}"${result.outboxQueued ? ' (WAL fsynced; Board audit queued in outbox)' : ''}.`,
      )
    } else if (result.status === 'provisioning') {
      const actionLabel =
        result.decision === 'resumed'
          ? 'Confirmed handoff resume'
          : 'Approved origin expansion'
      const savedNote = result.remembered
        ? ` [saved standing grant "${result.remembered.id}" for ${result.remembered.project}]`
        : ''
      write(
        `${actionLabel} "${result.requestId}" (browser provisioning in background)${savedNote}${result.outboxQueued ? ' [WAL fsynced; Board audit queued in outbox]' : ''}.`,
      )
    } else if (result.decision === 'resumed') {
      write(
        `Resumed handoff "${result.requestId}" on ${result.landedUrl ?? result.landedOrigin ?? 'allowed origin'} (epoch ${String(result.epoch ?? '?')})${result.outboxQueued ? ' [WAL fsynced; Board audit queued in outbox]' : ''}.`,
      )
    } else {
      const savedNote = result.remembered
        ? ` [saved standing grant "${result.remembered.id}" for ${result.remembered.project}]`
        : ''
      write(
        `Approved origin expansion "${result.requestId}" -> allowedOrigins: ${(result.allowedOrigins ?? []).join(', ')}${savedNote}${result.outboxQueued ? ' [WAL fsynced; Board audit queued in outbox]' : ''}.`,
      )
    }

    return { action: sub, result }
  }

  if (sub === 'revoke') {
    requireInteractiveTty('revoke', isTty)
    const grantId = subArgs[1]
    if (!grantId || grantId.startsWith('--')) {
      throw new Error('Usage: glade-board handoff revoke <grantId> [--json]')
    }
    const result = await client.revokeGrant(grantId)
    if (jsonOutput) {
      write(JSON.stringify(result, null, 2))
    } else {
      write(
        `Revoked desktop grant "${result.grantId}" (human_revoked latched for attempt; auditDigest=${result.auditSummary.auditDigest.slice(0, 12)}…)${result.outboxQueued ? ' [WAL fsynced; Board audit queued in outbox]' : ''}.`,
      )
    }
    return { action: 'revoke', result }
  }

  throw new Error(
    `Unknown handoff subcommand "${sub}".\n${formatHandoffUsage()}`,
  )
}
