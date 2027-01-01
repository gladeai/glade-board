import {
  createDesktopControlIpcClient,
  DesktopControlIpcError,
  type DesktopControlIpcClient,
} from './desktop-ipc.ts'
import {
  detectDelegatedWorkerFence,
  type DelegatedWorkerFenceResult,
} from './mcp.ts'
import type {
  PlanAutomationInboxEntry,
  PlanControlInboxSnapshot,
  PlanLocalDecisionResult,
  PlanManualRunResult,
  PlanProposalInboxEntry,
  PlanToggleResult,
} from './plan-control.ts'

export interface PlanCliOptions {
  readonly rootDir?: string | undefined
  readonly socketPath?: string | undefined
  readonly client?: DesktopControlIpcClient | undefined
  readonly isInteractiveTty?: boolean | undefined
  readonly detectWorkerFence?: (() => DelegatedWorkerFenceResult) | undefined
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
  if (mins < 60) {
    const rem = secs % 60
    return rem === 0 ? `${String(mins)}m` : `${String(mins)}m ${String(rem)}s`
  }
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  if (hours < 24) {
    return remMins === 0
      ? `${String(hours)}h`
      : `${String(hours)}h ${String(remMins)}m`
  }
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours === 0
    ? `${String(days)}d`
    : `${String(days)}d ${String(remHours)}h`
}

function formatEnforcementLine(
  enforcement: PlanAutomationInboxEntry['enforcement'],
): string {
  switch (enforcement.tier) {
    case 'host-narrowed':
      return `host-narrowed (colleague=${enforcement.colleague}, workspace=${enforcement.workspaceMode}${enforcement.allowedTools ? `, tools=${enforcement.allowedTools.join(',')}` : ''})`
    case 'browser-origin':
      return `browser-origin (persona=${enforcement.persona}, origins=${enforcement.allowedOrigins.join(', ')}, handoff=${enforcement.interactiveHandoff})`
    case 'scb-sandbox':
      return `scb-sandbox (image=${enforcement.imageRef}, grants=${enforcement.scbGrantProfiles.join(', ')})`
  }
}

function formatAccessLine(access: PlanAutomationInboxEntry['access']): string {
  const parts = [`workspace=${access.workspace}`, `network=${access.network}`]
  if (access.allowedHosts && access.allowedHosts.length > 0) {
    parts.push(`hosts=${access.allowedHosts.join(',')}`)
  }
  parts.push(
    `credentials=${access.credentials.length > 0 ? access.credentials.join(',') : '(none)'}`,
  )
  if (access.scopes && access.scopes.length > 0) {
    parts.push(`scopes=${access.scopes.join(',')}`)
  }
  return parts.join(' · ')
}

function redactInboxNonces(
  inbox: PlanControlInboxSnapshot,
): PlanControlInboxSnapshot {
  return {
    ...inbox,
    automations: inbox.automations.map((a) => ({
      ...a,
      brokerNonce: '<redacted>',
    })),
    proposals: inbox.proposals.map((p) => ({
      ...p,
      brokerNonce: '<redacted>',
    })),
  }
}

