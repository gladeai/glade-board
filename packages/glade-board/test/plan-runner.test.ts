import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  automationChannel,
  gladePlanProtocol,
} from '@gladeai/glade-board-protocol/plan'
import { reduceProtocolThread } from '@gladeai/glade-board-protocol/protocol'
import { detectDelegatedWorkerFence } from '../src/mcp.ts'
import {
  parseAutomationToml,
  type DiscoveredAutomation,
} from '../src/plan-config.ts'
import {
  computeNextCronTickMs,
  evaluateMissedWindow,
  listCronTicksInRange,
  parseCronExpression,
} from '../src/plan-cron.ts'
import {
  acquireBoardAutomationLock,
  acquireLocalAutomationLock,
  checkUsageGate,
  claimProposalExecutionOnce,
  compileHostNarrowedHarnessArgs,
  computeProposalHydrationHint,
  executeAutomationRun,
  finalizeProposalExecutionClaim,
  loadAuthRequiredRecords,
  LocalProposalNonceStore,
  recordUsageEntry,
  releaseLocalAutomationLock,
  resolveEffectiveAutomationPolicy,
  runPlanSchedulerTick,
  saveSchedulerWatermark,
  sweepAutomationClaims,
  ToolCallLoopBreaker,
  toProtocolBoardMessage,
  validateBrowserOriginAutomation,
  verifyProposalPreflight,
  WallClockWakeDetector,
} from '../src/plan-runner.ts'
import {
  loadResourceManifest,
  markResourceTransferPending,
  registerProvisionalResource,
} from '../src/resources.ts'
import { sanitizedAutomationEnv } from '../src/subprocess.ts'
import type { TargetsConfig } from '../src/targets.ts'
import { httpBoard } from './http-board.ts'

async function makeApprovedAutomation(
  toml: string,
  opts: {
    readonly dir: string
    readonly source?: 'local' | 'repository'
    readonly slug?: string
  },
): Promise<DiscoveredAutomation> {
  const slug = opts.slug ?? 'nightly-audit'
  const filePath = join(opts.dir, `${slug}.toml`)
  await writeFile(filePath, toml)
  const definition = await parseAutomationToml(toml, {
    source: opts.source ?? 'local',
    filePath,
    repoRoot: opts.dir,
  })
  return {
    definition,
    approvalState: 'approved',
    enabled: true,
    attentionTier: 'standing-discovered',
    template: {
      templateId: definition.templateId,
      machineId: 'mac:test',
      slug: definition.slug,
      title: definition.title,
      project: definition.project,
      source: definition.source,
      coordination: definition.coordination,
      enabled: true,
      state: 'approved',
      stateSeq: 1,
      definitionDigest: definition.definitionDigest,
      scheduleSummary: `${definition.schedule.cron} (${definition.schedule.timezone})`,
      access: definition.access,
      enforcement: definition.enforcement,
      capabilities: {
        canRunNow: true,
        canToggleEnabled: true,
        canApproveLocally: true,
        canEditScheduleInUi: false,
      },
      updatedAt: '2026-12-28T15:00:00Z',
    },
  }
}

describe('plan-cron (RFC 0011 Slice 1b DST-aware IANA cron & missed_window)', () => {
  it('handles US spring-forward gap without double-firing and fall-back repeated hour exactly once', () => {
    // 2026-03-08 in America/Los_Angeles: clocks spring forward 01:59 PST -> 03:00 PDT.
    // 02:30 local never exists on 2026-03-08.
    const springTicks = listCronTicksInRange({
      cron: '30 2 * * *',
      timeZone: 'America/Los_Angeles',
      afterMs: Date.parse('2026-03-08T08:00:00Z'), // 00:00 PST
      upToMs: Date.parse('2026-03-08T13:00:00Z'), // 06:00 PDT
    })
    assert.deepEqual(springTicks, [])

    // 2026-11-01 in America/Los_Angeles: 01:00..01:59 occurs TWICE (PDT = UTC-7, then PST = UTC-8).
    // 01:30 PDT = 08:30Z, 01:30 PST = 09:30Z. Must fire ONCE at 08:30Z!
    const fallTicks = listCronTicksInRange({
      cron: '30 1 * * *',
      timeZone: 'America/Los_Angeles',
      afterMs: Date.parse('2026-11-01T07:00:00Z'),
      upToMs: Date.parse('2026-11-01T11:00:00Z'),
    })
    assert.deepEqual(fallTicks, [Date.parse('2026-11-01T08:30:00Z')])

    // Even if a scan begins at 08:45Z (between first and second 01:30), second 01:30 MUST NOT fire.
    const midFallTicks = listCronTicksInRange({
      cron: '30 1 * * *',
      timeZone: 'America/Los_Angeles',
      afterMs: Date.parse('2026-11-01T08:45:00Z'),
      upToMs: Date.parse('2026-11-01T11:00:00Z'),
    })
    assert.deepEqual(midFallTicks, [])

    // Next tick after 08:45Z is the next day's 01:30 PST (2026-11-02T09:30:00Z).
    const nextAfterFall = computeNextCronTickMs({
      cron: '30 1 * * *',
      timeZone: 'America/Los_Angeles',
      afterMs: Date.parse('2026-11-01T08:45:00Z'),
    })
    assert.equal(nextAfterFall, Date.parse('2026-11-02T09:30:00Z'))

    // Regression: month-boundary jumps must never overshoot 00:00 of the 1st (UTC & non-integer TZ).
    assert.equal(
      computeNextCronTickMs({
        cron: '0 0 1 2 *',
        timeZone: 'UTC',
        afterMs: Date.parse('2026-01-31T23:10:00Z'),
      }),
      Date.parse('2026-02-01T00:00:00Z'),
    )
    assert.equal(
      computeNextCronTickMs({
        cron: '15 0 1 3 *',
        timeZone: 'Asia/Kolkata',
        afterMs: Date.parse('2026-02-28T17:50:00Z'),
      }),
      Date.parse('2026-02-28T18:45:00Z'),
    )
    // Regression: non-hour-aligned DST spring-forward (Pacific/Chatham 02:45 +12:45 -> 03:45 +13:45).
    assert.equal(
      computeNextCronTickMs({
        cron: '45 3 * * *',
        timeZone: 'Pacific/Chatham',
        afterMs: Date.parse('2026-09-26T13:15:00Z'),
      }),
      Date.parse('2026-09-26T14:00:00Z'),
    )
  })

  it('coalesces multiple missed ticks into at most one wake run inside missedWindowMs and skips outside', () => {
    // Hourly cron at :00 UTC; laptop sleeps from 07:30Z to 11:20Z (missed 08:00, 09:00, 10:00, 11:00).
    const coalesced = evaluateMissedWindow({
      cron: '0 * * * *',
      timeZone: 'UTC',
      lastEvaluatedAtMs: Date.parse('2026-12-28T07:30:00Z'),
      nowMs: Date.parse('2026-12-28T11:20:00Z'),
      missedWindowMs: 2 * 3_600_000, // 2h -> latest tick 11:00Z is 20m ago => fire ONCE!
    })
    assert.equal(coalesced.action, 'fire')
    if (coalesced.action === 'fire') {
      assert.equal(coalesced.disposition, 'coalesced-wake')
      assert.equal(coalesced.scheduledAtMs, Date.parse('2026-12-28T11:00:00Z'))
      assert.equal(coalesced.missedCount, 4)
    }

    // Regression: >1024 ticks in sleep window (every-minute job asleep 24h) MUST find the true latest tick!
    const longSleep = evaluateMissedWindow({
      cron: '* * * * *',
      timeZone: 'UTC',
      lastEvaluatedAtMs: Date.parse('2026-12-27T00:00:00Z'),
      nowMs: Date.parse('2026-12-28T00:00:30Z'),
      missedWindowMs: 2 * 3_600_000,
    })
    assert.equal(longSleep.action, 'fire')
    if (longSleep.action === 'fire') {
      assert.equal(longSleep.disposition, 'on-time')
      assert.equal(longSleep.scheduledAtMs, Date.parse('2026-12-28T00:00:00Z'))
      assert.equal(longSleep.missedCount, 1439)
    }

    // Regression: waking right on a tick (09:00:05) fires on-time even when missed_window = "skip" (0ms).
    const onTimeAfterSleep = evaluateMissedWindow({
      cron: '0 * * * *',
      timeZone: 'UTC',
      lastEvaluatedAtMs: Date.parse('2026-12-28T07:00:00Z'),
      nowMs: Date.parse('2026-12-28T09:00:05Z'),
      missedWindowMs: 0,
    })
    assert.equal(onTimeAfterSleep.action, 'fire')
    if (onTimeAfterSleep.action === 'fire') {
      assert.equal(onTimeAfterSleep.disposition, 'on-time')
      assert.equal(onTimeAfterSleep.missedCount, 1)
    }

    // With missed_window = "skip" (0ms), waking 20m late skips cleanly.
    const skipped = evaluateMissedWindow({
      cron: '0 * * * *',
      timeZone: 'UTC',
      lastEvaluatedAtMs: Date.parse('2026-12-28T07:30:00Z'),
      nowMs: Date.parse('2026-12-28T11:20:00Z'),
      missedWindowMs: 0,
    })
    assert.equal(skipped.action, 'skip')
    if (skipped.action === 'skip') {
      assert.equal(skipped.disposition, 'skipped-outside-window')
    }

    // Invalid cron and invalid IANA zone fail closed.
    assert.throws(() => parseCronExpression('0 7 * *'), /exactly 5 fields/)
    assert.throws(
      () =>
        computeNextCronTickMs({
          cron: '0 7 * * *',
          timeZone: 'Mars/Olympus_Mons',
          afterMs: Date.now(),
        }),
      /Invalid IANA timezone/,
    )
  })
})

