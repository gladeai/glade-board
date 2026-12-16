import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { MessageView } from '@vercel/board'
import { delegationProjector } from '../src/projector.ts'

function msg(
  id: string,
  opts: {
    text?: string
    noSync?: boolean
    blocks?: {
      schema: string
      version: number
      data: Record<string, unknown>
    }[]
  } = {},
): MessageView {
  return {
    id,
    channel: 'delegation/example',
    text: opts.text ?? '',
    re: id === '1' ? null : '1',
    replyTo: null,
    thread: '1',
    labels: {},
    reactions: {},
    by: { actor: 'user:test', principal: 'user:test', profile: null },
    noSync: opts.noSync ?? false,
    createdAt: '2026-12-14T00:00:00Z',
    editedAt: null,
    deleted: false,
    version: 1,
    attachments: [],
    links: [],
    blocks: opts.blocks ?? [],
  } as unknown as MessageView
}

describe('delegationProjector', () => {
  it('returns null for non-delegation threads', () => {
    const root = msg('1', { text: 'Normal thread' })
    const r1 = msg('2', { text: 'Normal reply' })
    assert.equal(delegationProjector({ root, replies: [r1] }), null)
  })

  it('groups multi-round assignments, folds noSync deliveries, and surfaces header facts + errors', () => {
    const root = msg('1', {
      text: 'Review PR',
      blocks: [
        {
          schema: 'glade.assignment',
          version: 1,
          data: {
            assignmentId: 'assign-6112a248-1961',
            project: { name: 'example/repo' },
            target: { profile: 'work-astra' },
          },
        },
      ],
    })
    const d1 = msg('2', {
      noSync: true,
      blocks: [
        {
          schema: 'glade.delivery',
          version: 1,
          data: {
            assignmentId: 'assign-6112a248-1961',
            attested: { model: 'provider/gpt-6.3-astra', reasoning: 'high' },
          },
        },
      ],
    })
    const v1 = msg('3', {
      blocks: [
        {
          schema: 'glade.verdict',
          version: 1,
          data: {
            assignmentId: 'assign-6112a248-1961',
            outcome: 'failed',
            error: '502 upstream auth unavailable',
          },
        },
      ],
    })
    const rev1 = msg('4', {
      blocks: [
        {
          schema: 'glade.review',
          version: 1,
          data: {
            assignmentId: 'assign-6112a248-1961',
            decision: 'needs_followup',
            notes: 'Retrying after auth refresh',
          },
        },
      ],
    })
    const a2 = msg('5', {
      blocks: [
        {
          schema: 'glade.assignment',
          version: 1,
          data: { assignmentId: 'assign-16f9b316-3e2e' },
        },
      ],
    })
    const v2 = msg('6', {
      blocks: [
        {
          schema: 'glade.verdict',
          version: 1,
          data: {
            assignmentId: 'assign-16f9b316-3e2e',
            outcome: 'completed_turn',
            summary: 'Looks good to ship.',
          },
        },
      ],
    })
    const rev2 = msg('7', {
      blocks: [
        {
          schema: 'glade.review',
          version: 1,
          data: {
            assignmentId: 'assign-16f9b316-3e2e',
            decision: 'accepted',
            notes: 'Accepted',
          },
        },
      ],
    })

    const vm = delegationProjector({
      root,
      replies: [d1, v1, rev1, a2, v2, rev2],
    })
    assert.ok(vm)
    assert.equal(vm.sections.length, 2)
    assert.equal(vm.sections[0]!.label, 'round 1')
    assert.equal(vm.sections[0]!.token, '6112a248')
    assert.deepEqual(vm.sections[0]!.notes, [d1])
    assert.deepEqual(vm.sections[0]!.visible, [v1, rev1])
    assert.deepEqual(vm.sections[0]!.status, {
      label: 'needs followup',
      tone: 'warn',
    })
    assert.equal(vm.sections[1]!.label, 'round 2')
    assert.equal(vm.sections[1]!.token, '16f9b316')
    assert.deepEqual(vm.sections[1]!.status, { label: 'accepted', tone: 'ok' })
    assert.equal(vm.diagnostics?.length, 1)
    assert.equal(vm.diagnostics?.[0]?.messageId, '3')
    assert.deepEqual(vm.facts, [
      { label: 'Colleague', value: 'work-astra' },
      { label: 'Model', value: 'gpt-6.3-astra (high)' },
      { label: 'Project', value: 'example/repo' },
      { label: 'Status', value: 'accepted', tone: 'ok' },
    ])
  })
})
