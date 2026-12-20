import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type {
  BoardHandle,
  BoardMessage,
  BoardThread,
  HeldBoardTask,
} from '@gladeai/glade-board-protocol/board'
import {
  GLADE_ASSIGNMENT_SCHEMA,
  GLADE_DELIVERY_SCHEMA,
  GLADE_RECEIPT_SCHEMA,
  GLADE_REVIEW_SCHEMA,
  GLADE_VERDICT_SCHEMA,
  continueInLinkedTask,
  continueOnThread,
  createAssignment,
  postDelivery,
  postVerdictAndHold,
  readCollaborationThread,
  recordReviewAndSettle,
  settleConsumedThread,
  type AttestedWorker,
  type GladeAssignmentV1,
} from '@gladeai/glade-board-protocol/collaboration'
import { resolveCodexPredecessor } from '../src/codex-predecessor.ts'
import { delegationProjector } from '../src/projector.ts'
import { parseDelegateCliArgs } from '../src/setup.ts'

function createMemoryBoard(): {
  readonly board: BoardHandle
  readonly threads: Map<string, BoardThread>
  setFailNextReply(err: Error | null): void
} {
  const threads = new Map<string, BoardThread>()
  let seq = 0
  let failNextReply: Error | null = null

  function parseBlocks(text: string): BoardMessage['blocks'] {
    const out: { schema: string; version: number; data: unknown }[] = []
    const re = /```json#([a-z0-9.-]+)@(\d+)\n([\s\S]*?)\n```/g
    for (const m of text.matchAll(re)) {
      out.push({
        schema: m[1]!,
        version: Number(m[2]!),
        data: JSON.parse(m[3]!),
      })
    }
    return out
  }

  function makeHandle(profile?: string): BoardHandle {
    const actor = profile ? `vercel:user:owner+${profile}` : 'vercel:user:owner'
    const by = { actor, principal: 'vercel:user:owner', profile }
    const makeHeld = (taskId: string): HeldBoardTask => ({
      async renew() {
        return { taskId, epoch: 1, token: 'tok', held: makeHeld(taskId) }
      },
      async release() {
        const t = threads.get(taskId)!
        threads.set(taskId, {
          ...t,
          task: { ...t.task!, state: 'ready', claimedBy: undefined },
        })
      },
      async block(reason, opts) {
        const t = threads.get(taskId)!
        threads.set(taskId, {
          ...t,
          task: {
            ...t.task!,
            state: 'blocked',
            claimedBy: undefined,
            blockKind: opts?.kind,
            blockReason: reason,
          },
        })
      },
      async complete(result) {
        const t = threads.get(taskId)!
        threads.set(taskId, {
          ...t,
          task: {
            ...t.task!,
            state: 'completed',
            claimedBy: undefined,
            blockKind: undefined,
            blockReason: undefined,
            result,
          },
        })
      },
      async fail(reason) {
        const t = threads.get(taskId)!
        threads.set(taskId, {
          ...t,
          task: {
            ...t.task!,
            state: 'failed',
            claimedBy: undefined,
            reason,
          },
        })
      },
    })

    return {
      profile,
      as(nextProfile) {
        return makeHandle(nextProfile)
      },
      async readThread(threadId) {
        const t = threads.get(threadId)
        if (!t) throw new Error(`Thread not found: ${threadId}`)
        return t
      },
      async post(channel, input) {
        const id = `msg_${++seq}`
        const msg: BoardMessage = {
          id,
          channel,
          re: null,
          text: input.text,
          by,
          noSync: Boolean(input.noSync),
          labels: input.labels ?? {},
          blocks: parseBlocks(input.text),
          createdAt: new Date().toISOString(),
        }
        return msg
      },
      async reply(threadId, input) {
        if (failNextReply) {
          const err = failNextReply
          failNextReply = null
          throw err
        }
        const t = threads.get(threadId)
        if (!t) throw new Error(`Thread not found: ${threadId}`)
        const id = `msg_${++seq}`
        const msg: BoardMessage = {
          id,
          channel: t.root.channel,
          re: threadId,
          text: input.text,
          by,
          noSync: Boolean(input.noSync),
          labels: input.labels ?? {},
          blocks: parseBlocks(input.text),
          createdAt: new Date().toISOString(),
        }
        threads.set(threadId, { ...t, replies: [...t.replies, msg] })
        return msg
      },
      async label(messageId, input) {
        const t = threads.get(messageId)
        if (!t) return
        const nextLabels: Record<string, string> = {
          ...t.root.labels,
          ...input.set,
        }
        for (const k of input.unset ?? []) {
          delete nextLabels[k]
        }
        threads.set(messageId, {
          ...t,
          root: { ...t.root, labels: nextLabels },
        })
      },
      block(schema, data) {
        return `\`\`\`json#${schema}\n${JSON.stringify(data)}\n\`\`\``
      },
      tasks: {
        async create(channel, input) {
          const id = `msg_${++seq}`
          const msg: BoardMessage = {
            id,
            channel,
            re: null,
            text: input.text,
            by,
            noSync: Boolean(input.noSync),
            labels: input.labels ?? {},
            blocks: parseBlocks(input.text),
            createdAt: new Date().toISOString(),
          }
          threads.set(id, {
            root: msg,
            replies: [],
            task: {
              id,
              state: 'ready',
              assignee: input.for
                ? `vercel:user:owner+${input.for}`
                : undefined,
            },
          })
          return msg
        },
        async claim(target) {
          const id = typeof target === 'string' ? target : target.ready
          const t = threads.get(id)!
          if (t.task?.state !== 'ready') {
            throw new Error(`Cannot claim task in state ${t.task?.state}`)
          }
          threads.set(id, {
            ...t,
            task: { ...t.task, state: 'claimed', claimedBy: actor },
          })
          return { taskId: id, epoch: 1, token: 'tok', held: makeHeld(id) }
        },
        held(taskId) {
          return makeHeld(taskId)
        },
        async block(taskId, reason, opts) {
          await makeHeld(taskId).block(reason, opts)
        },
        async unblock(taskId) {
          const t = threads.get(taskId)!
          if (t.task?.state !== 'blocked') {
            throw new Error(`Cannot unblock task in state ${t.task?.state}`)
          }
          threads.set(taskId, {
            ...t,
            task: {
              ...t.task,
              state: 'ready',
              blockKind: undefined,
              blockReason: undefined,
            },
          })
        },
        async assign(taskId, nextProfile) {
          const t = threads.get(taskId)!
          threads.set(taskId, {
            ...t,
            task: {
              ...t.task!,
              assignee: nextProfile
                ? `vercel:user:owner+${nextProfile}`
                : undefined,
            },
          })
        },
        async reopen(taskId) {
          const t = threads.get(taskId)!
          if (t.task?.state !== 'failed') {
            throw new Error(`409 task_finished: ${taskId} is ${t.task?.state}`)
          }
          threads.set(taskId, { ...t, task: { ...t.task, state: 'ready' } })
        },
        async cancel(taskId, reason) {
          const t = threads.get(taskId)!
          threads.set(taskId, {
            ...t,
            task: { ...t.task!, state: 'canceled', reason },
          })
        },
      },
    }
  }

  return {
    board: makeHandle(),
    threads,
    setFailNextReply(err) {
      failNextReply = err
    },
  }
}