export function formatPlanInboxText(inbox: PlanControlInboxSnapshot): string {
  const lines: string[] = []
  lines.push(`Plans & Local Automations Inbox · machine=${inbox.machineId}`)
  lines.push('')

  if (inbox.proposals.length === 0) {
    lines.push('Pending Proposed Plans: (none)')
  } else {
    lines.push(`Pending Proposed Plans (${String(inbox.proposals.length)}):`)
    for (const entry of inbox.proposals) {
      const p = entry.proposal
      lines.push(
        `  [PROPOSAL] ${p.proposalId} · project=${p.project} · hydration=${entry.hydrationHint.mode} · expires in ${formatDuration(entry.remainingMs)}`,
      )
      lines.push(`    Digest:      ${entry.proposalDigest.slice(0, 12)}…`)
      lines.push(`    Work:        ${p.work.summary}`)
      lines.push(`    Access:      ${formatAccessLine(p.access)}`)
      lines.push(`    Enforcement: ${formatEnforcementLine(p.enforcement)}`)
      lines.push(`    [UNTRUSTED AGENT INTENT] ${p.intent.title}`)
      lines.push(
        `    Confirm:     glade-board plan inspect ${p.proposalId} | approve ${p.proposalId} | deny ${p.proposalId}`,
      )
    }
  }

  lines.push('')
  if (inbox.automations.length === 0) {
    lines.push('Automations: (none discovered)')
  } else {
    lines.push(`Automations (${String(inbox.automations.length)}):`)
    for (const auto of inbox.automations) {
      const tierTag = auto.attentionTier ? ` · tier=${auto.attentionTier}` : ''
      const reasonTag = auto.approvalReason ? ` (${auto.approvalReason})` : ''
      const statusLabel =
        auto.approvalState === 'approved'
          ? auto.enabled
            ? 'approved/enabled'
            : 'approved/paused'
          : `${auto.approvalState}${reasonTag}`
      lines.push(
        `  [${auto.source.toUpperCase()}] ${auto.slug} · ${statusLabel}${tierTag}`,
      )
      lines.push(
        `    Project:     ${auto.project} · schedule=${auto.scheduleSummary} · coordination=${auto.coordination}`,
      )
      if (auto.nextScheduledAt) {
        lines.push(`    Next tick:   ${auto.nextScheduledAt}`)
      }
      lines.push(
        `    Digest:      ${auto.definitionDigest.slice(0, 12)}…${auto.previousApprovedDigest ? ` (was ${auto.previousApprovedDigest.slice(0, 12)}…)` : ''}`,
      )
      lines.push(`    Enforcement: ${formatEnforcementLine(auto.enforcement)}`)
    }
  }

  if (inbox.activeRuns.length > 0) {
    lines.push('')
    lines.push(`Active runs (${String(inbox.activeRuns.length)}):`)
    for (const run of inbox.activeRuns) {
      lines.push(
        `  ${run.runId} · ${run.slug} (${run.project}) · trigger=${run.triggerKind}${run.interactive ? ' · interactive' : ''} · started=${run.startedAt}`,
      )
    }
  }

  if (inbox.authRequired.length > 0) {
    lines.push('')
    lines.push(
      `Auth required (${String(inbox.authRequired.length)} collapsed):`,
    )
    for (const rec of inbox.authRequired) {
      lines.push(
        `  [AUTH_REQUIRED] ${rec.automationSlug} · scope=${rec.authScope} · failures=${String(rec.failureCount)} · lastSeen=${rec.lastSeenAt}`,
      )
      if (rec.reconnectUrl) {
        lines.push(`    Reconnect:   ${rec.reconnectUrl}`)
      }
      if (rec.reconnectCommand) {
        lines.push(`    Reconnect:   ${rec.reconnectCommand}`)
      }
    }
  }

  if (inbox.diagnostics.length > 0) {
    lines.push('')
    lines.push(`Discovery diagnostics (${String(inbox.diagnostics.length)}):`)
    for (const diag of inbox.diagnostics) {
      lines.push(`  [${diag.source}] ${diag.filePath}: ${diag.message}`)
    }
  }

  return lines.join('\n')
}

