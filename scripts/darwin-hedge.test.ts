import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  ADVISOR_MARKER,
  GitHubApiError,
  computeReliabilityStreak,
  evaluateRace,
  hasRecentAdvisorIssue,
  isTransientPollError,
  parseHedgeRunTag,
  snapshotCandidate,
  type CandidateSnapshot,
  type SnapshotClient,
  type WorkflowRunRecord,
} from './darwin-hedge.ts'

function makeSnapshot(
  runner: string,
  runId: number,
  opts: {
    runStatus?: string
    runConclusion?: string | null
    jobStatus?: string
    jobConclusion?: string | null
    runnerName?: string | null
  },
): CandidateSnapshot {
  return {
    runner,
    runId,
    htmlUrl: `https://example.invalid/runs/${String(runId)}`,
    run: {
      id: runId,
      status: opts.runStatus ?? 'queued',
      conclusion: opts.runConclusion ?? null,
      html_url: `https://example.invalid/runs/${String(runId)}`,
      created_at: '2026-12-28T00:00:00Z',
    },
    job: {
      id: runId * 10,
      name: 'verify',
      status: opts.jobStatus ?? opts.runStatus ?? 'queued',
      conclusion: opts.jobConclusion ?? opts.runConclusion ?? null,
      runner_name: opts.runnerName ?? null,
      started_at: null,
      completed_at: null,
    },
  }
}

function makePairRuns(
  pairId: string,
  winner: 'macos-15' | 'macos-15-intel',
  createdAt: string,
  baseId: number,
): WorkflowRunRecord[] {
  const loser = winner === 'macos-15' ? 'macos-15-intel' : 'macos-15'
  return [
    {
      id: baseId,
      status: 'completed',
      conclusion: 'success',
      display_title: `macOS CI worker (${winner}) [${pairId}:${winner}]`,
      html_url: `https://example.invalid/runs/${String(baseId)}`,
      created_at: createdAt,
    },
    {
      id: baseId + 1,
      status: 'completed',
      conclusion: 'cancelled',
      display_title: `macOS CI worker (${loser}) [${pairId}:${loser}]`,
      html_url: `https://example.invalid/runs/${String(baseId + 1)}`,
      created_at: createdAt,
    },
  ]
}

describe('darwin-hedge race evaluation', () => {
  const order = ['macos-15', 'macos-15-intel'] as const

  it('waits while both candidates are queued without a runner', () => {
    const decision = evaluateRace(
      [
        makeSnapshot('macos-15', 1, { runStatus: 'queued' }),
        makeSnapshot('macos-15-intel', 2, { runStatus: 'queued' }),
      ],
      order,
    )
    assert.equal(decision.kind, 'waiting')
  })

  it('picks the first candidate to acquire and lists the sibling as loser', () => {
    const decision = evaluateRace(
      [
        makeSnapshot('macos-15', 1, { runStatus: 'queued' }),
        makeSnapshot('macos-15-intel', 2, {
          runStatus: 'in_progress',
          jobStatus: 'in_progress',
          runnerName: 'GitHub Actions 42',
        }),
      ],
      order,
    )
    assert.equal(decision.kind, 'winner')
    assert.equal(decision.winner.runner, 'macos-15-intel')
    assert.deepEqual(
      decision.losers.map((l) => l.runId),
      [1],
    )
  })

  it('prefers macos-15 (arm64) as tie-breaker when both acquire in the same poll', () => {
    const decision = evaluateRace(
      [
        makeSnapshot('macos-15-intel', 2, {
          runStatus: 'in_progress',
          runnerName: 'Intel 1',
        }),
        makeSnapshot('macos-15', 1, {
          runStatus: 'in_progress',
          runnerName: 'ARM 1',
        }),
      ],
      order,
    )
    assert.equal(decision.kind, 'winner')
    assert.equal(decision.winner.runner, 'macos-15')
    assert.deepEqual(
      decision.losers.map((l) => l.runner),
      ['macos-15-intel'],
    )
  })

  it('keeps waiting if one pool times out in queue while the sibling is still queued, and fails if both die', () => {
    const oneDead = evaluateRace(
      [
        makeSnapshot('macos-15', 1, {
          runStatus: 'completed',
          runConclusion: 'cancelled',
        }),
        makeSnapshot('macos-15-intel', 2, { runStatus: 'queued' }),
      ],
      order,
    )
    assert.equal(oneDead.kind, 'waiting')

    const bothDead = evaluateRace(
      [
        makeSnapshot('macos-15', 1, {
          runStatus: 'completed',
          runConclusion: 'cancelled',
        }),
        makeSnapshot('macos-15-intel', 2, {
          runStatus: 'completed',
          runConclusion: 'cancelled',
        }),
      ],
      order,
    )
    assert.equal(bothDead.kind, 'all_dead')
  })
})

