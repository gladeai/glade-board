import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { BoardMessage, BoardThread } from '../src/board.ts'
import {
  MULTI_SEAT_PANEL_BOARD_SCHEMAS,
  multiSeatPanelProtocol,
  readMultiSeatPanelThread,
} from '../src/panel.ts'

function msg(
  id: string,
  profile: string,
  schema: string,
  data: unknown,
): BoardMessage {
  return {
    id,
    channel: 'delegation/design-review',
    re: id === '1' ? null : '1',
    text: '',
    by: { actor: `user+${profile}`, principal: 'user', profile },
    noSync: false,
    labels: {},
    blocks: [{ schema, version: 1, data }],
    createdAt: '2026-12-13T00:00:00Z',
  }
}

describe('RFC 0004 multi-seat design review protocol (panel@1)', () => {
  it('registers all four Standard JSON Schema definitions for Board', () => {
    assert.deepEqual(
      MULTI_SEAT_PANEL_BOARD_SCHEMAS.map((s) => s.schema),
      [
        'panel.panel-open@1',
        'panel.seat-verdict@1',
        'panel.rebuttal-request@1',
        'panel.synthesis@1',
      ],
    )
    assert.equal(multiSeatPanelProtocol.name, 'panel')
    assert.equal(multiSeatPanelProtocol.version, 1)
  })

  it('reduces Round 1 verdicts, counts P0 blocking findings, tracks Round 2 rebuttals, and records synthesis', () => {
    const thread: BoardThread = {
      root: msg('1', 'coordinator', 'panel.panel-open', {
        panelId: 'panel-001',
        thesis: 'Consolidate delegation onto Board + lean Rust leaf',
        round: 1,
        planRef: 'plan://v0.4.1',
        seats: [
          {
            seatId: 'seat-1',
            title: 'Standards & Protocol',
            failureDomain: 'wire-contracts',
            colleague: 'work-reviewer',
          },
          {
            seatId: 'seat-2',
            title: 'Architecture & Distillation',
            failureDomain: 'layer-boundaries',
            colleague: 'work-architect',
          },
        ],
      }),
      replies: [
        msg('2', 'work-reviewer', 'panel.seat-verdict', {
          panelId: 'panel-001',
          seatId: 'seat-1',
          round: 1,
          decision: 'holds_with_revisions',
          summary: 'One P0 scopeId mismatch in SQLite attempt evidence.',
          findings: [
            {
              id: 'F1',
              severity: 'p0',
              claim: 'Synthetic scopeId fails 64-hex SQLite check',
              evidence: 'attempts.ts:238',
              recommendation: 'Derive via ProfileAuthState.scopeIdentity()',
            },
          ],
        }),
        msg('3', 'work-architect', 'panel.seat-verdict', {
          panelId: 'panel-001',
          seatId: 'seat-2',
          round: 1,
          decision: 'holds',
          summary: 'Layer split holds; split leaf cuts from admission.rs.',
          findings: [],
        }),
        msg('4', 'coordinator', 'panel.rebuttal-request', {
          panelId: 'panel-001',
          round: 2,
          targetSeatIds: ['seat-1'],
          focus: 'Verify fixed 64-hex scopeId derivation.',
          revisions: ['f417bb3'],
        }),
        msg('5', 'work-reviewer', 'panel.seat-verdict', {
          panelId: 'panel-001',
          seatId: 'seat-1',
          round: 2,
          decision: 'holds',
          summary: 'Verified against SQLite validator.',
          findings: [],
        }),
        msg('6', 'coordinator', 'panel.synthesis', {
          panelId: 'panel-001',
          round: 2,
          overallVerdict: 'holds',
          summary: 'Both seats converged; ready to ship.',
          acceptedFindingIds: ['F1'],
        }),
      ],
    }

    const reduced = readMultiSeatPanelThread(thread, {
      roleBindings: {
        coordinator: (by) => by.profile === 'coordinator',
        seat: (by) =>
          by.profile === 'work-reviewer' || by.profile === 'work-architect',
        synthesizer: (by) => by.profile === 'coordinator',
      },
    })

    assert.deepEqual(reduced.diagnostics, [])
    assert.equal(reduced.state.panelId, 'panel-001')
    assert.equal(reduced.state.currentRound, 2)
    assert.deepEqual(reduced.state.pendingSeatIds, [])
    assert.equal(reduced.state.blockingFindingCount, 0)
    assert.equal(reduced.state.synthesis?.frame.overallVerdict, 'holds')
  })
})
