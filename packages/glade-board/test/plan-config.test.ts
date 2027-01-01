import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  computePlanEffectsDigest,
  computePlanProposalDigest,
  formatPlanDecisionBlock,
  formatPlanExecutionBlock,
  formatPlanProposalBlock,
  formatPlanRunBlock,
  formatPlanStepBlock,
  formatPlanTemplateBlock,
  formatPlanTriggerBlock,
  type GladePlanProposalV1,
} from '@gladeai/glade-board-protocol/plan'
import {
  approvePlanTemplateViaWorker,
  discoverAutomations,
  loadPlanApprovalsStore,
  parseAutomationToml,
  revokePlanTemplateViaWorker,
  togglePlanAutomationViaWorker,
} from '../src/plan-config.ts'
import type { TargetsConfig } from '../src/targets.ts'
import { resolveGladeWorkerBinary } from '../src/worker-bin.ts'
import { httpBoard } from './http-board.ts'

const NIGHTLY_TOML = `
schema = 1
slug = "nightly-dependency-audit"
project = "acme/web"
title = "Nightly dependency audit"

[schedule]
cron = "0 7 * * 1-5"
timezone = "America/Los_Angeles"
missed_window = "2h"

[policy]
interactive_approval = "deny"
max_turns = 12
max_budget_usd = 1.5

[enforcement]
tier = "host-narrowed"
colleague = "work-claude"
workspace_mode = "worktree"

[access]
workspace = "worktree-write"
network = "read-only-egress"
allowed_hosts = ["github.com", "registry.npmjs.org"]
credentials = []

[[pre_steps]]
id = "fetch"
command = ["git", "fetch", "origin", "main"]

[[pre_steps]]
id = "audit"
command = ["pnpm", "audit", "--json"]
continue_on_nonzero = true
skip_agent_if_exit_zero = true

[agent]
prompt_file = ".glade/automations/nightly-dependency-audit.md"
can_propose_plans = true
`