describe('RFC 0007 read-to-settle, convergence, projector, and cross-thread Codex verification', () => {
  it('converges via write-then-read post-hold check when receipt lands before held.block()', async () => {
    const { board } = createMemoryBoard()
    const assignment: GladeAssignmentV1 = {
      assignmentId: 'assign-r1',
      origin: { kind: 'agent', host: 'antigravity', label: 'Drafting doc' },
      reviewer: 'coordinator',
      project: { name: 'wycats/daily' },
      target: { profile: 'work-astra', constraints: {} },
      guidance: { artifactDigest: 'local', revision: 'v1' },
      brief: { promptHash: 'sha256:abc', summary: 'Review doc' },
      reviewPolicy: 'independent_review',
    }
    const root = await createAssignment(
      board,
      'delegation/wycats-daily',
      assignment,
    )
    const worker = board.as('work-astra')
    const claim = await worker.tasks.claim(root.id)

    // Simulate a polling parent writing glade.receipt@1 right between verdict reply and held.block()
    let postedVerdictId = ''
    const interceptingHeld: HeldBoardTask = {
      ...claim.held,
      async block(reason, opts) {
        const beforeHold = readCollaborationThread(
          await board.readThread(root.id),
        )
        postedVerdictId = beforeHold.verdicts[0]!.messageId
        // Parent polls during claimed window -> posts glade.receipt@1 and returns settled: false
        const midRace = await settleConsumedThread(
          board,
          root.id,
          {
            assignmentId: 'assign-r1',
            verdictMessageId: postedVerdictId,
            receipt: {
              assignmentId: 'assign-r1',
              verdictMessageId: postedVerdictId,
              consumedAt: new Date().toISOString(),
              consumer: { host: 'antigravity' },
            },
          },
          { coordinatorProfile: 'coordinator' },
        )
        assert.equal(midRace.settled, false)
        assert.equal(midRace.thread.task?.state, 'claimed')
        // Now worker places the hold
        await claim.held.block(reason, opts)
      },
    }

    await postVerdictAndHold(worker, interceptingHeld, root.id, {
      assignmentId: 'assign-r1',
      attemptId: 'att-1',
      contributionId: 'contrib-1',
      outcome: 'completed_turn',
      hasWrittenReply: true,
      summary: 'Looks solid.',
    })

    // Worker's post-hold check saw the receipt and converged the task to completed!
    const finalView = readCollaborationThread(await board.readThread(root.id))
    assert.equal(finalView.taskState?.state, 'completed')
    assert.equal(finalView.receipts.length, 1)
    assert.equal(finalView.receipts[0]?.data.verdictMessageId, postedVerdictId)
  })

  it('recovers a stuck ready coordinator task when glade.receipt@1 already exists', async () => {
    const { board } = createMemoryBoard()
    const assignment: GladeAssignmentV1 = {
      assignmentId: 'assign-stuck',
      origin: { kind: 'agent', host: 'antigravity', label: 'Stuck test' },
      reviewer: 'coordinator',
      project: { name: 'wycats/daily' },
      target: { profile: 'work-astra', constraints: {} },
      guidance: { artifactDigest: 'local', revision: 'v1' },
      brief: { promptHash: 'sha256:def', summary: 'Review' },
      reviewPolicy: 'independent_review',
    }
    const root = await createAssignment(
      board,
      'delegation/wycats-daily',
      assignment,
    )
    const worker = board.as('work-astra')
    const claim = await worker.tasks.claim(root.id)
    const verdict = await postVerdictAndHold(worker, claim.held, root.id, {
      assignmentId: 'assign-stuck',
      attemptId: 'att-1',
      contributionId: 'contrib-1',
      outcome: 'completed_turn',
      hasWrittenReply: true,
      summary: 'Done.',
    })

    // Simulate a crash partway through settlement: receipt written, assign + unblock done, died before claim
    await board.reply(root.id, {
      text: board.block(GLADE_RECEIPT_SCHEMA, {
        assignmentId: 'assign-stuck',
        verdictMessageId: verdict.id,
        consumedAt: new Date().toISOString(),
      }),
      noSync: true,
    })
    await board.tasks.assign(root.id, 'coordinator')
    await board.tasks.unblock(root.id)
    assert.equal((await board.readThread(root.id)).task?.state, 'ready')

    // Any subsequent convergence pass (even without passing a new receipt) completes it cleanly
    const converged = await settleConsumedThread(
      board,
      root.id,
      { assignmentId: 'assign-stuck', verdictMessageId: verdict.id },
      { coordinatorProfile: 'coordinator' },
    )
    assert.equal(converged.settled, true)
    assert.equal(converged.thread.task?.state, 'completed')
  })

  it('delegationProjector marks receipted awaiting_review as consumed and labels linked follow-ups', () => {
    const now = new Date().toISOString()
    const makeMsg = (
      id: string,
      blocks: { schema: string; version: number; data: unknown }[],
      noSync = false,
    ) =>
      ({
        id,
        channel: 'delegation/wycats-daily',
        re: id === 'root' ? null : 'root',
        text: '',
        by: { id: 'vercel:user:owner', name: 'owner' },
        noSync,
        labels: {},
        blocks,
        createdAt: now,
      }) as unknown as Parameters<typeof delegationProjector>[0]['root']

    const projected = delegationProjector({
      root: makeMsg('root', [
        {
          schema: 'glade.assignment',
          version: 1,
          data: {
            assignmentId: 'assign-2',
            project: { name: 'wycats/daily' },
            target: { profile: 'work-astra', constraints: {} },
            predecessor: {
              threadId: 'msg_round_1',
              contributionId: 'contrib-1',
            },
          },
        },
      ]),
      replies: [
        makeMsg('v1', [
          {
            schema: 'glade.verdict',
            version: 1,
            data: {
              assignmentId: 'assign-2',
              outcome: 'completed_turn',
              summary: 'Follow-up complete.',
            },
          },
        ]),
        makeMsg(
          'r1',
          [
            {
              schema: 'glade.receipt',
              version: 1,
              data: {
                assignmentId: 'assign-2',
                verdictMessageId: 'v1',
                consumedAt: now,
              },
            },
          ],
          true,
        ),
      ],
    })

    assert.ok(projected)
    assert.equal(projected.sections[0]?.label, 'follow-up')
    assert.equal(projected.sections[0]?.status?.label, 'consumed')
    assert.equal(projected.sections[0]?.notes.length, 1)
    assert.ok(
      projected.facts?.some(
        (f) => f.label === 'Predecessor' && f.value === 'msg_round_1',
      ),
    )
    assert.ok(
      projected.facts?.some(
        (f) => f.label === 'Status' && f.value === 'consumed',
      ),
    )
  })

  it('verifies cross-thread Codex predecessors fail-closed using successorAssignmentId', async () => {
    const tmpRuns = await realpath(
      await mkdtemp(join(tmpdir(), 'glade-codex-pred-')),
    )
    try {
      const { board } = createMemoryBoard()
      const attested: AttestedWorker = {
        host: 'codex',
        machine: 'mac:TestBox',
        accountPrincipal: 'wycats',
        model: 'gpt-6',
        modelAttestation: 'per_turn',
        capabilities: {
          streaming: false,
          steering: false,
          liveSkillServing: false,
        },
      }
      const r1Assign: GladeAssignmentV1 = {
        assignmentId: 'assign-r1',
        origin: { kind: 'agent', host: 'antigravity', label: 'Round 1' },
        reviewer: 'coordinator',
        project: { name: 'wycats/daily', workspaceMode: 'required' },
        target: {
          profile: 'work-astra',
          constraints: { machine: 'mac:TestBox' },
        },
        guidance: { artifactDigest: 'local', revision: 'v1' },
        brief: { promptHash: 'sha256:r1', summary: 'Round 1' },
        reviewPolicy: 'independent_review',
      }
      const root1 = await createAssignment(
        board,
        'delegation/wycats-daily',
        r1Assign,
      )
      const worker = board.as('work-astra')
      const claim1 = await worker.tasks.claim(root1.id)
      const convRef = 'glade-run-v1:assign-r1/att-1'
      await postDelivery(worker, root1.id, {
        assignmentId: 'assign-r1',
        attemptId: 'att-1',
        transportState: 'answered',
        attested,
        conversationRef: convRef,
        observedAt: new Date().toISOString(),
      })
      const verdict1 = await postVerdictAndHold(worker, claim1.held, root1.id, {
        assignmentId: 'assign-r1',
        attemptId: 'att-1',
        contributionId: 'contrib-1',
        outcome: 'completed_turn',
        hasWrittenReply: true,
        summary: 'Round 1 reply',
      })
      await settleConsumedThread(
        board,
        root1.id,
        {
          assignmentId: 'assign-r1',
          verdictMessageId: verdict1.id,
          receipt: {
            assignmentId: 'assign-r1',
            verdictMessageId: verdict1.id,
            consumedAt: new Date().toISOString(),
          },
        },
        { coordinatorProfile: 'coordinator' },
      )

      const runnerDir = join(tmpRuns, 'assign-r1', 'att-1', 'runner')
      await mkdir(runnerDir, { recursive: true })

      const r2Assign: GladeAssignmentV1 = {
        ...r1Assign,
        assignmentId: 'assign-r2',
        brief: { promptHash: 'sha256:r2', summary: 'Round 2' },
        predecessor: {
          threadId: root1.id,
          contributionId: 'contrib-1',
          conversationRef: convRef,
        },
      }
      const linked = await continueInLinkedTask(
        board,
        root1.id,
        {
          assignmentId: 'assign-r1',
          contributionId: 'contrib-1',
          verdictMessageId: verdict1.id,
          decision: 'needs_followup',
          notes: 'Continue',
          successorAssignmentId: 'assign-r2',
        },
        r2Assign,
      )
      const r2View = readCollaborationThread(
        await board.readThread(linked.nextThreadId),
      )

      // Succeeds when readThread resolves predecessorThread with matching successorAssignmentId
      const resumed = await resolveCodexPredecessor(
        {
          thread: r2View,
          threadId: linked.nextThreadId,
          assignment: r2Assign,
          attemptId: 'att-2',
          readThread: async (id) =>
            readCollaborationThread(await board.readThread(id)),
          signal: new AbortController().signal,
        },
        tmpRuns,
        attested,
      )
      assert.equal(resumed.directory, runnerDir)
      assert.equal(resumed.reviewedFailure, false)

      // Refuses an unrelated task claiming the same predecessor without matching successorAssignmentId
      const forgedAssign: GladeAssignmentV1 = {
        ...r2Assign,
        assignmentId: 'assign-forged',
      }
      await assert.rejects(
        () =>
          resolveCodexPredecessor(
            {
              thread: r2View,
              threadId: linked.nextThreadId,
              assignment: forgedAssign,
              attemptId: 'att-3',
              readThread: async (id) =>
                readCollaborationThread(await board.readThread(id)),
              signal: new AbortController().signal,
            },
            tmpRuns,
            attested,
          ),
        /successorAssignmentId/i,
      )
    } finally {
      await rm(tmpRuns, { recursive: true, force: true })
    }
  })

  it('protocol constants include glade.receipt@1 and glade.review@1', () => {
    assert.equal(GLADE_ASSIGNMENT_SCHEMA, 'glade.assignment@1')
    assert.equal(GLADE_DELIVERY_SCHEMA, 'glade.delivery@1')
    assert.equal(GLADE_VERDICT_SCHEMA, 'glade.verdict@1')
    assert.equal(GLADE_RECEIPT_SCHEMA, 'glade.receipt@1')
    assert.equal(GLADE_REVIEW_SCHEMA, 'glade.review@1')
  })

  it('settles an expired worker lease in ready state when a durable verdict is already posted', async () => {
    const { board } = createMemoryBoard()
    const assignment: GladeAssignmentV1 = {
      assignmentId: 'assign-expired-lease',
      origin: { kind: 'agent', host: 'antigravity', label: 'Expired lease' },
      reviewer: 'coordinator',
      project: { name: 'wycats/daily' },
      target: { profile: 'work-astra', constraints: {} },
      guidance: { artifactDigest: 'local', revision: 'v1' },
      brief: { promptHash: 'sha256:exp', summary: 'Review' },
      reviewPolicy: 'independent_review',
    }
    const root = await createAssignment(
      board,
      'delegation/wycats-daily',
      assignment,
    )
    const worker = board.as('work-astra')
    const claim = await worker.tasks.claim(root.id)
    // Worker posts verdict then its lease expires back to `ready` still assigned to work-astra
    const verdict = await worker.reply(root.id, {
      text: worker.block(GLADE_VERDICT_SCHEMA, {
        assignmentId: 'assign-expired-lease',
        attemptId: 'att-1',
        contributionId: 'contrib-1',
        outcome: 'completed_turn',
        hasWrittenReply: true,
        summary: 'Finished right before lease expiry.',
      }),
    })
    await claim.held.release()
    assert.equal((await board.readThread(root.id)).task?.state, 'ready')

    const settled = await settleConsumedThread(
      board,
      root.id,
      {
        assignmentId: 'assign-expired-lease',
        verdictMessageId: verdict.id,
        receipt: {
          assignmentId: 'assign-expired-lease',
          verdictMessageId: verdict.id,
          consumedAt: new Date().toISOString(),
        },
      },
      { coordinatorProfile: 'coordinator' },
    )
    assert.equal(settled.settled, true)
    assert.equal(settled.thread.task?.state, 'completed')
  })

  it('recordReviewAndSettle uses refreshed task state after reply and stamps glade.decision, while continueOnThread unsets it', async () => {
    const { board, threads } = createMemoryBoard()
    const assignment: GladeAssignmentV1 = {
      assignmentId: 'assign-race',
      origin: { kind: 'agent', host: 'antigravity', label: 'Race test' },
      reviewer: 'coordinator',
      project: { name: 'wycats/daily' },
      target: { profile: 'work-astra', constraints: {} },
      guidance: { artifactDigest: 'local', revision: 'v1' },
      brief: { promptHash: 'sha256:race', summary: 'Review' },
      reviewPolicy: 'independent_review',
    }
    const root = await createAssignment(
      board,
      'delegation/wycats-daily',
      assignment,
    )
    const worker = board.as('work-astra')
    const claim = await worker.tasks.claim(root.id)
    const verdict = await postVerdictAndHold(worker, claim.held, root.id, {
      assignmentId: 'assign-race',
      attemptId: 'att-1',
      contributionId: 'contrib-1',
      outcome: 'completed_turn',
      hasWrittenReply: true,
      summary: 'Reply.',
    })

    // Simulate concurrent completion landing during recordReviewAndSettle's board.reply()
    const wrappedBoard: BoardHandle = {
      ...board,
      async reply(tid, input) {
        const res = await board.reply(tid, input)
        const t = threads.get(tid)!
        threads.set(tid, {
          ...t,
          task: { ...t.task!, state: 'completed', blockKind: undefined },
        })
        return res
      },
    }

    await recordReviewAndSettle(
      wrappedBoard,
      root.id,
      {
        assignmentId: 'assign-race',
        contributionId: 'contrib-1',
        verdictMessageId: verdict.id,
        decision: 'rejected',
        notes: 'Race rejection.',
      },
      { coordinatorProfile: 'coordinator' },
    )
    assert.equal(
      threads.get(root.id)?.root.labels['glade.decision'],
      'rejected',
    )

    // Verify continueOnThread unsets a stale glade.decision label
    const root2 = await createAssignment(board, 'delegation/wycats-daily', {
      ...assignment,
      assignmentId: 'assign-r2-unset',
    })
    const claim2 = await worker.tasks.claim(root2.id)
    const verdict2 = await postVerdictAndHold(worker, claim2.held, root2.id, {
      assignmentId: 'assign-r2-unset',
      attemptId: 'att-1',
      contributionId: 'contrib-2',
      outcome: 'completed_turn',
      hasWrittenReply: true,
      summary: 'Round 1.',
    })
    await board.label!(root2.id, { set: { 'glade.decision': 'rejected' } })
    await continueOnThread(
      board,
      root2.id,
      {
        assignmentId: 'assign-r2-unset',
        contributionId: 'contrib-2',
        verdictMessageId: verdict2.id,
        decision: 'needs_followup',
        notes: 'Retry',
      },
      {
        ...assignment,
        assignmentId: 'assign-r2-next',
        predecessor: { threadId: root2.id, contributionId: 'contrib-2' },
      },
    )
    assert.equal(
      threads.get(root2.id)?.root.labels['glade.decision'],
      undefined,
    )
  })

  it('parseDelegateCliArgs consumes provenance and reviewer value flags without leaking into positionals', () => {
    const parsed = parseDelegateCliArgs(
      [
        '--reviewer',
        'coordinator',
        '--origin-kind',
        'agent',
        '--origin-host',
        'codex',
        '--origin-session',
        'sess-1',
        '--origin-label',
        'Testing CLI flags',
        'work-astra',
        'Inspect diff',
      ],
      'wycats/daily',
    )
    assert.equal(parsed.colleague, 'work-astra')
    assert.equal(parsed.summary, 'Inspect diff')
    assert.equal(parsed.project, 'wycats/daily')
  })
})