export function formatPlanInspectAutomationText(
  auto: PlanAutomationInboxEntry,
): string {
  const lines: string[] = []
  lines.push(`PlanTemplate: ${auto.slug} (${auto.templateId})`)
  lines.push(`  Title:        ${auto.title}`)
  lines.push(
    `  Source:       ${auto.source} (${auto.capabilities.editHintPath ?? auto.filePath})`,
  )
  lines.push(
    `  Project:      ${auto.project} · coordination=${auto.coordination}`,
  )
  lines.push(
    `  State:        ${auto.approvalState} · enabled=${String(auto.enabled)} · stateSeq=${String(auto.stateSeq)}`,
  )
  if (auto.attentionTier || auto.approvalReason) {
    lines.push(
      `  Attention:    tier=${auto.attentionTier ?? 'none'} · reason=${auto.approvalReason ?? 'none'}`,
    )
  }
  lines.push(`  Digest:       ${auto.definitionDigest}`)
  if (auto.previousApprovedDigest) {
    lines.push(`  Prior digest: ${auto.previousApprovedDigest}`)
  }
  lines.push(`  Schedule:     ${auto.scheduleSummary}`)
  if (auto.nextScheduledAt) {
    lines.push(`  Next tick:    ${auto.nextScheduledAt}`)
  }
  lines.push(`  Access:       ${formatAccessLine(auto.access)}`)
  lines.push(`  Enforcement:  ${formatEnforcementLine(auto.enforcement)}`)
  if (auto.enforcement.tier === 'host-narrowed') {
    lines.push(`  Notice:       ${auto.enforcement.narrowingNotice}`)
  }
  if (auto.inputsSummary && auto.inputsSummary.length > 0) {
    lines.push(`  Inputs (${String(auto.inputsSummary.length)}):`)
    for (const input of auto.inputsSummary) {
      const needs =
        input.needs.length > 0 ? ` needs=[${input.needs.join(', ')}]` : ''
      lines.push(
        `    - ${input.id} (${input.label}, on_missing=${input.onMissing}${needs})`,
      )
    }
  }
  if (auto.preStepsSummary.length > 0) {
    lines.push(`  Pre-steps (${String(auto.preStepsSummary.length)}):`)
    for (const step of auto.preStepsSummary) {
      lines.push(`    - ${step}`)
    }
  }
  if (auto.postStepsSummary && auto.postStepsSummary.length > 0) {
    lines.push(`  Post-steps (${String(auto.postStepsSummary.length)}):`)
    for (const step of auto.postStepsSummary) {
      lines.push(`    - ${step}`)
    }
  }
  if (auto.promptText !== undefined) {
    lines.push('')
    lines.push('--- [PROMPT BOUND BY definitionDigest] ---')
    lines.push(auto.promptText)
    lines.push('--- [END PROMPT] ---')
  }
  return lines.join('\n')
}

export function formatPlanInspectProposalText(
  entry: PlanProposalInboxEntry,
): string {
  const p = entry.proposal
  const lines: string[] = []
  lines.push(`Proposed Plan: ${p.proposalId}`)
  lines.push(`  Project:      ${p.project} · machine=${p.machineId}`)
  lines.push(
    `  Origin:       ${p.origin.kind}${p.origin.automationSlug ? ` (${p.origin.automationSlug})` : ''}${p.origin.runId ? ` · run=${p.origin.runId}` : ''}`,
  )
  lines.push(`  Proposal SHA: ${entry.proposalDigest}`)
  lines.push(`  Effects SHA:  ${p.effectsDigest}`)
  lines.push(
    `  Hydration:    ${entry.hydrationHint.mode}${entry.hydrationHint.warmExpiresAt ? ` (warm until ${entry.hydrationHint.warmExpiresAt})` : ''}`,
  )
  lines.push(
    `  Expires:      ${entry.expiresAt} (in ${formatDuration(entry.remainingMs)})`,
  )
  lines.push('')
  lines.push('Broker-verified Work:')
  lines.push(`  Summary:      ${p.work.summary}`)
  if (p.work.diffstat) {
    lines.push(`  Diffstat:     ${p.work.diffstat}`)
  }
  if (p.work.files && p.work.files.length > 0) {
    lines.push(`  Files:        ${p.work.files.join(', ')}`)
  }
  if (p.preflight.expectedHeadOid) {
    lines.push(
      `  Preflight:    HEAD=${p.preflight.expectedHeadOid}${p.preflight.branch ? ` (branch=${p.preflight.branch})` : ''}`,
    )
  }
  lines.push('')
  lines.push(`Access:         ${formatAccessLine(p.access)}`)
  lines.push(`Enforcement:    ${formatEnforcementLine(p.enforcement)}`)
  if (p.enforcement.tier === 'host-narrowed') {
    lines.push(`Notice:         ${p.enforcement.narrowingNotice}`)
  }
  lines.push('')
  lines.push('--- [UNTRUSTED AGENT INTENT] ---')
  lines.push(p.intent.title)
  lines.push(p.intent.summary)
  lines.push('--- [END UNTRUSTED AGENT INTENT] ---')
  if (p.execution.kind === 'delegation') {
    lines.push('')
    lines.push('--- [UNTRUSTED EXECUTION PROMPT] ---')
    lines.push(p.execution.prompt)
    lines.push('--- [END UNTRUSTED EXECUTION PROMPT] ---')
  }
  return lines.join('\n')
}

