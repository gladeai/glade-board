import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { parseSchemaId } from '@vercel/board/schemas'
import type { BoardAuthor, BoardMessage, BoardThread } from '../src/board.ts'
import { gladeDelegationProtocol } from '../src/collaboration.ts'
import { gladeDesktopProtocol } from '../src/desktop.ts'
import {
  automationChannel,
  classifyTemplateApprovalTier,
  computePlanDefinitionDigest,
  computePlanEffectsDigest,
  computePlanProposalDigest,
  formatPlanDecisionBlock,
  formatPlanExecutionBlock,
  formatPlanProposalBlock,
  formatPlanRunBlock,
  formatPlanStepBlock,
  formatPlanTemplateBlock,
  formatPlanTriggerBlock,
  gladePlanBoardSchemas,
  gladePlanDecisionSchema,
  gladePlanExecutionSchema,
  gladePlanProposalSchema,
  gladePlanProtocol,
  gladePlanRunSchema,
  gladePlanStepSchema,
  gladePlanTemplateSchema,
  gladePlanTriggerSchema,
  hasProposalExecutionAttempt,
  isValidAutomationSlug,
  PLAN_BOARD_SCHEMAS,
  planDecisionIdempotencyKey,
  planDecisionTargetKey,
  planExecutionIdempotencyKey,
  planProposalIdempotencyKey,
  planRunIdempotencyKey,
  planStepIdempotencyKey,
  planTemplateIdempotencyKey,
  planTemplateKey,
  planTriggerIdempotencyKey,
  planTriggerKey,
  verifyPlanDigest,
  type GladePlanDecisionV1,
  type GladePlanExecutionV1,
  type GladePlanProposalV1,
  type GladePlanRunV1,
  type GladePlanStepV1,
  type GladePlanTemplateV1,
  type GladePlanTriggerV1,
} from '../src/plan.ts'
import { reduceProtocolThread } from '../src/protocol.ts'

const DIGEST_A = 'a'.repeat(64)
const DIGEST_B = 'b'.repeat(64)
const OID_1 = '9f4c12a0'.repeat(5)
const OWNER: BoardAuthor = { principal: 'person:owner', actor: 'person:owner' }

function makeMsg(
  id: string,
  schema: string,
  data: unknown,
  text: string,
): BoardMessage {
  return {
    id,
    channel: 'automations/nightly-dependency-audit',
    re: id === 'msg_1' ? null : 'msg_1',
    text,
    by: OWNER,
    noSync: true,
    labels: {},
    blocks: [{ schema, version: 1, data }],
    createdAt: '2026-12-28T15:00:00Z',
  }
}

function sampleTemplate(
  overrides: Partial<GladePlanTemplateV1> = {},
): GladePlanTemplateV1 {
  return {
    templateId: 'tpl_nightly',
    machineId: 'mac:dev-laptop',
    slug: 'nightly-dependency-audit',
    title: 'Nightly dependency audit',
    project: 'acme/web',
    source: 'repository',
    coordination: 'board',
    enabled: true,
    state: 'pending',
    stateSeq: 1,
    definitionDigest: DIGEST_A,
    scheduleSummary: '0 7 * * 1-5 (America/Los_Angeles)',
    nextScheduledAt: '2026-12-29T15:00:00Z',
    access: {
      workspace: 'worktree-write',
      network: 'read-only-egress',
      allowedHosts: ['github.com', 'registry.npmjs.org'],
      credentials: [],
    },
    enforcement: {
      tier: 'host-narrowed',
      colleague: 'work-claude',
      workspaceMode: 'worktree',
      narrowingNotice:
        'Same-user harness narrowing; network/allowedHosts are review intent only in Slice 1.',
    },
    capabilities: {
      canRunNow: false,
      canToggleEnabled: false,
      canApproveLocally: true,
      canEditScheduleInUi: false,
      editHintPath: '.glade/automations/nightly-dependency-audit.toml',
    },
    updatedAt: '2026-12-28T15:00:00Z',
    ...overrides,
  }
}

