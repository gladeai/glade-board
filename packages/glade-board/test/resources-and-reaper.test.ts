import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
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
import {
  loadWarmWorktreeState,
  saveWarmWorktreeState,
} from '../src/predecessor.ts'
import {
  discardProvisionalResource,
  findResourceManifestForPredecessor,
  loadResourceManifest,
  markResourceRetained,
  pruneLocalStorage,
  readResourceTombstones,
  reapResources,
  registerProvisionalResource,
  rotateLogFileIfOversized,
  transferResourceToSuccessor,
  updateResourceManifest,
  withResourceGcLock,
  type ReapThreadInfo,
} from '../src/resources.ts'
import type { BoardThreadDisposition } from '../src/threads.ts'

function makeThreadInfo(
  threadId: string,
  disposition: BoardThreadDisposition,
  opts: {
    readonly state?: string
    readonly updatedAt?: string
    readonly consumedAt?: string
    readonly predecessorThreadId?: string
    readonly pendingWarmSuccessorAssignmentId?: string
  } = {},
): ReapThreadInfo {
  const iso = opts.updatedAt ?? '2026-12-23T00:00:00.000Z'
  return {
    summary: {
      threadId,
      channel: 'delegation/demo',
      project: 'acme/demo',
      disposition,
      state:
        opts.state ?? (disposition === 'outstanding' ? 'blocked' : 'completed'),
      replies: 1,
      createdAt: iso,
      updatedAt: iso,
      headline: 'fixture',
      ...(opts.predecessorThreadId
        ? { predecessorThreadId: opts.predecessorThreadId }
        : {}),
    },
    ...(opts.consumedAt ? { consumedAt: opts.consumedAt } : {}),
    ...(opts.pendingWarmSuccessorAssignmentId
      ? {
          pendingWarmSuccessorAssignmentId:
            opts.pendingWarmSuccessorAssignmentId,
        }
      : {}),
  }
}