export function formatPlanUsage(): string {
  return [
    'Usage:',
    '  glade-board plan list [--json]',
    '  glade-board plan inspect <slug-or-proposalId> [--json]',
    '  glade-board plan approve <slug-or-proposalId> [--notes <text>] [--json]',
    '  glade-board plan deny <slug-or-proposalId> [--notes <text>] [--json]',
    '  glade-board plan revoke <slug> [--notes <text>] [--json]',
    '  glade-board plan pause <slug> [--json]',
    '  glade-board plan resume <slug> [--json]',
    '  glade-board plan run <slug> [--interactive] [--wait] [--json]',
    '',
    'All Plan mutations communicate strictly over the local mode-0600 control.sock.',
  ].join('\n')
}

function requireHumanLocalConfirmation(
  verb: string,
  isTty: boolean,
  fence: DelegatedWorkerFenceResult,
): void {
  if (fence.fenced) {
    throw new DesktopControlIpcError(
      403,
      'delegated_worker_fenced',
      `Refusing \`glade-board plan ${verb}\` inside a delegated worker or automation context (signals: ${fence.signals.join(', ')}).`,
    )
  }
  if (!isTty) {
    throw new DesktopControlIpcError(
      403,
      'non_interactive_tty',
      `Refusing \`glade-board plan ${verb}\` without an interactive local TTY (stdin/stdout must be a terminal).`,
    )
  }
}

function resolveTarget(
  inbox: PlanControlInboxSnapshot,
  id: string,
):
  | { readonly kind: 'proposal'; readonly entry: PlanProposalInboxEntry }
  | { readonly kind: 'template'; readonly entry: PlanAutomationInboxEntry } {
  const proposal = inbox.proposals.find((p) => p.proposal.proposalId === id)
  const template = inbox.automations.find(
    (a) => a.slug === id || a.templateId === id,
  )
  if (proposal && template) {
    throw new DesktopControlIpcError(
      409,
      'ambiguous_target',
      `Identifier "${id}" matches both a Proposed Plan and an automation template. Use the full templateId "${template.templateId}" or proposalId.`,
    )
  }
  if (proposal) return { kind: 'proposal', entry: proposal }
  if (template) return { kind: 'template', entry: template }
  throw new DesktopControlIpcError(
    404,
    'target_not_found',
    `No local automation or pending Proposed Plan found matching "${id}".`,
  )
}

export type PlanCliCommandResult =
  | { readonly action: 'help' }
  | { readonly action: 'list'; readonly inbox: PlanControlInboxSnapshot }
  | {
      readonly action: 'inspect'
      readonly kind: 'template'
      readonly entry: PlanAutomationInboxEntry
    }
  | {
      readonly action: 'inspect'
      readonly kind: 'proposal'
      readonly entry: PlanProposalInboxEntry
    }
  | {
      readonly action: 'approve' | 'deny' | 'revoke'
      readonly result: PlanLocalDecisionResult
    }
  | {
      readonly action: 'pause' | 'resume'
      readonly result: PlanToggleResult
    }
  | {
      readonly action: 'run'
      readonly result: PlanManualRunResult
    }

