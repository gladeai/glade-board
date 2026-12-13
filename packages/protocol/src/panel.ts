import {
  formatBoardBlock,
  type BoardHandle,
  type BoardMessage,
  type BoardThread,
} from './board.ts'
import {
  defineProtocol,
  protocolBoardSchemas,
  reduceProtocolThread,
  type ProtocolBoardSchemaRegistration,
  type ProtocolDiagnostic,
  type ProtocolSchema,
  type ReduceProtocolOptions,
} from './protocol.ts'

// ---------------------------------------------------------------------------
// Standard Schema + Standard JSON Schema helpers (zero-dep, browser-safe)
// ---------------------------------------------------------------------------

function makeSchema<T>(
  jsonSchema: Readonly<Record<string, unknown>>,
  validate: (input: unknown) => T | string,
): ProtocolSchema<T> {
  return {
    '~standard': {
      version: 1,
      vendor: '@gladeai/agent-plugins',
      validate(value: unknown) {
        const res = validate(value)
        if (typeof res === 'string') {
          return { issues: [{ message: res }] }
        }
        return { value: res }
      },
      jsonSchema: {
        input: () => ({ ...jsonSchema }),
        output: () => ({ ...jsonSchema }),
      },
    },
  }
}

function asObj(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null
}

function reqStr(obj: Record<string, unknown>, key: string): string | null {
  const v = obj[key]
  return typeof v === 'string' && v.trim().length > 0 ? v : null
}

function optStrArray(
  obj: Record<string, unknown>,
  key: string,
): readonly string[] | undefined | null {
  const v = obj[key]
  if (v === undefined) return undefined
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) return null
  return v as readonly string[]
}

// ---------------------------------------------------------------------------
// Frame types for `panel@1` (RFC 0004 multi-seat design review protocol)
// ---------------------------------------------------------------------------

export type PanelRole = 'coordinator' | 'seat' | 'synthesizer'

export interface PanelSeatSpec {
  readonly seatId: string
  readonly title: string
  readonly failureDomain: string
  readonly colleague: string
}

export interface PanelOpenFrame {
  readonly panelId: string
  readonly thesis: string
  readonly round: number
  readonly planRef?: string | undefined
  readonly seats: readonly PanelSeatSpec[]
}

export type SeatVerdictDecision =
  | 'holds'
  | 'holds_with_revisions'
  | 'falsified'
  | 'blocked'

export interface SeatFinding {
  readonly id: string
  readonly severity: 'p0' | 'p1' | 'p2' | 'note'
  readonly claim: string
  readonly evidence: string
  readonly recommendation: string
}

export interface PanelSeatVerdictFrame {
  readonly panelId: string
  readonly seatId: string
  readonly round: number
  readonly decision: SeatVerdictDecision
  readonly summary: string
  readonly findings: readonly SeatFinding[]
}

export interface PanelRebuttalFrame {
  readonly panelId: string
  readonly round: number
  readonly targetSeatIds: readonly string[]
  readonly focus: string
  readonly revisions?: readonly string[] | undefined
}

