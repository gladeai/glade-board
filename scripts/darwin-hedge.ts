// Hedge macOS GitHub Actions runs across `macos-15` (arm64) and `macos-15-intel`
// (x64) by dispatching two child workflow runs in parallel, cancelling the
// slower/queued loser the instant either pool acquires a runner, and opening a
// tracking GitHub issue once one pool wins reliably for a sustained streak.
//
// Usage:
//   node scripts/darwin-hedge.ts \
//     --workflow darwin-ci-worker.yml \
//     --mode ci \
//     --sha <40-hex-sha> \
//     [--ref main] \
//     [--runners macos-15,macos-15-intel] \
//     [--pair-id <id>] \
//     [--advise]
import { appendFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

export const DEFAULT_RUNNERS = ['macos-15', 'macos-15-intel'] as const
export const ADVISOR_MARKER = '<!-- glade-macos-hedge-advisor -->'
export const DEFAULT_STREAK_THRESHOLD = 15
export const DEFAULT_STREAK_MIN_DAYS = 3
export const ADVISOR_COOLDOWN_DAYS = 14

const POLL_RACE_MS = 5_000
const POLL_RUN_MS = 10_000
const DISCOVER_TIMEOUT_MS = 60_000
const POST_DISPATCH_PROPAGATION_MS = 60_000
const MAX_CONSECUTIVE_POLL_ERRORS = 6
const RACE_TIMEOUT_MS = 25 * 60_000
const WINNER_TIMEOUT_MS = 45 * 60_000
const SHA_RE = /^[0-9a-f]{40}$/
const PAIR_TAG_RE = /\[([a-z0-9][a-z0-9_-]*):(macos-[a-z0-9-]+)\]$/

export interface WorkflowRunRecord {
  readonly id: number
  readonly status: string | null
  readonly conclusion: string | null
  readonly display_title?: string | undefined
  readonly name?: string | undefined
  readonly html_url: string
  readonly created_at: string
  readonly updated_at?: string | undefined
  readonly run_started_at?: string | null | undefined
}

export interface WorkflowJobStep {
  readonly name: string
  readonly status: string
  readonly conclusion: string | null
}

export interface WorkflowJobRecord {
  readonly id: number
  readonly name: string
  readonly status: string
  readonly conclusion: string | null
  readonly runner_name: string | null
  readonly started_at: string | null
  readonly completed_at: string | null
  readonly steps?: readonly WorkflowJobStep[] | undefined
}

export interface CandidateSnapshot {
  readonly runner: string
  readonly runId: number
  readonly htmlUrl: string
  readonly run: WorkflowRunRecord
  readonly job: WorkflowJobRecord | null
}

export type RaceDecision =
  | { readonly kind: 'waiting' }
  | {
      readonly kind: 'winner'
      readonly winner: CandidateSnapshot
      readonly losers: readonly CandidateSnapshot[]
    }
  | {
      readonly kind: 'all_dead'
      readonly detail: string
    }

export interface ParsedHedgeRun {
  readonly pairId: string
  readonly runner: string
  readonly runId: number
  readonly status: string | null
  readonly conclusion: string | null
  readonly createdAtMs: number
  readonly htmlUrl: string
}

export interface HedgePairOutcome {
  readonly pairId: string
  readonly winner: string | null
  readonly winnerConclusion: string | null
  readonly createdAtMs: number
  readonly runners: readonly string[]
}

export interface StreakReport {
  readonly leader: string | null
  readonly consecutiveWins: number
  readonly spanDays: number
  readonly totalPairs: number
  readonly winsByRunner: Readonly<Record<string, number>>
  readonly shouldAdvise: boolean
  readonly threshold: number
  readonly minDays: number
}

export function isCandidateAcquired(snap: CandidateSnapshot): boolean {
  const { run, job } = snap
  if (run.status === 'completed' && run.conclusion === 'cancelled') {
    return false
  }
  if (job) {
    if (job.status === 'completed' && job.conclusion === 'cancelled') {
      return false
    }
    if (
      job.runner_name &&
      (job.status === 'in_progress' || job.status === 'completed')
    ) {
      return true
    }
  }
  return run.status === 'in_progress'
}

export function isCandidateDead(snap: CandidateSnapshot): boolean {
  if (snap.run.status !== 'completed') return false
  if (isCandidateAcquired(snap)) return false
  return true
}

/**
 * Decide whether the parallel acquisition race has a winner yet.
 * When multiple candidates acquire in the same poll slice, the earlier entry
 * in `preferredOrder` (default: `macos-15` arm64 before `macos-15-intel`) wins.
 */
export function evaluateRace(
  snapshots: readonly CandidateSnapshot[],
  preferredOrder: readonly string[],
): RaceDecision {
  const acquired = snapshots.filter(isCandidateAcquired)
  if (acquired.length > 0) {
    const rank = (runner: string) => {
      const idx = preferredOrder.indexOf(runner)
      return idx === -1 ? Number.MAX_SAFE_INTEGER : idx
    }
    const sorted = [...acquired].sort((a, b) => rank(a.runner) - rank(b.runner))
    const winner = sorted[0]!
    const losers = snapshots.filter((s) => s.runId !== winner.runId)
    return { kind: 'winner', winner, losers }
  }

  if (snapshots.length > 0 && snapshots.every(isCandidateDead)) {
    const summary = snapshots
      .map(
        (s) =>
          `${s.runner} (run #${String(s.runId)}: ${s.run.conclusion ?? 'unknown'})`,
      )
      .join(', ')
    return {
      kind: 'all_dead',
      detail: `All macOS hedge candidates failed before acquiring a runner: ${summary}`,
    }
  }

  return { kind: 'waiting' }
}

export function parseHedgeRunTag(
  run: WorkflowRunRecord,
): ParsedHedgeRun | null {
  const title = run.display_title ?? run.name ?? ''
  const match = PAIR_TAG_RE.exec(title.trim())
  if (!match?.[1] || !match[2]) return null
  const createdAtMs = Date.parse(run.created_at)
  if (!Number.isFinite(createdAtMs)) return null
  return {
    pairId: match[1],
    runner: match[2],
    runId: run.id,
    status: run.status,
    conclusion: run.conclusion,
    createdAtMs,
    htmlUrl: run.html_url,
  }
}

/**
 * Reconstruct completed hedge pairs from recent child workflow runs and compute
 * the current consecutive winning streak for the leading runner pool.
 *
 * Pairs where every run was cancelled (e.g. PR force-push cancelling the parent
 * workflow) or where a run is still in progress are ignored.
 */
export function computeReliabilityStreak(
  runs: readonly WorkflowRunRecord[],
  opts?: {
    readonly threshold?: number
    readonly minDays?: number
  },
): StreakReport {
  const threshold = opts?.threshold ?? DEFAULT_STREAK_THRESHOLD
  const minDays = opts?.minDays ?? DEFAULT_STREAK_MIN_DAYS

  const byPair = new Map<string, ParsedHedgeRun[]>()
  for (const raw of runs) {
    const parsed = parseHedgeRunTag(raw)
    if (!parsed) continue
    const list = byPair.get(parsed.pairId)
    if (list) list.push(parsed)
    else byPair.set(parsed.pairId, [parsed])
  }

  const outcomes: HedgePairOutcome[] = []
  for (const [pairId, entries] of byPair.entries()) {
    // Only evaluate true hedged pairs (≥2 distinct runner pools) that have finished.
    const distinctRunners = [...new Set(entries.map((e) => e.runner))]
    if (distinctRunners.length < 2) continue
    if (entries.some((e) => e.status !== 'completed')) continue

    const createdAtMs = Math.max(...entries.map((e) => e.createdAtMs))
    const successes = entries.filter((e) => e.conclusion === 'success')
    if (successes.length === 1) {
      const win = successes[0]!
      outcomes.push({
        pairId,
        winner: win.runner,
        winnerConclusion: win.conclusion,
        createdAtMs,
        runners: distinctRunners,
      })
      continue
    }

    // Ignore pairs cancelled before either succeeded (e.g. PR force-push), or
    // normal PR test failures where one candidate acquired and the sibling was
    // cancelled as expected.
    const anyCancelled = entries.some(
      (e) => e.conclusion === 'cancelled' || e.conclusion === 'skipped',
    )
    if (anyCancelled) continue

    // Neither candidate succeeded and none were cancelled (e.g. both pools died).
    // Record a null winner so any active streak is broken.
    outcomes.push({
      pairId,
      winner: null,
      winnerConclusion: 'failure',
      createdAtMs,
      runners: distinctRunners,
    })
  }

  outcomes.sort((a, b) => b.createdAtMs - a.createdAtMs)

  const winsByRunner: Record<string, number> = {}
  for (const o of outcomes) {
    if (!o.winner) continue
    winsByRunner[o.winner] = (winsByRunner[o.winner] ?? 0) + 1
  }

  const leader = outcomes[0]?.winner ?? null
  let consecutiveWins = 0
  let oldestStreakMs = outcomes[0]?.createdAtMs ?? 0
  const newestStreakMs = outcomes[0]?.createdAtMs ?? 0
  if (leader) {
    for (const o of outcomes) {
      if (o.winner !== leader) break
      consecutiveWins += 1
      oldestStreakMs = o.createdAtMs
    }
  }

  const spanDays =
    consecutiveWins >= 2
      ? Math.max(0, (newestStreakMs - oldestStreakMs) / 86_400_000)
      : 0
  const shouldAdvise =
    leader !== null && consecutiveWins >= threshold && spanDays >= minDays

  return {
    leader,
    consecutiveWins,
    spanDays,
    totalPairs: outcomes.length,
    winsByRunner,
    shouldAdvise,
    threshold,
    minDays,
  }
}

export interface IssueRecord {
  readonly number: number
  readonly state: string
  readonly body?: string | null | undefined
  readonly closed_at?: string | null | undefined
  readonly html_url: string
}

export function hasRecentAdvisorIssue(
  issues: readonly IssueRecord[],
  nowMs: number,
  cooldownDays = ADVISOR_COOLDOWN_DAYS,
): IssueRecord | null {
  const cutoffMs = nowMs - cooldownDays * 86_400_000
  for (const issue of issues) {
    if (!issue.body?.includes(ADVISOR_MARKER)) continue
    if (issue.state === 'open') return issue
    const closedMs = issue.closed_at ? Date.parse(issue.closed_at) : NaN
    if (Number.isFinite(closedMs) && closedMs >= cutoffMs) return issue
  }
  return null
}

export class GitHubApiError extends Error {
  readonly status: number
  readonly method: string
  readonly path: string

  constructor(method: string, path: string, status: number, detail: string) {
    super(
      `GitHub API ${method} ${path} failed (${String(status)}): ${detail.slice(0, 400)}`,
    )
    this.name = 'GitHubApiError'
    this.status = status
    this.method = method
    this.path = path
  }
}

export function isTransientPollError(
  err: unknown,
  opts?: { readonly allowNotFound?: boolean },
): boolean {
  if (err instanceof GitHubApiError) {
    if (err.status === 404) return opts?.allowNotFound === true
    if (err.status === 429 || err.status === 408) return true
    return err.status >= 500 && err.status < 600
  }
  // Fetch network failures (ECONNRESET, DNS, TLS, timeout) are transient.
  return err instanceof TypeError || (err instanceof Error && 'cause' in err)
}

class GitHubApi {
  readonly repo: string
  readonly token: string
  readonly baseUrl: string

  constructor(repo: string, token: string, baseUrl = 'https://api.github.com') {
    this.repo = repo
    this.token = token
    this.baseUrl = baseUrl.replace(/\/$/, '')
  }

  async request<T>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ readonly status: number; readonly data: T | null }> {
    const url = `${this.baseUrl}${path}`
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${this.token}`,
      'X-GitHub-Api-Version': '2022-11-28',
    }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
    }
    const res = await fetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    if (!res.ok) {
      throw new GitHubApiError(method, path, res.status, text)
    }
    if (res.status === 204 || !text.trim()) {
      return { status: res.status, data: null }
    }
    return { status: res.status, data: JSON.parse(text) as T }
  }

  async dispatchWorkflow(
    workflow: string,
    ref: string,
    inputs: Record<string, string>,
  ): Promise<{ readonly runId?: number; readonly htmlUrl?: string }> {
    const res = await this.request<{
      readonly workflow_run_id?: number
      readonly html_url?: string
    }>(
      'POST',
      `/repos/${this.repo}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
      { ref, inputs, return_run_details: true },
    )
    return {
      ...(typeof res.data?.workflow_run_id === 'number'
        ? { runId: res.data.workflow_run_id }
        : {}),
      ...(typeof res.data?.html_url === 'string'
        ? { htmlUrl: res.data.html_url }
        : {}),
    }
  }

  async listWorkflowRuns(
    workflow: string,
    perPage = 50,
  ): Promise<readonly WorkflowRunRecord[]> {
    const res = await this.request<{
      readonly workflow_runs?: readonly WorkflowRunRecord[]
    }>(
      'GET',
      `/repos/${this.repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?event=workflow_dispatch&per_page=${String(perPage)}`,
    )
    return res.data?.workflow_runs ?? []
  }

  async getRun(runId: number): Promise<WorkflowRunRecord> {
    const res = await this.request<WorkflowRunRecord>(
      'GET',
      `/repos/${this.repo}/actions/runs/${String(runId)}`,
    )
    if (!res.data) throw new Error(`Missing run payload for #${String(runId)}`)
    return res.data
  }

  async getRunJobs(runId: number): Promise<readonly WorkflowJobRecord[]> {
    const res = await this.request<{
      readonly jobs?: readonly WorkflowJobRecord[]
    }>('GET', `/repos/${this.repo}/actions/runs/${String(runId)}/jobs`)
    return res.data?.jobs ?? []
  }

  async forceCancelRun(runId: number): Promise<void> {
    try {
      await this.request<unknown>(
        'POST',
        `/repos/${this.repo}/actions/runs/${String(runId)}/force-cancel`,
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('(409)')) return
      console.warn(
        `[darwin-hedge] warning: force-cancel run #${String(runId)} returned: ${msg}`,
      )
    }
  }

  async cancelRun(runId: number, graceMs = 3_000): Promise<void> {
    try {
      await this.request<unknown>(
        'POST',
        `/repos/${this.repo}/actions/runs/${String(runId)}/cancel`,
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      // 409 Conflict happens when a run is already completed/cancelled; treat as benign.
      if (msg.includes('(409)')) return
      console.warn(
        `[darwin-hedge] warning: cancel run #${String(runId)} returned: ${msg}`,
      )
    }

    // Standard `/cancel` returns 202 on queued macOS runs without removing them
    // from the runner queue immediately. Escalate to `/force-cancel` if the run
    // has not completed after a brief grace window so it neither burns minutes
    // later nor lingers as `queued` in streak history.
    if (graceMs > 0) {
      await delay(graceMs)
    }
    try {
      const current = await this.getRun(runId)
      if (current.status !== 'completed') {
        console.log(
          `[darwin-hedge] run #${String(runId)} still ${current.status ?? 'pending'} after /cancel; escalating to /force-cancel`,
        )
        await this.forceCancelRun(runId)
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.warn(
        `[darwin-hedge] warning: post-cancel status check for #${String(runId)} failed: ${msg}`,
      )
    }
  }

  async listIssues(state: 'open' | 'all'): Promise<readonly IssueRecord[]> {
    const res = await this.request<readonly IssueRecord[]>(
      'GET',
      `/repos/${this.repo}/issues?state=${state}&per_page=100`,
    )
    return res.data ?? []
  }

  async createIssue(title: string, body: string): Promise<IssueRecord> {
    const res = await this.request<IssueRecord>(
      'POST',
      `/repos/${this.repo}/issues`,
      { title, body },
    )
    if (!res.data) throw new Error('GitHub create issue returned empty body')
    return res.data
  }
}

async function discoverDispatchedRun(
  api: GitHubApi,
  workflow: string,
  tag: string,
  deadlineMs: number,
): Promise<WorkflowRunRecord> {
  while (Date.now() < deadlineMs) {
    const runs = await api.listWorkflowRuns(workflow, 30)
    const found = runs.find((r) =>
      (r.display_title ?? r.name ?? '').includes(`[${tag}]`),
    )
    if (found) return found
    await delay(2_500)
  }
  throw new Error(
    `Timed out waiting to discover dispatched run for ${workflow} [${tag}]`,
  )
}

export interface SnapshotClient {
  getRun(runId: number): Promise<WorkflowRunRecord>
  getRunJobs(runId: number): Promise<readonly WorkflowJobRecord[]>
}

export async function snapshotCandidate(
  api: SnapshotClient,
  runner: string,
  runId: number,
  htmlUrl: string,
  opts?: { readonly allowNotFound?: boolean },
): Promise<CandidateSnapshot> {
  const allowNotFound = opts?.allowNotFound === true
  let run: WorkflowRunRecord
  try {
    run = await api.getRun(runId)
  } catch (err) {
    if (allowNotFound && err instanceof GitHubApiError && err.status === 404) {
      return {
        runner,
        runId,
        htmlUrl,
        run: {
          id: runId,
          status: 'queued',
          conclusion: null,
          html_url: htmlUrl,
          created_at: new Date().toISOString(),
        },
        job: null,
      }
    }
    throw err
  }

  let jobs: readonly WorkflowJobRecord[] = []
  try {
    jobs = await api.getRunJobs(runId)
  } catch (err) {
    if (allowNotFound && err instanceof GitHubApiError && err.status === 404) {
      jobs = []
    } else {
      throw err
    }
  }

  return {
    runner,
    runId,
    htmlUrl: run.html_url || htmlUrl,
    run,
    job: jobs[0] ?? null,
  }
}

async function writeGithubOutput(
  entries: Readonly<Record<string, string>>,
): Promise<void> {
  const outputPath = process.env.GITHUB_OUTPUT
  if (!outputPath) return
  const lines = Object.entries(entries).map(([k, v]) => `${k}=${v}\n`)
  await appendFile(outputPath, lines.join(''), 'utf8')
}

async function writeStepSummary(markdown: string): Promise<void> {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY
  if (!summaryPath) return
  await appendFile(summaryPath, `${markdown}\n`, 'utf8')
}

function parseCliArgs(argv: readonly string[]): {
  readonly workflow: string
  readonly mode: string
  readonly sha: string
  readonly ref: string
  readonly runners: readonly string[]
  readonly pairId: string
  readonly advise: boolean
  readonly streakThreshold: number
  readonly minDays: number
} {
  const get = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag)
    return idx === -1 ? undefined : argv[idx + 1]
  }
  const workflow = get('--workflow')
  const mode = get('--mode') ?? 'ci'
  const sha = get('--sha') ?? process.env.GITHUB_SHA ?? ''
  const ref = get('--ref') ?? 'main'
  const runnersRaw = get('--runners')
  const runners = runnersRaw
    ? runnersRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : [...DEFAULT_RUNNERS]
  const runId = process.env.GITHUB_RUN_ID ?? String(Date.now())
  const attempt = process.env.GITHUB_RUN_ATTEMPT ?? '1'
  const pairId = get('--pair-id') ?? `${mode}-${runId}-${attempt}`
  const advise = argv.includes('--advise')
  const streakThreshold = Number.parseInt(
    get('--streak-threshold') ?? String(DEFAULT_STREAK_THRESHOLD),
    10,
  )
  const minDays = Number.parseFloat(
    get('--min-days') ?? String(DEFAULT_STREAK_MIN_DAYS),
  )

  if (!workflow) throw new Error('--workflow is required')
  if (!SHA_RE.test(sha)) {
    throw new Error(`--sha must be a 40-char lowercase hex commit SHA: ${sha}`)
  }
  if (runners.length < 2) {
    throw new Error('--runners must include at least two macOS runner labels')
  }
  return {
    workflow,
    mode,
    sha,
    ref,
    runners,
    pairId,
    advise,
    streakThreshold,
    minDays,
  }
}