export async function runPlanCliCommand(
  subArgs: readonly string[],
  options: PlanCliOptions = {},
): Promise<PlanCliCommandResult> {
  const write = options.stdout ?? ((line: string) => console.log(line))
  const sub = subArgs[0]
  const jsonOutput = subArgs.includes('--json')
  const isTty =
    options.isInteractiveTty ??
    Boolean(process.stdin.isTTY && process.stdout.isTTY)

  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    write(formatPlanUsage())
    return { action: 'help' }
  }

  const rootDir = flagValue(subArgs, '--dir') ?? options.rootDir
  const socketPath = flagValue(subArgs, '--socket') ?? options.socketPath
  const client =
    options.client ?? createDesktopControlIpcClient({ rootDir, socketPath })
  const checkWorkerFence = (): DelegatedWorkerFenceResult =>
    options.detectWorkerFence
      ? options.detectWorkerFence()
      : detectDelegatedWorkerFence({ rootDir })

  if (sub === 'list') {
    const inbox = await client.getPlansInbox()
    if (jsonOutput) {
      write(JSON.stringify(redactInboxNonces(inbox), null, 2))
    } else {
      write(formatPlanInboxText(inbox))
    }
    return { action: 'list', inbox }
  }

  if (sub === 'inspect') {
    const id = subArgs[1]
    if (!id || id.startsWith('--')) {
      throw new Error(
        'Usage: glade-board plan inspect <slug-or-proposalId> [--json]',
      )
    }
    const inbox = await client.getPlansInbox()
    const target = resolveTarget(inbox, id)
    if (target.kind === 'proposal') {
      if (jsonOutput) {
        write(
          JSON.stringify(
            { ...target.entry, brokerNonce: '<redacted>' },
            null,
            2,
          ),
        )
      } else {
        write(formatPlanInspectProposalText(target.entry))
      }
      return { action: 'inspect', kind: 'proposal', entry: target.entry }
    }
    if (jsonOutput) {
      write(
        JSON.stringify({ ...target.entry, brokerNonce: '<redacted>' }, null, 2),
      )
    } else {
      write(formatPlanInspectAutomationText(target.entry))
    }
    return { action: 'inspect', kind: 'template', entry: target.entry }
  }

  if (sub === 'approve' || sub === 'deny') {
    requireHumanLocalConfirmation(sub, isTty, checkWorkerFence())
    const id = subArgs[1]
    if (!id || id.startsWith('--')) {
      throw new Error(
        `Usage: glade-board plan ${sub} <slug-or-proposalId> [--notes <text>] [--json]`,
      )
    }
    const notes = flagValue(subArgs, '--notes')
    const inbox = await client.getPlansInbox()
    const target = resolveTarget(inbox, id)
    const decision = sub === 'approve' ? 'approved' : 'denied'

    const result =
      target.kind === 'proposal'
        ? await client.submitPlanDecision({
            targetKind: 'proposal',
            targetId: target.entry.proposal.proposalId,
            targetDigest: target.entry.proposalDigest,
            decision,
            confirmationSurface: 'cli-local',
            brokerNonce: target.entry.brokerNonce,
            ...(notes !== undefined ? { notes } : {}),
          })
        : await client.submitPlanDecision({
            targetKind: 'template',
            targetId: target.entry.templateId,
            targetDigest: target.entry.definitionDigest,
            decision,
            confirmationSurface: 'cli-local',
            brokerNonce: target.entry.brokerNonce,
            ...(notes !== undefined ? { notes } : {}),
          })

    if (jsonOutput) {
      write(JSON.stringify(result, null, 2))
    } else if (result.targetKind === 'template') {
      const verbLabel =
        decision === 'approved'
          ? 'Approved PlanTemplate'
          : 'Denied PlanTemplate'
      write(
        `${verbLabel} "${result.slug}" (state=${result.approvalState}, enabled=${String(result.enabled)}, digest=${result.targetDigest.slice(0, 12)}…)${result.outboxQueued ? ' [WAL fsynced; Board mirror queued in outbox]' : ''}.`,
      )
    } else if (result.status === 'denied') {
      write(
        `Denied Proposed Plan "${result.targetId}"${result.outboxQueued ? ' [WAL fsynced; Board audit queued in outbox]' : ''}.`,
      )
    } else if (result.status === 'dispatched') {
      write(
        `Approved & dispatched Proposed Plan "${result.targetId}" -> delegation thread ${result.delegationThreadId} (hydration=${result.hydrationMode})${result.outboxQueued ? ' [WAL fsynced; Board audit queued in outbox]' : ''}.`,
      )
    } else {
      write(
        `Proposed Plan "${result.targetId}" ${result.status}${result.errorCode ? ` (${result.errorCode})` : ''}: ${result.reason}`,
      )
    }

    return { action: sub, result }
  }

  if (sub === 'revoke') {
    requireHumanLocalConfirmation('revoke', isTty, checkWorkerFence())
    const slugOrId = subArgs[1]
    if (!slugOrId || slugOrId.startsWith('--')) {
      throw new Error(
        'Usage: glade-board plan revoke <slug> [--notes <text>] [--json]',
      )
    }
    const notes = flagValue(subArgs, '--notes')
    const inbox = await client.getPlansInbox()
    const auto = inbox.automations.find(
      (a) => a.slug === slugOrId || a.templateId === slugOrId,
    )
    if (!auto) {
      throw new DesktopControlIpcError(
        404,
        'template_not_found',
        `No local automation template found matching "${slugOrId}".`,
      )
    }
    const result = await client.submitPlanDecision({
      targetKind: 'template',
      targetId: auto.templateId,
      targetDigest: auto.definitionDigest,
      decision: 'revoked',
      confirmationSurface: 'cli-local',
      brokerNonce: auto.brokerNonce,
      ...(notes !== undefined ? { notes } : {}),
    })
    if (jsonOutput) {
      write(JSON.stringify(result, null, 2))
    } else {
      write(
        `Revoked PlanTemplate "${auto.slug}" (enabled=false)${result.outboxQueued ? ' [WAL fsynced; Board mirror queued in outbox]' : ''}.`,
      )
    }
    return { action: 'revoke', result }
  }

  if (sub === 'pause' || sub === 'resume') {
    requireHumanLocalConfirmation(sub, isTty, checkWorkerFence())
    const slug = subArgs[1]
    if (!slug || slug.startsWith('--')) {
      throw new Error(`Usage: glade-board plan ${sub} <slug> [--json]`)
    }
    const enabled = sub === 'resume'
    const result = await client.togglePlanAutomation({ slug, enabled })
    if (jsonOutput) {
      write(JSON.stringify(result, null, 2))
    } else {
      write(
        `${enabled ? 'Resumed' : 'Paused'} automation "${result.slug}" (enabled=${String(result.enabled)}, stateSeq=${String(result.stateSeq)})${result.outboxQueued ? ' [Board mirror queued in outbox]' : ''}.`,
      )
    }
    return { action: sub, result }
  }

  if (sub === 'run') {
    requireHumanLocalConfirmation('run', isTty, checkWorkerFence())
    const slug = subArgs[1]
    if (!slug || slug.startsWith('--')) {
      throw new Error(
        'Usage: glade-board plan run <slug> [--waive <input-id>[,<id>...]] [--interactive] [--wait] [--json]',
      )
    }
    const interactive = subArgs.includes('--interactive')
    const wait = subArgs.includes('--wait')
    const waiveRaw = flagValue(subArgs, '--waive')
    const waive = waiveRaw
      ? waiveRaw
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean)
      : undefined
    const result = await client.runPlanAutomation({
      slug,
      interactive,
      wait,
      ...(waive && waive.length > 0 ? { waive } : {}),
      surface: 'cli-local',
    })
    if (jsonOutput) {
      write(JSON.stringify(result, null, 2))
    } else {
      const proposalNote = result.proposalId
        ? ` · proposal=${result.proposalId}`
        : ''
      const errNote = result.error ? ` · ${result.error}` : ''
      write(
        `Manual run ${result.runId} for "${result.slug}": status=${result.status}${proposalNote}${errNote}`,
      )
    }
    return { action: 'run', result }
  }

  throw new Error(`Unknown plan subcommand "${sub}".\n${formatPlanUsage()}`)
}