export interface PanelSynthesisFrame {
  readonly panelId: string
  readonly round: number
  readonly overallVerdict: SeatVerdictDecision
  readonly summary: string
  readonly acceptedFindingIds: readonly string[]
  readonly openDisagreements?: readonly string[] | undefined
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

export const panelOpenSchema = makeSchema<PanelOpenFrame>(
  {
    type: 'object',
    additionalProperties: false,
    required: ['panelId', 'thesis', 'round', 'seats'],
    properties: {
      panelId: { type: 'string', minLength: 1 },
      thesis: { type: 'string', minLength: 1 },
      round: { type: 'integer', minimum: 1 },
      planRef: { type: 'string', minLength: 1 },
      seats: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['seatId', 'title', 'failureDomain', 'colleague'],
          properties: {
            seatId: { type: 'string', minLength: 1 },
            title: { type: 'string', minLength: 1 },
            failureDomain: { type: 'string', minLength: 1 },
            colleague: { type: 'string', minLength: 1 },
          },
        },
      },
    },
  },
  (raw) => {
    const obj = asObj(raw)
    if (!obj) return 'panel-open must be an object'
    const panelId = reqStr(obj, 'panelId')
    const thesis = reqStr(obj, 'thesis')
    const round = obj.round
    if (!panelId || !thesis)
      return 'panelId and thesis must be non-empty strings'
    if (typeof round !== 'number' || !Number.isInteger(round) || round < 1) {
      return 'round must be a positive integer'
    }
    if (!Array.isArray(obj.seats) || obj.seats.length === 0) {
      return 'seats must be a non-empty array'
    }
    const seats: PanelSeatSpec[] = []
    for (const s of obj.seats) {
      const so = asObj(s)
      if (!so) return 'each seat must be an object'
      const seatId = reqStr(so, 'seatId')
      const title = reqStr(so, 'title')
      const failureDomain = reqStr(so, 'failureDomain')
      const colleague = reqStr(so, 'colleague')
      if (!seatId || !title || !failureDomain || !colleague) {
        return 'seat requires seatId, title, failureDomain, and colleague'
      }
      seats.push({ seatId, title, failureDomain, colleague })
    }
    const planRef =
      typeof obj.planRef === 'string' && obj.planRef.length > 0
        ? obj.planRef
        : undefined
    return { panelId, thesis, round, ...(planRef ? { planRef } : {}), seats }
  },
)

const VALID_DECISIONS = new Set<SeatVerdictDecision>([
  'holds',
  'holds_with_revisions',
  'falsified',
  'blocked',
])
const VALID_SEVERITIES = new Set<SeatFinding['severity']>([
  'p0',
  'p1',
  'p2',
  'note',
])

export const panelSeatVerdictSchema = makeSchema<PanelSeatVerdictFrame>(
  {
    type: 'object',
    additionalProperties: false,
    required: ['panelId', 'seatId', 'round', 'decision', 'summary', 'findings'],
    properties: {
      panelId: { type: 'string', minLength: 1 },
      seatId: { type: 'string', minLength: 1 },
      round: { type: 'integer', minimum: 1 },
      decision: {
        type: 'string',
        enum: ['holds', 'holds_with_revisions', 'falsified', 'blocked'],
      },
      summary: { type: 'string', minLength: 1 },
      findings: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'severity', 'claim', 'evidence', 'recommendation'],
          properties: {
            id: { type: 'string', minLength: 1 },
            severity: { type: 'string', enum: ['p0', 'p1', 'p2', 'note'] },
            claim: { type: 'string', minLength: 1 },
            evidence: { type: 'string', minLength: 1 },
            recommendation: { type: 'string', minLength: 1 },
          },
        },
      },
    },
  },
  (raw) => {
    const obj = asObj(raw)
    if (!obj) return 'seat-verdict must be an object'
    const panelId = reqStr(obj, 'panelId')
    const seatId = reqStr(obj, 'seatId')
    const summary = reqStr(obj, 'summary')
    const round = obj.round
    const decision = obj.decision as SeatVerdictDecision
    if (!panelId || !seatId || !summary) {
      return 'panelId, seatId, and summary are required'
    }
    if (typeof round !== 'number' || !Number.isInteger(round) || round < 1) {
      return 'round must be a positive integer'
    }
    if (!VALID_DECISIONS.has(decision)) return 'invalid decision'
    if (!Array.isArray(obj.findings)) return 'findings must be an array'
    const findings: SeatFinding[] = []
    for (const f of obj.findings) {
      const fo = asObj(f)
      if (!fo) return 'each finding must be an object'
      const id = reqStr(fo, 'id')
      const severity = fo.severity as SeatFinding['severity']
      const claim = reqStr(fo, 'claim')
      const evidence = reqStr(fo, 'evidence')
      const recommendation = reqStr(fo, 'recommendation')
      if (
        !id ||
        !VALID_SEVERITIES.has(severity) ||
        !claim ||
        !evidence ||
        !recommendation
      ) {
        return 'finding requires id, valid severity, claim, evidence, and recommendation'
      }
      findings.push({ id, severity, claim, evidence, recommendation })
    }
    return { panelId, seatId, round, decision, summary, findings }
  },
)

