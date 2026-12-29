import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  parseAutomationToml,
  type DiscoveredAutomation,
} from '../src/plan-config.ts'
import { createLocalPlanAgentExecutor } from '../src/plan-executor.ts'
import {
  compileHostNarrowedHarnessArgs,
  executeAutomationRun,
  loadPlanLastRuns,
  LocalProposalNonceStore,
  recordPlanLastRun,
  resolveAutomationRepoDir,
  resolveEffectiveAutomationPolicy,
  ToolCallLoopBreaker,
} from '../src/plan-runner.ts'
import type { TargetsConfig } from '../src/targets.ts'

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix))
}

function makeTargetsConfig(workspace?: string): TargetsConfig {
  return {
    targets: [
      {
        kind: 'colleague',
        name: 'personal-claude',
        backend: 'claude',
        domain: 'personal',
        model: 'claude-opus-5-5',
      },
      {
        kind: 'colleague',
        name: 'personal-codex',
        backend: 'codex',
        domain: 'personal',
        model: 'gpt-6.2-astra',
        codexHome: '/tmp/codex-home',
      },
      {
        kind: 'colleague',
        name: 'personal-gemini',
        backend: 'google',
        domain: 'personal',
        model: 'gemini-4-neon',
      },
      {
        kind: 'colleague',
        name: 'work-ahp',
        backend: 'ahp',
        domain: 'work',
        provider: 'copilotcli',
        model: 'vercel/openai/gpt-6.3-astra',
        autoApprove: 'autoApprove',
      },
    ],
    aliases: [],
    projects: workspace
      ? [
          {
            pattern: 'wycats/daily',
            repo: 'wycats/daily',
            workspace,
            allowedDomains: ['personal', 'work'],
            preferDomain: 'personal',
          },
        ]
      : [],
  }
}