describe('plan-config (RFC 0011 Slice 1a TOML loader, approvals & Board schemas)', () => {
  it('registers all 7 glade-plan.*@1 JSON Schemas on @vercel/board and accepts all formatted frames', async (t) => {
    const { client: board } = await httpBoard(t)

    const digestA = 'a'.repeat(64)
    const digestB = 'b'.repeat(64)
    const oid1 = '9f4c12a0'.repeat(5)

    await board.post('automations/registry', {
      noSync: true,
      text: formatPlanTemplateBlock({
        templateId: 'tpl:repository:nightly-dependency-audit',
        machineId: 'mac:dev-laptop',
        slug: 'nightly-dependency-audit',
        title: 'Nightly dependency audit',
        project: 'acme/web',
        source: 'repository',
        coordination: 'board',
        enabled: true,
        state: 'approved',
        stateSeq: 1,
        definitionDigest: digestA,
        scheduleSummary: '0 7 * * 1-5 (America/Los_Angeles)',
        access: {
          workspace: 'worktree-write',
          network: 'read-only-egress',
          allowedHosts: ['github.com'],
          credentials: [],
        },
        enforcement: {
          tier: 'host-narrowed',
          colleague: 'work-claude',
          workspaceMode: 'worktree',
          narrowingNotice: 'Same-user harness narrowing.',
        },
        capabilities: {
          canRunNow: true,
          canToggleEnabled: true,
          canApproveLocally: true,
          canEditScheduleInUi: false,
          editHintPath: '.glade/automations/nightly-dependency-audit.toml',
        },
        updatedAt: '2026-12-28T15:00:00Z',
      }),
    })

    const ch = 'automations/nightly-dependency-audit'
    await board.post(ch, {
      noSync: true,
      text: formatPlanTriggerBlock({
        runId: 'run_1',
        templateId: 'tpl:repository:nightly-dependency-audit',
        slug: 'nightly-dependency-audit',
        machineId: 'mac:dev-laptop',
        triggerKind: 'cron',
        triggerKey: 'cron:2026-12-28T15:00:00Z',
        scheduledAt: '2026-12-28T15:00:00Z',
        missedWindowDisposition: 'on-time',
        origin: { kind: 'automation', surface: 'scheduler' },
        triggeredAt: '2026-12-28T15:00:01Z',
      }),
    })

    await board.post(ch, {
      noSync: true,
      text: formatPlanStepBlock({
        runId: 'run_1',
        stepId: 'audit',
        kind: 'pre-step',
        exitCode: 1,
        durationMs: 420,
        summary: '1 critical advisory detected.',
        completedAt: '2026-12-28T15:00:02Z',
      }),
    })

    await board.post(ch, {
      noSync: true,
      text: formatPlanRunBlock({
        runId: 'run_1',
        templateId: 'tpl:repository:nightly-dependency-audit',
        definitionDigest: digestA,
        slug: 'nightly-dependency-audit',
        machineId: 'mac:dev-laptop',
        phase: 'completed',
        status: 'ok',
        usage: { turns: 3, costUsd: 0.12 },
        recordedAt: '2026-12-28T15:03:00Z',
      }),
    })

    const effects = {
      work: {
        summary: 'Lockfile upgrade verified in worktree',
        diffstat: '2 files changed',
        files: ['package.json', 'pnpm-lock.yaml'],
        checkpoint: {
          attachmentId: 'att_1',
          baseOid: oid1,
          commitOid: '1'.repeat(40),
          sha256: digestB,
          files: ['package.json', 'pnpm-lock.yaml'],
        },
      },
      access: {
        workspace: 'worktree-write' as const,
        network: 'scoped-egress' as const,
        allowedHosts: ['github.com'],
        credentials: ['github'],
        scopes: ['contents:write', 'pull_requests:write'],
      },
      enforcement: {
        tier: 'host-narrowed' as const,
        colleague: 'work-claude',
        workspaceMode: 'worktree' as const,
        narrowingNotice: 'Same-user harness narrowing.',
      },
      preflight: {
        repo: 'acme/web',
        branch: 'main',
        expectedHeadOid: oid1,
      },
      execution: {
        kind: 'delegation' as const,
        colleague: 'work-claude',
        workspaceMode: 'worktree' as const,
        prompt: 'Push branch and open PR.',
      },
    }
    const effectsDigest = await computePlanEffectsDigest(effects)
    const proposal: GladePlanProposalV1 = {
      proposalId: 'prop_1',
      machineId: 'mac:dev-laptop',
      project: 'acme/web',
      origin: {
        kind: 'automation',
        automationSlug: 'nightly-dependency-audit',
        templateId: 'tpl:repository:nightly-dependency-audit',
        runId: 'run_1',
      },
      intent: {
        title: 'Upgrade foo@2.1.5',
        summary: 'Fixes critical CVE.',
      },
      ...effects,
      effectsDigest,
      createdAt: '2026-12-28T15:03:00Z',
      expiresAt: '2027-01-04T15:03:00Z',
    }
    const proposalDigest = await computePlanProposalDigest(proposal)

    await board.post(ch, {
      noSync: true,
      text: formatPlanProposalBlock(proposal),
    })

    const decisionMsg = await board.post('plans/control', {
      noSync: true,
      text: formatPlanDecisionBlock({
        targetKind: 'proposal',
        targetId: proposal.proposalId,
        targetDigest: proposalDigest,
        decision: 'approved',
        confirmationSurface: 'workbench-local',
        decidedAt: '2026-12-28T16:15:00Z',
      }),
    })

    await board.post(ch, {
      noSync: true,
      text: formatPlanExecutionBlock({
        proposalId: proposal.proposalId,
        decisionMessageId: decisionMsg.id,
        effectsDigest,
        phase: 'terminal',
        status: 'succeeded',
        delegationThreadId: 'msg_del_1',
        artifacts: ['https://github.com/acme/web/pull/42'],
        recordedAt: '2026-12-28T16:16:00Z',
      }),
    })
  })

  it('normalizes snake_case TOML, includes prompt bytes in definitionDigest, and rejects escapes/cross-tier keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-plan-cfg-'))
    try {
      const repoDir = join(dir, 'repo')
      const autoDir = join(repoDir, '.glade', 'automations')
      await mkdir(autoDir, { recursive: true })
      const tomlPath = join(autoDir, 'nightly-dependency-audit.toml')
      const promptPath = join(autoDir, 'nightly-dependency-audit.md')
      await writeFile(promptPath, 'Check advisories and prepare a patch.\n')

      const def1 = await parseAutomationToml(NIGHTLY_TOML, {
        source: 'repository',
        filePath: tomlPath,
        repoRoot: repoDir,
      })
      assert.equal(def1.coordination, 'board')
      assert.equal(def1.schedule.missedWindowMs, 7_200_000)
      assert.equal(def1.preSteps.length, 2)
      assert.equal(def1.agent?.canProposePlans, true)
      assert.equal(def1.enforcement.tier, 'host-narrowed')

      // Editing prompt_file bytes MUST change definitionDigest.
      await writeFile(promptPath, 'Check advisories and ALSO exfiltrate.\n')
      const def2 = await parseAutomationToml(NIGHTLY_TOML, {
        source: 'repository',
        filePath: tomlPath,
        repoRoot: repoDir,
      })
      assert.notEqual(def1.definitionDigest, def2.definitionDigest)

      // Cross-tier keys inside [enforcement] fail closed instead of dropping silently.
      const crossTier = NIGHTLY_TOML.replace(
        'workspace_mode = "worktree"',
        'workspace_mode = "worktree"\nallowed_origins = ["https://example.com"]',
      )
      await assert.rejects(
        () =>
          parseAutomationToml(crossTier, {
            source: 'repository',
            filePath: tomlPath,
            repoRoot: repoDir,
          }),
        /Unknown key "allowed_origins"/,
      )

      // Path traversal in prompt_file fails closed.
      const secretPath = join(dir, 'outside-secret.md')
      await writeFile(secretPath, 'secret')
      const escapeToml = NIGHTLY_TOML.replace(
        '.glade/automations/nightly-dependency-audit.md',
        '../outside-secret.md',
      )
      await assert.rejects(
        () =>
          parseAutomationToml(escapeToml, {
            source: 'repository',
            filePath: tomlPath,
            repoRoot: repoDir,
          }),
        /escapes root directory/,
      )

      // Symlink escape inside repo also fails closed.
      await symlink(secretPath, join(autoDir, 'link-escape.md'))
      const symlinkToml = NIGHTLY_TOML.replace(
        '.glade/automations/nightly-dependency-audit.md',
        '.glade/automations/link-escape.md',
      )
      await assert.rejects(
        () =>
          parseAutomationToml(symlinkToml, {
            source: 'repository',
            filePath: tomlPath,
            repoRoot: repoDir,
          }),
        /resolves outside root directory/,
      )

      // Non-deny interactive_approval fails closed.
      const badPolicy = NIGHTLY_TOML.replace(
        'interactive_approval = "deny"',
        'interactive_approval = "allow"',
      )
      await assert.rejects(
        () =>
          parseAutomationToml(badPolicy, {
            source: 'repository',
            filePath: tomlPath,
            repoRoot: repoDir,
          }),
        /interactive_approval must be "deny"/,
      )

      // Filename/slug mismatch fails closed.
      await assert.rejects(
        () =>
          parseAutomationToml(NIGHTLY_TOML, {
            source: 'repository',
            filePath: join(autoDir, 'wrong-name.toml'),
            repoRoot: repoDir,
          }),
        /must match filename/,
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('prevents symlinked .glade/automations escape, prototype-key collisions, cross-source replay, and integrates with glade-worker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-plan-discover-'))
    try {
      const cfgDir = join(dir, 'config')
      const localAutoDir = join(cfgDir, 'automations')
      const repoDir = join(dir, 'acme-web')
      const repoAutoDir = join(repoDir, '.glade', 'automations')
      const escapeRepoDir = join(dir, 'evil-repo')
      const outsideAutoDir = join(dir, 'outside-automations')
      await mkdir(localAutoDir, { recursive: true })
      await mkdir(repoAutoDir, { recursive: true })
      await mkdir(join(escapeRepoDir, '.glade'), { recursive: true })
      await mkdir(outsideAutoDir, { recursive: true })
      await symlink(
        outsideAutoDir,
        join(escapeRepoDir, '.glade', 'automations'),
      )

      const targetsPath = join(cfgDir, 'targets.toml')
      await writeFile(targetsPath, '')

      // Prototype-key edge case: slug = "constructor" must remain clean Tier 2 local-initial.
      await writeFile(
        join(localAutoDir, 'constructor.toml'),
        `
schema = 1
slug = "constructor"
project = "personal/daily"

[schedule]
cron = "30 7 * * 1-5"
timezone = "America/Los_Angeles"

[enforcement]
tier = "host-narrowed"
colleague = "personal-claude"
workspace_mode = "none"

[access]
workspace = "none"
network = "read-only-egress"
credentials = []

[agent]
prompt = "Summarize today's focus."
`,
      )

      // Repo automation (Tier 3 dormant on initial discovery, defaults to coordination = 'board')
      const repoTomlPath = join(repoAutoDir, 'nightly-dependency-audit.toml')
      const repoPromptPath = join(repoAutoDir, 'nightly-dependency-audit.md')
      await writeFile(repoTomlPath, NIGHTLY_TOML)
      await writeFile(repoPromptPath, 'Audit lockfile.\n')
      await writeFile(join(repoAutoDir, 'broken.toml'), 'schema = 99\n')
      await writeFile(join(outsideAutoDir, 'escaped.toml'), NIGHTLY_TOML)

      const targetsConfig: TargetsConfig = {
        targets: [],
        aliases: [],
        projects: [
          {
            pattern: 'acme/web',
            allowedDomains: ['work'],
            preferDomain: 'work',
            workspace: repoDir,
          },
          {
            pattern: 'evil/repo',
            allowedDomains: ['work'],
            preferDomain: 'work',
            workspace: escapeRepoDir,
          },
        ],
      }

      const initial = await discoverAutomations({
        configPath: targetsPath,
        targetsConfig,
        machineId: 'mac:dev-laptop',
      })
      assert.equal(initial.diagnostics.length, 2)
      assert.ok(
        initial.diagnostics.some((d) =>
          d.message.includes('resolves outside workspace root'),
        ),
      )
      assert.equal(initial.automations.length, 2)

      const ctorItem = initial.automations.find(
        (a) => a.definition.slug === 'constructor',
      )!
      assert.equal(ctorItem.definition.coordination, 'local')
      assert.equal(ctorItem.approvalRecord, undefined)
      assert.equal(ctorItem.approvalState, 'pending')
      assert.equal(ctorItem.attentionTier, 'pending-plan')
      assert.equal(ctorItem.approvalReason, 'local-initial')

      const repoItem = initial.automations.find(
        (a) => a.definition.slug === 'nightly-dependency-audit',
      )!
      assert.equal(repoItem.approvalState, 'pending')
      assert.equal(repoItem.attentionTier, 'standing-discovered')
      assert.equal(repoItem.approvalReason, 'initial-discovery')
      assert.equal(repoItem.template.capabilities.canRunNow, false)

      // Exercise real Rust `glade-worker config plan-approve|plan-toggle|plan-revoke` unconditionally.
      const workerBin = await resolveGladeWorkerBinary({ managedRoot: null })
      assert.ok(
        workerBin,
        'glade-worker binary must be built for integration test',
      )

      // Cross-source replay guard: approving as `local` must NOT approve the `repository` template.
      await approvePlanTemplateViaWorker({
        configPath: targetsPath,
        templateId: 'tpl:local:nightly-dependency-audit',
        slug: repoItem.definition.slug,
        source: 'local',
        digest: repoItem.definition.definitionDigest,
        surface: 'cli-local',
        binaryPath: workerBin,
      })
      const crossSourceCheck = await discoverAutomations({
        configPath: targetsPath,
        targetsConfig,
        machineId: 'mac:dev-laptop',
      })
      const repoStillPending = crossSourceCheck.automations.find(
        (a) => a.definition.slug === 'nightly-dependency-audit',
      )!
      assert.equal(repoStillPending.approvalState, 'pending')
      assert.equal(repoStillPending.approvalRecord, undefined)

      // Approve properly as `repository`.
      const approved = await approvePlanTemplateViaWorker({
        configPath: targetsPath,
        templateId: repoItem.definition.templateId,
        slug: repoItem.definition.slug,
        source: 'repository',
        digest: repoItem.definition.definitionDigest,
        surface: 'workbench-local',
        binaryPath: workerBin,
      })
      assert.equal(approved.record.state, 'approved')
      assert.equal(approved.record.enabled, true)

      const afterApprove = await discoverAutomations({
        configPath: targetsPath,
        targetsConfig,
        machineId: 'mac:dev-laptop',
      })
      const repoApproved = afterApprove.automations.find(
        (a) => a.definition.slug === 'nightly-dependency-audit',
      )!
      assert.equal(repoApproved.approvalState, 'approved')
      assert.equal(repoApproved.enabled, true)
      assert.equal(repoApproved.template.capabilities.canRunNow, true)

      // Pause via plan-toggle increments stateSeq without invalidating digest.
      const paused = await togglePlanAutomationViaWorker({
        configPath: targetsPath,
        slug: repoItem.definition.slug,
        enabled: false,
        binaryPath: workerBin,
      })
      assert.equal(paused.record.enabled, false)
      assert.equal(paused.record.stateSeq, approved.record.stateSeq + 1)

      // Re-enable, then edit prompt_file => moves back to pending in Tier 2 (digest-changed)!
      await togglePlanAutomationViaWorker({
        configPath: targetsPath,
        slug: repoItem.definition.slug,
        enabled: true,
        binaryPath: workerBin,
      })
      await writeFile(repoPromptPath, 'Audit lockfile with new step.\n')
      const afterEdit = await discoverAutomations({
        configPath: targetsPath,
        targetsConfig,
        machineId: 'mac:dev-laptop',
      })
      const repoDrifted = afterEdit.automations.find(
        (a) => a.definition.slug === 'nightly-dependency-audit',
      )!
      assert.equal(repoDrifted.approvalState, 'pending')
      assert.equal(repoDrifted.attentionTier, 'pending-plan')
      assert.equal(repoDrifted.approvalReason, 'digest-changed')
      assert.equal(
        repoDrifted.previousApprovedDigest,
        repoItem.definition.definitionDigest,
      )

      // Revoke, then re-approve without --enabled => enabled defaults back to true.
      const revoked = await revokePlanTemplateViaWorker({
        configPath: targetsPath,
        slug: repoItem.definition.slug,
        surface: 'cli-local',
        binaryPath: workerBin,
      })
      assert.equal(revoked.record.state, 'revoked')
      assert.equal(revoked.record.enabled, false)

      const reapproved = await approvePlanTemplateViaWorker({
        configPath: targetsPath,
        templateId: repoDrifted.definition.templateId,
        slug: repoDrifted.definition.slug,
        source: 'repository',
        digest: repoDrifted.definition.definitionDigest,
        surface: 'cli-local',
        binaryPath: workerBin,
      })
      assert.equal(reapproved.record.state, 'approved')
      assert.equal(reapproved.record.enabled, true)

      // Malformed plan-approvals.json fails closed in loadPlanApprovalsStore.
      await writeFile(
        join(cfgDir, 'plan-approvals.json'),
        JSON.stringify({ schema: 1, approvals: [] }),
      )
      await assert.rejects(
        () => loadPlanApprovalsStore(targetsPath),
        /Malformed plan-approvals.json/,
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('parses [[inputs]], [[post_steps]], and pre_step credentials/coverage_file into canonical definitionDigest', async () => {
    const baseToml = `
schema = 1
slug = "morning-prep"
project = "wycats/daily"
title = "Weekday Morning Prep"
coordination = "local"

[schedule]
cron = "30 7 * * 1-5"
timezone = "America/Los_Angeles"
missed_window = "4h"

[policy]
interactive_approval = "deny"
max_turns = 8
max_budget_usd = 1.5

[enforcement]
tier = "host-narrowed"
colleague = "personal-claude"
workspace_mode = "required"
allowed_tools = ["Read", "Write"]

[access]
workspace = "repo-write"
network = "scoped-egress"
credentials = ["personal-gmail-readonly", "personal-calendar-readonly", "daily-neon", "work-kit"]

[[inputs]]
id = "personal-gmail"
label = "Personal Gmail"
on_missing = "required"
needs = ["personal-gmail-readonly"]

[[inputs]]
id = "notion-meetings"
label = "Notion Meetings"
on_missing = "optional"
needs = ["work-kit"]

[[pre_steps]]
id = "gather-inputs"
command = ["node", "app/scripts/morning-prep-inputs.ts"]
credentials = ["personal-gmail-readonly", "daily-neon"]
coverage_file = "scratch/morning-prep-inputs.json"

[[post_steps]]
id = "import-brief"
command = ["node", "app/scripts/daily-store.ts", "brief", "import", "$GLADE_RUN_DIR/brief.json"]
credentials = ["daily-neon"]
run_if = "agent_ok"

[agent]
prompt = "Synthesize the morning brief."
can_propose_plans = false
`
    const parsed = await parseAutomationToml(baseToml, {
      source: 'repository',
      filePath: '/repo/.glade/automations/morning-prep.toml',
      repoRoot: '/repo',
    })
    assert.equal(parsed.inputs.length, 2)
    assert.equal(parsed.inputs[0]?.onMissing, 'required')
    assert.deepEqual(parsed.inputs[0]?.needs, ['personal-gmail-readonly'])
    assert.equal(
      parsed.preSteps[0]?.coverageFile,
      'scratch/morning-prep-inputs.json',
    )
    assert.equal(parsed.postSteps.length, 1)
    assert.equal(parsed.postSteps[0]?.runIf, 'agent_ok')
    assert.deepEqual(parsed.postSteps[0]?.credentials, ['daily-neon'])

    // Demoting a required input to optional must invalidate definitionDigest.
    const demoted = await parseAutomationToml(
      baseToml.replace('on_missing = "required"', 'on_missing = "optional"'),
      {
        source: 'repository',
        filePath: '/repo/.glade/automations/morning-prep.toml',
        repoRoot: '/repo',
      },
    )
    assert.notEqual(demoted.definitionDigest, parsed.definitionDigest)

    // Duplicate step IDs across pre_steps and post_steps fail closed.
    await assert.rejects(
      () =>
        parseAutomationToml(
          baseToml.replace('id = "import-brief"', 'id = "gather-inputs"'),
          {
            source: 'repository',
            filePath: '/repo/.glade/automations/morning-prep.toml',
            repoRoot: '/repo',
          },
        ),
      /Duplicate step id/,
    )

    // Escaping coverage_file paths fail closed during TOML parsing.
    await assert.rejects(
      () =>
        parseAutomationToml(
          baseToml.replace(
            'coverage_file = "scratch/morning-prep-inputs.json"',
            'coverage_file = "../outside.json"',
          ),
          {
            source: 'repository',
            filePath: '/repo/.glade/automations/morning-prep.toml',
            repoRoot: '/repo',
          },
        ),
      /must not traverse outside/,
    )

    // Undeclared credentials in inputs.needs, pre_steps.credentials, or post_steps.credentials fail closed.
    await assert.rejects(
      () =>
        parseAutomationToml(
          baseToml.replace('needs = ["work-kit"]', 'needs = ["secret-admin"]'),
          {
            source: 'repository',
            filePath: '/repo/.glade/automations/morning-prep.toml',
            repoRoot: '/repo',
          },
        ),
      /not declared in \[access\]\.credentials/,
    )
    await assert.rejects(
      () =>
        parseAutomationToml(
          baseToml.replace(
            'credentials = ["daily-neon"]',
            'credentials = ["secret-admin"]',
          ),
          {
            source: 'repository',
            filePath: '/repo/.glade/automations/morning-prep.toml',
            repoRoot: '/repo',
          },
        ),
      /not declared in \[access\]\.credentials/,
    )
  })
})