describe('darwin-hedge reliability streak advisor', () => {
  it('parses hedge tags and requires both consecutive wins AND minimum day span', () => {
    const parsed = parseHedgeRunTag({
      id: 99,
      status: 'completed',
      conclusion: 'success',
      display_title: 'macOS CI worker (macos-15) [ci-500-1:macos-15]',
      html_url: 'https://example.invalid/runs/99',
      created_at: '2026-12-28T10:00:00Z',
    })
    assert.equal(parsed?.pairId, 'ci-500-1')
    assert.equal(parsed?.runner, 'macos-15')

    // 15 wins all within 15 hours (< 3 day span) should NOT advise yet.
    const sameDayRuns: WorkflowRunRecord[] = []
    for (let i = 0; i < 15; i++) {
      const ts = new Date(
        Date.parse('2026-12-28T00:00:00Z') + i * 3_600_000,
      ).toISOString()
      sameDayRuns.push(
        ...makePairRuns(`ci-${String(i)}-1`, 'macos-15', ts, i * 10 + 1),
      )
    }
    const shortSpan = computeReliabilityStreak(sameDayRuns)
    assert.equal(shortSpan.leader, 'macos-15')
    assert.equal(shortSpan.consecutiveWins, 15)
    assert.equal(shortSpan.shouldAdvise, false)

    // 15 wins spread across 4 days SHOULD advise, while ignoring force-push double-cancellations.
    const multiDayRuns: WorkflowRunRecord[] = [
      // Force-push cancelled pair (newest) must not break the streak.
      {
        id: 9001,
        status: 'completed',
        conclusion: 'cancelled',
        display_title: 'macOS CI worker (macos-15) [ci-999-1:macos-15]',
        html_url: 'https://example.invalid/runs/9001',
        created_at: '2026-12-28T23:00:00Z',
      },
      {
        id: 9002,
        status: 'completed',
        conclusion: 'cancelled',
        display_title:
          'macOS CI worker (macos-15-intel) [ci-999-1:macos-15-intel]',
        html_url: 'https://example.invalid/runs/9002',
        created_at: '2026-12-28T23:00:00Z',
      },
    ]
    for (let i = 0; i < 15; i++) {
      const ts = new Date(
        Date.parse('2026-12-24T00:00:00Z') + i * 6.5 * 3_600_000,
      ).toISOString()
      multiDayRuns.push(
        ...makePairRuns(
          `ci-${String(100 + i)}-1`,
          'macos-15',
          ts,
          200 + i * 10,
        ),
      )
    }
    const ready = computeReliabilityStreak(multiDayRuns)
    assert.equal(ready.leader, 'macos-15')
    assert.equal(ready.consecutiveWins, 15)
    assert.equal(ready.shouldAdvise, true)
    assert.ok(ready.spanDays >= 3)

    // If macos-15 died in queue (failure) and macos-15-intel rescued the pair
    // (success), macos-15-intel takes over as leader and breaks macos-15's streak.
    const rescuedRuns: WorkflowRunRecord[] = [
      ...multiDayRuns,
      {
        id: 9501,
        status: 'completed',
        conclusion: 'failure',
        display_title: 'macOS CI worker (macos-15) [ci-950-1:macos-15]',
        html_url: 'https://example.invalid/runs/9501',
        created_at: '2026-12-29T00:00:00Z',
      },
      {
        id: 9502,
        status: 'completed',
        conclusion: 'success',
        display_title:
          'macOS CI worker (macos-15-intel) [ci-950-1:macos-15-intel]',
        html_url: 'https://example.invalid/runs/9502',
        created_at: '2026-12-29T00:00:00Z',
      },
    ]
    const rescued = computeReliabilityStreak(rescuedRuns)
    assert.equal(rescued.leader, 'macos-15-intel')
    assert.equal(rescued.consecutiveWins, 1)
    assert.equal(rescued.shouldAdvise, false)
  })

  it('deduplicates open issues and respects the 14-day cooldown after closing', () => {
    const now = Date.parse('2026-12-28T12:00:00Z')
    assert.ok(
      hasRecentAdvisorIssue(
        [
          {
            number: 80,
            state: 'open',
            body: `${ADVISOR_MARKER}\nReady to simplify`,
            html_url: 'https://example.invalid/issues/80',
          },
        ],
        now,
      ),
    )
    assert.ok(
      hasRecentAdvisorIssue(
        [
          {
            number: 81,
            state: 'closed',
            closed_at: '2026-12-20T00:00:00Z',
            body: `${ADVISOR_MARKER}\nDismissed recently`,
            html_url: 'https://example.invalid/issues/81',
          },
        ],
        now,
      ),
    )
    assert.equal(
      hasRecentAdvisorIssue(
        [
          {
            number: 82,
            state: 'closed',
            closed_at: '2026-12-01T00:00:00Z',
            body: `${ADVISOR_MARKER}\nOld issue`,
            html_url: 'https://example.invalid/issues/82',
          },
        ],
        now,
      ),
      null,
    )
  })
})