async function maybeFileAdvisorIssue(
  api: GitHubApi,
  workflows: readonly string[],
  streakThreshold: number,
  minDays: number,
): Promise<StreakReport | null> {
  try {
    const runLists = await Promise.all(
      workflows.map((wf) => api.listWorkflowRuns(wf, 100).catch(() => [])),
    )
    const report = computeReliabilityStreak(runLists.flat(), {
      threshold: streakThreshold,
      minDays,
    })
    if (!report.shouldAdvise || !report.leader) {
      return report
    }
    const existing = hasRecentAdvisorIssue(
      await api.listIssues('all'),
      Date.now(),
    )
    if (existing) {
      console.log(
        `[darwin-hedge] advisor threshold met (${report.leader}: ${String(report.consecutiveWins)} wins / ${report.spanDays.toFixed(1)}d), but issue #${String(existing.number)} already covers it.`,
      )
      return report
    }
    const breakdown = Object.entries(report.winsByRunner)
      .map(([r, n]) => `- \`${r}\`: **${String(n)}** wins`)
      .join('\n')
    const title = `ci: macOS runner hedge ready to simplify — \`${report.leader}\` won ${String(report.consecutiveWins)} consecutive runs`
    const body = [
      ADVISOR_MARKER,
      `The parallel macOS runner hedge has observed **\`${report.leader}\`** winning **${String(report.consecutiveWins)} consecutive hedged runs** across **${report.spanDays.toFixed(1)} days** (threshold: ${String(report.threshold)} wins over ≥${String(report.minDays)} days).`,
      '',
      '### Recent hedged run breakdown',
      breakdown,
      '',
      '### Suggested cleanup',
      `If hosted \`${report.leader}\` capacity feels stable again, you can simplify [\`.github/workflows/ci.yml\`](../blob/main/.github/workflows/ci.yml) and [\`.github/workflows/release.yml\`](../blob/main/.github/workflows/release.yml) back to a single \`${report.leader}\` job and remove the temporary hedge workers.`,
      '',
      '*(Closing this issue pauses new advisor notifications for 14 days.)*',
    ].join('\n')
    const created = await api.createIssue(title, body)
    console.log(
      `[darwin-hedge] opened reliability advisor issue #${String(created.number)}: ${created.html_url}`,
    )
    return report
  } catch (err) {
    console.warn(
      `[darwin-hedge] advisor check skipped: ${err instanceof Error ? err.message : String(err)}`,
    )
    return null
  }
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2))
  const repo = process.env.GITHUB_REPOSITORY
  const token = process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN
  if (!repo) throw new Error('GITHUB_REPOSITORY is required')
  if (!token) throw new Error('GH_TOKEN or GITHUB_TOKEN is required')

  const api = new GitHubApi(repo, token)
  const startedAtMs = Date.now()

  console.log(
    `[darwin-hedge] dispatching ${opts.workflow} for ${opts.sha.slice(0, 12)} across [${opts.runners.join(', ')}] (pair=${opts.pairId})`,
  )

  const dispatched = await Promise.all(
    opts.runners.map(async (runner) => {
      const tag = `${opts.pairId}:${runner}`
      const res = await api.dispatchWorkflow(opts.workflow, opts.ref, {
        runner,
        sha: opts.sha,
        token: tag,
      })
      if (res.runId) {
        return {
          runner,
          tag,
          runId: res.runId,
          htmlUrl:
            res.htmlUrl ??
            `https://github.com/${repo}/actions/runs/${String(res.runId)}`,
        }
      }
      const discovered = await discoverDispatchedRun(
        api,
        opts.workflow,
        tag,
        Date.now() + DISCOVER_TIMEOUT_MS,
      )
      return {
        runner,
        tag,
        runId: discovered.id,
        htmlUrl: discovered.html_url,
      }
    }),
  )

  for (const d of dispatched) {
    console.log(`  - ${d.runner}: run #${String(d.runId)} (${d.htmlUrl})`)
  }

  let cancellingAll = false
  const cancelAllChildren = async (reason = 'parent cancelled') => {
    if (cancellingAll) return
    cancellingAll = true
    console.log(
      `[darwin-hedge] ${reason}; cancelling dispatched macOS child runs...`,
    )
    await Promise.all(dispatched.map((d) => api.cancelRun(d.runId)))
  }
  const onSignal = (sig: NodeJS.Signals) => {
    void cancelAllChildren('parent cancelled').finally(() => {
      process.exit(sig === 'SIGINT' ? 130 : 143)
    })
  }
  process.on('SIGTERM', onSignal)
  process.on('SIGINT', onSignal)

  // Phase 1: Race for first runner acquisition; immediately cancel the loser.
  const raceDeadline = Date.now() + RACE_TIMEOUT_MS
  let winner: CandidateSnapshot | null = null
  let losers: readonly CandidateSnapshot[] = []
  let consecutiveRaceErrors = 0

  try {
    while (Date.now() < raceDeadline) {
      const allowNotFound =
        Date.now() - startedAtMs < POST_DISPATCH_PROPAGATION_MS
      let snapshots: CandidateSnapshot[]
      try {
        snapshots = await Promise.all(
          dispatched.map((d) =>
            snapshotCandidate(api, d.runner, d.runId, d.htmlUrl, {
              allowNotFound,
            }),
          ),
        )
        consecutiveRaceErrors = 0
      } catch (err) {
        if (
          isTransientPollError(err, { allowNotFound }) &&
          consecutiveRaceErrors < MAX_CONSECUTIVE_POLL_ERRORS
        ) {
          consecutiveRaceErrors += 1
          console.warn(
            `[darwin-hedge] transient race poll error (${String(consecutiveRaceErrors)}/${String(MAX_CONSECUTIVE_POLL_ERRORS)}): ${err instanceof Error ? err.message : String(err)}`,
          )
          await delay(POLL_RACE_MS)
          continue
        }
        throw err
      }
      const decision = evaluateRace(snapshots, opts.runners)
      if (decision.kind === 'winner') {
        winner = decision.winner
        losers = decision.losers
        break
      }
      if (decision.kind === 'all_dead') {
        throw new Error(decision.detail)
      }
      const statusLine = snapshots
        .map(
          (s) =>
            `${s.runner}=${s.job?.status ?? s.run.status ?? 'unknown'}(runner=${s.job?.runner_name ?? 'pending'})`,
        )
        .join(' | ')
      console.log(`[darwin-hedge] waiting for acquisition: ${statusLine}`)
      await delay(POLL_RACE_MS)
    }

    if (!winner) {
      await cancelAllChildren('race timed out')
      throw new Error('Timed out waiting for any macOS runner pool to acquire.')
    }
  } catch (err) {
    if (!winner) {
      await cancelAllChildren('fatal race error')
    }
    throw err
  }

  const acquireSec = Math.max(0, Math.round((Date.now() - startedAtMs) / 1000))
  console.log(
    `::notice::macOS hedge winner: ${winner.runner} (acquired in ${String(acquireSec)}s) — ${winner.htmlUrl}`,
  )
  await Promise.all(
    losers.map(async (loser) => {
      console.log(
        `[darwin-hedge] cancelling slower candidate ${loser.runner} (run #${String(loser.runId)})`,
      )
      await api.cancelRun(loser.runId)
    }),
  )

  // Phase 2: Wait for the winning run to finish.
  const winnerDeadline = Date.now() + WINNER_TIMEOUT_MS
  let finalRun = winner.run
  let consecutiveRunErrors = 0
  while (finalRun.status !== 'completed') {
    if (Date.now() >= winnerDeadline) {
      await api.cancelRun(winner.runId)
      throw new Error(
        `Timed out waiting for winning macOS run #${String(winner.runId)} (${winner.runner})`,
      )
    }
    await delay(POLL_RUN_MS)
    try {
      finalRun = await api.getRun(winner.runId)
      consecutiveRunErrors = 0
    } catch (err) {
      if (
        isTransientPollError(err) &&
        consecutiveRunErrors < MAX_CONSECUTIVE_POLL_ERRORS
      ) {
        consecutiveRunErrors += 1
        console.warn(
          `[darwin-hedge] transient poll error for winner #${String(winner.runId)} (${String(consecutiveRunErrors)}/${String(MAX_CONSECUTIVE_POLL_ERRORS)}): ${err instanceof Error ? err.message : String(err)}`,
        )
        continue
      }
      await api.cancelRun(winner.runId)
      throw err
    }
  }

  let finalJobs: readonly WorkflowJobRecord[] = []
  try {
    finalJobs = await api.getRunJobs(winner.runId)
  } catch (err) {
    console.warn(
      `[darwin-hedge] warning: could not fetch final jobs for #${String(winner.runId)}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  const failedSteps = finalJobs.flatMap((j) =>
    (j.steps ?? [])
      .filter((st) => st.conclusion === 'failure')
      .map((st) => `${j.name} / ${st.name}`),
  )

  await writeGithubOutput({
    winning_run_id: String(winner.runId),
    winning_runner: winner.runner,
    winning_url: winner.htmlUrl,
    acquire_seconds: String(acquireSec),
  })

  const streak = opts.advise
    ? await maybeFileAdvisorIssue(
        api,
        ['darwin-ci-worker.yml', 'darwin-release-worker.yml'],
        opts.streakThreshold,
        opts.minDays,
      )
    : null

  const loserSummary = losers
    .map(
      (l) =>
        `\`${l.runner}\` ([run #${String(l.runId)}](${l.htmlUrl}), cancelled)`,
    )
    .join(', ')
  const summaryLines = [
    `### macOS Runner Hedge (${opts.mode})`,
    '',
    `- **Winner:** \`${winner.runner}\` — acquired in **${String(acquireSec)}s** ([run #${String(winner.runId)}](${winner.htmlUrl}))`,
    `- **Result:** \`${finalRun.conclusion ?? 'unknown'}\``,
    `- **Cancelled sibling:** ${loserSummary || 'none'}`,
  ]
  if (streak?.leader) {
    summaryLines.push(
      `- **Reliability streak:** \`${streak.leader}\` won **${String(streak.consecutiveWins)}/${String(streak.threshold)}** consecutive pairs across **${streak.spanDays.toFixed(1)}d** (advisor issue opens at ${String(streak.threshold)} wins over ≥${String(streak.minDays)}d)`,
    )
  }
  if (failedSteps.length > 0) {
    summaryLines.push(`- **Failed steps:** ${failedSteps.join(', ')}`)
  }
  await writeStepSummary(summaryLines.join('\n'))

  if (finalRun.conclusion !== 'success') {
    const stepNote =
      failedSteps.length > 0 ? ` (failed: ${failedSteps.join(', ')})` : ''
    throw new Error(
      `Winning macOS run #${String(winner.runId)} on ${winner.runner} ended with "${finalRun.conclusion ?? 'unknown'}"${stepNote}. Inspect logs: ${winner.htmlUrl}`,
    )
  }

  console.log(
    `[darwin-hedge] winner ${winner.runner} (run #${String(winner.runId)}) succeeded.`,
  )
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])

if (isEntrypoint) {
  await main()
}