export const panelRebuttalSchema = makeSchema<PanelRebuttalFrame>(
  {
    type: 'object',
    additionalProperties: false,
    required: ['panelId', 'round', 'targetSeatIds', 'focus'],
    properties: {
      panelId: { type: 'string', minLength: 1 },
      round: { type: 'integer', minimum: 2 },
      targetSeatIds: {
        type: 'array',
        minItems: 1,
        items: { type: 'string', minLength: 1 },
      },
      focus: { type: 'string', minLength: 1 },
      revisions: { type: 'array', items: { type: 'string' } },
    },
  },
  (raw) => {
    const obj = asObj(raw)
    if (!obj) return 'rebuttal-request must be an object'
    const panelId = reqStr(obj, 'panelId')
    const focus = reqStr(obj, 'focus')
    const round = obj.round
    const targetSeatIds = optStrArray(obj, 'targetSeatIds')
    const revisions = optStrArray(obj, 'revisions')
    if (!panelId || !focus) return 'panelId and focus are required'
    if (typeof round !== 'number' || !Number.isInteger(round) || round < 2) {
      return 'rebuttal round must be an integer >= 2'
    }
    if (!targetSeatIds || targetSeatIds.length === 0) {
      return 'targetSeatIds must be a non-empty string array'
    }
    if (revisions === null) return 'revisions must be a string array'
    return {
      panelId,
      round,
      targetSeatIds,
      focus,
      ...(revisions ? { revisions } : {}),
    }
  },
)

export const panelSynthesisSchema = makeSchema<PanelSynthesisFrame>(
  {
    type: 'object',
    additionalProperties: false,
    required: [
      'panelId',
      'round',
      'overallVerdict',
      'summary',
      'acceptedFindingIds',
    ],
    properties: {
      panelId: { type: 'string', minLength: 1 },
      round: { type: 'integer', minimum: 1 },
      overallVerdict: {
        type: 'string',
        enum: ['holds', 'holds_with_revisions', 'falsified', 'blocked'],
      },
      summary: { type: 'string', minLength: 1 },
      acceptedFindingIds: { type: 'array', items: { type: 'string' } },
      openDisagreements: { type: 'array', items: { type: 'string' } },
    },
  },
  (raw) => {
    const obj = asObj(raw)
    if (!obj) return 'synthesis must be an object'
    const panelId = reqStr(obj, 'panelId')
    const summary = reqStr(obj, 'summary')
    const round = obj.round
    const overallVerdict = obj.overallVerdict as SeatVerdictDecision
    const acceptedFindingIds = optStrArray(obj, 'acceptedFindingIds')
    const openDisagreements = optStrArray(obj, 'openDisagreements')
    if (!panelId || !summary) return 'panelId and summary are required'
    if (typeof round !== 'number' || !Number.isInteger(round) || round < 1) {
      return 'round must be a positive integer'
    }
    if (!VALID_DECISIONS.has(overallVerdict)) return 'invalid overallVerdict'
    if (!acceptedFindingIds) return 'acceptedFindingIds must be a string array'
    if (openDisagreements === null) {
      return 'openDisagreements must be a string array'
    }
    return {
      panelId,
      round,
      overallVerdict,
      summary,
      acceptedFindingIds,
      ...(openDisagreements ? { openDisagreements } : {}),
    }
  },
)

// ---------------------------------------------------------------------------
// Multi-seat design review protocol (`panel@1`) via RFC 0004 `defineProtocol`
// ---------------------------------------------------------------------------

