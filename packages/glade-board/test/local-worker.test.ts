import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { board as createVercelBoard } from '@vercel/board'
import {
  createAssignment,
  readCollaborationThread,
  recordReviewAndSettle,
  type AttestedWorker,
  type GladeAssignmentV1,
} from '@gladeai/glade-board-protocol/collaboration'
import { createVercelBoardHandle } from '../src/index.ts'
import {
  localBoardStatus,
  startLocalBoard,
  stopLocalBoard,
} from '../src/local.ts'
import { loadTargetsToml } from '../src/targets.ts'
import { createFileClaimStore, runWorkerTask } from '../src/worker.ts'

describe('targets.toml parser', () => {
  it('preserves saved-assignment entries alongside new colleague targets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-targets-toml-'))
    const configPath = join(dir, 'targets.toml')
    const sample = `
[targets.work-analyst]
backend = "ahp"
assignment = { config = "/tmp/analyst-config.json", receipt = "/tmp/analyst-receipt.json" }

[targets.analyst]
backend = "ahp"
model = "gemini-2.5-pro"
reasoning = "high"
account = "wycats"
projects = ["agent-plugins", "example-app"]
`
    try {
      const { writeFile } = await import('node:fs/promises')
      await writeFile(configPath, sample, 'utf8')
      const parsed = await loadTargetsToml(configPath)
      assert.equal(parsed.length, 2)
      const byName = new Map(parsed.map((t) => [t.name, t]))
      assert.deepEqual(byName.get('work-analyst'), {
        kind: 'saved_assignment',
        name: 'work-analyst',
        backend: 'ahp',
        configPath: '/tmp/analyst-config.json',
        receiptPath: '/tmp/analyst-receipt.json',
      })
      const analyst = byName.get('analyst')
      assert.equal(analyst?.kind, 'colleague')
      if (analyst?.kind === 'colleague') {
        assert.equal(analyst.backend, 'ahp')
        assert.equal(analyst.model, 'gemini-2.5-pro')
        assert.equal(analyst.reasoning, 'high')
        assert.equal(analyst.account, 'wycats')
        assert.deepEqual(analyst.projects, ['agent-plugins', 'example-app'])
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('Slice 2 local vb serve lifecycle + fail-closed worker', () => {
  it('starts a real local vb serve, runs a fail-closed worker with persisted claim store, and stops cleanly', async () => {
    const tmpHome = await mkdtemp(join(tmpdir(), 'glade-board-slice2-'))
    const isolatedConfig = join(tmpHome, 'nonexistent-targets.toml')
    const port = 4200 + Math.floor(Math.random() * 500)
    const prevBoardUrl = process.env.BOARD_URL
    const prevTeam = process.env.GLADE_BOARD_TEAM
    delete process.env.BOARD_URL
    delete process.env.GLADE_BOARD_TEAM

    try {
      const before = await localBoardStatus({
        rootDir: tmpHome,
        configPath: isolatedConfig,
      })
      assert.equal(before.running, false)

      const state = await startLocalBoard({ rootDir: tmpHome, port })
      assert.equal(state.port, port)

      const running = await localBoardStatus({
        rootDir: tmpHome,
        configPath: isolatedConfig,
      })
      assert.equal(running.running, true)
      if (running.running) {
        assert.equal(running.source, 'managed')
        assert.equal(running.url, state.url)
      }

      // Connect a real @vercel/board client via BOARD_URL (using vb serve's local:user token)
      process.env.BOARD_URL = state.url
      const raw = createVercelBoard()
      const handle = createVercelBoardHandle(raw)

      const assignment: GladeAssignmentV1 = {
        assignmentId: 'slice2-assign-1',
        project: { name: 'agent-plugins' },
        target: {
          profile: 'analyst',
          constraints: {
            host: 'ahp',
            model: 'gemini-2.5-pro',
            account: 'wycats',
          },
        },
        guidance: { artifactDigest: 'sha256:g1', revision: 'v1' },
        brief: {
          promptHash: 'sha256:p1',
          summary: 'Review Slice 2 local Board worker',
        },
        reviewPolicy: 'independent_review',
      }

      const taskMsg = await createAssignment(
        handle,
        'delegation/agent-plugins',
        assignment,
      )

      const attested: AttestedWorker = {
        host: 'ahp',
        accountPrincipal: 'wycats',
        model: 'gemini-2.5-pro',
        modelAttestation: 'catalog',
        capabilities: {
          streaming: true,
          steering: false,
          liveSkillServing: true,
        },
      }
      const claimStore = createFileClaimStore(join(tmpHome, 'claims'))

      const outcome = await runWorkerTask({
        board: handle,
        taskId: taskMsg.id,
        claimStore,
        executor: {
          profile: 'analyst',
          attested,
          allowedProjects: ['agent-plugins'],
          async executeTurn() {
            return {
              kind: 'terminal',
              outcome: 'completed_turn',
              hasWrittenReply: true,
              summary: 'Slice 2 worker verified cleanly against live vb serve.',
              conversationRef: 'ahp://session/slice2-analyst',
            }
          },
        },
      })

      assert.equal(outcome.status, 'verdict_posted')
      assert.ok(outcome.verdictMessageId)
      assert.equal(await claimStore.load(taskMsg.id, 'analyst'), null)

      // Coordinator settles after independent review
      await recordReviewAndSettle(
        handle,
        taskMsg.id,
        {
          assignmentId: 'slice2-assign-1',
          contributionId: `contrib-${outcome.attemptId}`,
          verdictMessageId: outcome.verdictMessageId!,
          decision: 'accepted',
          notes: 'Live vb serve + worker verified.',
        },
        { coordinatorProfile: 'coordinator' },
      )

      const view = readCollaborationThread(await handle.readThread(taskMsg.id))
      assert.equal(view.taskState?.state, 'completed')
      assert.equal(view.deliveries.length, 2)
      assert.equal(view.verdicts.length, 1)
      assert.equal(view.reviews.length, 1)
      assert.deepEqual(view.diagnostics, [])

      // Verify project allowlist fails closed on an unauthorized project
      const deniedMsg = await createAssignment(handle, 'delegation/unrelated', {
        ...assignment,
        assignmentId: 'slice2-assign-denied',
        project: { name: 'unrelated' },
      })
      const deniedOutcome = await runWorkerTask({
        board: handle,
        taskId: deniedMsg.id,
        claimStore,
        executor: {
          profile: 'analyst',
          attested,
          allowedProjects: ['agent-plugins'],
          async executeTurn() {
            throw new Error('should never execute for unauthorized project')
          },
        },
      })
      assert.equal(deniedOutcome.status, 'project_denied')
      const deniedView = readCollaborationThread(
        await handle.readThread(deniedMsg.id),
      )
      assert.equal(deniedView.taskState?.state, 'failed')
    } finally {
      await stopLocalBoard({ rootDir: tmpHome })
      if (prevBoardUrl === undefined) delete process.env.BOARD_URL
      else process.env.BOARD_URL = prevBoardUrl
      if (prevTeam === undefined) delete process.env.GLADE_BOARD_TEAM
      else process.env.GLADE_BOARD_TEAM = prevTeam
      await rm(tmpHome, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      })
    }
  })
})
