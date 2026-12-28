import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  gladeFocusDeckSchema,
  gladeSessionsFrameSchema,
  gladeSessionTranscriptPageSchema,
  gladeSessionTranscriptRequestSchema,
  gladeSessionTriageSchema,
  paginateLocalTranscriptTurns,
  redactSessionSummaryForWire,
  SESSION_BOARD_SCHEMAS,
  type SessionSummary,
  type TranscriptTurn,
} from '../src/sessions.ts'

describe('protocol/sessions', () => {
  it('strips machine-local metadata in redactSessionSummaryForWire', () => {
    const summary: SessionSummary = {
      ref: { machineId: 'mac:Studio', host: 'antigravity', nativeId: 'conv-1' },
      hostLabel: 'Antigravity',
      title: 'Fix tests',
      project: 'gladeai/glade-board',
      status: 'idle',
      updatedAt: '2026-12-17T00:00:00.000Z',
      capabilities: {
        transcript: true,
        stream: false,
        reply: false,
        approvals: false,
        archive: false,
      },
      local: {
        cwd: '/workspace/glade-board',
        workspacePaths: ['/workspace/glade-board'],
        nativeHref: 'conversation://conv-1',
      },
    }
    const wire = redactSessionSummaryForWire(summary)
    assert.equal('local' in wire, false)
    assert.equal(wire.ref.nativeId, 'conv-1')
    assert.equal(wire.project, 'gladeai/glade-board')
  })

  it('paginates turns with stable idx cursors for before and after', () => {
    const turns: TranscriptTurn[] = Array.from({ length: 10 }, (_, i) => ({
      id: `t-${i}`,
      role: i % 2 === 0 ? 'user' : 'assistant',
      author: i % 2 === 0 ? 'You' : 'Assistant',
      at: new Date(1_700_000_000_000 + i * 1000).toISOString(),
      text: `msg ${i}`,
    }))
    const tail = paginateLocalTranscriptTurns(
      'codex',
      'c1',
      turns,
      turns[9]!.at,
      {
        limit: 4,
      },
    )
    assert.equal(tail.status, 'ok')
    assert.deepEqual(
      tail.page.turns.map((t) => t.id),
      ['t-6', 't-7', 't-8', 't-9'],
    )
    assert.equal(tail.page.hasMore, true)
    assert.equal(tail.page.nextCursor, 'idx:6')
    assert.equal(tail.page.tailCursor, 'idx:10')

    const prev = paginateLocalTranscriptTurns(
      'codex',
      'c1',
      turns,
      turns[9]!.at,
      {
        limit: 4,
        before: tail.page.nextCursor,
      },
    )
    assert.equal(prev.status, 'ok')
    assert.deepEqual(
      prev.page.turns.map((t) => t.id),
      ['t-2', 't-3', 't-4', 't-5'],
    )

    const bad = paginateLocalTranscriptTurns(
      'codex',
      'c1',
      turns,
      turns[9]!.at,
      {
        before: 'bogus',
      },
    )
    assert.equal(bad.status, 'error')
  })

  it('exports all five session schemas and rejects local metadata on wire frames', () => {
    assert.deepEqual(SESSION_BOARD_SCHEMAS.map((s) => s.schema).sort(), [
      'glade.focus-deck@1',
      'glade.session-transcript-page@1',
      'glade.session-transcript-request@1',
      'glade.session-triage@1',
      'glade.sessions@1',
    ])

    const badWire = gladeSessionsFrameSchema['~standard'].validate({
      machineId: 'mac:Studio',
      publishedAt: '2026-12-17T00:00:00.000Z',
      ttlMs: 60_000,
      sessions: [
        {
          ref: { machineId: 'mac:Studio', host: 'codex', nativeId: 'c1' },
          title: 'Hello',
          local: { cwd: '/secret/path' },
        },
      ],
    })
    assert.ok(
      'issues' in badWire && badWire.issues && badWire.issues.length > 0,
    )

    const okReq = gladeSessionTranscriptRequestSchema['~standard'].validate({
      requestId: 'sreq-1234',
      targetMachineId: 'win:Studio',
      host: 'antigravity',
      nativeId: 'conv-1',
      limit: 40,
      requestedAt: '2026-12-17T00:00:00.000Z',
    })
    assert.equal('issues' in okReq, false)

    const okPage = gladeSessionTranscriptPageSchema['~standard'].validate({
      requestId: 'sreq-1234',
      machineId: 'win:Studio',
      status: 'not_found',
      respondedAt: '2026-12-17T00:00:01.000Z',
    })
    assert.equal('issues' in okPage, false)

    const okTriage = gladeSessionTriageSchema['~standard'].validate({
      ref: { machineId: 'mac:Studio', host: 'antigravity', nativeId: 'conv-1' },
      archived: true,
      archivedAtUpdatedAt: '2026-12-17T00:00:00.000Z',
      recordedAt: '2026-12-17T00:01:00.000Z',
    })
    assert.equal('issues' in okTriage, false)

    const okDeck = gladeFocusDeckSchema['~standard'].validate({
      revision: 3,
      visions: [
        {
          id: 'v-console',
          title: 'Unified Local Agent Console',
          thesis: 'Converge scanning and durable framing.',
        },
      ],
      clusters: [
        {
          id: 'c-console',
          title: 'Console & Broker',
          cognitiveFrame: 'Verify live UX on workbench.localhost.',
          visionIds: ['v-console'],
          projectKeys: ['gladeai/glade-board', 'gladeai/workbench'],
          domain: 'personal',
          state: 'active',
          lastActiveAt: '2026-12-27T18:00:00.000Z',
          updatedAt: '2026-12-27T18:00:00.000Z',
        },
      ],
      clusterAssignments: {
        'vscode-copilot:sess-1': 'c-console',
      },
      watchpoints: [
        {
          id: 'wp-1',
          workstreamKey: 'vscode-copilot:sess-1',
          clusterId: 'c-console',
          kind: 'pr_event',
          label: 'Wait for PR #71 green',
          prRef: 'gladeai/glade-board#71',
          createdAt: '2026-12-27T18:00:00.000Z',
        },
      ],
      updatedAt: '2026-12-27T18:00:00.000Z',
      updatedByMachineId: 'mac:Studio',
    })
    assert.equal('issues' in okDeck, false)

    const badDeckWithLocalPath = gladeFocusDeckSchema['~standard'].validate({
      revision: 1,
      visions: [],
      clusters: [
        {
          id: 'c-leak',
          title: 'Leak',
          cognitiveFrame: '',
          visionIds: [],
          projectKeys: [],
          workspaceFilePath: '/workspace/secret.code-workspace',
          domain: 'personal',
          state: 'active',
          lastActiveAt: '2026-12-27T18:00:00.000Z',
          updatedAt: '2026-12-27T18:00:00.000Z',
        },
      ],
      clusterAssignments: {},
      watchpoints: [],
      updatedAt: '2026-12-27T18:00:00.000Z',
    })
    assert.ok(
      'issues' in badDeckWithLocalPath &&
        badDeckWithLocalPath.issues &&
        badDeckWithLocalPath.issues.length > 0,
    )
  })

  it('validates and preserves additive Stage 1 originKind, lineage, and turn metrics on glade.sessions@1', () => {
    const ok = gladeSessionsFrameSchema['~standard'].validate({
      machineId: 'mac:Studio',
      publishedAt: '2026-12-27T00:00:00.000Z',
      ttlMs: 60_000,
      sessions: [
        {
          ref: {
            machineId: 'mac:Studio',
            host: 'vscode-copilot',
            nativeId: 'sdk-side-1',
          },
          hostLabel: 'VS Code Copilot',
          title: 'Side chat investigation',
          project: 'gladeai/glade-board',
          status: 'idle',
          updatedAt: '2026-12-27T00:00:00.000Z',
          capabilities: {
            transcript: true,
            stream: false,
            reply: false,
            approvals: false,
          },
          originKind: 'side_chat',
          nonInteractive: false,
          lineage: {
            parentRef: {
              machineId: 'mac:Studio',
              host: 'vscode-copilot',
              nativeId: 'sdk-main-1',
            },
            continuedFromRef: {
              machineId: 'mac:Studio',
              host: 'antigravity',
              nativeId: '67bfa42a-ef4a-4c12-bc26-142395ec23b7',
            },
            forkKind: 'side_chat',
          },
          lastTurnDurationMs: 4250,
          errorRetryCount: 1,
        },
      ],
    })
    assert.equal('issues' in ok, false)
    if (!('value' in ok)) throw new Error('expected value')
    const s = ok.value.sessions[0]!
    assert.equal(s.originKind, 'side_chat')
    assert.equal(s.nonInteractive, false)
    assert.equal(s.lineage?.parentRef?.nativeId, 'sdk-main-1')
    assert.equal(
      s.lineage?.continuedFromRef?.nativeId,
      '67bfa42a-ef4a-4c12-bc26-142395ec23b7',
    )
    assert.equal(s.lineage?.forkKind, 'side_chat')
    assert.equal(s.lastTurnDurationMs, 4250)
    assert.equal(s.errorRetryCount, 1)

    const badOrigin = gladeSessionsFrameSchema['~standard'].validate({
      machineId: 'mac:Studio',
      publishedAt: '2026-12-27T00:00:00.000Z',
      ttlMs: 60_000,
      sessions: [
        {
          ref: { machineId: 'mac:Studio', host: 'codex', nativeId: 'c1' },
          hostLabel: 'Codex',
          title: 'Test',
          status: 'idle',
          updatedAt: '2026-12-27T00:00:00.000Z',
          capabilities: {
            transcript: true,
            stream: false,
            reply: false,
            approvals: false,
          },
          originKind: 'bogus_kind',
        },
      ],
    })
    assert.ok(
      'issues' in badOrigin && badOrigin.issues && badOrigin.issues.length > 0,
    )
  })
})
