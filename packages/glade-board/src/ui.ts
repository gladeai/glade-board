import { styleText } from 'node:util'
import cliui from 'cliui'
import type { DoctorTargetHealth } from './executor.ts'
import { isWorkerPresenceFresh, type WorkerPresenceRecord } from './presence.ts'
import { classifyTargetDomain } from './targets.ts'
import type { BoardThreadSummary } from './threads.ts'

export interface RenderMachineEntry {
  readonly machineId: string
  readonly machineName?: string | undefined
  readonly platform?: string | undefined
  readonly updatedAt?: string | undefined
  readonly ttlMs?: number | undefined
  readonly targets: readonly DoctorTargetHealth[]
}

export interface RenderSummaryOptions {
  readonly mode: 'setup' | 'status'
  readonly boardLabel: string
  readonly inspectorUrl: string
  readonly workers: readonly RenderMachineEntry[]
  readonly activeThreads?: readonly BoardThreadSummary[] | undefined
  readonly thisMachineId?: string | undefined
  readonly serviceLabel?: string | undefined
  readonly updates?: readonly string[] | undefined
  readonly updateHint?: string | undefined
  readonly verbose?: boolean | undefined
  readonly columns?: number | undefined
  readonly color?: boolean | undefined
}

function makeStyler(useColor: boolean) {
  const apply = (
    format: Parameters<typeof styleText>[0],
    text: string,
  ): string => (useColor ? styleText(format, text) : text)
  return {
    bold: (s: string) => apply('bold', s),
    dim: (s: string) => apply('dim', s),
    green: (s: string) => apply('green', s),
    yellow: (s: string) => apply('yellow', s),
    cyan: (s: string) => apply('cyan', s),
  }
}

export function friendlyMachineLabel(
  machineId: string,
  platform?: string,
): string {
  if (platform === 'darwin' || machineId.startsWith('mac:')) return 'Mac'
  if (platform === 'win32' || machineId.startsWith('win:')) return 'Windows'
  if (platform === 'linux' || machineId.startsWith('linux:')) return 'Linux'
  return machineId
}

export function humanDegradedReason(
  reason: string | undefined,
  verbose: boolean,
): string {
  if (!reason) return 'unavailable'
  if (verbose) return reason
  if (reason.startsWith('auth_method_mismatch')) return 'needs claude.ai login'
  if (reason.startsWith('unsupported_auth_method'))
    return 'needs claude.ai login'
  if (reason === 'claude_not_logged_in') return 'needs claude login'
  if (reason === 'no_live_editor') return 'open VS Code'
  if (reason.startsWith('provider_unconfigured')) return 'needs provider setup'
  if (reason.startsWith('missing_env_key')) return 'missing API credential'
  if (reason.startsWith('model_metadata_missing')) return 'model not in cache'
  if (reason.startsWith('invalid_model_slug')) return 'invalid model slug'
  return reason
}

interface FormattedUsage {
  readonly plain: string
  readonly styled: string
}

function formatUsageCompact(
  t: DoctorTargetHealth,
  s: ReturnType<typeof makeStyler>,
): FormattedUsage | undefined {
  const win = t.usage?.windows?.[0]
  if (!win || win.usedPercent === undefined) return undefined
  const reset = win.resetsAt
    ? ` · resets ${win.resetsAt}`
    : win.resetsIn
      ? ` · resets in ${win.resetsIn}`
      : ''
  const pct = `${String(win.usedPercent)}%`
  const tail = ` used · ${win.label}${reset}`
  const styledPct = win.usedPercent >= 80 ? s.yellow(pct) : pct
  return {
    plain: `${pct}${tail}`,
    styled: `${styledPct}${s.dim(tail)}`,
  }
}

function splitTargetDomain(t: DoctorTargetHealth): {
  readonly domain: 'work' | 'personal' | 'other'
  readonly shortName: string
} {
  const domain = classifyTargetDomain(t)
  if (domain === 'work') {
    return {
      domain: 'work',
      shortName: t.name.replace(/^work-/, ''),
    }
  }
  if (domain === 'personal') {
    return {
      domain: 'personal',
      shortName: t.name.replace(/^personal-/, ''),
    }
  }
  return { domain: 'other', shortName: t.name }
}

interface ColleagueRow {
  readonly domain: 'work' | 'personal' | 'other'
  readonly name: string
  readonly fullName: string
  readonly machines: string[]
  readonly usage?: FormattedUsage | undefined
}

/**
 * Render a calm, width-responsive summary for `glade-board setup` and
 * `glade-board status` using `cliui` + Node 24's built-in `styleText`.
 */
