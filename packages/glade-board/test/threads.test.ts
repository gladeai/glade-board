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
                      for: 'user:wycats+coordinator',
                    },
                    blocks: [
                      {
                        schema: 'glade.assignment',
                        data: {
                          project: {
                            name: 'gladeai/workbench',
                            workspace: '/Users/wycats/Code/workbench',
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
                      for: 'user:wycats+work-fable',
                    },
                    blocks: [
                      {
                        schema: 'glade.assignment',
                        data: {
                          project: {
                            name: 'gladeai/workbench',
                            workspace: '/Users/wycats/Code/workbench',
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

    assert.equal(queries.length, 3)
    for (const q of queries) {
      assert.equal(q.latest, true)
    }

    const settled = threads.find((t) => t.threadId === 'msg-settled')
    assert.ok(settled)
    assert.equal(settled.colleague, 'work-astra')
    assert.equal(settled.workspace, '/Users/wycats/Code/workbench')
    assert.equal(settled.machine, 'mac:mbp')

    const active = threads.find((t) => t.threadId === 'msg-active')
    assert.ok(active)
    assert.equal(active.colleague, 'work-fable')
    assert.equal(active.workspace, '/Users/wycats/Code/workbench')
  })
})