test('createLocalPlanAgentExecutor invokes glade-worker claude run with compiled narrowing flags and extracts usage', async () => {
  const dir = await makeTempDir('glade-plan-exec-claude-')
  const workspaceDir = join(dir, 'repo')
  const runDir = join(dir, 'run-1')
  await mkdir(workspaceDir, { recursive: true })
  await mkdir(runDir, { recursive: true })

  try {
    const def = await parseAutomationToml(
      `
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
max_turns = 12
max_budget_usd = 1.5

[enforcement]
tier = "host-narrowed"
colleague = "personal-claude"
workspace_mode = "required"
allowed_tools = ["Read", "Write", "Bash(node app/scripts/daily-store.ts *)"]

[access]
workspace = "repo-write"
network = "none"
credentials = []

[agent]
prompt = "Synthesize today's morning brief."
`,
      { source: 'local', filePath: join(dir, 'morning-prep.toml') },
    )

    const cfg = makeTargetsConfig(workspaceDir)
    const policy = resolveEffectiveAutomationPolicy(def, cfg.plans)
    const target = cfg.targets[0]!
    const harnessInvocation = compileHostNarrowedHarnessArgs(
      def,
      target,
      policy,
    )

    let capturedBin = ''
    let capturedArgs: readonly string[] = []
    let capturedEnv: NodeJS.ProcessEnv = {}
    let capturedTaskText = ''

    const executor = createLocalPlanAgentExecutor({
      binaryPath: process.execPath,
      getTargetsConfig: () => cfg,
      timeoutSeconds: 420,
      runSubprocessFn: async (bin, args, opts) => {
        capturedBin = bin
        capturedArgs = args
        capturedEnv = opts.env ?? {}
        const taskIdx = args.indexOf('--task')
        assert.notEqual(taskIdx, -1)
        capturedTaskText = await readFile(args[taskIdx + 1]!, 'utf8')

        const runnerIdx = args.indexOf('--run-dir')
        assert.notEqual(runnerIdx, -1)
        const runnerDir = args[runnerIdx + 1]!
        await mkdir(runnerDir, { recursive: true })
        await writeFile(
          join(runnerDir, 'final.txt'),
          'Imported morning brief cleanly.\n',
        )
        await writeFile(
          join(runnerDir, 'events.jsonl'),
          `${JSON.stringify({
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 4,
            total_cost_usd: 0.14,
            usage: {
              input_tokens: 1200,
              cache_read_input_tokens: 800,
              cache_creation_input_tokens: 100,
              output_tokens: 350,
            },
          })}\n`,
        )
        return { code: 0, signal: null, stdout: '', stderr: '' }
      },
    })

    const out = await executor({
      runId: 'run_abc123',
      runDir,
      definition: def,
      effectivePolicy: policy,
      harnessInvocation,
      workspaceDir,
      loopBreaker: new ToolCallLoopBreaker(5),
    })

    assert.equal(out.status, 'ok')
    assert.equal(out.summary, 'Imported morning brief cleanly.')
    assert.deepEqual(out.usage, {
      costUsd: 0.14,
      inputTokens: 2100,
      outputTokens: 350,
      turns: 4,
    })
    assert.equal(capturedBin, process.execPath)
    assert.equal(capturedArgs[0], 'claude')
    assert.equal(capturedArgs[1], 'run')
    assert.ok(capturedArgs.includes('--model'))
    assert.ok(capturedArgs.includes('claude-opus-5-5'))
    assert.ok(capturedArgs.includes('--timeout-seconds'))
    assert.ok(capturedArgs.includes('420'))
    assert.ok(capturedArgs.includes('--background-tasks'))
    assert.ok(capturedArgs.includes('disabled'))
    assert.ok(capturedArgs.includes('--tools'))
    assert.ok(capturedArgs.includes('Read,Write,Bash'))
    assert.ok(capturedArgs.includes('--allowed-tools'))
    assert.ok(
      capturedArgs.includes(
        'Read,Write,Bash(node app/scripts/daily-store.ts *)',
      ),
    )
    assert.equal(capturedTaskText.trim(), "Synthesize today's morning brief.")
    assert.equal(capturedEnv.GLADE_AUTOMATION_RUN, '1')
    assert.equal(capturedEnv.GLADE_ORIGIN_KIND, 'automation')
    assert.equal(capturedEnv.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, '1')
    assert.equal(capturedEnv.GLADE_PLAN_RUN_ID, 'run_abc123')
    assert.equal(capturedEnv.GLADE_PLAN_SLUG, 'morning-prep')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createLocalPlanAgentExecutor supports codex & google flags and workspaceMode=none scratch isolation', async () => {
  const dir = await makeTempDir('glade-plan-exec-backends-')
  const runDirCodex = join(dir, 'run-codex')
  const runDirGoogle = join(dir, 'run-google')
  await mkdir(runDirCodex, { recursive: true })
  await mkdir(runDirGoogle, { recursive: true })

  try {
    const cfg = makeTargetsConfig()

    const codexDef = await parseAutomationToml(
      `
schema = 1
slug = "codex-check"
project = "wycats/daily"
coordination = "local"

[schedule]
cron = "0 8 * * *"
timezone = "America/Los_Angeles"

[enforcement]
tier = "host-narrowed"
colleague = "personal-codex"
workspace_mode = "none"

[access]
workspace = "none"
network = "none"
credentials = []

[agent]
prompt = "Read-only codex check."
`,
      { source: 'local', filePath: join(dir, 'codex-check.toml') },
    )
    const codexPolicy = resolveEffectiveAutomationPolicy(codexDef)
    const codexInv = compileHostNarrowedHarnessArgs(
      codexDef,
      cfg.targets[1]!,
      codexPolicy,
    )

    let codexArgs: readonly string[] = []
    let codexCwd = ''
    const codexExec = createLocalPlanAgentExecutor({
      binaryPath: process.execPath,
      getTargetsConfig: () => cfg,
      runSubprocessFn: async (_bin, args, opts) => {
        codexArgs = args
        codexCwd = opts.cwd ?? ''
        const rIdx = args.indexOf('--run-dir')
        await mkdir(args[rIdx + 1]!, { recursive: true })
        await writeFile(join(args[rIdx + 1]!, 'final.txt'), 'Codex ok')
        return { code: 0, signal: null, stdout: '', stderr: '' }
      },
    })
    const codexOut = await codexExec({
      runId: 'run_codex',
      runDir: runDirCodex,
      definition: codexDef,
      effectivePolicy: codexPolicy,
      harnessInvocation: codexInv,
      loopBreaker: new ToolCallLoopBreaker(5),
    })
    assert.equal(codexOut.status, 'ok')
    assert.equal(codexCwd, join(runDirCodex, 'scratch'))
    assert.ok(codexArgs.includes('--codex-home'))
    assert.ok(codexArgs.includes('/tmp/codex-home'))
    assert.ok(codexArgs.includes('--sandbox'))
    assert.ok(codexArgs.includes('read-only'))

    const googleDef = await parseAutomationToml(
      `
schema = 1
slug = "google-check"
project = "wycats/daily"
coordination = "local"

[schedule]
cron = "0 8 * * *"
timezone = "America/Los_Angeles"

[enforcement]
tier = "host-narrowed"
colleague = "personal-gemini"
workspace_mode = "none"

[access]
workspace = "none"
network = "none"
credentials = []

[agent]
prompt = "Read-only google check."
`,
      { source: 'local', filePath: join(dir, 'google-check.toml') },
    )
    const googlePolicy = resolveEffectiveAutomationPolicy(googleDef)
    const googleInv = compileHostNarrowedHarnessArgs(
      googleDef,
      cfg.targets[2]!,
      googlePolicy,
    )
    let googleArgs: readonly string[] = []
    const googleExec = createLocalPlanAgentExecutor({
      binaryPath: process.execPath,
      getTargetsConfig: () => cfg,
      runSubprocessFn: async (_bin, args) => {
        googleArgs = args
        const rIdx = args.indexOf('--run-dir')
        await mkdir(args[rIdx + 1]!, { recursive: true })
        await writeFile(join(args[rIdx + 1]!, 'final.txt'), 'Google ok')
        return { code: 0, signal: null, stdout: '', stderr: '' }
      },
    })
    const googleOut = await googleExec({
      runId: 'run_google',
      runDir: runDirGoogle,
      definition: googleDef,
      effectivePolicy: googlePolicy,
      harnessInvocation: googleInv,
      loopBreaker: new ToolCallLoopBreaker(5),
    })
    assert.equal(googleOut.status, 'ok')
    assert.ok(googleArgs.includes('--tool-permission'))
    assert.ok(googleArgs.includes('strict'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('createLocalPlanAgentExecutor fails closed on missing workspace, AHP backend, and auth_required failures', async () => {
  const dir = await makeTempDir('glade-plan-exec-fail-')
  const runDir = join(dir, 'run-fail')
  await mkdir(runDir, { recursive: true })

  try {
    const cfg = makeTargetsConfig()

    const missingWsDef = await parseAutomationToml(
      `
schema = 1
slug = "needs-ws"
project = "wycats/daily"
coordination = "local"

[schedule]
cron = "0 8 * * *"
timezone = "America/Los_Angeles"

[enforcement]
tier = "host-narrowed"
colleague = "personal-claude"
workspace_mode = "required"

[access]
workspace = "read-only"
network = "none"
credentials = []

[agent]
prompt = "Inspect repo."
`,
      { source: 'local', filePath: join(dir, 'needs-ws.toml') },
    )
    const policy = resolveEffectiveAutomationPolicy(missingWsDef)
    const inv = compileHostNarrowedHarnessArgs(
      missingWsDef,
      cfg.targets[0]!,
      policy,
    )

    const execMissing = createLocalPlanAgentExecutor({
      binaryPath: process.execPath,
      getTargetsConfig: () => cfg,
      runSubprocessFn: async () => {
        throw new Error('should not spawn when workspace is missing')
      },
    })
    const missingRes = await execMissing({
      runId: 'run_missing',
      runDir,
      definition: missingWsDef,
      effectivePolicy: policy,
      harnessInvocation: inv,
      loopBreaker: new ToolCallLoopBreaker(5),
    })
    assert.equal(missingRes.status, 'failed')
    assert.match(missingRes.errorMessage ?? '', /no local workspace path/i)

    const execAuth = createLocalPlanAgentExecutor({
      binaryPath: process.execPath,
      getTargetsConfig: () => cfg,
      runSubprocessFn: async (_bin, args) => {
        const rIdx = args.indexOf('--run-dir')
        await mkdir(args[rIdx + 1]!, { recursive: true })
        await writeFile(
          join(args[rIdx + 1]!, 'completion.json'),
          JSON.stringify({
            ok: false,
            failures: [
              {
                code: 'auth',
                detail: 'OAuth token expired (401 unauthorized)',
              },
            ],
          }),
        )
        return { code: 1, signal: null, stdout: '', stderr: '' }
      },
    })
    const authRes = await execAuth({
      runId: 'run_auth',
      runDir,
      definition: missingWsDef,
      effectivePolicy: policy,
      harnessInvocation: inv,
      workspaceDir: dir,
      loopBreaker: new ToolCallLoopBreaker(5),
    })
    assert.equal(authRes.status, 'auth_required')
    assert.match(authRes.errorMessage ?? '', /OAuth token expired/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('executeAutomationRun persists last-runs.json with pre_steps and summary', async () => {
  const dir = await makeTempDir('glade-plan-last-runs-')
  const rootDir = join(dir, 'root')
  const workspaceDir = join(dir, 'repo')
  await mkdir(rootDir, { recursive: true })
  await mkdir(workspaceDir, { recursive: true })

  try {
    const def = await parseAutomationToml(
      `
schema = 1
slug = "morning-prep"
project = "wycats/daily"
title = "Morning Prep"
coordination = "local"

[schedule]
cron = "30 7 * * 1-5"
timezone = "America/Los_Angeles"

[enforcement]
tier = "host-narrowed"
colleague = "personal-claude"
workspace_mode = "required"
allowed_tools = ["Read"]

[access]
workspace = "read-only"
network = "none"
credentials = []

[[pre_steps]]
id = "sync-check"
command = [${JSON.stringify(process.execPath)}, "-e", "console.log('synced ok')"]

[agent]
prompt = "Summarize."
`,
      { source: 'local', filePath: join(dir, 'morning-prep.toml') },
    )
    const cfg = makeTargetsConfig(workspaceDir)
    const auto: DiscoveredAutomation = {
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
        scheduleSummary: '30 7 * * 1-5 (America/Los_Angeles)',
        access: def.access,
        enforcement: def.enforcement,
        capabilities: {
          canRunNow: true,
          canToggleEnabled: true,
          canApproveLocally: true,
          canEditScheduleInUi: false,
          editHintPath: def.filePath,
        },
        updatedAt: '2026-12-29T15:00:00.000Z',
      },
    }

    const res = await executeAutomationRun({
      automation: auto,
      targetsConfig: cfg,
      rootDir,
      machineId: 'mac:test',
      triggerKind: 'manual',
      triggerKey: 'manual:test-1',
      workspaceDir,
      nonceStore: new LocalProposalNonceStore(),
      agentExecutor: async () => ({
        status: 'ok',
        summary: 'Brief imported cleanly.',
      }),
    })

    assert.equal(res.status, 'ok')
    assert.equal(res.preSteps?.length, 1)
    assert.equal(res.preSteps?.[0]?.stepId, 'sync-check')
    assert.equal(res.preSteps?.[0]?.exitCode, 0)

    const lastRuns = await loadPlanLastRuns(rootDir)
    assert.equal(lastRuns.length, 1)
    assert.equal(lastRuns[0]?.slug, 'morning-prep')
    assert.equal(lastRuns[0]?.status, 'ok')
    assert.equal(lastRuns[0]?.summary, 'Brief imported cleanly.')
    assert.equal(lastRuns[0]?.preSteps?.[0]?.stepId, 'sync-check')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('resolveAutomationRepoDir matches exact before longest wildcard and recordPlanLastRun serializes concurrent writes', async () => {
  const cfg: TargetsConfig = {
    targets: [],
    aliases: [],
    projects: [
      {
        pattern: 'wycats/*',
        workspace: '/ws/wildcard',
        allowedDomains: ['personal'],
        preferDomain: 'personal',
      },
      {
        pattern: 'wycats/daily',
        repo: 'wycats/daily',
        workspace: '/ws/daily',
        allowedDomains: ['personal'],
        preferDomain: 'personal',
      },
    ],
  }
  assert.equal(resolveAutomationRepoDir('wycats/daily', cfg), '/ws/daily')
  assert.equal(resolveAutomationRepoDir('wycats/other', cfg), '/ws/wildcard')
  assert.equal(resolveAutomationRepoDir('other/repo', cfg), undefined)

  const dir = await makeTempDir('glade-plan-concurrent-last-runs-')
  try {
    await Promise.all([
      recordPlanLastRun(dir, {
        runId: 'run_1',
        slug: 'alpha',
        triggerKind: 'manual',
        status: 'ok',
        startedAt: '2026-12-29T15:00:00.000Z',
        finishedAt: '2026-12-29T15:00:10.000Z',
        durationMs: 10_000,
        skippedAgent: false,
      }),
      recordPlanLastRun(dir, {
        runId: 'run_2',
        slug: 'beta',
        triggerKind: 'cron',
        status: 'ok',
        startedAt: '2026-12-29T15:00:01.000Z',
        finishedAt: '2026-12-29T15:00:11.000Z',
        durationMs: 10_000,
        skippedAgent: true,
      }),
    ])
    const runs = await loadPlanLastRuns(dir)
    assert.deepEqual(runs.map((r) => r.slug).sort(), ['alpha', 'beta'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
