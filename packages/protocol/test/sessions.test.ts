import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  gladeFocusDeckSchema,
  gladeSessionInspectRequestSchema,
  gladeSessionInspectResponseSchema,
  gladeSessionsFrameSchema,
  gladeSessionsV2FrameSchema,
  gladeSessionTranscriptPageSchema,
  gladeSessionTranscriptRequestSchema,
  gladeSessionTriageSchema,
  isValidSessionInspectCursor,
  isValidSessionInspectHandle,
  paginateLocalTranscriptTurns,
  parseSessionTurnRange,
  redactSessionSummaryForWire,
  SESSION_BOARD_SCHEMAS,
  validateSessionInspectPayload,
  type SessionEndingProjection,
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

  it('exports both presence versions without versioning the other session frames', () => {
    assert.deepEqual(SESSION_BOARD_SCHEMAS.map((s) => s.schema).sort(), [
      'glade.focus-deck@1',
      'glade.session-inspect-request@1',
      'glade.session-inspect-response@1',
      'glade.session-transcript-page@1',
      'glade.session-transcript-request@1',
      'glade.session-triage@1',
      'glade.sessions@1',
      'glade.sessions@2',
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

  it('ignores unknown @2 fields while rejecting local metadata and invalid policy', () => {
    const summary = {
      ref: { machineId: 'mac:Studio', host: 'codex', nativeId: 'c1' },
      hostLabel: 'Codex',
      title: 'Check build',
      status: 'idle',
      updatedAt: '2026-12-27T00:00:00.000Z',
      capabilities: {
        transcript: true,
        stream: false,
        reply: false,
        approvals: false,
      },
    }
    const frame = {
      machineId: summary.ref.machineId,
      publishedAt: summary.updatedAt,
      ttlMs: 60_000,
      agentReads: 'summaries',
      sessions: [summary],
    }
    const { validate } = gladeSessionsV2FrameSchema['~standard']
    assert.deepEqual(
      validate({
        ...frame,
        futureTag: true,
        sessions: [{ ...summary, futureMetric: 3 }],
      }),
      { value: frame },
    )
    assert.ok('issues' in validate({ ...frame, agentReads: 'everything' }))
    assert.ok(
      'issues' in
        validate({
          ...frame,
          sessions: [{ ...summary, local: { cwd: '/private' } }],
        }),
    )
  })

  it('round-trips optional @2 ending evidence and allowlists every nested field', () => {
    const recordedAt = '2026-12-27T12:34:56.123456-08:00'
    const prompt = {
      kind: 'ask_user',
      toolCallId: 'call_2',
      title: 'Run tests?',
      options: ['Yes', 'No'],
      multiSelect: false,
      raisedAt: recordedAt,
    } as const
    const ending = {
      activity: 'idle',
      lastTurnOutcome: 'unknown',
      pendingPrompt: prompt,
      blocker: { kind: 'prompt', summary: prompt.title },
      evidence: {
        source: 'copilot_sdk_jsonl',
        turnId: 'turn:2',
        recordedAt,
        supersedesPriorTurns: true,
      },
    } as const satisfies SessionEndingProjection
    const summary: SessionSummary = {
      ref: { machineId: 'mac:Studio', host: 'copilot', nativeId: 'sdk-1' },
      hostLabel: 'Copilot',
      title: 'Check build',
      status: 'awaiting_input',
      updatedAt: recordedAt,
      capabilities: {
        transcript: true,
        stream: false,
        reply: false,
        approvals: false,
      },
    }
    const frame = {
      machineId: summary.ref.machineId,
      publishedAt: recordedAt,
      ttlMs: 60_000,
      sessions: [summary],
    }
    const { validate } = gladeSessionsV2FrameSchema['~standard']
    assert.deepEqual(validate(frame), { value: frame })
    const local = { cwd: '/private/session' }
    const extra = {
      ...ending,
      local,
      evidence: { ...ending.evidence, local },
      pendingPrompt: { ...prompt, local },
      blocker: { ...ending.blocker, local },
    }
    const wire = { ...summary, ending }
    assert.deepEqual(
      redactSessionSummaryForWire({ ...summary, ending: extra }),
      wire,
    )
    const validateEnding = (value: unknown) =>
      validate({ ...frame, sessions: [{ ...summary, ending: value }] })
    assert.deepEqual(validateEnding(extra), {
      value: { ...frame, sessions: [wire] },
    })
    for (const invalid of [
      null,
      {},
      { ...ending, activity: 'done' },
      { ...ending, lastTurnOutcome: 'idle' },
      ...[
        { source: 'inferred' },
        { turnId: '/private/path' },
        { turnId: 'a'.repeat(129) },
        { recordedAt: '2026-02-30T00:00:00Z' },
        { supersedesPriorTurns: false },
      ].map((change) => ({
        ...ending,
        evidence: { ...ending.evidence, ...change },
      })),
      ...[
        { kind: 'unknown' },
        { title: '🌲'.repeat(257) },
        { options: Array(33).fill('a') },
        { options: [42] },
        { options: ['🌲'.repeat(81)] },
        { multiSelect: 1 },
        { toolCallId: 'file:///tmp/secret' },
        { raisedAt: '2026-12-27' },
      ].map((change) => ({
        ...ending,
        pendingPrompt: { ...prompt, ...change },
      })),
      ...[
        { kind: 'noop' },
        { summary: 'x'.repeat(513) },
        { retryCount: -1 },
        { retryCount: 1.5 },
      ].map((change) => ({
        ...ending,
        blocker: { ...ending.blocker, ...change },
      })),
    ]) {
      assert.ok('issues' in validateEnding(invalid), JSON.stringify(invalid))
    }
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

  it('validates RFC 0012 glade.session-inspect-request@1 and glade.session-inspect-response@1 frames', () => {
    // Handle, cursor, and range helpers
    assert.equal(isValidSessionInspectHandle('h:turn:42'), true)
    assert.equal(isValidSessionInspectHandle('h:sidecar:plan-a4f9'), true)
    assert.equal(isValidSessionInspectHandle('h:step:1203'), true)
    assert.equal(isValidSessionInspectHandle('h:tool:call_1.2:ok'), true)
    assert.equal(isValidSessionInspectHandle('h:file:/etc/passwd'), false)
    assert.equal(isValidSessionInspectHandle('h:sidecar:../secret'), false)
    assert.equal(isValidSessionInspectHandle(`h:turn:${'a'.repeat(97)}`), false)

    assert.equal(isValidSessionInspectCursor('turn:10'), true)
    assert.equal(isValidSessionInspectCursor('turn:0'), false)
    assert.equal(isValidSessionInspectCursor('byte:1024'), true)
    assert.equal(isValidSessionInspectCursor('idx:0'), true)
    assert.equal(isValidSessionInspectCursor('bogus:1'), false)

    assert.deepEqual(parseSessionTurnRange('42'), { start: 42, end: 42 })
    assert.deepEqual(parseSessionTurnRange('10..20'), { start: 10, end: 20 })
    assert.equal(parseSessionTurnRange('0..5'), null)
    assert.equal(parseSessionTurnRange('20..10'), null)
    assert.equal(parseSessionTurnRange('1..101'), null)

    const validOps = [
      {
        kind: 'orient',
        host: 'antigravity',
        nativeId: 'conv-1',
        limit: 4,
        includeActivity: 'summary',
        maxChars: 16_000,
      },
      {
        kind: 'turns',
        host: 'claude-code',
        nativeId: 'sess-1',
        turns: '10..25',
        includeActivity: 'full',
      },
      {
        kind: 'page',
        host: 'codex',
        nativeId: 'rollout:1',
        before: 'turn:15',
        limit: 20,
        includeActivity: 'none',
      },
      {
        kind: 'handle',
        host: 'antigravity',
        nativeId: 'conv-1',
        handle: 'h:step:404',
        offsetChars: 1000,
        maxChars: 12_000,
      },
      {
        kind: 'search',
        query: 'linker error',
        regex: false,
        host: 'codex',
        scope: 'errors',
        limit: 10,
        maxAgeHours: 48,
        maxChars: 16_000,
      },
    ] as const

    for (const op of validOps) {
      const check = gladeSessionInspectRequestSchema['~standard'].validate({
        requestId: 'ireq-1234',
        targetMachineId: 'win:Studio',
        op,
        requestedBy: { kind: 'agent', host: 'codex', machineId: 'mac:Laptop' },
        requestedAt: '2026-12-27T00:00:00.000Z',
      })
      assert.equal('issues' in check, false, `expected valid op ${op.kind}`)
    }

    // Reject malformed handle in handle op & oversized maxChars
    const badHandleReq = gladeSessionInspectRequestSchema['~standard'].validate(
      {
        requestId: 'ireq-bad-1',
        targetMachineId: 'win:Studio',
        op: {
          kind: 'handle',
          host: 'antigravity',
          nativeId: 'conv-1',
          handle: 'h:sidecar:../../etc/passwd',
        },
        requestedAt: '2026-12-27T00:00:00.000Z',
      },
    )
    assert.ok('issues' in badHandleReq && badHandleReq.issues?.length)

    const badMaxCharsReq = gladeSessionInspectRequestSchema[
      '~standard'
    ].validate({
      requestId: 'ireq-bad-2',
      targetMachineId: 'win:Studio',
      op: {
        kind: 'orient',
        host: 'codex',
        nativeId: 'c1',
        maxChars: 500,
      },
      requestedAt: '2026-12-27T00:00:00.000Z',
    })
    assert.ok('issues' in badMaxCharsReq && badMaxCharsReq.issues?.length)

    // Validate inline orient response and search response
    const orientPayload = {
      status: 'ok' as const,
      untrusted: true as const,
      source: {
        machineId: 'win:Studio',
        host: 'antigravity',
        nativeId: 'conv-1',
      },
      mode: 'orient' as const,
      truncated: false,
      updatedAt: '2026-12-27T00:00:00.000Z',
      includeActivity: 'summary' as const,
      stats: {
        totalTurns: 12,
        userPrompts: 4,
        toolCalls: 8,
        errorCount: 1,
        checkpointCount: 1,
        binaryAssetCount: 0,
        sourceBytes: 4096,
      },
      outline: {
        prompts: [{ turn: 1, at: '2026-12-27T00:00:00.000Z', preview: 'Hi' }],
        editedFiles: [{ path: 'src/app.ts', edits: 2, lastTurn: 10 }],
        errors: [
          {
            turn: 9,
            kind: 'command',
            exitCode: 1,
            preview: 'failed',
            handle: 'h:tool:9',
          },
        ],
        checkpoints: [{ turn: 6, preview: 'checkpoint', handle: 'h:step:12' }],
        refs: [{ ref: '#72', turn: 11 }],
        sidecars: [{ handle: 'h:sidecar:plan-1', name: 'plan.md', bytes: 256 }],
        assets: { count: 0, totalBytes: 0 },
      },
      tail: [
        {
          turnNumber: 12,
          role: 'assistant' as const,
          author: 'Assistant',
          at: '2026-12-27T00:00:00.000Z',
          text: 'Done.',
          activitySummary: '[tools: editx2 files=[src/app.ts]]',
        },
      ],
      hasMore: true,
      nextCursor: 'turn:12',
    }
    assert.ok(validateSessionInspectPayload(orientPayload, 'orient'))
    assert.equal(validateSessionInspectPayload(orientPayload, 'search'), null)

    const okResp = gladeSessionInspectResponseSchema['~standard'].validate({
      requestId: 'ireq-1234',
      machineId: 'win:Studio',
      status: 'ok',
      result: orientPayload,
      respondedAt: '2026-12-27T00:00:01.000Z',
    })
    assert.equal('issues' in okResp, false)

    const searchPayload = {
      status: 'ok' as const,
      untrusted: true as const,
      truncated: false,
      hits: [
        {
          source: { machineId: 'win:Studio', host: 'codex', nativeId: 'c1' },
          turn: 3,
          field: 'prose',
          excerpt: 'found linker error here',
          handle: 'h:turn:3',
        },
      ],
    }
    assert.ok(validateSessionInspectPayload(searchPayload, 'search'))
    assert.equal(validateSessionInspectPayload(searchPayload, 'orient'), null)
  })

  it('strips local.workspaceFile and validates canonical multi-root projects on wire', () => {
    const summary: SessionSummary = {
      ref: {
        machineId: 'mac:Studio',
        host: 'vscode-copilot',
        nativeId: 'sess-multi',
      },
      hostLabel: 'VS Code Copilot',
      title: 'Cross-project coordination',
      project: 'gladeai/glade-board',
      projects: [
        'gladeai/glade-board',
        'gladeai/workbench',
        '/srv/private/raw-path',
        'GLADEAI/WORKBENCH',
      ],
      status: 'idle',
      updatedAt: '2026-12-31T00:00:00.000Z',
      capabilities: {
        transcript: true,
        stream: false,
        reply: false,
        approvals: false,
        archive: false,
      },
      local: {
        cwd: '/workspace/glade-board',
        workspacePaths: ['/workspace/glade-board', '/workspace/workbench'],
        workspaceFile: '/workspace/glade-board.code-workspace',
        nativeHref: 'agent-host-copilotcli:/owner-1',
      },
    }

    const wireTranscripts = redactSessionSummaryForWire(summary, {
      tier: 'transcripts',
    })
    assert.equal('local' in wireTranscripts, false)
    assert.deepEqual(wireTranscripts.projects, [
      'gladeai/glade-board',
      'gladeai/workbench',
    ])

    const wireSummaries = redactSessionSummaryForWire(summary, {
      tier: 'summaries',
    })
    assert.equal('local' in wireSummaries, false)
    assert.deepEqual(wireSummaries.projects, [
      'gladeai/glade-board',
      'gladeai/workbench',
    ])

    // Single canonical repo omits projects on wire.
    const wireSingle = redactSessionSummaryForWire({
      ...summary,
      projects: ['gladeai/glade-board', '/invalid/path'],
    })
    assert.equal('projects' in wireSingle, false)

    // Wire schema accepts valid multi-root projects and rejects non-canonical paths.
    const okV2 = gladeSessionsV2FrameSchema['~standard'].validate({
      machineId: 'mac:Studio',
      publishedAt: '2026-12-31T00:00:00.000Z',
      ttlMs: 60_000,
      sessions: [wireTranscripts],
    })
    assert.equal('issues' in okV2, false)
    if ('value' in okV2) {
      assert.deepEqual(okV2.value.sessions[0]?.projects, [
        'gladeai/glade-board',
        'gladeai/workbench',
      ])
    }

    const badV2 = gladeSessionsV2FrameSchema['~standard'].validate({
      machineId: 'mac:Studio',
      publishedAt: '2026-12-31T00:00:00.000Z',
      ttlMs: 60_000,
      sessions: [
        {
          ...wireTranscripts,
          projects: ['gladeai/glade-board', '/srv/private/path'],
        },
      ],
    })
    assert.ok('issues' in badV2 && badV2.issues && badV2.issues.length > 0)

    const traversalV2 = gladeSessionsV2FrameSchema['~standard'].validate({
      machineId: 'mac:Studio',
      publishedAt: '2026-12-31T00:00:00.000Z',
      ttlMs: 60_000,
      sessions: [
        {
          ...wireTranscripts,
          projects: ['gladeai/glade-board', '../secret'],
        },
      ],
    })
    assert.ok(
      'issues' in traversalV2 &&
        traversalV2.issues &&
        traversalV2.issues.length > 0,
    )
  })
})
