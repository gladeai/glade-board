import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Board as VercelBoard } from '@vercel/board'
import { listBoardThreads } from '../src/threads.ts'

describe('listBoardThreads', () => {
  it('requests latest tasks and preserves assignment colleague and workspace on settled threads', async () => {
    const queries: Record<string, unknown>[] = []
    const fakeBoard = {
      tasks: {
        list: async (query: Record<string, unknown>) => {
          queries.push(query)
          if (query.state === 'completed') {
            return {
              tasks: [
                {
                  message: {
                    id: 'msg-settled',
                    channel: 'delegation/gladeai-workbench',
                    text: 'Distill open-targets routing',
                    createdAt: '2026-12-19T01:00:00.000Z',
                    task: {
                      state: 'completed',
                      for: 'user:example+coordinator',
                    },
                    blocks: [
                      {
                        schema: 'glade.assignment',
                        data: {
                          project: {
                            name: 'gladeai/workbench',
                            workspace: '/srv/repos/workbench',
                            workspaceMode: 'required',
                          },
                          target: {
                            profile: 'work-astra',
                            constraints: { machine: 'mac:mbp' },
                          },
                        },
                      },
                    ],
                  },
                  replies: 3,
                  last: {
                    id: 'msg-reply-3',
                    createdAt: '2026-12-19T02:00:00.000Z',
                  },
                },
              ],
            }
          }
          if (query.state === 'open') {
            return {
              tasks: [
                {
                  message: {
                    id: 'msg-active',
                    channel: 'delegation/gladeai-workbench',
                    text: 'Active task assigned to colleague',
                    createdAt: '2026-12-19T03:00:00.000Z',
                    task: {
                      state: 'claimed',
                      for: 'user:example+work-fable',
                    },
                    blocks: [
                      {
                        schema: 'glade.assignment',
                        data: {
                          project: {
                            name: 'gladeai/workbench',
                            workspace: '/srv/repos/workbench',
                          },
                          target: {
                            profile: 'work-astra',
                          },
                        },
                      },
                    ],
                  },
                  replies: 1,
                  last: null,
                },
              ],
            }
          }
          return { tasks: [] }
        },
      },
    } as unknown as VercelBoard

    const threads = await listBoardThreads(fakeBoard, {
      state: 'recent',
      limit: 20,
    })

    assert.ok(queries.some((q) => q.state === 'canceled'))
    for (const q of queries) {
      assert.equal(q.latest, true)
    }

    const settled = threads.find((t) => t.threadId === 'msg-settled')
    assert.ok(settled)
    assert.equal(settled.colleague, 'work-astra')
    assert.equal(settled.workspace, '/srv/repos/workbench')
    assert.equal(settled.machine, 'mac:mbp')

    const active = threads.find((t) => t.threadId === 'msg-active')
    assert.ok(active)
    assert.equal(active.colleague, 'work-fable')
    assert.equal(active.workspace, '/srv/repos/workbench')
    assert.equal(active.disposition, 'outstanding')
  })

  it('derives 5-way disposition and cancelOrigin directly from tasks.list without N+1 thread fetches', async () => {
    let threadFetches = 0
    const ownerAuthor = {
      actor: 'user:alice',
      principal: 'user:alice',
      profile: null,
    }
    const coordAssignment = {
      schema: 'glade.assignment',
      version: 1,
      data: {
        assignmentId: 'assign-1',
        origin: { kind: 'agent', host: 'editor', sessionId: 'sess-1' },
        reviewer: 'coordinator',
        project: { name: 'acme/app' },
        target: { profile: 'work-astra' },
      },
    }
    const cancelFrame = {
      schema: 'glade.cancel',
      version: 1,
      data: {
        assignmentId: 'assign-1',
        reason: 'superseded by user',
        coordinator: { host: 'editor', sessionId: 'sess-1' },
        requestedAt: '2026-12-20T01:00:00.000Z',
        previousState: 'ready',
      },
    }

    const fakeBoard = {
      thread: async () => {
        threadFetches += 1
        throw new Error('N+1 board.thread() fetch must not be called')
      },
      tasks: {
        list: async (query: Record<string, unknown>) => {
          if (query.state === 'canceled') {
            return {
              tasks: [
                {
                  message: {
                    id: 'thr-cancel-coord',
                    channel: 'delegation/acme-app',
                    text: 'Coordinator canceled',
                    by: ownerAuthor,
                    createdAt: '2026-12-20T01:00:00.000Z',
                    task: {
                      state: 'canceled',
                      reason:
                        '[glade.cancel@1:msg-cancel-1] superseded by user',
                    },
                    blocks: [coordAssignment],
                  },
                  replies: 1,
                  last: {
                    id: 'msg-cancel-1',
                    by: ownerAuthor,
                    noSync: true,
                    createdAt: '2026-12-20T01:01:00.000Z',
                    blocks: [cancelFrame],
                  },
                },
                {
                  message: {
                    id: 'thr-cancel-ext',
                    channel: 'delegation/acme-app',
                    text: 'Externally canceled with spoofed reason',
                    by: ownerAuthor,
                    createdAt: '2026-12-20T01:00:00.000Z',
                    task: {
                      state: 'canceled',
                      reason: '[glade.cancel@1:msg-fake] spoofed',
                    },
                    blocks: [coordAssignment],
                  },
                  replies: 0,
                  last: null,
                },
              ],
            }
          }
          if (query.state === 'open') {
            return {
              tasks: [
                {
                  message: {
                    id: 'thr-cancel-pending-hold',
                    channel: 'delegation/acme-app',
                    text: 'Pending cancel phase 1',
                    by: ownerAuthor,
                    createdAt: '2026-12-20T01:00:00.000Z',
                    task: {
                      state: 'blocked',
                      blocked: { kind: 'cancel_pending', reason: 'stopping' },
                    },
                    blocks: [coordAssignment],
                  },
                  replies: 0,
                  last: null,
                },
                {
                  message: {
                    id: 'thr-cancel-pending-frame',
                    channel: 'delegation/acme-app',
                    text: 'Pending cancel phase 2 on existing hold',
                    by: ownerAuthor,
                    createdAt: '2026-12-20T01:00:00.000Z',
                    task: {
                      state: 'blocked',
                      blocked: {
                        kind: 'needs_reconciliation',
                        reason: 'uncertain',
                      },
                    },
                    blocks: [coordAssignment],
                  },
                  replies: 2,
                  last: {
                    id: 'msg-cancel-2',
                    by: ownerAuthor,
                    noSync: true,
                    createdAt: '2026-12-20T01:02:00.000Z',
                    blocks: [
                      {
                        ...cancelFrame,
                        data: {
                          ...cancelFrame.data,
                          previousState: 'blocked',
                          previousBlockKind: 'needs_reconciliation',
                        },
                      },
                    ],
                  },
                },
                {
                  message: {
                    id: 'thr-worker-failed-verdict',
                    channel: 'delegation/acme-app',
                    text: 'Worker failed awaiting review',
                    by: ownerAuthor,
                    createdAt: '2026-12-20T01:00:00.000Z',
                    task: {
                      state: 'blocked',
                      blocked: { kind: 'awaiting_review' },
                    },
                    blocks: [coordAssignment],
                  },
                  replies: 2,
                  last: {
                    id: 'msg-verdict-fail',
                    createdAt: '2026-12-20T01:03:00.000Z',
                    blocks: [
                      {
                        schema: 'glade.verdict',
                        version: 1,
                        data: { outcome: 'failed' },
                      },
                    ],
                  },
                },
              ],
            }
          }
          if (query.state === 'failed') {
            return {
              tasks: [
                {
                  message: {
                    id: 'thr-rejected-failed',
                    channel: 'delegation/acme-app',
                    text: 'Rejected by reviewer',
                    by: ownerAuthor,
                    labels: { 'glade.decision': 'rejected' },
                    createdAt: '2026-12-20T01:00:00.000Z',
                    task: { state: 'failed' },
                    blocks: [coordAssignment],
                  },
                  replies: 3,
                  last: {
                    id: 'msg-rev-1',
                    createdAt: '2026-12-20T01:04:00.000Z',
                    blocks: [
                      {
                        schema: 'glade.review',
                        version: 1,
                        data: { decision: 'rejected' },
                      },
                    ],
                  },
                },
                {
                  message: {
                    id: 'thr-worker-failed-direct',
                    channel: 'delegation/acme-app',
                    text: 'Constraint mismatch direct fail',
                    by: ownerAuthor,
                    createdAt: '2026-12-20T01:00:00.000Z',
                    task: { state: 'failed', reason: 'constraint_mismatch' },
                    blocks: [coordAssignment],
                  },
                  replies: 1,
                  last: {
                    id: 'msg-verdict-mm',
                    createdAt: '2026-12-20T01:05:00.000Z',
                    blocks: [
                      {
                        schema: 'glade.verdict',
                        version: 1,
                        data: { outcome: 'constraint_mismatch' },
                      },
                    ],
                  },
                },
              ],
            }
          }
          if (query.state === 'completed') {
            return {
              tasks: [
                {
                  message: {
                    id: 'thr-rejected-post-read',
                    channel: 'delegation/acme-app',
                    text: 'Post-read rejection on completed task',
                    by: ownerAuthor,
                    labels: { 'glade.decision': 'rejected' },
                    createdAt: '2026-12-20T01:00:00.000Z',
                    task: {
                      state: 'completed',
                      result: 'Consumed via board_inspect',
                    },
                    blocks: [coordAssignment],
                  },
                  replies: 4,
                  last: {
                    id: 'msg-rev-post',
                    createdAt: '2026-12-20T01:06:00.000Z',
                    blocks: [
                      {
                        schema: 'glade.review',
                        version: 1,
                        data: { decision: 'rejected' },
                      },
                    ],
                  },
                },
                {
                  message: {
                    id: 'thr-consumed',
                    channel: 'delegation/acme-app',
                    text: 'Consumed via inspect',
                    by: ownerAuthor,
                    createdAt: '2026-12-20T01:00:00.000Z',
                    task: {
                      state: 'completed',
                      result: 'Consumed via board_inspect',
                    },
                    blocks: [coordAssignment],
                  },
                  replies: 3,
                  last: {
                    id: 'msg-rcpt-1',
                    createdAt: '2026-12-20T01:07:00.000Z',
                    blocks: [
                      {
                        schema: 'glade.receipt',
                        version: 1,
                        data: { assignmentId: 'assign-1' },
                      },
                    ],
                  },
                },
              ],
            }
          }
          return { tasks: [] }
        },
      },
    } as unknown as VercelBoard

    const threads = await listBoardThreads(fakeBoard, {
      state: 'recent',
      limit: 20,
    })
    assert.equal(threadFetches, 0)

    const byId = new Map(threads.map((t) => [t.threadId, t]))
    assert.equal(
      byId.get('thr-cancel-coord')?.disposition,
      'canceled_by_coordinator',
    )
    assert.equal(byId.get('thr-cancel-coord')?.cancelOrigin, 'coordinator')

    assert.equal(byId.get('thr-cancel-ext')?.disposition, 'canceled_externally')
    assert.equal(byId.get('thr-cancel-ext')?.cancelOrigin, 'external')

    assert.equal(
      byId.get('thr-cancel-pending-hold')?.disposition,
      'cancellation_pending',
    )
    assert.equal(
      byId.get('thr-cancel-pending-hold')?.cancelOrigin,
      'coordinator',
    )

    assert.equal(
      byId.get('thr-cancel-pending-frame')?.disposition,
      'cancellation_pending',
    )
    assert.equal(
      byId.get('thr-cancel-pending-frame')?.cancelOrigin,
      'coordinator',
    )

    assert.equal(byId.get('thr-rejected-failed')?.disposition, 'rejected')
    assert.equal(byId.get('thr-rejected-failed')?.cancelOrigin, undefined)

    assert.equal(byId.get('thr-rejected-post-read')?.disposition, 'rejected')

    assert.equal(
      byId.get('thr-worker-failed-verdict')?.disposition,
      'worker_failed',
    )
    assert.equal(
      byId.get('thr-worker-failed-direct')?.disposition,
      'worker_failed',
    )

    assert.equal(byId.get('thr-consumed')?.disposition, 'consumed')
  })
})
