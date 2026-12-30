import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  createDesktopControlIpcClient,
  DesktopControlIpcError,
  DesktopHandoffControlHub,
  startDesktopControlIpcServer,
} from '../src/desktop-ipc.ts'
import { PlanControlHub } from '../src/plan-control.ts'
import {
  normalizeRunnerEventsTail,
  PLAN_RUN_ACTIVITY_MAX_ENTRIES,
  PLAN_RUN_FINAL_MAX_BYTES,
  readBoundedRunnerActivity,
  readBoundedRunnerFinalText,
} from '../src/plan-run-detail.ts'
import { recordPlanLastRun } from '../src/plan-runner.ts'

describe('plan-run-detail (GET /v1/plans/runs/:runId)', () => {
  it('normalizes Claude, Codex, and Google runner events safely without leaking args or thinking', () => {
    const claudeJsonl = [
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        model: 'should-not-emit',
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-06-11T12:00:01.000Z',
        message: {
          content: [
            { type: 'thinking', thinking: 'SECRET_REASONING' },
            {
              type: 'tool_use',
              name: 'Read',
              input: { file_path: '/tmp/secret/file.txt' },
            },
            { type: 'text', text: 'Checking inputs.' },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', content: 'SECRET_DATA' }] },
      }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false }),
      '{"type":"assistant","message":', // unterminated line while active
    ].join('\n')

    const activeClaude = normalizeRunnerEventsTail(claudeJsonl, {
      droppedLeadingBytes: false,
      precedingByteWasNewline: true,
      finished: false,
      backend: 'claude',
    })
    assert.deepEqual(activeClaude.activity, [
      { kind: 'tool', text: 'Read', at: '2026-06-11T12:00:01.000Z' },
      {
        kind: 'text',
        text: 'Checking inputs.',
        at: '2026-06-11T12:00:01.000Z',
      },
      { kind: 'result', text: 'Agent turn completed' },
    ])
    assert.equal(activeClaude.activityTruncated, false)

    const codexJsonl = [
      JSON.stringify({
        type: 'item.started',
        item: { type: 'command_execution', command: 'cat /etc/secret' },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          type: 'command_execution',
          command: 'cat /etc/secret',
          status: 'failed',
        },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'mcp_tool_call', tool: 'github_list_prs', status: 'ok' },
      }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: 'Done auditing.' },
      }),
      JSON.stringify({ type: 'turn.completed' }),
    ].join('\n')

    const codexRes = normalizeRunnerEventsTail(codexJsonl, {
      droppedLeadingBytes: false,
      precedingByteWasNewline: true,
      finished: true,
      backend: 'codex',
    })
    assert.deepEqual(codexRes.activity, [
      { kind: 'tool', text: 'Command' },
      { kind: 'error', text: 'Command failed' },
      { kind: 'tool', text: 'github_list_prs' },
      { kind: 'text', text: 'Done auditing.' },
      { kind: 'result', text: 'Agent turn completed' },
    ])

    const googleJsonl = [
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'user_input', state: 'DONE' },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'run_command', state: 'ACTIVE' },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'run_command', state: 'DONE' },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'read_file',
          state: 'DONE',
          tool_info: { error: 'ENOENT /secret/path' },
        },
      }),
      JSON.stringify({ event: 'result', result: { status: 'SUCCESS' } }),
    ].join('\n')

    const googleRes = normalizeRunnerEventsTail(googleJsonl, {
      droppedLeadingBytes: false,
      precedingByteWasNewline: true,
      finished: true,
      backend: 'google',
    })
    assert.deepEqual(googleRes.activity, [
      { kind: 'tool', text: 'Command' },
      { kind: 'error', text: 'Read step error' },
      { kind: 'result', text: 'Agent turn completed' },
    ])

    // When a finished run exposes final.txt, omit the duplicated trailing report
    // text from activity while keeping intermediate commentary intact.
    const longReport = `# Morning Report\n\n${'x'.repeat(1500)}`
    const dedupeJsonl = [
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Working on report.' }] },
      }),
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: longReport }] },
      }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false }),
    ].join('\n')
    const deduped = normalizeRunnerEventsTail(dedupeJsonl, {
      droppedLeadingBytes: false,
      precedingByteWasNewline: true,
      finished: true,
      backend: 'claude',
      omitFinalText: longReport,
    })
    assert.deepEqual(deduped.activity, [
      { kind: 'text', text: 'Working on report.' },
      { kind: 'result', text: 'Agent turn completed' },
    ])
    assert.equal(deduped.activityTruncated, false)
  })

  it('bounds final.txt at 256 KiB UTF-8 boundaries, caps activity at 40 entries, and blocks symlinks', async (t) => {
    const rootDir = await mkdtemp(join(tmpdir(), 'gb-run-detail-'))
    t.after(async () => {
      await rm(rootDir, { recursive: true, force: true })
    })

    const runId = 'run_0123456789abcdef'
    const runnerDir = join(rootDir, 'runs', runId, 'runner')
    await mkdir(runnerDir, { recursive: true })

    // Multi-byte UTF-8 boundary test (each 'é' is 2 UTF-8 bytes)
    const big = 'é'.repeat(Math.ceil(PLAN_RUN_FINAL_MAX_BYTES / 2) + 10)
    await writeFile(join(runnerDir, 'final.txt'), big, 'utf8')
    const finalRes = await readBoundedRunnerFinalText(rootDir, runId)
    assert.equal(finalRes.finalTruncated, true)
    assert.ok(finalRes.finalText !== undefined)
    assert.ok(
      Buffer.byteLength(finalRes.finalText, 'utf8') <= PLAN_RUN_FINAL_MAX_BYTES,
    )
    assert.ok(!finalRes.finalText.includes('\ufffd'))

    // > 40 activity entries -> keep newest 40 and flag truncated
    const manyLines = Array.from({ length: 55 }, (_, i) =>
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'text', text: `Step ${String(i + 1)}` }] },
      }),
    ).join('\n')
    await writeFile(join(runnerDir, 'events.jsonl'), `${manyLines}\n`, 'utf8')
    const actRes = await readBoundedRunnerActivity(rootDir, runId, {
      finished: true,
      backend: 'claude',
    })
    assert.equal(actRes.activity.length, PLAN_RUN_ACTIVITY_MAX_ENTRIES)
    assert.equal(actRes.activity[0]!.text, 'Step 16')
    assert.equal(actRes.activity.at(-1)!.text, 'Step 55')
    assert.equal(actRes.activityTruncated, true)

    // Symlink defense: symlinked final.txt outside root must never be read
    if (process.platform !== 'win32') {
      const secretPath = join(rootDir, 'outside-secret.txt')
      await writeFile(secretPath, 'TOP_SECRET', 'utf8')
      const symRunId = 'run_fedcba9876543210'
      const symRunnerDir = join(rootDir, 'runs', symRunId, 'runner')
      await mkdir(symRunnerDir, { recursive: true })
      await symlink(secretPath, join(symRunnerDir, 'final.txt'))
      const symRes = await readBoundedRunnerFinalText(rootDir, symRunId)
      assert.equal(symRes.finalText, undefined)
      assert.equal(symRes.finalTruncated, false)
    }
  })

  it('serves live active runs, terminal runs, 400 invalid_run_id, and 404 run_not_found over control.sock', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'gb-run-ipc-'))
    t.after(async () => {
      await rm(tmp, { recursive: true, force: true })
    })

    const cfgDir = join(tmp, 'cfg')
    await mkdir(cfgDir, { recursive: true })
    const configPath = join(cfgDir, 'targets.toml')
    await writeFile(configPath, '', 'utf8')

    const desktopHub = new DesktopHandoffControlHub({
      rootDir: tmp,
      sweepIntervalMs: 0,
    })
    const planHub = new PlanControlHub({
      rootDir: tmp,
      configPath,
      machineId: 'mac:test',
    })
    const server = await startDesktopControlIpcServer({
      hub: desktopHub,
      planHub,
      rootDir: tmp,
    })
    t.after(async () => {
      await server.close()
      desktopHub.close()
      planHub.close()
    })

    const client = createDesktopControlIpcClient({
      socketPath: server.socketPath,
    })

    // 1. Invalid run ID -> 400 invalid_run_id
    await assert.rejects(
      () => client.getPlanRunDetail('skip_0123456789ab'),
      (err: unknown) =>
        err instanceof DesktopControlIpcError &&
        err.statusCode === 400 &&
        err.code === 'invalid_run_id',
    )

    // 2. Orphan run directory on disk (not active or in last-runs.json) -> 404 run_not_found
    const orphanId = 'run_aaaaaaaaaaaaaaaa'
    await mkdir(join(tmp, 'runs', orphanId, 'runner'), { recursive: true })
    await writeFile(
      join(tmp, 'runs', orphanId, 'runner', 'final.txt'),
      'Orphan data',
      'utf8',
    )
    await assert.rejects(
      () => client.getPlanRunDetail(orphanId),
      (err: unknown) =>
        err instanceof DesktopControlIpcError &&
        err.statusCode === 404 &&
        err.code === 'run_not_found',
    )

    // 3. Active run transitions: starting -> pre-step -> agent
    const liveId = 'run_1111222233334444'
    const release = planHub.registerActiveRun({
      runId: liveId,
      slug: 'morning-prep',
      title: 'Weekday Morning Prep',
      project: 'acme/daily',
      triggerKind: 'manual',
      interactive: false,
      startedAt: '2026-06-11T12:00:00.000Z',
    })
    planHub.setActiveRunTarget(liveId, {
      backend: 'claude',
      model: 'claude-opus-5-5',
    })
    planHub.updateActiveRunStage(liveId, 'pre-step')
    planHub.recordActiveRunPreStep(liveId, {
      stepId: 'gather-inputs',
      exitCode: 0,
      durationMs: 1200,
      summary: 'Gathered 8/9 inputs',
    })
    planHub.updateActiveRunStage(liveId, 'agent')

    await mkdir(join(tmp, 'runs', liveId, 'runner'), { recursive: true })
    await writeFile(
      join(tmp, 'runs', liveId, 'runner', 'events.jsonl'),
      `${JSON.stringify({
        type: 'assistant',
        timestamp: '2026-06-11T12:00:05.000Z',
        message: {
          content: [{ type: 'tool_use', name: 'Read', input: { secret: 1 } }],
        },
      })}\n`,
      'utf8',
    )

    const liveDetail = await client.getPlanRunDetail(liveId)
    assert.equal(liveDetail.stage, 'agent')
    assert.equal(liveDetail.backend, 'claude')
    assert.equal(liveDetail.model, 'claude-opus-5-5')
    assert.equal(liveDetail.preSteps.length, 1)
    assert.equal(liveDetail.preSteps[0]!.stepId, 'gather-inputs')
    assert.deepEqual(liveDetail.activity, [
      { kind: 'tool', text: 'Read', at: '2026-06-11T12:00:05.000Z' },
    ])
    assert.equal('status' in liveDetail.run, false)

    // 4. Terminal record takes precedence over active registration during teardown
    await writeFile(
      join(tmp, 'runs', liveId, 'runner', 'final.txt'),
      '# Morning Prep\n\nAll done.',
      'utf8',
    )
    await recordPlanLastRun(tmp, {
      runId: liveId,
      slug: 'morning-prep',
      triggerKind: 'manual',
      status: 'ok',
      startedAt: '2026-06-11T12:00:00.000Z',
      finishedAt: '2026-06-11T12:01:00.000Z',
      durationMs: 60_000,
      skippedAgent: false,
      summary: 'All done.',
      preSteps: [
        {
          stepId: 'gather-inputs',
          exitCode: 0,
          durationMs: 1200,
          summary: 'Gathered 8/9 inputs',
        },
      ],
      backend: 'claude',
      model: 'claude-opus-5-5',
      costUsd: 0.42,
    })

    const finishedDetail = await client.getPlanRunDetail(liveId)
    assert.equal(finishedDetail.stage, 'finished')
    assert.equal(finishedDetail.finalText, '# Morning Prep\n\nAll done.')
    assert.equal(finishedDetail.finalTruncated, false)
    assert.equal(finishedDetail.costUsd, 0.42)
    assert.equal(
      'status' in finishedDetail.run && finishedDetail.run.status,
      'ok',
    )
    assert.equal('preSteps' in finishedDetail.run, false)
    release()
  })

  it('returns 501 plans_unavailable when PlanControlHub is not configured on control.sock', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'gb-run-no-plans-'))
    t.after(async () => {
      await rm(tmp, { recursive: true, force: true })
    })
    const desktopHub = new DesktopHandoffControlHub({
      rootDir: tmp,
      sweepIntervalMs: 0,
    })
    const server = await startDesktopControlIpcServer({
      hub: desktopHub,
      rootDir: tmp,
    })
    t.after(async () => {
      await server.close()
      desktopHub.close()
    })
    const client = createDesktopControlIpcClient({
      socketPath: server.socketPath,
    })
    await assert.rejects(
      () => client.getPlanRunDetail('run_0123456789abcdef'),
      (err: unknown) =>
        err instanceof DesktopControlIpcError &&
        err.statusCode === 501 &&
        err.code === 'plans_unavailable',
    )
  })
})