async function sampleProposal(
  overrides: Partial<GladePlanProposalV1> = {},
): Promise<GladePlanProposalV1> {
  const baseEffects = {
    work: {
      summary: 'Lockfile upgrade + verified pnpm test in isolated worktree',
      diffstat: ' 2 files changed, 14 insertions(+), 10 deletions(-)',
      files: ['package.json', 'pnpm-lock.yaml'],
      checkpoint: {
        attachmentId: 'att_chk_1',
        baseOid: OID_1,
        commitOid: '1'.repeat(40),
        sha256: DIGEST_B,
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
      expectedHeadOid: OID_1,
      inputCheckpointSha256: DIGEST_B,
      requiredTemplateDigest: DIGEST_A,
    },
    execution: {
      kind: 'delegation' as const,
      colleague: 'work-claude',
      workspaceMode: 'worktree' as const,
      warmResourceId: 'res_wt_1',
      prompt: 'Push branch and open PR for CVE remediation.',
    },
  }
  const effectsDigest = await computePlanEffectsDigest(baseEffects)
  return {
    proposalId: 'prop_01J',
    machineId: 'mac:dev-laptop',
    project: 'acme/web',
    origin: {
      kind: 'automation',
      automationSlug: 'nightly-dependency-audit',
      templateId: 'tpl_nightly',
      runId: 'run_1',
    },
    intent: {
      title: 'Upgrade foo@2.1.4 -> 2.1.5',
      summary: 'Remediates critical CVE in transitive dependency.',
    },
    ...baseEffects,
    effectsDigest,
    createdAt: '2026-12-28T15:04:00Z',
    expiresAt: '2027-01-04T15:04:00Z',
    ...overrides,
  }
}

describe('glade-plan.*@1 protocol (RFC 0011)', () => {
  it('validates slugs, channel names, and transition-safe idempotency keys', () => {
    assert.equal(isValidAutomationSlug('nightly-dependency-audit'), true)
    assert.equal(isValidAutomationSlug('a'), true)
    assert.equal(isValidAutomationSlug('Bad_Slug'), false)
    assert.equal(isValidAutomationSlug('../escape'), false)
    assert.equal(
      automationChannel('nightly-dependency-audit'),
      'automations/nightly-dependency-audit',
    )
    assert.throws(() => automationChannel('BAD/SLUG'))

    const k1 = planTemplateIdempotencyKey({
      machineId: 'mac:dev',
      slug: 'nightly',
      definitionDigest: DIGEST_A,
      state: 'pending',
      stateSeq: 1,
    })
    const k2 = planTemplateIdempotencyKey({
      machineId: 'mac:dev',
      slug: 'nightly',
      definitionDigest: DIGEST_A,
      state: 'approved',
      stateSeq: 2,
    })
    const k3 = planTemplateIdempotencyKey({
      machineId: 'mac:dev',
      slug: 'nightly',
      definitionDigest: DIGEST_A,
      state: 'approved',
      stateSeq: 4,
    })
    assert.notEqual(k1, k2)
    assert.notEqual(k2, k3)

    assert.equal(
      planTriggerIdempotencyKey({
        slug: 'nightly',
        triggerKey: planTriggerKey({
          triggerKind: 'cron',
          scheduledAt: '2026-12-28T15:00:00Z',
        }),
      }),
      'trigger:nightly:cron:2026-12-28T15:00:00Z',
    )
    assert.equal(
      planStepIdempotencyKey({ runId: 'run_1', stepId: 'audit' }),
      'step:run_1:audit',
    )
    assert.equal(
      planRunIdempotencyKey({ runId: 'run_1', phase: 'completed' }),
      'run:run_1:completed',
    )
    assert.equal(
      planProposalIdempotencyKey({ runId: 'run_1', proposalId: 'prop_1' }),
      'proposal:run_1:prop_1',
    )
    assert.equal(
      planDecisionIdempotencyKey({ targetId: 'prop_1', brokerNonce: 'n_1' }),
      'prop_1:decision:n_1',
    )
    assert.equal(
      planExecutionIdempotencyKey({
        proposalId: 'prop_1',
        phase: 'dispatched',
      }),
      'exec:prop_1:1:dispatched',
    )
    assert.equal(
      planExecutionIdempotencyKey({ proposalId: 'prop_1', phase: 'terminal' }),
      'exec:prop_1:1:terminal',
    )
    assert.equal(Object.keys(gladePlanBoardSchemas).length, 7)
  })

  it('computes distinct effectsDigest vs proposalDigest and verifies in constant time', async () => {
    const p1 = await sampleProposal()
    const p2 = await sampleProposal({
      intent: {
        title: 'Different untrusted agent title',
        summary: 'Different untrusted agent summary.',
      },
    })
    // Same semantic effects => identical effectsDigest
    assert.equal(p1.effectsDigest, p2.effectsDigest)
    // Full proposalDigest pins untrusted intent too => differs
    const d1 = await computePlanProposalDigest(p1)
    const d2 = await computePlanProposalDigest(p2)
    assert.notEqual(d1, d2)
    assert.equal(verifyPlanDigest(d1, d1), true)
    assert.equal(verifyPlanDigest(d1, d2), false)
    assert.equal(verifyPlanDigest('short', d1), false)

    // JCS key-order invariance for definitionDigest
    const defA = await computePlanDefinitionDigest({ b: 2, a: 1, c: undefined })
    const defB = await computePlanDefinitionDigest({ a: 1, b: 2 })
    assert.equal(defA, defB)
  })

  it('rejects malformed frames fail-closed', async () => {
    const valid = await sampleProposal()

    // Mismatched colleague between host-narrowed enforcement and delegation execution
    const badColleague = {
      ...valid,
      execution: { ...valid.execution, colleague: 'other-colleague' },
    }
    const r1 = gladePlanProposalSchema['~standard'].validate(badColleague)
    assert.ok(!('then' in r1) && r1.issues && r1.issues.length > 0)

    // expiresAt <= createdAt
    const badExpiry = { ...valid, expiresAt: valid.createdAt }
    const r2 = gladePlanProposalSchema['~standard'].validate(badExpiry)
    assert.ok(!('then' in r2) && r2.issues && r2.issues.length > 0)

    // Refused execution without errorCode
    const badExec = gladePlanExecutionSchema['~standard'].validate({
      proposalId: 'prop_1',
      decisionMessageId: 'msg_dec',
      effectsDigest: DIGEST_A,
      phase: 'terminal',
      status: 'refused',
      recordedAt: '2026-12-28T15:10:00Z',
    })
    assert.ok(
      !('then' in badExec) && badExec.issues && badExec.issues.length > 0,
    )

    // Started run with non-running status AND completed run with running status fail closed
    const badRun = gladePlanRunSchema['~standard'].validate({
      runId: 'run_1',
      templateId: 'tpl_1',
      definitionDigest: DIGEST_A,
      slug: 'nightly',
      machineId: 'mac:dev',
      phase: 'started',
      status: 'ok',
      recordedAt: '2026-12-28T15:10:00Z',
    })
    assert.ok(!('then' in badRun) && badRun.issues && badRun.issues.length > 0)

    const badRunCompleted = gladePlanRunSchema['~standard'].validate({
      runId: 'run_1',
      templateId: 'tpl_1',
      definitionDigest: DIGEST_A,
      slug: 'nightly',
      machineId: 'mac:dev',
      phase: 'completed',
      status: 'running',
      recordedAt: '2026-12-28T15:10:00Z',
    })
    assert.ok(
      !('then' in badRunCompleted) &&
        badRunCompleted.issues &&
        badRunCompleted.issues.length > 0,
    )

    // Browser-origin non-grantable target (1Password) rejected
    const badBrowser = gladePlanTemplateSchema['~standard'].validate(
      sampleTemplate({
        enforcement: {
          tier: 'browser-origin',
          persona: 'work',
          allowedOrigins: ['https://1password.com'],
          interactiveHandoff: 'deny',
        },
      }),
    )
    assert.ok(
      !('then' in badBrowser) &&
        badBrowser.issues &&
        badBrowser.issues.length > 0,
    )

    // Unexpected property rejected
    const badDecision = gladePlanDecisionSchema['~standard'].validate({
      targetKind: 'proposal',
      targetId: 'prop_1',
      targetDigest: DIGEST_A,
      decision: 'approved',
      confirmationSurface: 'cli-local',
      decidedAt: '2026-12-28T15:10:00Z',
      extraField: true,
    })
    assert.ok(
      !('then' in badDecision) &&
        badDecision.issues &&
        badDecision.issues.length > 0,
    )
  })

  it('routes pending PlanTemplates deterministically into Tier 2 vs Tier 3', () => {
    assert.deepEqual(
      classifyTemplateApprovalTier({
        source: 'repository',
        hasPriorApproval: false,
        enabled: false,
      }),
      { tier: 'standing-discovered', approvalReason: 'initial-discovery' },
    )
    assert.deepEqual(
      classifyTemplateApprovalTier({
        source: 'repository',
        hasPriorApproval: true,
        enabled: true,
        previousState: 'approved',
      }),
      { tier: 'pending-plan', approvalReason: 'digest-changed' },
    )
    assert.deepEqual(
      classifyTemplateApprovalTier({
        source: 'repository',
        hasPriorApproval: true,
        enabled: false,
        previousState: 'approved',
      }),
      { tier: 'standing-discovered', approvalReason: 'digest-changed' },
    )
    assert.deepEqual(
      classifyTemplateApprovalTier({
        source: 'repository',
        hasPriorApproval: true,
        enabled: true,
        previousState: 'revoked',
      }),
      { tier: 'standing-discovered', approvalReason: 'digest-changed' },
    )
    assert.deepEqual(
      classifyTemplateApprovalTier({
        source: 'local',
        hasPriorApproval: false,
        enabled: false,
      }),
      { tier: 'pending-plan', approvalReason: 'local-initial' },
    )
  })

  it('registers every plan schema on an in-memory Board and declares all required properties', async () => {
    const client = board({ backend: local({ memory: true }) })
    for (const entry of PLAN_BOARD_SCHEMAS) {
      const id = parseSchemaId(entry.schema)
      assert.ok(id, entry.schema)
      const { schema } = await client.createSchema({
        ...id,
        description: entry.description,
        schema: entry.jsonSchema,
      })
      // The local SDK enforces Board's structural limits but not hosted Ajv's
      // strictRequired. Check that extra invariant on the registered definition.
      JSON.stringify(schema.schema, function (key, value) {
        if (key === 'required' && Array.isArray(value)) {
          for (const name of value) {
            assert.ok(
              Object.hasOwn(this.properties ?? {}, name),
              `${entry.schema}: undeclared required property ${name}`,
            )
          }
        }
        return value
      })
    }
  })

  it('reduces all 7 frames and preserves strict namespace isolation with glade@1 and glade-desktop@1', async () => {
    const tpl1 = sampleTemplate({ state: 'pending', stateSeq: 1 })
    const tpl2 = sampleTemplate({ state: 'approved', stateSeq: 2 })
    const trig: GladePlanTriggerV1 = {
      runId: 'run_1',
      templateId: tpl2.templateId,
      slug: tpl2.slug,
      machineId: tpl2.machineId,
      triggerKind: 'cron',
      triggerKey: 'cron:2026-12-28T15:00:00Z',
      scheduledAt: '2026-12-28T15:00:00Z',
      missedWindowDisposition: 'on-time',
      origin: { kind: 'automation', surface: 'scheduler' },
      triggeredAt: '2026-12-28T15:00:01Z',
    }
    const step: GladePlanStepV1 = {
      runId: 'run_1',
      stepId: 'audit',
      kind: 'pre-step',
      exitCode: 1,
      durationMs: 1200,
      summary: '1 critical advisory found.',
      completedAt: '2026-12-28T15:00:02Z',
    }
    const runStart: GladePlanRunV1 = {
      runId: 'run_1',
      templateId: tpl2.templateId,
      definitionDigest: tpl2.definitionDigest,
      slug: tpl2.slug,
      machineId: tpl2.machineId,
      phase: 'started',
      status: 'running',
      recordedAt: '2026-12-28T15:00:01Z',
    }
    const runDone: GladePlanRunV1 = {
      ...runStart,
      phase: 'completed',
      status: 'ok',
      usage: { turns: 4, costUsd: 0.18 },
      recordedAt: '2026-12-28T15:04:00Z',
    }
    const prop = await sampleProposal()
    const propDigest = await computePlanProposalDigest(prop)
    const dec1: GladePlanDecisionV1 = {
      targetKind: 'proposal',
      targetId: prop.proposalId,
      targetDigest: propDigest,
      decision: 'approved',
      confirmationSurface: 'workbench-local',
      decidedAt: '2026-12-28T16:15:00Z',
    }
    const dec2: GladePlanDecisionV1 = {
      ...dec1,
      decision: 'denied',
      decidedAt: '2026-12-28T16:16:00Z',
    }
    const execDisp: GladePlanExecutionV1 = {
      proposalId: prop.proposalId,
      decisionMessageId: 'msg_7',
      effectsDigest: prop.effectsDigest,
      phase: 'dispatched',
      status: 'dispatched',
      delegationThreadId: 'msg_del_1',
      recordedAt: '2026-12-28T16:15:02Z',
    }
    const execTerm: GladePlanExecutionV1 = {
      ...execDisp,
      phase: 'terminal',
      status: 'succeeded',
      artifacts: ['https://github.com/acme/web/pull/42'],
      recordedAt: '2026-12-28T16:16:30Z',
    }

    const thread: BoardThread = {
      root: makeMsg(
        'msg_1',
        'glade-plan.template',
        tpl1,
        formatPlanTemplateBlock(tpl1),
      ),
      replies: [
        makeMsg(
          'msg_2',
          'glade-plan.template',
          tpl2,
          formatPlanTemplateBlock(tpl2),
        ),
        makeMsg(
          'msg_3',
          'glade-plan.trigger',
          trig,
          formatPlanTriggerBlock(trig),
        ),
        makeMsg('msg_4', 'glade-plan.step', step, formatPlanStepBlock(step)),
        makeMsg(
          'msg_5',
          'glade-plan.run',
          runStart,
          formatPlanRunBlock(runStart),
        ),
        makeMsg(
          'msg_6',
          'glade-plan.run',
          runDone,
          formatPlanRunBlock(runDone),
        ),
        makeMsg(
          'msg_7',
          'glade-plan.proposal',
          prop,
          formatPlanProposalBlock(prop),
        ),
        makeMsg(
          'msg_8',
          'glade-plan.decision',
          dec1,
          formatPlanDecisionBlock(dec1),
        ),
        makeMsg(
          'msg_9',
          'glade-plan.decision',
          dec2,
          formatPlanDecisionBlock(dec2),
        ),
        makeMsg(
          'msg_10',
          'glade-plan.execution',
          execDisp,
          formatPlanExecutionBlock(execDisp),
        ),
        makeMsg(
          'msg_11',
          'glade-plan.execution',
          execTerm,
          formatPlanExecutionBlock(execTerm),
        ),
      ],
    }
    assert.ok(thread.root.text.includes('glade-plan.template@1'))

    const reduced = reduceProtocolThread(gladePlanProtocol, thread, {
      roleBindings: {
        owner: (by) => by.profile === undefined,
        worker: (by) => by.profile !== undefined,
      },
    })
    assert.deepEqual(reduced.diagnostics, [])
    assert.equal(
      reduced.state.latestTemplateByKey[
        planTemplateKey(tpl2.machineId, tpl2.slug)
      ]?.data.state,
      'approved',
    )
    assert.equal(reduced.state.latestRunById['run_1']?.data.status, 'ok')
    assert.equal(
      reduced.state.proposalsById[prop.proposalId]?.data.effectsDigest,
      prop.effectsDigest,
    )
    // First-decision-wins
    assert.equal(
      reduced.state.firstDecisionByTarget[
        planDecisionTargetKey('proposal', prop.proposalId, propDigest)
      ]?.data.decision,
      'approved',
    )
    assert.equal(
      hasProposalExecutionAttempt(reduced.state, prop.proposalId),
      true,
    )
    assert.equal(
      reduced.state.executionByProposalId[prop.proposalId]?.dispatched?.data
        .status,
      'dispatched',
    )
    assert.equal(
      reduced.state.executionByProposalId[prop.proposalId]?.terminal?.data
        .status,
      'succeeded',
    )

    // Strict RFC 0004 namespace isolation: glade@1 and glade-desktop@1 ignore glade-plan.*@1 cleanly
    const colReduced = reduceProtocolThread(gladeDelegationProtocol, thread)
    assert.deepEqual(colReduced.diagnostics, [])
    assert.equal(colReduced.state.assignments.length, 0)

    const deskReduced = reduceProtocolThread(gladeDesktopProtocol, thread)
    assert.deepEqual(deskReduced.diagnostics, [])
    assert.equal(deskReduced.state.requests.length, 0)
  })

  it('validates waivedInputs, post-step frames, and broker inputCoverage on run frames', () => {
    const manualTrigger = gladePlanTriggerSchema['~standard'].validate({
      runId: 'run_0123456789abcdef',
      templateId: 'tpl:repository:morning-prep',
      slug: 'morning-prep',
      machineId: 'mac:dev',
      triggerKind: 'manual',
      triggerKey: 'manual:run_0123456789abcdef',
      waivedInputs: ['personal-gmail'],
      origin: { kind: 'automation', surface: 'cli-local' },
      triggeredAt: '2026-12-31T15:00:00.000Z',
    })
    assert.equal(
      'issues' in manualTrigger && Boolean(manualTrigger.issues),
      false,
    )

    const cronWaive = gladePlanTriggerSchema['~standard'].validate({
      runId: 'run_0123456789abcdef',
      templateId: 'tpl:repository:morning-prep',
      slug: 'morning-prep',
      machineId: 'mac:dev',
      triggerKind: 'cron',
      triggerKey: 'cron:2026-12-31T15:00:00.000Z',
      waivedInputs: ['personal-gmail'],
      origin: { kind: 'automation', surface: 'scheduler' },
      triggeredAt: '2026-12-31T15:00:00.000Z',
    })
    assert.equal('issues' in cronWaive && Boolean(cronWaive.issues), true)

    const postStep = gladePlanStepSchema['~standard'].validate({
      runId: 'run_0123456789abcdef',
      stepId: 'import-brief',
      kind: 'post-step',
      exitCode: 0,
      durationMs: 412,
      summary: 'Imported brief into Neon DailyStore.',
      completedAt: '2026-12-31T15:00:05.000Z',
    })
    assert.equal('issues' in postStep && Boolean(postStep.issues), false)

    const runWithCoverage = gladePlanRunSchema['~standard'].validate({
      runId: 'run_0123456789abcdef',
      templateId: 'tpl:repository:morning-prep',
      definitionDigest: 'a'.repeat(64),
      slug: 'morning-prep',
      machineId: 'mac:dev',
      phase: 'completed',
      status: 'auth_required',
      authScope: 'grant:daily-google-personal',
      reconnectUrl: 'https://daily.localhost/api/connect/google-personal',
      inputCoverage: {
        evaluatedAt: '2026-12-31T15:00:01.000Z',
        allRequiredSatisfied: false,
        entries: [
          {
            id: 'personal-gmail',
            label: 'Personal Gmail',
            onMissing: 'required',
            status: 'auth_required',
            needs: ['personal-gmail-readonly'],
            backingGrant: 'daily-google-personal',
            reconnectUrl: 'https://daily.localhost/api/connect/google-personal',
          },
        ],
      },
      recordedAt: '2026-12-31T15:00:02.000Z',
    })
    assert.equal(
      'issues' in runWithCoverage && Boolean(runWithCoverage.issues),
      false,
    )
  })
})