describe('darwin-hedge post-dispatch and transient poll resilience', () => {
  it('treats newly dispatched 404 responses on getRun or getRunJobs as queued while allowNotFound is true', async () => {
    const run404Client: SnapshotClient = {
      async getRun() {
        throw new GitHubApiError('GET', '/runs/1', 404, 'Not Found')
      },
      async getRunJobs() {
        return []
      },
    }
    const jobs404Client: SnapshotClient = {
      async getRun(id) {
        return {
          id,
          status: 'queued',
          conclusion: null,
          html_url: `https://example.invalid/runs/${String(id)}`,
          created_at: '2026-12-29T00:08:02Z',
        }
      },
      async getRunJobs() {
        throw new GitHubApiError('GET', '/runs/2/jobs', 404, 'Not Found')
      },
    }

    const snap1 = await snapshotCandidate(
      run404Client,
      'macos-15',
      1,
      'https://example.invalid/runs/1',
      { allowNotFound: true },
    )
    assert.equal(snap1.run.status, 'queued')
    assert.equal(snap1.job, null)

    const snap2 = await snapshotCandidate(
      jobs404Client,
      'macos-15',
      2,
      'https://example.invalid/runs/2',
      { allowNotFound: true },
    )
    assert.equal(snap2.run.status, 'queued')
    assert.equal(snap2.job, null)

    await assert.rejects(
      snapshotCandidate(
        jobs404Client,
        'macos-15',
        2,
        'https://example.invalid/runs/2',
        { allowNotFound: false },
      ),
      GitHubApiError,
    )
  })

  it('classifies transient poll errors vs fatal 4xx errors', () => {
    const notFound = new GitHubApiError('GET', '/runs/1/jobs', 404, 'Not Found')
    assert.equal(isTransientPollError(notFound), false)
    assert.equal(isTransientPollError(notFound, { allowNotFound: true }), true)

    assert.equal(
      isTransientPollError(
        new GitHubApiError('GET', '/runs/1', 502, 'Bad Gateway'),
      ),
      true,
    )
    assert.equal(
      isTransientPollError(
        new GitHubApiError('GET', '/runs/1', 429, 'Rate limit'),
      ),
      true,
    )
    assert.equal(isTransientPollError(new TypeError('fetch failed')), true)
    assert.equal(
      isTransientPollError(
        new GitHubApiError('GET', '/runs/1', 403, 'Forbidden'),
      ),
      false,
    )
  })
})
