import type { PlanMissedWindowDisposition } from '@gladeai/glade-board-protocol/plan'

export interface ParsedCronField {
  readonly wildcard: boolean
  readonly values: ReadonlySet<number>
}

export interface ParsedCronExpression {
  readonly source: string
  readonly minute: ParsedCronField
  readonly hour: ParsedCronField
  readonly dayOfMonth: ParsedCronField
  readonly month: ParsedCronField
  readonly dayOfWeek: ParsedCronField
}

export type MissedWindowEvaluation =
  | { readonly action: 'none' }
  | {
      readonly action: 'fire'
      readonly scheduledAtMs: number
      readonly disposition: 'on-time' | 'coalesced-wake'
      readonly missedCount: number
    }
  | {
      readonly action: 'skip'
      readonly scheduledAtMs: number
      readonly disposition: 'skipped-outside-window'
      readonly missedCount: number
    }

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function getZoneFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    })
    formatterCache.set(timeZone, fmt)
  }
  return fmt
}

export function assertValidIanaTimeZone(timeZone: string): void {
  const trimmed = timeZone.trim()
  if (trimmed.length === 0 || trimmed !== timeZone) {
    throw new Error(`Invalid IANA timezone "${timeZone}".`)
  }
  try {
    getZoneFormatter(timeZone)
  } catch (err) {
    throw new Error(
      `Invalid IANA timezone "${timeZone}": ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

function parseIntStrict(raw: string, label: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${label} value "${raw}".`)
  }
  return Number.parseInt(raw, 10)
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  label: string,
  normalizeValue?: (n: number) => number,
): ParsedCronField {
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new Error(`Empty cron ${label} field.`)
  }
  const values = new Set<number>()
  const parts = trimmed.split(',')
  const wildcard = trimmed === '*'

  for (const part of parts) {
    if (part.length === 0) {
      throw new Error(
        `Invalid empty list entry in cron ${label} field "${raw}".`,
      )
    }
    const stepSplit = part.split('/')
    if (stepSplit.length > 2) {
      throw new Error(`Invalid step syntax "${part}" in cron ${label} field.`)
    }
    const rangePart = stepSplit[0]!
    const step =
      stepSplit.length === 2
        ? parseIntStrict(stepSplit[1]!, `${label} step`)
        : 1
    if (step <= 0) {
      throw new Error(`Cron ${label} step must be positive in "${part}".`)
    }

    let start: number
    let end: number
    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-')
      if (bounds.length !== 2) {
        throw new Error(`Invalid range "${rangePart}" in cron ${label} field.`)
      }
      start = parseIntStrict(bounds[0]!, `${label} range start`)
      end = parseIntStrict(bounds[1]!, `${label} range end`)
      if (start > end) {
        throw new Error(
          `Cron ${label} range start ${start} exceeds end ${end} in "${part}".`,
        )
      }
    } else {
      const single = parseIntStrict(rangePart, label)
      start = single
      end = stepSplit.length === 2 ? max : single
    }

    if (start < min || end > max) {
      throw new Error(
        `Cron ${label} value out of range [${min}, ${max}] in "${part}".`,
      )
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalizeValue ? normalizeValue(v) : v)
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron ${label} field "${raw}" matched no values.`)
  }
  return { wildcard, values }
}

/**
 * Strictly parse a 5-field cron expression (`minute hour dom month dow`).
 * Accepts `0` or `7` for Sunday in the day-of-week field.
 */
export function parseCronExpression(expression: string): ParsedCronExpression {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new Error(
      `Cron expression must have exactly 5 fields (got ${fields.length}): "${expression}".`,
    )
  }
  return {
    source: expression.trim(),
    minute: parseCronField(fields[0]!, 0, 59, 'minute'),
    hour: parseCronField(fields[1]!, 0, 23, 'hour'),
    dayOfMonth: parseCronField(fields[2]!, 1, 31, 'day-of-month'),
    month: parseCronField(fields[3]!, 1, 12, 'month'),
    dayOfWeek: parseCronField(fields[4]!, 0, 7, 'day-of-week', (n) =>
      n === 7 ? 0 : n,
    ),
  }
}

interface ZonedWallClock {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly dayOfWeek: number
  /** Canonical local wall-clock stamp `YYYY-MM-DDTHH:MM` used for DST fall-back dedupe. */
  readonly localKey: string
}

function getZonedWallClock(
  utcMs: number,
  fmt: Intl.DateTimeFormat,
): ZonedWallClock {
  const parts = fmt.formatToParts(new Date(utcMs))
  let year = 0
  let month = 0
  let day = 0
  let hour = 0
  let minute = 0
  let weekday = ''
  let yearStr = ''
  let monthStr = ''
  let dayStr = ''
  let hourStr = ''
  let minuteStr = ''

  for (const part of parts) {
    switch (part.type) {
      case 'year':
        yearStr = part.value
        year = Number.parseInt(part.value, 10)
        break
      case 'month':
        monthStr = part.value
        month = Number.parseInt(part.value, 10)
        break
      case 'day':
        dayStr = part.value
        day = Number.parseInt(part.value, 10)
        break
      case 'hour':
        // Node's h23 can occasionally emit "24" for midnight in some ICU builds; normalize to "00".
        hour = Number.parseInt(part.value, 10) % 24
        hourStr = String(hour).padStart(2, '0')
        break
      case 'minute':
        minuteStr = part.value
        minute = Number.parseInt(part.value, 10)
        break
      case 'weekday':
        weekday = part.value
        break
    }
  }

  const dayOfWeek = WEEKDAY_MAP[weekday]
  if (dayOfWeek === undefined) {
    throw new Error(
      `Unexpected weekday token "${weekday}" from Intl.DateTimeFormat.`,
    )
  }
  return {
    year,
    month,
    day,
    hour,
    minute,
    dayOfWeek,
    localKey: `${yearStr}-${monthStr}-${dayStr}T${hourStr}:${minuteStr}`,
  }
}

function matchesCron(
  parsed: ParsedCronExpression,
  wall: ZonedWallClock,
): boolean {
  if (!parsed.minute.values.has(wall.minute)) return false
  if (!parsed.hour.values.has(wall.hour)) return false
  if (!parsed.month.values.has(wall.month)) return false

  const domMatches = parsed.dayOfMonth.values.has(wall.day)
  const dowMatches = parsed.dayOfWeek.values.has(wall.dayOfWeek)
  // Standard Vixie cron semantics: when both dom and dow are restricted
  // (neither is wildcard '*'), a match on EITHER fires.
  if (!parsed.dayOfMonth.wildcard && !parsed.dayOfWeek.wildcard) {
    return domMatches || dowMatches
  }
  return domMatches && dowMatches
}

function alignNextMinuteUtc(afterMs: number): number {
  return Math.floor(afterMs / 60_000) * 60_000 + 60_000
}

function seedPriorFallBackKeys(
  parsed: ParsedCronExpression,
  fmt: Intl.DateTimeFormat,
  startMs: number,
): Set<string> {
  const seen = new Set<string>()
  for (let probe = startMs - 120 * 60_000; probe < startMs; probe += 60_000) {
    const w = getZonedWallClock(probe, fmt)
    if (matchesCron(parsed, w)) {
      seen.add(w.localKey)
    }
  }
  return seen
}

/**
 * Find the next UTC millisecond instant >= `startMs` and <= `limitMs` matching
 * `parsed` in `fmt`, using DST-safe bounded fast-forward jumps:
 * - Never overshoots month boundaries (aligns to minute :00 and caps jumps when day >= 27).
 * - Never overshoots non-hour-aligned DST spring-forwards (e.g. Pacific/Chatham +12:45 -> +13:45)
 *   because hour/day jumps are capped at <= 15 minutes or verified against local hour change.
 */
function findNextCronTickInternal(
  parsed: ParsedCronExpression,
  fmt: Intl.DateTimeFormat,
  startMs: number,
  limitMs: number,
  seenLocalKeys: Set<string>,
): number | null {
  let ts = startMs
  while (ts <= limitMs) {
    const wall = getZonedWallClock(ts, fmt)

    if (!parsed.month.values.has(wall.month)) {
      // Safe jump that can never cross past 00:00 of the 1st of the next month:
      // - For day <= 26, jumping 12h stays well inside the current month.
      // - For day >= 27, jump at most 15m (or to next local :00 capped at 15m) so
      //   midnight of day 1 is landed on cleanly regardless of TZ offset or DST.
      const stepMinutes =
        wall.day <= 26
          ? 12 * 60
          : wall.hour < 22
            ? 60
            : Math.min(60 - wall.minute, 15)
      const nextTs = ts + stepMinutes * 60_000
      // If a coarse jump crossed into a matching month past 00:00, back off to 15m steps.
      if (stepMinutes > 15 && nextTs <= limitMs) {
        const probe = getZonedWallClock(nextTs, fmt)
        if (parsed.month.values.has(probe.month)) {
          ts += Math.min(60 - wall.minute, 15) * 60_000
          continue
        }
      }
      ts = nextTs
      continue
    }

    const domOk = parsed.dayOfMonth.values.has(wall.day)
    const dowOk = parsed.dayOfWeek.values.has(wall.dayOfWeek)
    const dayOk =
      !parsed.dayOfMonth.wildcard && !parsed.dayOfWeek.wildcard
        ? domOk || dowOk
        : domOk && dowOk
    if (!dayOk || !parsed.hour.values.has(wall.hour)) {
      // Cap fast-forward step to <= 15 minutes (aligned to local :00/:15/:30/:45)
      // so non-hour-aligned DST spring-forwards (such as Pacific/Chatham 02:45 -> 03:45)
      // never jump past a matching minute in the post-transition hour.
      const toNextQuarter = 15 - (wall.minute % 15)
      const candidateTs = ts + toNextQuarter * 60_000
      if (toNextQuarter > 1 && candidateTs <= limitMs) {
        const probe = getZonedWallClock(candidateTs, fmt)
        const enteredMatchingHour =
          parsed.month.values.has(probe.month) &&
          parsed.hour.values.has(probe.hour) &&
          probe.minute !== 0 &&
          probe.minute !== 15 &&
          probe.minute !== 30 &&
          probe.minute !== 45
        if (enteredMatchingHour) {
          ts += 60_000
          continue
        }
      }
      ts = candidateTs
      continue
    }

    if (
      parsed.minute.values.has(wall.minute) &&
      !seenLocalKeys.has(wall.localKey)
    ) {
      seenLocalKeys.add(wall.localKey)
      return ts
    }

    ts += 60_000
  }
  return null
}

/**
 * List all UTC millisecond instants matching `cron` in `timeZone` strictly inside
 * `(afterMs, upToMs]`.
 *
 * DST guarantees (RFC 0011 §4):
 * - **Spring-forward gap:** nonexistent local wall-clock times never fire.
 * - **Fall-back repeated hour:** repeated local wall-clock stamps (`YYYY-MM-DDTHH:MM`)
 *   fire **exactly once at their first UTC occurrence**, including when `afterMs`
 *   lands between the first and second occurrence of a repeated hour.
 */
export function listCronTicksInRange(options: {
  readonly cron: string | ParsedCronExpression
  readonly timeZone: string
  readonly afterMs: number
  readonly upToMs: number
  readonly maxTicks?: number | undefined
}): readonly number[] {
  const parsed =
    typeof options.cron === 'string'
      ? parseCronExpression(options.cron)
      : options.cron
  assertValidIanaTimeZone(options.timeZone)
  const fmt = getZoneFormatter(options.timeZone)

  const maxTicks = options.maxTicks ?? 1024
  if (
    !Number.isFinite(options.afterMs) ||
    !Number.isFinite(options.upToMs) ||
    options.upToMs <= options.afterMs
  ) {
    return []
  }

  const startMs = alignNextMinuteUtc(options.afterMs)
  const endMs = Math.floor(options.upToMs / 60_000) * 60_000
  if (startMs > endMs) return []

  const seenLocalKeys = seedPriorFallBackKeys(parsed, fmt, startMs)
  const ticks: number[] = []
  let cursor = startMs
  while (cursor <= endMs && ticks.length < maxTicks) {
    const next = findNextCronTickInternal(
      parsed,
      fmt,
      cursor,
      endMs,
      seenLocalKeys,
    )
    if (next === null) break
    ticks.push(next)
    cursor = next + 60_000
  }
  return ticks
}

/**
 * Compute the next UTC millisecond instant strictly after `afterMs` matching
 * `cron` in `timeZone`, respecting IANA DST rules. Returns `null` if no match
 * exists within `maxLookaheadDays` (default 400 days, covering leap years).
 */
export function computeNextCronTickMs(options: {
  readonly cron: string | ParsedCronExpression
  readonly timeZone: string
  readonly afterMs: number
  readonly maxLookaheadDays?: number | undefined
}): number | null {
  const parsed =
    typeof options.cron === 'string'
      ? parseCronExpression(options.cron)
      : options.cron
  assertValidIanaTimeZone(options.timeZone)
  const fmt = getZoneFormatter(options.timeZone)

  const maxDays = options.maxLookaheadDays ?? 400
  const startMs = alignNextMinuteUtc(options.afterMs)
  const limitMs = startMs + maxDays * 86_400_000
  const seenPriorKeys = seedPriorFallBackKeys(parsed, fmt, startMs)
  return findNextCronTickInternal(parsed, fmt, startMs, limitMs, seenPriorKeys)
}

export const DEFAULT_ON_TIME_GRACE_MS = 90_000

/**
 * Evaluate whether an automation should fire on-time, coalesce a single wake
 * catch-up run inside `missedWindowMs`, or skip ticks outside `missedWindowMs`.
 *
 * Guarantees at most ONE coalesced run after sleep/pause (zero catch-up storm)
 * and never truncates before `nowMs` even for high-frequency schedules across
 * multi-day sleeps.
 */
export function evaluateMissedWindow(options: {
  readonly cron: string | ParsedCronExpression
  readonly timeZone: string
  readonly lastEvaluatedAtMs: number
  readonly nowMs: number
  readonly missedWindowMs: number
  readonly onTimeGraceMs?: number | undefined
}): MissedWindowEvaluation {
  const parsed =
    typeof options.cron === 'string'
      ? parseCronExpression(options.cron)
      : options.cron
  assertValidIanaTimeZone(options.timeZone)
  if (
    !Number.isFinite(options.lastEvaluatedAtMs) ||
    !Number.isFinite(options.nowMs) ||
    options.nowMs <= options.lastEvaluatedAtMs
  ) {
    return { action: 'none' }
  }

  const fmt = getZoneFormatter(options.timeZone)
  const onTimeGraceMs = options.onTimeGraceMs ?? DEFAULT_ON_TIME_GRACE_MS
  const startMs = alignNextMinuteUtc(options.lastEvaluatedAtMs)
  const endMs = Math.floor(options.nowMs / 60_000) * 60_000
  if (startMs > endMs) {
    return { action: 'none' }
  }

  // Scan the entire range using DST-safe fast-forwarding to obtain the exact
  // latest tick and total count without truncating at 1024 ticks.
  const seenLocalKeys = seedPriorFallBackKeys(parsed, fmt, startMs)
  let latestTickMs: number | null = null
  let totalTicks = 0
  let cursor = startMs
  while (cursor <= endMs) {
    const next = findNextCronTickInternal(
      parsed,
      fmt,
      cursor,
      endMs,
      seenLocalKeys,
    )
    if (next === null) break
    latestTickMs = next
    totalTicks += 1
    cursor = next + 60_000
  }

  if (latestTickMs === null || totalTicks === 0) {
    return { action: 'none' }
  }

  const lagMs = options.nowMs - latestTickMs
  if (lagMs <= onTimeGraceMs) {
    return {
      action: 'fire',
      scheduledAtMs: latestTickMs,
      disposition: 'on-time',
      missedCount: totalTicks - 1,
    }
  }

  if (options.missedWindowMs > 0 && lagMs <= options.missedWindowMs) {
    const disposition: Extract<
      PlanMissedWindowDisposition,
      'on-time' | 'coalesced-wake'
    > = 'coalesced-wake'
    return {
      action: 'fire',
      scheduledAtMs: latestTickMs,
      disposition,
      missedCount: totalTicks,
    }
  }

  return {
    action: 'skip',
    scheduledAtMs: latestTickMs,
    disposition: 'skipped-outside-window',
    missedCount: totalTicks,
  }
}