export function renderBoardSummary(opts: RenderSummaryOptions): string {
  const rawCols = opts.columns ?? process.stdout.columns ?? 80
  const width = Math.max(30, Math.min(rawCols, 96))
  const narrow = width < 60
  const useColor =
    opts.color ?? Boolean(process.stdout.isTTY && !process.env.NO_COLOR)
  const s = makeStyler(useColor)

  // Render header independently so wrapping on narrow terminals never splices
  // the intact URL into the middle of the connection message.
  const headerUi = cliui({ width, wrap: true })
  headerUi.div({
    text: `${s.green('✓')} ${s.bold('glade-board')} ${s.dim('·')} ${opts.boardLabel}`,
    padding: [1, 0, 0, 2],
  })
  const headerBlock = `${headerUi.toString()}\n    ${s.dim(opts.inspectorUrl)}\n\n`

  const ui = cliui({ width, wrap: true })

  // Partition fresh vs offline machines
  const freshWorkers: RenderMachineEntry[] = []
  const offlineWorkers: RenderMachineEntry[] = []
  for (const w of opts.workers) {
    const isStale =
      w.updatedAt !== undefined &&
      !isWorkerPresenceFresh(w as WorkerPresenceRecord)
    if (isStale) offlineWorkers.push(w)
    else freshWorkers.push(w)
  }

  // Disambiguate machine labels if two machines share the same OS
  const osCounts = new Map<string, number>()
  for (const w of freshWorkers) {
    const label = friendlyMachineLabel(w.machineId, w.platform)
    osCounts.set(label, (osCounts.get(label) ?? 0) + 1)
  }
  const compactLabel = (w: RenderMachineEntry): string => {
    if (w.machineName) return w.machineName
    const base = friendlyMachineLabel(w.machineId, w.platform)
    if ((osCounts.get(base) ?? 0) <= 1) return base
    const host = /^(?:win|mac|linux):([^.]+)/.exec(w.machineId)?.[1]
    return host ?? w.machineId
  }
  const labels = freshWorkers.map(compactLabel)
  const machineLabels = new Map<string, string>()
  for (const w of opts.workers) {
    const compact = compactLabel(w)
    // Names and short hostnames can collide. Keep each contributing
    // machine distinguishable when grouping colleagues by machine.
    const needsId =
      opts.verbose || labels.indexOf(compact) !== labels.lastIndexOf(compact)
    machineLabels.set(
      w.machineId,
      needsId
        ? w.machineName
          ? `${w.machineName} [${w.machineId}]`
          : w.machineId
        : compact,
    )
  }
  const machineLabel = (id: string): string =>
    machineLabels.get(id) ?? (opts.verbose ? id : friendlyMachineLabel(id))

  // Aggregate ready colleagues across all online machines
  const readyMap = new Map<string, ColleagueRow>()
  const degradedList: {
    readonly fullName: string
    readonly shortName: string
    readonly machineLabel: string
    readonly reason: string
  }[] = []

  for (const w of freshWorkers) {
    const mLabel = machineLabel(w.machineId)
    for (const t of w.targets) {
      const { domain, shortName } = splitTargetDomain(t)
      if (t.ready) {
        const key = `${domain}:${shortName}`
        const existing = readyMap.get(key)
        const usage = formatUsageCompact(t, s)
        if (existing) {
          if (!existing.machines.includes(mLabel)) {
            existing.machines.push(mLabel)
          }
          if (!existing.usage && usage) {
            readyMap.set(key, { ...existing, usage })
          }
        } else {
          readyMap.set(key, {
            domain,
            name: shortName,
            fullName: t.name,
            machines: [mLabel],
            usage,
          })
        }
      } else {
        degradedList.push({
          fullName: t.name,
          shortName,
          machineLabel: mLabel,
          reason: humanDegradedReason(t.reason, Boolean(opts.verbose)),
        })
      }
    }
  }

  const readyFullNames = new Set([...readyMap.values()].map((r) => r.fullName))

  // Colleagues section
  ui.div({ text: s.bold('Colleagues'), padding: [0, 0, 0, 2] })

  if (readyMap.size === 0) {
    ui.div({
      text: s.dim('No ready colleagues online yet.'),
      padding: [0, 0, 1, 4],
    })
  } else {
    const domains: { key: 'work' | 'personal' | 'other'; label: string }[] = [
      { key: 'work', label: 'Work' },
      { key: 'personal', label: 'Personal' },
      { key: 'other', label: 'Other' },
    ]
    const domainGroups: {
      readonly label: string
      readonly grouped: {
        readonly names: string[]
        readonly machines: string
        readonly usage?: FormattedUsage | undefined
      }[]
    }[] = []

    for (const d of domains) {
      const rows = [...readyMap.values()]
        .filter((r) => r.domain === d.key)
        .sort((a, b) => a.name.localeCompare(b.name))
      if (rows.length === 0) continue

      // Group rows with identical machine sets & no usage into one calm line
      const grouped: {
        readonly names: string[]
        readonly machines: string
        readonly usage?: FormattedUsage | undefined
      }[] = []
      for (const r of rows) {
        const mStr = r.machines.join(', ')
        const prev = grouped.at(-1)
        if (prev && !r.usage && !prev.usage && prev.machines === mStr) {
          prev.names.push(r.name)
        } else {
          grouped.push({ names: [r.name], machines: mStr, usage: r.usage })
        }
      }
      domainGroups.push({ label: d.label, grouped })
    }

    // Content-size the middle column so machine tags stay close & left-aligned.
    const labelColWidth = 14
    const maxMiddlePlain = domainGroups.reduce((max, dg) => {
      for (const g of dg.grouped) {
        const plain = g.usage
          ? `${g.names.join(', ')}  ${g.usage.plain}`
          : g.names.join(', ')
        if (plain.length > max) max = plain.length
      }
      return max
    }, 0)
    const maxMachinePlain = domainGroups.reduce((max, dg) => {
      for (const g of dg.grouped) {
        const len = g.machines.length + 2
        if (len > max) max = len
      }
      return max
    }, 0)
    const availableMiddle = Math.max(
      16,
      width - labelColWidth - maxMachinePlain - 2,
    )
    const middleColWidth = Math.min(maxMiddlePlain + 4, availableMiddle)

    for (const dg of domainGroups) {
      if (narrow) {
        ui.div({ text: s.cyan(dg.label), padding: [0, 0, 0, 4] })
        for (const g of dg.grouped) {
          const usagePart = g.usage ? `  ${g.usage.styled}` : ''
          ui.div({
            text: `${g.names.join(', ')}${usagePart}  ${s.dim(`(${g.machines})`)}`,
            padding: [0, 0, 0, 6],
          })
        }
      } else {
        for (let i = 0; i < dg.grouped.length; i += 1) {
          const g = dg.grouped[i]!
          const labelCol = i === 0 ? s.cyan(dg.label) : ''
          const nameText = g.usage
            ? `${g.names.join(', ')}  ${g.usage.styled}`
            : g.names.join(', ')
          ui.div(
            { text: labelCol, width: labelColWidth, padding: [0, 2, 0, 4] },
            { text: nameText, width: middleColWidth, padding: [0, 4, 0, 0] },
            {
              text: s.dim(`(${g.machines})`),
              padding: [0, 0, 0, 0],
            },
          )
        }
      }
    }
    ui.div({ text: '', padding: [0, 0, 0, 0] })
  }

  // Active in-flight delegations (only shown when something is currently claimed or ready)
  if (opts.activeThreads && opts.activeThreads.length > 0) {
    ui.div({ text: s.bold('Active'), padding: [0, 0, 0, 2] })
    for (const t of opts.activeThreads.slice(0, 5)) {
      const stateWord = t.state === 'claimed' ? 'running' : t.state
      const where = t.machine ? ` (${machineLabel(t.machine)})` : ''
      const who = t.colleague ? `${t.colleague} ` : ''
      ui.div({
        text: `${s.cyan(t.project)}  ${who}${s.dim(`${stateWord}${where}`)}`,
        padding: [0, 0, 0, 4],
      })
    }
    ui.div({ text: '', padding: [0, 0, 0, 0] })
  }

  // Only surface degraded targets that have NO healthy machine covering them
  // (unless --verbose is requested, which shows every machine-level issue).
  const visibleDegraded = opts.verbose
    ? degradedList
    : degradedList.filter((d) => !readyFullNames.has(d.fullName))

  if (visibleDegraded.length > 0) {
    ui.div({ text: s.yellow('Needs attention'), padding: [0, 0, 0, 2] })
    for (const d of visibleDegraded) {
      ui.div({
        text: `${s.yellow('!')} ${d.fullName} ${s.dim(`(${d.machineLabel})`)} — ${d.reason}`,
        padding: [0, 0, 0, 4],
      })
    }
    ui.div({ text: '', padding: [0, 0, 0, 0] })
  }

  if (opts.verbose && offlineWorkers.length > 0) {
    ui.div({ text: s.dim('Offline machines'), padding: [0, 0, 0, 2] })
    for (const w of offlineWorkers) {
      const ageMin = w.updatedAt
        ? Math.max(
            1,
            Math.round((Date.now() - Date.parse(w.updatedAt)) / 60_000),
          )
        : 0
      ui.div({
        text: s.dim(
          `• ${machineLabel(w.machineId)}  (last seen ${String(ageMin)}m ago)`,
        ),
        padding: [0, 0, 0, 4],
      })
    }
    ui.div({ text: '', padding: [0, 0, 0, 0] })
  }

  // Footer (setup service status + any mutations performed)
  if (opts.mode === 'setup' && opts.serviceLabel) {
    const thisLabel = opts.thisMachineId
      ? machineLabel(opts.thisMachineId)
      : undefined
    const machineSuffix = thisLabel ? s.dim(` (${thisLabel})`) : ''
    ui.div({
      text: `${s.green('✓')} ${opts.serviceLabel}${machineSuffix}`,
      padding: [0, 0, 0, 2],
    })
  }
  if (opts.updates && opts.updates.length > 0) {
    const summary =
      opts.updates.length === 1
        ? opts.updates[0]!
        : `Changes: ${opts.updates.join(', ')}`
    ui.div({
      text: s.dim(summary),
      padding: [0, 0, 0, 4],
    })
  }
  if (opts.updateHint) {
    ui.div({
      text: s.dim(opts.updateHint),
      padding: [0, 0, 0, 2],
    })
  }

  // Normalize to one trailing blank line before returning to the shell prompt.
  return `${headerBlock}${ui.toString().trimEnd()}\n\n`
}
