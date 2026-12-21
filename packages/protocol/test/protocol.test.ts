import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { z } from 'zod'
import {
  defineProtocol,
  formatProtocolFrame,
  protocolBoardSchemas,
  reduceProtocolThread,
  type BoardMessage,
  type BoardThread,
} from '../src/board.ts'
import { gladeDelegationProtocol } from '../src/collaboration.ts'

function makeMsg(
  id: string,
  actor: string,
  blocks: BoardMessage['blocks'],
  noSync = false,
): BoardMessage {
  return {
    id,
    channel: 'prs/api',
    re: id === '1' ? null : '1',
    text: '',
    by: { actor, principal: actor },
    noSync,
    labels: {},
    blocks,
    createdAt: '2026-12-12T00:00:00Z',
  }
}

describe('defineProtocol (RFC 0004 prototype)', () => {
  const prVerification = defineProtocol({
    name: 'pr-verification',
    version: 1,
    frames: {
      'commit-pushed': {
        by: ['automation'] as const,
        description: 'Record a newly pushed PR head commit.',
        schema: z.object({
          commitSha: z.string().min(7),
          changedPaths: z.array(z.string()),
        }),
      },
      finding: {
        by: ['code-reviewer', 'security-reviewer', 'qa'] as const,
        schema: z.object({
          findingId: z.string().min(1),
          commitSha: z.string().min(7),
          blocking: z.boolean(),
          summary: z.string().min(1),
        }),
      },
      'check-complete': {
        by: ['code-reviewer', 'security-reviewer', 'qa'] as const,
        schema: z.object({
          commitSha: z.string().min(7),
          check: z.enum(['code-review', 'security-review', 'e2e-qa']),
          passed: z.boolean(),
        }),
      },
      signoff: {
        by: ['approver'] as const,
        schema: z.object({
          commitSha: z.string().min(7),
          decision: z.enum(['approved', 'changes_requested']),
          notes: z.string(),
        }),
      },
    },
    initial: () => ({
      headSha: null as string | null,
      commits: {} as Record<
        string,
        {
          checks: Record<string, boolean>
          blockingFindingIds: string[]
          signoff: 'approved' | 'changes_requested' | null
        }
      >,
    }),
    reduce(state, frame) {
      const ensure = (sha: string) =>
        state.commits[sha] ?? {
          checks: {},
          blockingFindingIds: [],
          signoff: null,
        }
      switch (frame.kind) {
        case 'commit-pushed':
          return {
            headSha: frame.data.commitSha,
            commits: {
              ...state.commits,
              [frame.data.commitSha]: ensure(frame.data.commitSha),
            },
          }
        case 'finding': {
          const cur = ensure(frame.data.commitSha)
          const ids =
            frame.data.blocking &&
            !cur.blockingFindingIds.includes(frame.data.findingId)
              ? [...cur.blockingFindingIds, frame.data.findingId]
              : cur.blockingFindingIds
          return {
            ...state,
            commits: {
              ...state.commits,
              [frame.data.commitSha]: { ...cur, blockingFindingIds: ids },
            },
          }
        }
        case 'check-complete': {
          const cur = ensure(frame.data.commitSha)
          return {
            ...state,
            commits: {
              ...state.commits,
              [frame.data.commitSha]: {
                ...cur,
                checks: {
                  ...cur.checks,
                  [frame.data.check]: frame.data.passed,
                },
              },
            },
          }
        }
        case 'signoff': {
          const cur = ensure(frame.data.commitSha)
          return {
            ...state,
            commits: {
              ...state.commits,
              [frame.data.commitSha]: { ...cur, signoff: frame.data.decision },
            },
          }
        }
      }
    },
  })

  it('rejects non-kebab-case protocol or frame names', () => {
    assert.throws(() =>
      defineProtocol({
        name: 'prVerification',
        version: 1,
        frames: { ping: { schema: z.object({ ok: z.boolean() }) } },
        initial: () => null,
        reduce: (s) => s,
      }),
    )
    assert.throws(() =>
      defineProtocol({
        name: 'pr-verification',
        version: 1,
        frames: { commitPushed: { schema: z.object({ ok: z.boolean() }) } },
        initial: () => null,
        reduce: (s) => s,
      }),
    )
  })

  it('generates Board JSON Schema registrations and formats validated frames', () => {
    const schemas = protocolBoardSchemas(prVerification)
    assert.deepEqual(
      schemas.map((s) => s.schema),
      [
        'pr-verification.commit-pushed@1',
        'pr-verification.finding@1',
        'pr-verification.check-complete@1',
        'pr-verification.signoff@1',
      ],
    )
    const fenced = formatProtocolFrame(prVerification, 'commit-pushed', {
      commitSha: 'a1b2c3d',
      changedPaths: ['src/auth.ts'],
    })
    assert.match(fenced, /^```json#pr-verification\.commit-pushed@1\n/)
    assert.throws(() =>
      formatProtocolFrame(prVerification, 'commit-pushed', {
        commitSha: 'short',
        changedPaths: [],
      }),
    )

    const gladeSchemas = protocolBoardSchemas(gladeDelegationProtocol)
    assert.equal(gladeSchemas.length, 7)
    assert.ok(gladeSchemas.some((s) => s.schema === 'glade.cancel@1'))
  })

  it('reduces multi-commit threads resiliently and surfaces role/version/invalid diagnostics', () => {
    const thread: BoardThread = {
      root: makeMsg('1', 'vercel:project:auto', [
        {
          schema: 'pr-verification.commit-pushed',
          version: 1,
          data: { commitSha: 'a1b2c3d', changedPaths: ['auth.ts'] },
        },
      ]),
      replies: [
        // Duplicate blocking finding (should deduplicate by findingId)
        makeMsg('2', 'vercel:agent:sec', [
          {
            schema: 'pr-verification.finding',
            version: 1,
            data: {
              findingId: 'f1',
              commitSha: 'a1b2c3d',
              blocking: true,
              summary: 'Missing aud check',
            },
          },
        ]),
        makeMsg('3', 'vercel:agent:sec', [
          {
            schema: 'pr-verification.finding',
            version: 1,
            data: {
              findingId: 'f1',
              commitSha: 'a1b2c3d',
              blocking: true,
              summary: 'Missing aud check',
            },
          },
        ]),
        // Unauthorized worker trying to spoof approver signoff
        makeMsg('4', 'vercel:agent:sec', [
          {
            schema: 'pr-verification.signoff',
            version: 1,
            data: {
              commitSha: 'a1b2c3d',
              decision: 'approved',
              notes: 'spoofed',
            },
          },
        ]),
        // Unsupported v2 frame
        makeMsg('5', 'vercel:agent:sec', [
          {
            schema: 'pr-verification.check-complete',
            version: 2,
            data: {
              commitSha: 'a1b2c3d',
              check: 'security-review',
              passed: true,
            },
          },
        ]),
        // Second commit + valid checks + authorized approver signoff
        makeMsg('6', 'vercel:project:auto', [
          {
            schema: 'pr-verification.commit-pushed',
            version: 1,
            data: { commitSha: 'e4f5a6b', changedPaths: ['auth.ts'] },
          },
        ]),
        makeMsg('7', 'vercel:agent:qa', [
          {
            schema: 'pr-verification.check-complete',
            version: 1,
            data: { commitSha: 'e4f5a6b', check: 'e2e-qa', passed: true },
          },
        ]),
        makeMsg('8', 'vercel:user:wycats', [
          {
            schema: 'pr-verification.signoff',
            version: 1,
            data: { commitSha: 'e4f5a6b', decision: 'approved', notes: 'LGTM' },
          },
        ]),
      ],
    }

    const reduced = reduceProtocolThread(prVerification, thread, {
      roleBindings: {
        automation: (by) => by.actor === 'vercel:project:auto',
        'security-reviewer': (by) => by.actor === 'vercel:agent:sec',
        qa: (by) => by.actor === 'vercel:agent:qa',
        approver: (by) => by.actor === 'vercel:user:wycats',
      },
    })

    assert.equal(reduced.state.headSha, 'e4f5a6b')
    assert.deepEqual(reduced.state.commits['a1b2c3d']?.blockingFindingIds, [
      'f1',
    ])
    assert.equal(reduced.state.commits['a1b2c3d']?.signoff, null)
    assert.equal(reduced.state.commits['e4f5a6b']?.checks['e2e-qa'], true)
    assert.equal(reduced.state.commits['e4f5a6b']?.signoff, 'approved')
    assert.deepEqual(
      reduced.diagnostics.map((d) => d.code),
      ['unauthorized_role', 'unsupported_version'],
    )
  })
})
