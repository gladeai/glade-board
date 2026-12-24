import assert from 'node:assert/strict'
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { resolveCliHelp } from '../src/cli-args.ts'
import {
  formatGcReport,
  parseDurationMs,
  parseGcCliArgs,
  runAhpGc,
  type ActionDisposeReply,
  type ActionRef,
} from '../src/gc.ts'
import type {
  BoardThreadDisposition,
  BoardThreadSummary,
} from '../src/threads.ts'

const OP_A = 'a'.repeat(64)
const OP_B = 'b'.repeat(64)

function makeThreadSummary(
  threadId: string,
  disposition: BoardThreadDisposition,
  opts: {
    readonly predecessorThreadId?: string | undefined
    readonly updatedAt?: string | undefined
  } = {},
): BoardThreadSummary {
  const iso = opts.updatedAt ?? '2026-12-20T00:00:00.000Z'
  return {
    threadId,
    channel: 'delegation/demo',
    project: 'gladeai/glade-board',
    disposition,
    state: disposition === 'outstanding' ? 'claimed' : 'completed',
    replies: 1,
    createdAt: iso,
    updatedAt: iso,
    headline: 'fixture thread',
    ...(opts.predecessorThreadId
      ? { predecessorThreadId: opts.predecessorThreadId }
      : {}),
  }
}

async function seedStore(opts: {
  readonly rootDir: string
  readonly threadKey: string
  readonly opId?: string
  readonly session: string
  readonly workspace: string
  readonly terminal: Record<string, unknown> | null
  readonly stage?: string
  readonly mtimeMs?: number
}): Promise<string> {
  const opId = opts.opId ?? OP_A
  const opDir = join(
    opts.rootDir,
    'runs',
    'threads',
    opts.threadKey,
    'ahp-action-store',
    opId,
  )
  await mkdir(opDir, { recursive: true })
  const recordPath = join(opDir, 'record.json')
  await writeFile(
    recordPath,
    JSON.stringify(
      {
        version: 1,
        actions: {
          'work-astra': {
            request: { kind: 'start', target: 'work-astra', prompt: 'hi' },
            route: {
              workspace: opts.workspace,
              provider: 'copilotcli',
            },
            session: opts.session,
            progress: {
              stage: opts.stage ?? 'accepted',
              chat: 'ahp-chat:/c1',
            },
            terminal: opts.terminal,
          },
        },
      },
      null,
      2,
    ),
  )
  if (opts.mtimeMs !== undefined) {
    const t = new Date(opts.mtimeMs)
    await utimes(recordPath, t, t)
  }
  return recordPath
}