export interface PanelThreadState {
  readonly panelId: string | null
  readonly thesis: string | null
  readonly currentRound: number
  readonly currentRoundSeatIds: readonly string[]
  readonly seats: Readonly<Record<string, PanelSeatSpec>>
  readonly latestVerdictBySeat: Readonly<
    Record<
      string,
      { readonly messageId: string; readonly frame: PanelSeatVerdictFrame }
    >
  >
  readonly pendingSeatIds: readonly string[]
  readonly blockingFindingCount: number
  readonly synthesis: {
    readonly messageId: string
    readonly frame: PanelSynthesisFrame
  } | null
}

function computePendingSeats(
  seats: Readonly<Record<string, PanelSeatSpec>>,
  verdicts: Readonly<
    Record<
      string,
      { readonly messageId: string; readonly frame: PanelSeatVerdictFrame }
    >
  >,
  round: number,
  targetSeatIds?: readonly string[],
): readonly string[] {
  const scope = targetSeatIds ?? Object.keys(seats)
  return scope.filter((id) => verdicts[id]?.frame.round !== round)
}

function countBlockingFindings(
  verdicts: Readonly<
    Record<
      string,
      { readonly messageId: string; readonly frame: PanelSeatVerdictFrame }
    >
  >,
): number {
  let count = 0
  for (const entry of Object.values(verdicts)) {
    for (const f of entry.frame.findings) {
      if (f.severity === 'p0') count += 1
    }
  }
  return count
}

export const multiSeatPanelProtocol = defineProtocol({
  name: 'panel',
  version: 1,
  frames: {
    'panel-open': {
      by: ['coordinator'] as const,
      description: 'Open a multi-seat architectural design review panel.',
      schema: panelOpenSchema,
    },
    'seat-verdict': {
      by: ['seat'] as const,
      description:
        'Independent structured verdict and findings from one panel seat.',
      schema: panelSeatVerdictSchema,
    },
    'rebuttal-request': {
      by: ['coordinator'] as const,
      description: 'Commission a Round N rebuttal across selected panel seats.',
      schema: panelRebuttalSchema,
    },
    synthesis: {
      by: ['coordinator', 'synthesizer'] as const,
      description:
        'Coordinator synthesis reconciling all seat verdicts for a round.',
      schema: panelSynthesisSchema,
    },
  },
  initial: (): PanelThreadState => ({
    panelId: null,
    thesis: null,
    currentRound: 0,
    currentRoundSeatIds: [],
    seats: {},
    latestVerdictBySeat: {},
    pendingSeatIds: [],
    blockingFindingCount: 0,
    synthesis: null,
  }),
  reduce(state, frame): PanelThreadState {
    switch (frame.kind) {
      case 'panel-open': {
        const seats: Record<string, PanelSeatSpec> = {}
        for (const s of frame.data.seats) seats[s.seatId] = s
        const seatIds = Object.keys(seats)
        return {
          panelId: frame.data.panelId,
          thesis: frame.data.thesis,
          currentRound: frame.data.round,
          currentRoundSeatIds: seatIds,
          seats,
          latestVerdictBySeat: {},
          pendingSeatIds: seatIds,
          blockingFindingCount: 0,
          synthesis: null,
        }
      }
      case 'seat-verdict': {
        if (state.panelId && frame.data.panelId !== state.panelId) return state
        const nextVerdicts = {
          ...state.latestVerdictBySeat,
          [frame.data.seatId]: {
            messageId: frame.messageId,
            frame: frame.data,
          },
        }
        return {
          ...state,
          latestVerdictBySeat: nextVerdicts,
          pendingSeatIds: computePendingSeats(
            state.seats,
            nextVerdicts,
            state.currentRound,
            state.currentRoundSeatIds,
          ),
          blockingFindingCount: countBlockingFindings(nextVerdicts),
        }
      }
      case 'rebuttal-request': {
        if (state.panelId && frame.data.panelId !== state.panelId) return state
        return {
          ...state,
          currentRound: frame.data.round,
          currentRoundSeatIds: [...frame.data.targetSeatIds],
          pendingSeatIds: computePendingSeats(
            state.seats,
            state.latestVerdictBySeat,
            frame.data.round,
            frame.data.targetSeatIds,
          ),
          synthesis: null,
        }
      }
      case 'synthesis': {
        if (state.panelId && frame.data.panelId !== state.panelId) return state
        return {
          ...state,
          synthesis: { messageId: frame.messageId, frame: frame.data },
        }
      }
    }
  },
})