describe('RFC 0009 Slice 4: resource manifests, atomic transfer, supervisor reaper, and bounded disk GC', () => {
  it('enforces generation-checked atomic successor transfer so a settled ancestor cannot overwrite or reap its successor', async (t) => {
    const rootDir = await mkdtemp(join(tmpdir(), 'glade-res-transfer-'))
    t.after(() => rm(rootDir, { recursive: true, force: true }))

    const run1 = join(rootDir, 'runs', 'assign-1', 'att-1', 'runner')
    const run2 = join(rootDir, 'runs', 'assign-2', 'att-1', 'runner')
    const wtDir = join(rootDir, 'worktrees', 'wt-shared')
    await mkdir(run1, { recursive: true })
    await mkdir(wtDir, { recursive: true })

    const m1 = await registerProvisionalResource(rootDir, {
      backend: 'claude',
      targetKind: 'colleague',
      targetName: 'personal-claude',
      projectName: 'acme/demo',
      workspaceMode: 'worktree',
      ownedPath: wtDir,
      referencedRunDirs: [run1],
      hostHandle: {
        runDir: run1,
        nativeSessionId: '11111111-1111-1111-1111-111111111111',
      },
      threadId: 't1',
      assignmentId: 'assign-1',
      attemptId: 'att-1',
    })
    assert.equal(m1.owner.generation, 1)
    assert.equal(m1.owner.leaseState, 'active')

    const retained = await markResourceRetained(rootDir, m1.resourceId, 1, {
      retainedAt: '2026-12-23T10:00:00.000Z',
    })
    assert.ok(retained)
    assert.equal(retained.owner.leaseState, 'retained')

    // Successor claims the resource -> generation advances 1 -> 2, leaseState -> active.
    const transferred = await transferResourceToSuccessor(
      rootDir,
      m1.resourceId,
      1,
      {
        threadId: 't2',
        assignmentId: 'assign-2',
        attemptId: 'att-1',
        runDir: run2,
      },
    )
    assert.ok(transferred)
    assert.equal(transferred.owner.generation, 2)
    assert.equal(transferred.owner.threadId, 't2')
    assert.equal(transferred.owner.leaseState, 'active')
    assert.deepEqual(transferred.referencedRunDirs, [run1, run2])

    // Stale ancestor holding generation 1 CANNOT mutate or reap generation 2!
    const staleCas = await updateResourceManifest(
      rootDir,
      m1.resourceId,
      1,
      (m) => ({
        ...m,
        owner: { ...m.owner, leaseState: 'reaping' },
      }),
    )
    assert.equal(staleCas, null)
    const latest = await loadResourceManifest(rootDir, m1.resourceId)
    assert.equal(latest?.owner.generation, 2)
    assert.equal(latest?.owner.leaseState, 'active')
  })

  it('reaps settled/grace-expired/TTL-expired resources in strict host-first order, honors transfer_pending & liveness gates, and recovers from partial_failure/reaping', async (t) => {
    const rootDir = await mkdtemp(join(tmpdir(), 'glade-res-reaper-'))
    t.after(() => rm(rootDir, { recursive: true, force: true }))

    const nowMs = Date.parse('2026-12-24T12:00:00.000Z')
    const events: string[] = []

    // 1. Settled worktree resource -> MUST dispose host BEFORE deleting ownedPath, then write tombstone.
    const wtSettled = join(rootDir, 'worktrees', 'wt-settled')
    const runSettled = join(
      rootDir,
      'runs',
      'assign-settled',
      'att-1',
      'runner',
    )
    await mkdir(wtSettled, { recursive: true })
    await mkdir(runSettled, { recursive: true })
    await writeFile(join(wtSettled, 'file.txt'), 'wt\n', 'utf8')
    await writeFile(join(runSettled, 'final.txt'), 'keep archive\n', 'utf8')
    const mSettled = await registerProvisionalResource(rootDir, {
      backend: 'ahp',
      targetKind: 'colleague',
      targetName: 'work-astra',
      projectName: 'acme/demo',
      workspaceMode: 'worktree',
      ownedPath: wtSettled,
      referencedRunDirs: [runSettled],
      hostHandle: {
        runDir: runSettled,
        nativeSessionId: 'ahp-session:/11111111-1111-1111-1111-111111111111',
      },
      threadId: 't-settled',
      assignmentId: 'assign-settled',
      attemptId: 'att-1',
    })
    await markResourceRetained(rootDir, mSettled.resourceId, 1, {
      retainedAt: '2026-12-24T11:50:00.000Z',
    })

    // 2. Consumed within 60m grace -> MUST NOT be reaped yet.
    const wtGrace = join(rootDir, 'worktrees', 'wt-grace')
    await mkdir(wtGrace, { recursive: true })
    const mGrace = await registerProvisionalResource(rootDir, {
      backend: 'claude',
      targetKind: 'colleague',
      targetName: 'personal-claude',
      projectName: 'acme/demo',
      workspaceMode: 'worktree',
      ownedPath: wtGrace,
      referencedRunDirs: [
        join(rootDir, 'runs', 'assign-grace', 'att-1', 'runner'),
      ],
      hostHandle: {
        runDir: join(rootDir, 'runs', 'assign-grace', 'att-1', 'runner'),
      },
      threadId: 't-grace',
      assignmentId: 'assign-grace',
      attemptId: 'att-1',
    })
    await markResourceRetained(rootDir, mGrace.resourceId, 1, {
      retainedAt: '2026-12-24T11:30:00.000Z',
    })

    // 3. Pending warm needs_followup review -> transitions to transfer_pending, NOT reaped!
    const wtPending = join(rootDir, 'worktrees', 'wt-pending')
    await mkdir(wtPending, { recursive: true })
    const mPending = await registerProvisionalResource(rootDir, {
      backend: 'codex',
      targetKind: 'colleague',
      targetName: 'personal-codex',
      projectName: 'acme/demo',
      workspaceMode: 'worktree',
      ownedPath: wtPending,
      referencedRunDirs: [
        join(rootDir, 'runs', 'assign-pending', 'att-1', 'runner'),
      ],
      hostHandle: {
        runDir: join(rootDir, 'runs', 'assign-pending', 'att-1', 'runner'),
      },
      threadId: 't-pending',
      assignmentId: 'assign-pending',
      attemptId: 'att-1',
    })
    await markResourceRetained(rootDir, mPending.resourceId, 1, {
      retainedAt: '2026-12-22T00:00:00.000Z',
    })

    // 4. Liveness === 'alive' -> MUST NOT be reaped even if settled!
    const wtAlive = join(rootDir, 'worktrees', 'wt-alive')
    await mkdir(wtAlive, { recursive: true })
    const mAlive = await registerProvisionalResource(rootDir, {
      backend: 'google',
      targetKind: 'colleague',
      targetName: 'personal-google',
      projectName: 'acme/demo',
      workspaceMode: 'worktree',
      ownedPath: wtAlive,
      referencedRunDirs: [
        join(rootDir, 'runs', 'assign-alive', 'att-1', 'runner'),
      ],
      hostHandle: {
        runDir: join(rootDir, 'runs', 'assign-alive', 'att-1', 'runner'),
        nativeSessionId: 'alive-id',
      },
      threadId: 't-alive',
      assignmentId: 'assign-alive',
      attemptId: 'att-1',
    })
    await markResourceRetained(rootDir, mAlive.resourceId, 1, {
      retainedAt: '2026-12-22T00:00:00.000Z',
    })

    // 5. Partial failure -> records reapRetry backoff and keeps ownedPath intact!
    const wtPartial = join(rootDir, 'worktrees', 'wt-partial')
    await mkdir(wtPartial, { recursive: true })
    const mPartial = await registerProvisionalResource(rootDir, {
      backend: 'codex',
      targetKind: 'colleague',
      targetName: 'personal-codex',
      projectName: 'acme/demo',
      workspaceMode: 'worktree',
      ownedPath: wtPartial,
      referencedRunDirs: [
        join(rootDir, 'runs', 'assign-partial', 'att-1', 'runner'),
      ],
      hostHandle: {
        runDir: join(rootDir, 'runs', 'assign-partial', 'att-1', 'runner'),
        nativeSessionId: 'partial-id',
      },
      threadId: 't-partial',
      assignmentId: 'assign-partial',
      attemptId: 'att-1',
    })
    await markResourceRetained(rootDir, mPartial.resourceId, 1, {
      retainedAt: '2026-12-22T00:00:00.000Z',
    })

    const threads: ReapThreadInfo[] = [
      makeThreadInfo('t-settled', 'accepted'),
      makeThreadInfo('t-grace', 'consumed', {
        consumedAt: '2026-12-24T11:40:00.000Z',
      }),
      makeThreadInfo('t-pending', 'consumed', {
        consumedAt: '2026-12-22T00:00:00.000Z',
        pendingWarmSuccessorAssignmentId: 'assign-next-warm',
      }),
      makeThreadInfo('t-alive', 'accepted'),
      makeThreadInfo('t-partial', 'accepted'),
    ]

    const report = await reapResources({
      rootDir,
      nowMs,
      loadBoardThreads: async () => threads,
      checkLiveness: async (handle) =>
        handle.nativeSessionId === 'alive-id' ? 'alive' : 'stopped',
      disposeHostSession: async (handle) => {
        if (handle.nativeSessionId === 'partial-id') {
          return { outcome: 'partial_failure', code: 'transient_err' }
        }
        // Assert Step B runs BEFORE Step C (wtSettled MUST still exist right now!).
        assert.equal(
          existsSync(wtSettled),
          true,
          'host session must be disposed BEFORE ownedPath removal',
        )
        events.push(`disposed:${handle.nativeSessionId ?? 'unknown'}`)
        return { outcome: 'disposed' }
      },
    })

    assert.equal(report.reaped, 1)
    assert.equal(report.transitionedTransferPending, 1)
    assert.equal(report.retriedPartialFailure, 1)
    assert.deepEqual(events, [
      'disposed:ahp-session:/11111111-1111-1111-1111-111111111111',
    ])

    // Verified teardown & archive preservation on settled resource.
    assert.equal(existsSync(wtSettled), false)
    assert.equal(
      await readFile(join(runSettled, 'final.txt'), 'utf8'),
      'keep archive\n',
    )
    assert.equal(await loadResourceManifest(rootDir, mSettled.resourceId), null)
    const tombstones = await readResourceTombstones(rootDir)
    assert.equal(tombstones.length, 1)
    assert.equal(tombstones[0]!.resourceId, mSettled.resourceId)
    assert.equal(tombstones[0]!.hostDisposed, true)

    // Grace, transfer_pending, alive, and partial_failure resources remain intact.
    assert.equal(existsSync(wtGrace), true)
    assert.equal(existsSync(wtPending), true)
    assert.equal(existsSync(wtAlive), true)
    assert.equal(existsSync(wtPartial), true)
    const pendingAfter = await loadResourceManifest(
      rootDir,
      mPending.resourceId,
    )
    assert.equal(pendingAfter?.owner.leaseState, 'transfer_pending')
    const partialAfter = await loadResourceManifest(
      rootDir,
      mPartial.resourceId,
    )
    assert.equal(partialAfter?.reapRetry?.attempts, 1)

    // Shared .gc.lock prevents concurrent reapResources overlap.
    const lockTest = await withResourceGcLock(rootDir, async () => {
      const nested = await reapResources({
        rootDir,
        nowMs,
        loadBoardThreads: async () => threads,
      })
      assert.equal(nested.skippedLocked, true)
      return true
    })
    assert.equal(lockTest.acquired, true)
  })

  it('prunes aged settled runs/ while protecting active referencedRunDirs and rotates oversized logs via copytruncate', async (t) => {
    const rootDir = await mkdtemp(join(tmpdir(), 'glade-storage-gc-'))
    t.after(() => rm(rootDir, { recursive: true, force: true }))

    const activeRun = join(rootDir, 'runs', 'assign-active', 'att-1', 'runner')
    const oldSettledRun = join(rootDir, 'runs', 'assign-old')
    await mkdir(activeRun, { recursive: true })
    await mkdir(oldSettledRun, { recursive: true })
    await writeFile(join(activeRun, 'final.txt'), 'active\n', 'utf8')
    await writeFile(join(oldSettledRun, 'final.txt'), 'old\n', 'utf8')

    // Backdate both directories to 45 days ago.
    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000)
    await utimes(join(rootDir, 'runs', 'assign-active'), oldDate, oldDate)
    await utimes(oldSettledRun, oldDate, oldDate)

    // Register a live manifest referencing `activeRun`.
    await registerProvisionalResource(rootDir, {
      backend: 'claude',
      targetKind: 'colleague',
      targetName: 'personal-claude',
      projectName: 'acme/demo',
      workspaceMode: 'none',
      referencedRunDirs: [activeRun],
      hostHandle: { runDir: activeRun },
      threadId: 't-active',
      assignmentId: 'assign-active',
      attemptId: 'att-1',
    })

    // Oversized supervisor.stdout.log -> copytruncate rotation.
    const logPath = join(rootDir, 'supervisor.stdout.log')
    await writeFile(logPath, 'x'.repeat(2048), 'utf8')
    assert.equal(await rotateLogFileIfOversized(logPath, 1024, 3), true)
    assert.equal((await readFile(logPath, 'utf8')).length, 0)
    assert.equal((await readFile(`${logPath}.1`, 'utf8')).length, 2048)

    const report = await pruneLocalStorage({
      rootDir,
      runsRetentionMs: 30 * 24 * 60 * 60 * 1000,
    })
    assert.equal(report.prunedRuns, 1)
    assert.equal(existsSync(oldSettledRun), false)
    assert.equal(existsSync(activeRun), true)
  })

  it('stores AHP warm worktree-state outside ahp-action-store and resolves AHP predecessor manifests for atomic transfer', async (t) => {
    const rootDir = await mkdtemp(join(tmpdir(), 'glade-ahp-warm-'))
    t.after(() => rm(rootDir, { recursive: true, force: true }))

    const runsDir = join(rootDir, 'runs')
    const threadKey = 'msg_demo_1'
    const threadDir = join(runsDir, 'threads', threadKey)
    const actionStore = join(threadDir, 'ahp-action-store')
    const wtDir = join(rootDir, 'worktrees', 'assign-ahp-1')
    await mkdir(actionStore, { recursive: true })
    await mkdir(wtDir, { recursive: true })

    await saveWarmWorktreeState([threadDir], {
      version: 1,
      bareDir: join(rootDir, 'git-cache', 'demo.git'),
      worktreeDir: wtDir,
      baseOid: 'a'.repeat(40),
      treeOid: 'b'.repeat(40),
      pinnedRef: 'refs/glade/checkpoints/assign-ahp-1',
    })

    // Ensure ahp-action-store stays free of non-operation entries.
    assert.equal(existsSync(join(actionStore, 'worktree-state.json')), false)
    assert.equal(existsSync(join(threadDir, 'worktree-state.json')), true)

    const loaded = await loadWarmWorktreeState(
      runsDir,
      JSON.stringify({ threadKey }),
    )
    assert.equal(loaded?.worktreeDir, wtDir)

    const m1 = await registerProvisionalResource(rootDir, {
      backend: 'ahp',
      targetKind: 'colleague',
      targetName: 'work-fable',
      projectName: 'acme/demo',
      workspaceMode: 'worktree',
      ownedPath: wtDir,
      referencedRunDirs: [join(runsDir, 'assign-1', 'att-1')],
      hostHandle: {
        runDir: join(runsDir, 'assign-1', 'att-1'),
        actionStore,
        nativeSessionId: 'ahp-session:/demo-1',
      },
      threadId: threadKey,
      assignmentId: 'assign-1',
      attemptId: 'att-1',
    })

    const matched = await findResourceManifestForPredecessor(rootDir, {
      actionStore,
      targetName: 'work-fable',
    })
    assert.equal(matched?.resourceId, m1.resourceId)

    const transferred = await transferResourceToSuccessor(
      rootDir,
      matched!.resourceId,
      matched!.owner.generation,
      {
        threadId: threadKey,
        assignmentId: 'assign-2',
        attemptId: 'att-2',
        runDir: join(runsDir, 'assign-2', 'att-2'),
      },
    )
    assert.equal(transferred?.owner.generation, 2)
    assert.equal(transferred?.owner.assignmentId, 'assign-2')

    // Discarding an unused provisional manifest checks generation and removes it.
    assert.equal(
      await discardProvisionalResource(rootDir, m1.resourceId, 1),
      false,
    )
    assert.equal(
      await discardProvisionalResource(rootDir, m1.resourceId, 2),
      true,
    )
    assert.equal(await loadResourceManifest(rootDir, m1.resourceId), null)
  })
})