describe('glade-board gc (conservative AHP-only Phase 1)', () => {
  it('resolves gc --help and parses duration & flags strictly', () => {
    const help = resolveCliHelp(['gc', '--help'])
    assert.equal(help.kind, 'help')
    assert.match(help.text, /--apply/)
    assert.match(help.text, /--dead-cwd-only/)
    assert.match(help.text, /--allow-restarted-profile/)

    assert.equal(parseDurationMs('60m'), 60 * 60 * 1000)
    assert.equal(parseDurationMs('24h'), 24 * 60 * 60 * 1000)
    assert.equal(parseDurationMs('7d'), 7 * 24 * 60 * 60 * 1000)
    assert.throws(() => parseDurationMs('0h'))
    assert.throws(() => parseDurationMs('abc'))

    const parsed = parseGcCliArgs([
      '--dead-cwd-only',
      '--older-than',
      '24h',
      '--allow-restarted-profile',
      '--limit',
      '5',
      '--json',
    ])
    assert.equal(parsed.apply, false)
    assert.equal(parsed.deadCwdOnly, true)
    assert.equal(parsed.olderThanMs, 24 * 60 * 60 * 1000)
    assert.equal(parsed.allowRestartedProfile, true)
    assert.equal(parsed.limit, 5)
    assert.equal(parsed.json, true)
    assert.throws(() => parseGcCliArgs(['--unknown-flag']))
    assert.throws(() => parseGcCliArgs(['--limit', '0']))
  })

  it('defaults to dry-run, enforces Board & local terminal predicates, protects active successors, and preserves runs/ transcripts', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'glade-gc-test-'))
    try {
      const liveWs = join(rootDir, 'live-repo')
      await mkdir(liveWs, { recursive: true })
      const deadWs = join(rootDir, 'worktrees', 'deleted-attempt')

      // 1. Settled dead-cwd session -> eligible in dry-run, disposed on --apply.
      const settledRecordPath = await seedStore({
        rootDir,
        threadKey: 'msg_settled',
        session: 'ahp-session:/11111111-1111-1111-1111-111111111111',
        workspace: deadWs,
        terminal: { id: 't1', state: 'complete' },
      })

      // 2. Local non-terminal action -> skipped before contacting host.
      await seedStore({
        rootDir,
        threadKey: 'msg_uncertain',
        session: 'ahp-session:/22222222-2222-2222-2222-222222222222',
        workspace: deadWs,
        terminal: null,
        stage: 'sending',
      })

      // 3. Settled root thread with an ACTIVE linked successor -> skipped!
      await seedStore({
        rootDir,
        threadKey: 'msg_parent',
        opId: OP_B,
        session: 'ahp-session:/33333333-3333-3333-3333-333333333333',
        workspace: liveWs,
        terminal: { id: 't2', state: 'complete' },
      })

      // 4. Recently consumed thread (within 60m read-to-settle grace) -> skipped!
      await seedStore({
        rootDir,
        threadKey: 'msg_grace',
        session: 'ahp-session:/44444444-4444-4444-4444-444444444444',
        workspace: liveWs,
        terminal: { id: 't3', state: 'complete' },
      })

      const nowMs = Date.parse('2026-12-23T12:00:00.000Z')
      const boardThreads: BoardThreadSummary[] = [
        makeThreadSummary('msg_settled', 'accepted'),
        makeThreadSummary('msg_uncertain', 'accepted'),
        makeThreadSummary('msg_parent', 'accepted'),
        makeThreadSummary('msg_child_active', 'outstanding', {
          predecessorThreadId: 'msg_parent',
        }),
        makeThreadSummary('msg_grace', 'consumed', {
          updatedAt: '2026-12-23T11:45:00.000Z',
        }),
      ]

      const calls: {
        readonly action: ActionRef
        readonly dryRun: boolean
        readonly allowRestartedProfile: boolean
      }[] = []

      const invokeDispose = async (req: {
        readonly actionStore: string
        readonly action: ActionRef
        readonly dryRun: boolean
        readonly allowRestartedProfile: boolean
      }): Promise<ActionDisposeReply> => {
        calls.push({
          action: req.action,
          dryRun: req.dryRun,
          allowRestartedProfile: req.allowRestartedProfile,
        })
        return {
          status: req.dryRun ? 'eligible' : 'disposed',
          session: 'ahp-session:/11111111-1111-1111-1111-111111111111',
        }
      }

      // Dry-run first.
      const dryReport = await runAhpGc({
        rootDir,
        nowMs,
        loadBoardThreads: async () => boardThreads,
        invokeDispose,
      })

      assert.equal(dryReport.mode, 'dry-run')
      assert.equal(dryReport.counts.eligible, 1)
      assert.equal(dryReport.counts.disposed, 0)
      assert.equal(dryReport.counts.skipped, 3)
      assert.equal(dryReport.skipBreakdown['non_terminal_action'], 1)
      assert.equal(dryReport.skipBreakdown['board_successor_active'], 1)
      assert.equal(dryReport.skipBreakdown['within_consumption_grace'], 1)
      assert.equal(calls.length, 1)
      assert.equal(calls[0]!.dryRun, true)

      const rendered = formatGcReport(dryReport)
      assert.match(rendered, /Dry-run only/)

      // Apply mode disposes only the eligible candidate and leaves runs/ intact.
      const applyReport = await runAhpGc({
        rootDir,
        apply: true,
        nowMs,
        loadBoardThreads: async () => boardThreads,
        invokeDispose,
      })
      assert.equal(applyReport.mode, 'apply')
      assert.equal(applyReport.counts.disposed, 1)
      assert.equal(calls.length, 2)
      assert.equal(calls[1]!.dryRun, false)
      // Readable runs/ archive must remain untouched.
      const preserved = await readFile(settledRecordPath, 'utf8')
      assert.match(preserved, /ahp-session:\/11111111/)
    } finally {
      await rm(rootDir, { recursive: true, force: true })
    }
  })

  it('fails closed when Board is unreachable and supports --dead-cwd-only + --limit', async () => {
    const rootDir = await mkdtemp(join(tmpdir(), 'glade-gc-offline-'))
    try {
      const liveWs = join(rootDir, 'live')
      await mkdir(liveWs, { recursive: true })
      const deadWs1 = join(rootDir, 'worktrees', 'dead-1')
      const deadWs2 = join(rootDir, 'worktrees', 'dead-2')

      await seedStore({
        rootDir,
        threadKey: 'msg_live_ws',
        session: 'ahp-session:/aaaa1111-1111-1111-1111-111111111111',
        workspace: liveWs,
        terminal: { id: 't1', state: 'complete' },
      })
      await seedStore({
        rootDir,
        threadKey: 'msg_dead_1',
        session: 'ahp-session:/bbbb2222-2222-2222-2222-222222222222',
        workspace: deadWs1,
        terminal: { id: 't2', state: 'complete' },
      })
      await seedStore({
        rootDir,
        threadKey: 'msg_dead_2',
        session: 'ahp-session:/cccc3333-3333-3333-3333-333333333333',
        workspace: deadWs2,
        terminal: { id: 't3', state: 'complete' },
      })

      let invoked = 0
      const offline = await runAhpGc({
        rootDir,
        apply: true,
        loadBoardThreads: async () => null,
        invokeDispose: async () => {
          invoked += 1
          return { status: 'disposed' }
        },
      })
      assert.equal(offline.boardConnected, false)
      assert.equal(offline.counts.disposed, 0)
      assert.equal(offline.skipBreakdown['board_unreachable'], 3)
      assert.equal(
        invoked,
        0,
        'must never invoke dispose when Board is unreachable',
      )

      // With Board reachable (empty list — older stores pruned from Board),
      // --dead-cwd-only + --limit 1 processes only 1 dead-cwd store and skips liveWs & 2nd dead store.
      const filtered = await runAhpGc({
        rootDir,
        apply: true,
        deadCwdOnly: true,
        allowRestartedProfile: true,
        limit: 1,
        loadBoardThreads: async () => [],
        invokeDispose: async (req) => {
          invoked += 1
          assert.equal(req.allowRestartedProfile, true)
          return { status: 'disposed', restartedProfile: true }
        },
      })
      assert.equal(filtered.counts.disposed, 1)
      assert.equal(filtered.skipBreakdown['workspace_still_exists'], 1)
      assert.equal(filtered.skipBreakdown['limit_reached'], 1)
      assert.equal(invoked, 1)
    } finally {
      await rm(rootDir, { recursive: true, force: true })
    }
  })
})