describe('plan-runner (RFC 0011 Slice 1b env, fence, enforcement, locks, sweep, proposals)', () => {
  it('scrubs ambient tokens in sanitizedAutomationEnv, triggers MCP fence, and supports pendingProposalId transfer', async () => {
    const clean = sanitizedAutomationEnv({
      baseEnv: {
        PATH: '/usr/bin',
        GH_TOKEN: 'ghp_secret',
        AWS_SECRET_ACCESS_KEY: 'aws_secret',
        NPM_TOKEN: 'npm_secret',
        VERCEL_TOKEN: 'vercel_secret',
        BOARD_TOKEN: 'board_secret',
        OPENAI_API_KEY: 'sk-secret',
        CUSTOM_SAFE: 'keep-me',
        EXPLICIT_CRED: 'keep-explicit',
      },
      preserveKeys: ['EXPLICIT_CRED'],
    })
    assert.equal(clean.PATH, '/usr/bin')
    assert.equal(clean.CUSTOM_SAFE, 'keep-me')
    assert.equal(clean.EXPLICIT_CRED, 'keep-explicit')
    assert.equal(clean.GH_TOKEN, undefined)
    assert.equal(clean.AWS_SECRET_ACCESS_KEY, undefined)
    assert.equal(clean.NPM_TOKEN, undefined)
    assert.equal(clean.VERCEL_TOKEN, undefined)
    assert.equal(clean.BOARD_TOKEN, undefined)
    assert.equal(clean.OPENAI_API_KEY, undefined)
    assert.equal(clean.GLADE_AUTOMATION_RUN, '1')
    assert.equal(clean.GLADE_ORIGIN_KIND, 'automation')

    // Multi-signal anti-recursion fence detects GLADE_AUTOMATION_RUN=1.
    const fence = detectDelegatedWorkerFence({
      env: { GLADE_AUTOMATION_RUN: '1' },
      cwd: '/tmp',
      hasGladeWorkerAncestor: false,
    })
    assert.equal(fence.fenced, true)
    assert.ok(fence.signals.includes('env'))

    // markResourceTransferPending supports `{ pendingProposalId }`.
    const dir = await mkdtemp(join(tmpdir(), 'glade-res-prop-'))
    try {
      await registerProvisionalResource(dir, {
        resourceId: 'res_auto_1',
        backend: 'claude',
        targetKind: 'colleague',
        targetName: 'work-claude',
        projectName: 'acme/web',
        workspaceMode: 'worktree',
        ownedPath: dir,
        referencedRunDirs: [],
        hostHandle: { runDir: join(dir, 'run1') },
        threadId: 'thr_1',
        assignmentId: 'asg_1',
        attemptId: 'att_1',
      })
      const updated = await markResourceTransferPending(
        dir,
        'res_auto_1',
        1,
        { pendingProposalId: 'prop_abc123' },
        '2026-12-28T15:00:00Z',
      )
      assert.ok(updated)
      assert.equal(updated.owner.leaseState, 'transfer_pending')
      assert.equal(updated.owner.pendingProposalId, 'prop_abc123')
      assert.equal(updated.owner.pendingSuccessorAssignmentId, undefined)
      const reloaded = await loadResourceManifest(dir, 'res_auto_1')
      assert.equal(reloaded?.owner.pendingProposalId, 'prop_abc123')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('compiles host-narrowed harness flags fail-closed, clamps policy against machine [plans], and validates browser-origin grants', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-plan-enf-'))
    try {
      const auto = await makeApprovedAutomation(
        `
schema = 1
slug = "audit-ro"
project = "acme/web"

[schedule]
cron = "0 7 * * 1-5"
timezone = "UTC"

[policy]
interactive_approval = "deny"
max_turns = 50
max_budget_usd = 25.0

[enforcement]
tier = "host-narrowed"
colleague = "work-claude"
workspace_mode = "none"
allowed_tools = ["Read", "Grep"]

[access]
workspace = "read-only"
network = "read-only-egress"
credentials = []

[agent]
prompt = "Audit."
`,
        { dir, slug: 'audit-ro' },
      )

      // Machine [plans] caps tighten (never raise) per-automation policy.
      const policy = resolveEffectiveAutomationPolicy(auto.definition, {
        maxTurnsPerRun: 12,
        maxBudgetUsdPerRun: 2.0,
        maxRepeatedToolCalls: 3,
      })
      assert.equal(policy.maxTurns, 12)
      assert.equal(policy.maxBudgetUsd, 2.0)
      assert.equal(policy.maxRepeatedToolCalls, 3)

      // Claude compiles --background-tasks disabled, --max-turns, --max-budget-usd, --tools (base names), --allowed-tools (full rules).
      const claude = compileHostNarrowedHarnessArgs(
        auto.definition,
        { kind: 'colleague', name: 'work-claude', backend: 'claude' },
        policy,
      )
      assert.deepEqual(claude.args, [
        '--background-tasks',
        'disabled',
        '--max-turns',
        '12',
        '--max-budget-usd',
        '2',
        '--tools',
        'Read,Grep',
        '--allowed-tools',
        'Read,Grep',
      ])

      // Regression: Claude scoped Bash(...) strips (...) for --tools, preserves full pattern for --allowed-tools.
      const scopedClaudeAuto = await makeApprovedAutomation(
        `
schema = 1
slug = "scoped-ro"
project = "acme/web"

[schedule]
cron = "0 7 * * 1-5"
timezone = "UTC"

[enforcement]
tier = "host-narrowed"
colleague = "work-claude"
workspace_mode = "none"
allowed_tools = ["Read", "Bash(git status)"]

[access]
workspace = "read-only"
network = "read-only-egress"
credentials = []

[agent]
prompt = "Status."
`,
        { dir, slug: 'scoped-ro' },
      )
      const scopedClaude = compileHostNarrowedHarnessArgs(
        scopedClaudeAuto.definition,
        { kind: 'colleague', name: 'work-claude', backend: 'claude' },
        policy,
      )
      assert.ok(scopedClaude.args.includes('Read,Bash'))
      assert.ok(scopedClaude.args.includes('Read,Bash(git status)'))

      // Regression: Claude Code matches path-scoped Write tool calls against `Edit(<pattern>)`
      // in `--allowedTools`, while `--tools` must still enable `Write`.
      const scopedWriteAuto = await makeApprovedAutomation(
        `
schema = 1
slug = "scoped-write"
project = "acme/web"

[schedule]
cron = "0 7 * * 1-5"
timezone = "UTC"

[enforcement]
tier = "host-narrowed"
colleague = "work-claude"
workspace_mode = "required"
allowed_tools = ["Read(scratch/in.json)", "Write(scratch/out.json)"]

[access]
workspace = "repo-write"
network = "none"
credentials = []

[agent]
prompt = "Write output."
`,
        { dir, slug: 'scoped-write' },
      )
      const scopedWrite = compileHostNarrowedHarnessArgs(
        scopedWriteAuto.definition,
        { kind: 'colleague', name: 'work-claude', backend: 'claude' },
        policy,
      )
      const toolsIdx = scopedWrite.args.indexOf('--tools')
      const allowedIdx = scopedWrite.args.indexOf('--allowed-tools')
      assert.equal(scopedWrite.args[toolsIdx + 1], 'Read,Write')
      assert.equal(
        scopedWrite.args[allowedIdx + 1],
        'Read(scratch/in.json),Edit(scratch/out.json)',
      )

      // Regression: Codex refuses allowed_tools fail-closed; without allowed_tools compiles --sandbox read-only.
      assert.throws(
        () =>
          compileHostNarrowedHarnessArgs(
            auto.definition,
            { kind: 'colleague', name: 'work-codex', backend: 'codex' },
            policy,
          ),
        /does not support per-tool allowed_tools/,
      )
      const plainRoAuto = await makeApprovedAutomation(
        `
schema = 1
slug = "plain-ro"
project = "acme/web"

[schedule]
cron = "0 7 * * 1-5"
timezone = "UTC"

[enforcement]
tier = "host-narrowed"
colleague = "work-codex"
workspace_mode = "none"

[access]
workspace = "read-only"
network = "read-only-egress"
credentials = []

[agent]
prompt = "Read."
`,
        { dir, slug: 'plain-ro' },
      )
      // Claude read-only with omitted allowed_tools defaults explicitly to Read,Grep,Glob (never Write).
      const claudeDefaultRo = compileHostNarrowedHarnessArgs(
        plainRoAuto.definition,
        { kind: 'colleague', name: 'work-claude', backend: 'claude' },
        policy,
      )
      assert.ok(claudeDefaultRo.args.includes('Read,Grep,Glob'))

      const codex = compileHostNarrowedHarnessArgs(
        plainRoAuto.definition,
        { kind: 'colleague', name: 'work-codex', backend: 'codex' },
        policy,
      )
      assert.deepEqual(codex.args, ['--sandbox', 'read-only'])

      // AHP refuses both interactive (default) and read-only autoApprove fail-closed.
      assert.throws(
        () =>
          compileHostNarrowedHarnessArgs(
            plainRoAuto.definition,
            {
              kind: 'colleague',
              name: 'work-ahp',
              backend: 'ahp',
              autoApprove: 'default',
            },
            policy,
          ),
        /cannot suppress interactive prompts/,
      )
      assert.throws(
        () =>
          compileHostNarrowedHarnessArgs(
            plainRoAuto.definition,
            {
              kind: 'colleague',
              name: 'work-ahp',
              backend: 'ahp',
              autoApprove: 'autoApprove',
            },
            policy,
          ),
        /autoApprove cannot enforce workspace="read-only"/,
      )

      // Google refuses unsupported allowed_tools fail-closed, and compiles --tool-permission strict when omitted.
      assert.throws(
        () =>
          compileHostNarrowedHarnessArgs(
            auto.definition,
            { kind: 'colleague', name: 'work-google', backend: 'google' },
            policy,
          ),
        /does not support per-tool allowed_tools/,
      )
      const googleAuto = await makeApprovedAutomation(
        `
schema = 1
slug = "google-ro"
project = "acme/web"

[schedule]
cron = "0 7 * * 1-5"
timezone = "UTC"

[enforcement]
tier = "host-narrowed"
colleague = "work-google"
workspace_mode = "none"

[access]
workspace = "read-only"
network = "read-only-egress"
credentials = []

[agent]
prompt = "Read status."
`,
        { dir, slug: 'google-ro' },
      )
      const googleArgs = compileHostNarrowedHarnessArgs(
        googleAuto.definition,
        { kind: 'colleague', name: 'work-google', backend: 'google' },
        policy,
      )
      assert.deepEqual(googleArgs.args, ['--tool-permission', 'strict'])

      // browser-origin requires matching standing grant and forces interactiveHandoff='deny' on unattended runs.
      const browserAuto = await makeApprovedAutomation(
        `
schema = 1
slug = "gmail-check"
project = "personal/daily"

[schedule]
cron = "30 7 * * 1-5"
timezone = "America/Los_Angeles"

[enforcement]
tier = "browser-origin"
persona = "work"
allowed_origins = ["https://mail.google.com"]
interactive_handoff = "allow-interactive-only"

[access]
workspace = "none"
network = "scoped-egress"
credentials = []

[agent]
prompt = "Check inbox."
`,
        { dir, slug: 'gmail-check' },
      )
      const targetsWithGrant: TargetsConfig = {
        desktop: {
          mode: 'browser',
          confirmation: 'local-only',
          defaultGrantTtlSeconds: 900,
          profileRoot: 'desktop-profiles',
          extraDeniedOrigins: [],
          profileRules: [],
          standingGrants: [
            {
              id: 'grant_work_mail',
              project: 'personal/daily',
              profile: 'work',
              surface: 'browser-origin',
              profileTier: 'dedicated',
              allowedOrigins: ['https://mail.google.com'],
            },
          ],
        },
        targets: [],
        aliases: [],
        projects: [],
      }
      const unattended = validateBrowserOriginAutomation(
        browserAuto.definition,
        targetsWithGrant,
        { interactive: false },
      )
      assert.equal(unattended.interactiveHandoff, 'deny')
      const manual = validateBrowserOriginAutomation(
        browserAuto.definition,
        targetsWithGrant,
        { interactive: true },
      )
      assert.equal(manual.interactiveHandoff, 'allow-interactive-only')

      // Missing standing grant fails closed, and extra_denied_origins blocks even matching grants.
      assert.throws(
        () =>
          validateBrowserOriginAutomation(browserAuto.definition, {
            ...targetsWithGrant,
            desktop: { ...targetsWithGrant.desktop!, standingGrants: [] },
          }),
        /No matching dedicated \[desktop\.standing_grants\]/,
      )
      assert.throws(
        () =>
          validateBrowserOriginAutomation(browserAuto.definition, {
            ...targetsWithGrant,
            desktop: {
              ...targetsWithGrant.desktop!,
              extraDeniedOrigins: ['https://mail.google.com'],
            },
          }),
        /denied by desktop policy/,
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('runs pre_steps with skip_agent_if_exit_zero, enforces UsageGate, loop breaker, auth_required backoff, and immediate worktree cleanup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-plan-run-'))
    try {
      const rootDir = join(dir, 'state')
      const nonceStore = new LocalProposalNonceStore()
      const targetsConfig: TargetsConfig = {
        plans: {
          dailyBudgetUsdPerAutomation: 1.0,
          maxRepeatedToolCalls: 2,
        },
        targets: [
          { kind: 'colleague', name: 'work-claude', backend: 'claude' },
        ],
        aliases: [],
        projects: [],
      }

      // 1. pre_steps skip_agent_if_exit_zero short-circuits with ZERO agent invocation and disposes worktree immediately.
      const skipAuto = await makeApprovedAutomation(
        `
schema = 1
slug = "quiet-check"
project = "acme/web"

[schedule]
cron = "0 7 * * 1-5"
timezone = "UTC"

[enforcement]
tier = "host-narrowed"
colleague = "work-claude"
workspace_mode = "worktree"

[access]
workspace = "worktree-write"
network = "read-only-egress"
credentials = []

[[pre_steps]]
id = "check-env"
command = ["node", "-e", "if (process.env.GLADE_AUTOMATION_RUN !== '1') process.exit(2); process.exit(0)"]
skip_agent_if_exit_zero = true

[agent]
prompt = "Should not run."
`,
        { dir, slug: 'quiet-check' },
      )
      let agentCalled = 0
      let disposedCount = 0
      const skipRes = await executeAutomationRun({
        automation: skipAuto,
        targetsConfig,
        rootDir,
        machineId: 'mac:test',
        triggerKind: 'manual',
        triggerKey: 'manual:1',
        nonceStore,
        prepareWorktree: async () => ({
          worktreeDir: dir,
          dispose: async () => {
            disposedCount += 1
          },
        }),
        agentExecutor: async () => {
          agentCalled += 1
          return { status: 'ok', summary: 'ran' }
        },
      })
      assert.equal(skipRes.status, 'ok')
      assert.equal(skipRes.skippedAgent, true)
      assert.equal(agentCalled, 0)
      assert.equal(disposedCount, 1)
      assert.equal(skipRes.worktreeDisposedImmediately, true)

      // 2. Repeated auth_required failures collapse per (slug, authScope) with backoff and clear on ok.
      const t0 = Date.parse('2026-12-28T15:00:00Z')
      const authAuto = await makeApprovedAutomation(
        `
schema = 1
slug = "sso-check"
project = "acme/web"

[schedule]
cron = "0 * * * *"
timezone = "UTC"

[enforcement]
tier = "host-narrowed"
colleague = "work-claude"
workspace_mode = "none"

[access]
workspace = "none"
network = "read-only-egress"
credentials = []

[agent]
prompt = "Check."
`,
        { dir, slug: 'sso-check' },
      )
      const auth1 = await executeAutomationRun({
        automation: authAuto,
        targetsConfig,
        rootDir,
        machineId: 'mac:test',
        triggerKind: 'manual',
        triggerKey: 'manual:auth1',
        nonceStore,
        now: () => t0,
        agentExecutor: async () => ({
          status: 'failed',
          summary: 'SSO expired',
          errorMessage: 'SSO expired: sign in required',
        }),
      })
      assert.equal(auth1.status, 'auth_required')
      assert.equal(auth1.authRequired?.shouldNotify, true)
      assert.equal(auth1.authRequired?.record.failureCount, 1)

      // Second failure 5 minutes later collapses into same record and suppresses notification!
      const auth2 = await executeAutomationRun({
        automation: authAuto,
        targetsConfig,
        rootDir,
        machineId: 'mac:test',
        triggerKind: 'manual',
        triggerKey: 'manual:auth2',
        nonceStore,
        now: () => t0 + 5 * 60_000,
        agentExecutor: async () => ({
          status: 'auth_required',
          summary: 'Still logged out',
        }),
      })
      assert.equal(auth2.status, 'auth_required')
      assert.equal(auth2.authRequired?.shouldNotify, false)
      assert.equal(auth2.authRequired?.record.failureCount, 2)
      assert.equal((await loadAuthRequiredRecords(rootDir)).length, 1)

      // Loop breaker trips on repeated tool call => marks run degraded.
      const breaker = new ToolCallLoopBreaker(2)
      assert.equal(
        breaker.record('read_file', '{"path":"a.ts"}').tripped,
        false,
      )
      assert.equal(breaker.record('read_file', '{"path":"a.ts"}').tripped, true)

      // UsageGate blocks once daily spend cap is reached.
      await recordUsageEntry({
        rootDir,
        slug: 'sso-check',
        runId: 'run_spend',
        usage: { costUsd: 1.25, inputTokens: 1000, outputTokens: 200 },
        recordedAt: new Date(t0).toISOString(),
      })
      const gateRes = await checkUsageGate({
        rootDir,
        slug: 'sso-check',
        machinePlans: targetsConfig.plans,
        nowMs: t0 + 60_000,
      })
      assert.equal(gateRes.allowed, false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('enforces local/Board overlap locks, offline fail-closed, and dedicated sweepAutomationClaims over @vercel/board', async (t) => {
    const { client: board } = await httpBoard(t)
    const dir = await mkdtemp(join(tmpdir(), 'glade-plan-locks-'))
    try {
      const rootDir = join(dir, 'state')
      const nowIso = '2026-12-28T15:00:00Z'

      // Local lockfile rejects concurrent overlap.
      const l1 = await acquireLocalAutomationLock(
        rootDir,
        'morning-brief',
        'run_a',
        nowIso,
      )
      assert.equal(l1.acquired, true)
      const l2 = await acquireLocalAutomationLock(
        rootDir,
        'morning-brief',
        'run_b',
        nowIso,
      )
      assert.equal(l2.acquired, false)
      if (l1.acquired) await releaseLocalAutomationLock(l1.lock)

      // Board lock fails closed offline (`board: null`).
      const offline = await acquireBoardAutomationLock({
        board: null,
        rootDir,
        slug: 'nightly-audit',
        runId: 'run_off',
        templateId: 'tpl:repository:nightly-audit',
        definitionDigest: 'a'.repeat(64),
        machineId: 'mac:test',
        nowIso,
      })
      assert.equal(offline.status, 'board_unreachable')

      // Board lock uses ONE singleton task across concurrent peers: racing two peers
      // on the same slug MUST result in exactly 1 acquired and 1 overlap!
      const [r1, r2] = await Promise.all([
        acquireBoardAutomationLock({
          board,
          rootDir,
          slug: 'nightly-audit',
          runId: 'run_orphan',
          templateId: 'tpl:repository:nightly-audit',
          definitionDigest: 'a'.repeat(64),
          machineId: 'mac:test',
          nowIso,
        }),
        acquireBoardAutomationLock({
          board,
          rootDir,
          slug: 'nightly-audit',
          runId: 'run_peer_race',
          templateId: 'tpl:repository:nightly-audit',
          definitionDigest: 'a'.repeat(64),
          machineId: 'win:peer',
          nowIso,
        }),
      ])
      const acquired = [r1, r2].filter((r) => r.status === 'acquired')
      const overlapped = [r1, r2].filter((r) => r.status === 'overlap')
      assert.equal(acquired.length, 1)
      assert.equal(overlapped.length, 1)
      const winningRunId =
        acquired[0]!.status === 'acquired' ? acquired[0]!.lock.claim.runId : ''

      // Simulate crash without releasing: sweepAutomationClaims must record failed (replay: never) & release back to ready!
      const swept = await sweepAutomationClaims({
        board,
        rootDir,
        nowIso: '2026-12-28T15:10:00Z',
      })
      assert.equal(swept.swept, 1)
      assert.equal(swept.recordedFailed, 1)
      assert.deepEqual(swept.errors, [])

      const page = await board
        .channel(automationChannel('nightly-audit'))
        .messages({ limit: 50 })
      const protoMsgs = page.messages.map(toProtocolBoardMessage)
      const reduced = reduceProtocolThread(gladePlanProtocol, {
        root: protoMsgs[0]!,
        replies: protoMsgs.slice(1),
      })
      assert.equal(
        reduced.state.latestRunById[winningRunId]?.data.status,
        'failed',
      )

      // After sweep released the singleton task, the next tick can acquire the exact same task ID cleanly.
      const reacquired = await acquireBoardAutomationLock({
        board,
        rootDir,
        slug: 'nightly-audit',
        runId: 'run_next',
        templateId: 'tpl:repository:nightly-audit',
        definitionDigest: 'a'.repeat(64),
        machineId: 'mac:test',
        nowIso: '2026-12-28T15:20:00Z',
      })
      assert.equal(reacquired.status, 'acquired')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('broker-verifies proposal-candidate.json, retains warm worktree 24h vs 7d TTL, runs fresh preflight, and enforces at-most-once execution', async (t) => {
    const { client: board } = await httpBoard(t)
    const dir = await mkdtemp(join(tmpdir(), 'glade-plan-prop-'))
    try {
      const rootDir = join(dir, 'state')
      const repoDir = join(dir, 'repo')
      await mkdir(repoDir, { recursive: true })
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], {
        cwd: repoDir,
      })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
      await writeFile(
        join(repoDir, 'package.json'),
        '{"name":"demo","version":"1.0.0"}\n',
      )
      execFileSync('git', ['add', '.'], { cwd: repoDir })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
      const head1 = execFileSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoDir,
        encoding: 'utf8',
      }).trim()

      // Register a warm worktree resource manifest
      const worktreeDir = join(dir, 'wt1')
      await mkdir(worktreeDir, { recursive: true })
      await registerProvisionalResource(rootDir, {
        resourceId: 'res_wt_1',
        backend: 'claude',
        targetKind: 'colleague',
        targetName: 'work-claude',
        projectName: 'acme/web',
        workspaceMode: 'worktree',
        ownedPath: worktreeDir,
        referencedRunDirs: [],
        hostHandle: { runDir: join(rootDir, 'runs', 'r1') },
        threadId: 'thr_auto',
        assignmentId: 'asg_auto',
        attemptId: 'att_auto',
      })

      const propAuto = await makeApprovedAutomation(
        `
schema = 1
slug = "dep-upgrade"
project = "acme/web"

[schedule]
cron = "0 7 * * 1-5"
timezone = "UTC"
missed_window = "2h"

[enforcement]
tier = "host-narrowed"
colleague = "work-claude"
workspace_mode = "worktree"

[access]
workspace = "worktree-write"
network = "read-only-egress"
credentials = []

[agent]
prompt = "Prepare upgrade proposal."
can_propose_plans = true
`,
        { dir, slug: 'dep-upgrade', source: 'repository' },
      )

      const targetsConfig: TargetsConfig = {
        targets: [
          { kind: 'colleague', name: 'work-claude', backend: 'claude' },
        ],
        aliases: [],
        projects: [],
      }
      const nonceStore = new LocalProposalNonceStore()
      const baseMs = Date.parse('2026-12-28T15:00:00Z')
      let disposedCalled = 0

      // Seed scheduler watermark 90m before baseMs (after 13:30Z, missing 14:00Z and 15:00Z? Use 07:00Z!)
      const wakeMs = Date.parse('2026-12-28T07:30:00Z')
      await saveSchedulerWatermark(
        rootDir,
        'dep-upgrade',
        Date.parse('2026-12-28T06:00:00Z'),
      )

      // Test WallClockWakeDetector
      const detector = new WallClockWakeDetector({
        wallNowMs: 1_000_000,
        monoNowMs: 1000,
      })
      assert.equal(detector.sample(1_015_000, 16_000).woke, false)
      assert.equal(detector.sample(1_200_000, 20_000).woke, true)

      const tick = await runPlanSchedulerTick({
        automations: [propAuto],
        targetsConfig,
        rootDir,
        machineId: 'mac:test',
        board,
        nonceStore,
        nowMs: wakeMs,
        resolveRepoDir: () => repoDir,
        prepareWorktreeFor: async () => ({
          worktreeDir: repoDir,
          baseOid: head1,
          dispose: async () => {
            disposedCalled += 1
          },
        }),
        agentExecutor: async ({ runDir }) => {
          // Modify package.json in repoDir and emit proposal-candidate.json
          await writeFile(
            join(repoDir, 'package.json'),
            '{"name":"demo","version":"1.0.1"}\n',
          )
          await writeFile(
            join(runDir, 'proposal-candidate.json'),
            JSON.stringify({
              intent: {
                title: 'Bump demo to 1.0.1',
                summary: 'Patch release.',
              },
              access: {
                workspace: 'worktree-write',
                network: 'scoped-egress',
                allowedHosts: ['github.com'],
                credentials: ['github'],
                scopes: ['contents:write', 'pull_requests:write'],
              },
              execution: {
                kind: 'delegation',
                colleague: 'work-claude',
                workspaceMode: 'worktree',
                prompt: 'Push branch and open PR.',
              },
            }),
          )
          return {
            status: 'ok',
            summary: 'Proposal ready.',
            branch: 'main',
            baseOid: head1,
            warmResource: { resourceId: 'res_wt_1', generation: 1 },
            checkpoint: {
              attachmentId: 'att_bundle_1',
              baseOid: head1,
              commitOid: '2'.repeat(40),
              sha256: 'c'.repeat(64),
              files: ['package.json'],
            },
          }
        },
      })

      assert.deepEqual(tick.errors, [])
      assert.equal(tick.fired.length, 1)
      assert.equal(tick.fired[0]!.disposition, 'coalesced-wake')
      const res = tick.fired[0]!.result
      assert.equal(res.status, 'ok')
      assert.ok(res.proposal)
      // Worktree was NOT disposed because a Proposed Plan was emitted!
      assert.equal(disposedCalled, 0)
      assert.equal(res.worktreeDisposedImmediately, false)

      const { stored, brokerNonce } = res.proposal
      assert.equal(
        nonceStore.verify(stored.proposal.proposalId, brokerNonce),
        true,
      )
      assert.equal(stored.proposal.preflight.expectedHeadOid, head1)
      assert.deepEqual(stored.proposal.work.files, ['package.json'])

      // Warm resource transitioned to transfer_pending with pendingProposalId; hydrationHint is warm-worktree.
      const warmHint = await computeProposalHydrationHint({
        rootDir,
        stored,
        nowMs: wakeMs + 3_600_000,
      })
      assert.equal(warmHint.mode, 'warm-worktree')

      // After 24h warm TTL passes (still inside 7d proposal TTL), hydrationHint switches to cold-checkpoint!
      const coldHint = await computeProposalHydrationHint({
        rootDir,
        stored,
        nowMs: wakeMs + 36 * 3_600_000,
      })
      assert.equal(coldHint.mode, 'cold-checkpoint')

      // Fresh preflight passes at unchanged HEAD (with currentTemplateDigest & checkRemote: false for local repo),
      // fails closed if currentTemplateDigest is omitted, fails closed past 7d TTL, fails with policy_denied
      // when colleague violates project policy, and fails with effects_changed when HEAD moves!
      const okPre = await verifyProposalPreflight({
        proposal: stored.proposal,
        expectedProposalDigest: stored.proposalDigest,
        targetsConfig,
        currentTemplateDigest: propAuto.definition.definitionDigest,
        repoDir,
        checkRemote: false,
        nowMs: wakeMs + 48 * 3_600_000,
      })
      assert.equal(okPre.ok, true)

      const missingTplPre = await verifyProposalPreflight({
        proposal: stored.proposal,
        expectedProposalDigest: stored.proposalDigest,
        repoDir,
        checkRemote: false,
        nowMs: wakeMs + 60_000,
      })
      assert.equal(missingTplPre.ok, false)

      const policyDeniedPre = await verifyProposalPreflight({
        proposal: stored.proposal,
        expectedProposalDigest: stored.proposalDigest,
        targetsConfig: {
          ...targetsConfig,
          projects: [
            {
              pattern: 'acme/web',
              allowedDomains: ['personal'],
              preferDomain: 'personal',
              allowedColleagues: ['other-colleague'],
            },
          ],
        },
        currentTemplateDigest: propAuto.definition.definitionDigest,
        repoDir,
        checkRemote: false,
        nowMs: wakeMs + 60_000,
      })
      assert.equal(policyDeniedPre.ok, false)
      if (!policyDeniedPre.ok) {
        assert.equal(policyDeniedPre.errorCode, 'policy_denied')
      }

      const expiredPre = await verifyProposalPreflight({
        proposal: stored.proposal,
        expectedProposalDigest: stored.proposalDigest,
        currentTemplateDigest: propAuto.definition.definitionDigest,
        repoDir,
        checkRemote: false,
        nowMs: wakeMs + 8 * 24 * 3_600_000,
      })
      assert.equal(expiredPre.ok, false)
      if (!expiredPre.ok) {
        assert.equal(expiredPre.errorCode, 'proposal_expired')
      }

      // Advance HEAD in repoDir => fresh preflight refuses with effects_changed!
      execFileSync('git', ['add', '.'], { cwd: repoDir })
      execFileSync('git', ['commit', '-m', 'drift'], { cwd: repoDir })
      const driftedPre = await verifyProposalPreflight({
        proposal: stored.proposal,
        expectedProposalDigest: stored.proposalDigest,
        currentTemplateDigest: propAuto.definition.definitionDigest,
        repoDir,
        checkRemote: false,
        nowMs: wakeMs + 60_000,
      })
      assert.equal(driftedPre.ok, false)
      if (!driftedPre.ok) {
        assert.equal(driftedPre.errorCode, 'effects_changed')
      }

      // Concurrent at-most-once execution claims race atomically via O_EXCL:
      // exactly ONE succeeds and the other returns 409 already_executed!
      const [claimA, claimB] = await Promise.all([
        claimProposalExecutionOnce(
          rootDir,
          stored.proposal.proposalId,
          new Date(baseMs).toISOString(),
        ),
        claimProposalExecutionOnce(
          rootDir,
          stored.proposal.proposalId,
          new Date(baseMs).toISOString(),
        ),
      ])
      assert.equal([claimA, claimB].filter((c) => c.ok).length, 1)
      const rejected = [claimA, claimB].find((c) => !c.ok)
      assert.ok(rejected && !rejected.ok)
      if (rejected && !rejected.ok) {
        assert.equal(rejected.httpStatus, 409)
        assert.equal(rejected.errorCode, 'already_executed')
      }
      await finalizeProposalExecutionClaim(
        rootDir,
        stored.proposal.proposalId,
        new Date(baseMs + 2000).toISOString(),
        'msg_dec_1',
      )
      const cReplay = await claimProposalExecutionOnce(
        rootDir,
        stored.proposal.proposalId,
        new Date(baseMs + 3000).toISOString(),
      )
      assert.equal(cReplay.ok, false)
      if (!cReplay.ok) {
        assert.equal(cReplay.httpStatus, 409)
        assert.equal(cReplay.code, 'proposal_already_executed')
        assert.equal(cReplay.errorCode, 'already_executed')
      }

      // Proposal file is stored mode 0600 on Unix.
      if (process.platform !== 'win32') {
        const st = await stat(
          join(
            rootDir,
            'plans',
            'proposals',
            `${stored.proposal.proposalId}.json`,
          ),
        )
        assert.equal(st.mode & 0o777, 0o600)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('dedupes backing-grant probes, gates required inputs fail-closed, honors manual waive, and runs linear post_steps', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-plan-inputs-post-'))
    const rootDir = join(dir, 'root')
    const repoDir = join(dir, 'repo')
    await mkdir(rootDir, { recursive: true })
    await mkdir(repoDir, { recursive: true })

    try {
      const probeCountFile = join(dir, 'probe-count.txt')
      const postMarkerFile = join(dir, 'post-marker.json')
      const postScript = `const fs=require('node:fs'); fs.writeFileSync(process.argv[1], JSON.stringify({ runDir: process.env.GLADE_RUN_DIR, arg: process.argv[2] }));`
      const toml = `
schema = 1
slug = "morning-prep"
project = "wycats/daily"
title = "Morning Prep"
coordination = "local"

[schedule]
cron = "30 7 * * 1-5"
timezone = "America/Los_Angeles"
missed_window = "4h"

[policy]
interactive_approval = "deny"
max_turns = 5
max_budget_usd = 1.5

[enforcement]
tier = "host-narrowed"
colleague = "personal-claude"
workspace_mode = "required"
allowed_tools = ["Read", "Write"]

[access]
workspace = "repo-write"
network = "scoped-egress"
credentials = ["personal-gmail-readonly", "personal-calendar-readonly", "daily-neon"]

[[inputs]]
id = "personal-gmail"
label = "Personal Gmail"
on_missing = "required"
needs = ["personal-gmail-readonly"]

[[inputs]]
id = "personal-calendar"
label = "Personal Calendar"
on_missing = "required"
needs = ["personal-calendar-readonly"]

[[post_steps]]
id = "import-brief"
command = [${JSON.stringify(process.execPath)}, "-e", ${JSON.stringify(postScript)}, ${JSON.stringify(postMarkerFile)}, "$GLADE_RUN_DIR/brief.json"]
credentials = ["daily-neon"]
run_if = "agent_ok"

[agent]
prompt = "Synthesize brief"
can_propose_plans = false
`
      const def = await parseAutomationToml(toml, {
        source: 'repository',
        filePath: join(repoDir, '.glade/automations/morning-prep.toml'),
        repoRoot: repoDir,
      })
      const automation: DiscoveredAutomation = {
        definition: def,
        approvalState: 'approved',
        enabled: true,
        template: {
          templateId: def.templateId,
          machineId: 'mac:test',
          slug: def.slug,
          title: def.title,
          project: def.project,
          source: def.source,
          coordination: def.coordination,
          enabled: true,
          state: 'approved',
          stateSeq: 1,
          definitionDigest: def.definitionDigest,
          scheduleSummary: `${def.schedule.cron} (${def.schedule.timezone})`,
          access: def.access,
          enforcement: def.enforcement,
          capabilities: {
            canRunNow: true,
            canToggleEnabled: true,
            canApproveLocally: true,
            canEditScheduleInUi: false,
          },
          updatedAt: '2026-12-31T15:00:00.000Z',
        },
      }
      const targetsConfig: TargetsConfig = {
        grants: {
          'daily-google-personal': {
            probe: [
              process.execPath,
              '-e',
              `const fs=require('node:fs'); const f=${JSON.stringify(probeCountFile)}; const n=(fs.existsSync(f)?Number(fs.readFileSync(f,'utf8')):0)+1; fs.writeFileSync(f,String(n)); process.stderr.write('UserAuthorizationRequiredError'); process.exit(1);`,
            ],
            reconnectUrl: 'https://daily.localhost/api/connect/google-personal',
          },
        },
        credentials: {
          'personal-gmail-readonly': { grant: 'daily-google-personal' },
          'personal-calendar-readonly': { grant: 'daily-google-personal' },
          'daily-neon': { preserveEnv: ['DATABASE_URL'] },
        },
        targets: [
          {
            kind: 'colleague',
            name: 'personal-claude',
            backend: 'claude',
            domain: 'personal',
          },
        ],
        aliases: [],
        projects: [
          {
            pattern: 'wycats/daily',
            allowedDomains: ['personal'],
            preferDomain: 'personal',
            workspace: repoDir,
          },
        ],
      }

      // 1. Failing shared backing grant probes ONCE, blocks LLM, and collapses auth_required to grant:daily-google-personal.
      let agentInvocations = 0
      const blocked = await executeAutomationRun({
        automation,
        targetsConfig,
        rootDir,
        machineId: 'mac:test',
        triggerKind: 'manual',
        triggerKey: 'manual:run-1',
        nonceStore: new LocalProposalNonceStore(),
        repoDir,
        workspaceDir: repoDir,
        agentExecutor: async () => {
          agentInvocations += 1
          return { status: 'ok', summary: 'should not run' }
        },
      })
      assert.equal(blocked.status, 'auth_required')
      assert.equal(blocked.skippedAgent, true)
      assert.equal(agentInvocations, 0)
      assert.equal(
        blocked.authRequired?.record.authScope,
        'grant:daily-google-personal',
      )
      assert.equal(
        blocked.authRequired?.record.reconnectUrl,
        'https://daily.localhost/api/connect/google-personal',
      )
      assert.equal(await readFile(probeCountFile, 'utf8'), '1')
      const coverageDisk = JSON.parse(
        await readFile(
          join(rootDir, 'runs', blocked.runId, 'input-coverage.json'),
          'utf8',
        ),
      ) as { allRequiredSatisfied: boolean; entries: Array<{ status: string }> }
      assert.equal(coverageDisk.allRequiredSatisfied, false)
      assert.equal(coverageDisk.entries.length, 2)
      assert.equal(coverageDisk.entries[0]?.status, 'auth_required')

      // 2. Cron trigger cannot carry waive (fail closed).
      await assert.rejects(
        () =>
          executeAutomationRun({
            automation,
            targetsConfig,
            rootDir,
            machineId: 'mac:test',
            triggerKind: 'cron',
            triggerKey: 'cron:2026-12-31T15:30:00.000Z',
            waive: ['personal-gmail', 'personal-calendar'],
            nonceStore: new LocalProposalNonceStore(),
            repoDir,
            workspaceDir: repoDir,
            agentExecutor: async () => ({ status: 'ok', summary: 'nope' }),
          }),
        /only permitted on manual runs/,
      )

      // 3. Manual run with run-scoped waive proceeds as degraded and executes post_steps with $GLADE_RUN_DIR.
      const waived = await executeAutomationRun({
        automation,
        targetsConfig,
        rootDir,
        machineId: 'mac:test',
        triggerKind: 'manual',
        triggerKey: 'manual:run-2',
        waive: ['personal-gmail', 'personal-calendar'],
        nonceStore: new LocalProposalNonceStore(),
        repoDir,
        workspaceDir: repoDir,
        agentExecutor: async () => {
          agentInvocations += 1
          return { status: 'ok', summary: 'Synthesized partial brief.' }
        },
      })
      assert.equal(waived.status, 'degraded')
      assert.equal(waived.skippedAgent, false)
      assert.equal(agentInvocations, 1)
      assert.deepEqual(waived.inputCoverage?.waivedInputs, [
        'personal-gmail',
        'personal-calendar',
      ])
      assert.equal(waived.postSteps?.length, 1)
      assert.equal(waived.postSteps?.[0]?.stepId, 'import-brief')
      const marker = JSON.parse(await readFile(postMarkerFile, 'utf8')) as {
        runDir: string
        arg: string
      }
      assert.equal(marker.runDir, join(rootDir, 'runs', waived.runId))
      assert.equal(
        marker.arg,
        join(rootDir, 'runs', waived.runId, 'brief.json'),
      )

      // 4. `post_steps` with `run_if = "agent_ok"` MUST NOT run when the agent returns `degraded` (e.g., timeout/loop-breaker).
      await rm(postMarkerFile, { force: true })
      const degradedAgent = await executeAutomationRun({
        automation,
        targetsConfig,
        rootDir,
        machineId: 'mac:test',
        triggerKind: 'manual',
        triggerKey: 'manual:run-degraded-agent',
        waive: ['personal-gmail', 'personal-calendar'],
        nonceStore: new LocalProposalNonceStore(),
        repoDir,
        workspaceDir: repoDir,
        agentExecutor: async () => ({
          status: 'degraded',
          summary: 'Timed out mid-turn.',
        }),
      })
      assert.equal(degradedAgent.status, 'degraded')
      assert.equal(degradedAgent.postSteps?.length ?? 0, 0)

      // 5. Coverage files cannot self-waive, inject unsafe reconnectUrl, or pass degraded/unprobed required inputs.
      const covPath = join(repoDir, 'cov.json')
      await writeFile(
        covPath,
        JSON.stringify({
          inputs: {
            'self-waived': {
              status: 'waived',
              reconnectUrl: 'javascript:alert(1)',
            },
            'degraded-req': { status: 'degraded', detail: 'stale cache' },
            'evil-url': {
              ok: false,
              reconnectUrl: 'http://evil.example/phish',
              detail: '401 unauthorized',
            },
          },
        }),
        'utf8',
      )
      const strictToml = `
schema = 1
slug = "strict-cov"
project = "wycats/daily"
coordination = "local"

[schedule]
cron = "0 8 * * *"
timezone = "America/Los_Angeles"

[enforcement]
tier = "host-narrowed"
colleague = "personal-claude"
workspace_mode = "required"
allowed_tools = ["Read"]

[access]
workspace = "read-only"
network = "none"
credentials = ["cap-probed", "cap-unprobed"]

[[inputs]]
id = "self-waived"
on_missing = "required"

[[inputs]]
id = "degraded-req"
on_missing = "required"

[[inputs]]
id = "evil-url"
on_missing = "required"

[[inputs]]
id = "partial-needs"
on_missing = "required"
needs = ["cap-probed", "cap-unprobed"]

[[pre_steps]]
id = "noop"
command = [${JSON.stringify(process.execPath)}, "-e", "process.exit(0)"]
coverage_file = "cov.json"

[agent]
prompt = "Should not run"
`
      const strictDef = await parseAutomationToml(strictToml, {
        source: 'repository',
        filePath: join(repoDir, '.glade', 'automations', 'strict-cov.toml'),
        repoRoot: repoDir,
      })
      const strictAuto: DiscoveredAutomation = {
        definition: strictDef,
        approvalState: 'approved',
        enabled: true,
        template: {
          templateId: strictDef.templateId,
          machineId: 'mac:test',
          slug: strictDef.slug,
          title: strictDef.title,
          project: strictDef.project,
          source: strictDef.source,
          coordination: strictDef.coordination,
          enabled: true,
          state: 'approved',
          stateSeq: 1,
          definitionDigest: strictDef.definitionDigest,
          scheduleSummary: `${strictDef.schedule.cron} (${strictDef.schedule.timezone})`,
          access: strictDef.access,
          enforcement: strictDef.enforcement,
          capabilities: {
            canRunNow: true,
            canToggleEnabled: true,
            canApproveLocally: true,
            canEditScheduleInUi: false,
          },
          updatedAt: '2026-12-31T15:00:00.000Z',
        },
      }
      const strictTargets: TargetsConfig = {
        ...targetsConfig,
        grants: {
          'ok-grant': {
            probe: [process.execPath, '-e', 'process.exit(0)'],
            preserveEnv: [],
          },
        },
        credentials: {
          'cap-probed': { grant: 'ok-grant', preserveEnv: [] },
        },
      }
      const strictRes = await executeAutomationRun({
        automation: strictAuto,
        targetsConfig: strictTargets,
        rootDir,
        machineId: 'mac:test',
        triggerKind: 'manual',
        triggerKey: 'manual:run-strict',
        nonceStore: new LocalProposalNonceStore(),
        repoDir,
        workspaceDir: repoDir,
        agentExecutor: async () => ({ status: 'ok', summary: 'unreachable' }),
      })
      assert.equal(strictRes.skippedAgent, true)
      assert.equal(strictRes.inputCoverage?.allRequiredSatisfied, false)
      const byId = new Map(
        (strictRes.inputCoverage?.entries ?? []).map((e) => [e.id, e]),
      )
      assert.equal(byId.get('self-waived')?.status, 'missing')
      assert.equal(byId.get('self-waived')?.reconnectUrl, undefined)
      assert.equal(byId.get('degraded-req')?.status, 'degraded')
      assert.equal(byId.get('evil-url')?.status, 'auth_required')
      assert.equal(byId.get('evil-url')?.reconnectUrl, undefined)
      assert.equal(byId.get('partial-needs')?.status, 'missing')

      // 6. Parent signal abort during probing returns `failed` rather than recording `auth_required`.
      const abortCtrl = new AbortController()
      abortCtrl.abort()
      const abortedRes = await executeAutomationRun({
        automation,
        targetsConfig,
        rootDir,
        machineId: 'mac:test',
        triggerKind: 'manual',
        triggerKey: 'manual:run-aborted',
        nonceStore: new LocalProposalNonceStore(),
        repoDir,
        workspaceDir: repoDir,
        signal: abortCtrl.signal,
        agentExecutor: async () => ({ status: 'ok', summary: 'unreachable' }),
      })
      assert.equal(abortedRes.status, 'failed')
      assert.equal(abortedRes.authRequired, undefined)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