export const MULTI_SEAT_PANEL_BOARD_SCHEMAS: readonly ProtocolBoardSchemaRegistration[] =
  protocolBoardSchemas(multiSeatPanelProtocol)

export function readMultiSeatPanelThread(
  thread: BoardThread,
  options?: ReduceProtocolOptions<PanelRole>,
): {
  readonly threadId: string
  readonly state: PanelThreadState
  readonly diagnostics: readonly ProtocolDiagnostic[]
} {
  const reduced = reduceProtocolThread(multiSeatPanelProtocol, thread, options)
  return {
    threadId: reduced.threadId,
    state: reduced.state,
    diagnostics: reduced.diagnostics,
  }
}

export async function openMultiSeatPanel(
  board: BoardHandle,
  channel: string,
  frame: PanelOpenFrame,
): Promise<BoardMessage> {
  const seatList = frame.seats
    .map(
      (s) =>
        `- **${s.seatId}** (${s.title} — ${s.failureDomain}): \`${s.colleague}\``,
    )
    .join('\n')
  const text = `Multi-seat design review panel (${frame.panelId}, Round ${String(frame.round)}): ${frame.thesis}\n\n${seatList}\n\n${formatBoardBlock('panel.panel-open@1', frame)}`
  return board.post(channel, {
    text,
    idempotencyKey: `panel-open:${frame.panelId}:r${String(frame.round)}`,
    labels: { 'panel.id': frame.panelId, 'panel.round': String(frame.round) },
  })
}

export async function postSeatVerdict(
  board: BoardHandle,
  threadId: string,
  frame: PanelSeatVerdictFrame,
): Promise<BoardMessage> {
  const text = `Seat ${frame.seatId} (Round ${String(frame.round)} — ${frame.decision}): ${frame.summary}\n\n${formatBoardBlock('panel.seat-verdict@1', frame)}`
  return board.reply(threadId, {
    text,
    idempotencyKey: `panel-verdict:${frame.panelId}:${frame.seatId}:r${String(frame.round)}`,
    labels: { 'panel.seat': frame.seatId, 'panel.decision': frame.decision },
  })
}

export async function postPanelRebuttal(
  board: BoardHandle,
  threadId: string,
  frame: PanelRebuttalFrame,
): Promise<BoardMessage> {
  const text = `Round ${String(frame.round)} rebuttal (${frame.targetSeatIds.join(', ')}): ${frame.focus}\n\n${formatBoardBlock('panel.rebuttal-request@1', frame)}`
  return board.reply(threadId, {
    text,
    idempotencyKey: `panel-rebuttal:${frame.panelId}:r${String(frame.round)}`,
    labels: { 'panel.round': String(frame.round) },
  })
}

export async function postPanelSynthesis(
  board: BoardHandle,
  threadId: string,
  frame: PanelSynthesisFrame,
): Promise<BoardMessage> {
  const text = `Panel synthesis (Round ${String(frame.round)} — ${frame.overallVerdict}): ${frame.summary}\n\n${formatBoardBlock('panel.synthesis@1', frame)}`
  return board.reply(threadId, {
    text,
    idempotencyKey: `panel-synthesis:${frame.panelId}:r${String(frame.round)}`,
    labels: { 'panel.verdict': frame.overallVerdict },
  })
}
