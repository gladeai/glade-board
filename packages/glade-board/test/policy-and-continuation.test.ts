import assert from 'node:assert/strict'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import type { ColleagueDirectory } from '../src/coordinator.ts'
import {
  createAgentDelegationExecutor,
  resolveWorkerWorkspace,
} from '../src/executor.ts'
import { handleBoardMcpToolCall } from '../src/mcp.ts'
import {
  mergeProjectPolicies,
  publishBoardProjectPolicy,
  readBoardProjectPolicies,
} from '../src/policies.ts'
import {
  isWorkerPresenceFresh,
  type WorkerPresenceRecord,
} from '../src/presence.ts'
import { addProjectPolicy, initTargetsToml } from '../src/setup.ts'
import { loadTargetsConfig, resolveColleagueViaWorker } from '../src/targets.ts'

describe('targets.toml policies, aliases, and setup helpers', () => {
  it('parses real TOML (comments, multiline arrays, Windows paths), resolves aliases, and fails closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-board-policy-parse-'))
    const configPath = join(dir, 'targets.toml')
    const badPath = join(dir, 'bad.toml')
    try {
      await writeFile(
        configPath,
        `
[targets.work-analyst]
backend = "ahp"
domain = "work"
model = "provider/gemini-2.5-pro"

[targets.personal-gemini]
backend = "google"
domain = "personal"
model = "gemini-2.5-pro"

[aliases.analyst]
work = "work-analyst"
personal = "personal-gemini"

[projects."acme-work/*"] # trailing comment must be preserved
allowed_domains = [
  "work",
]
prefer_domain = "work"

[projects."oss-org/*"]
allowed_domains = ["personal", "work"]
prefer_domain = "personal"
workspace = "C:\\\\Users\\\\dev\\\\repo"
`,
      )

      const ossAnalyst = await resolveColleagueViaWorker({
        configPath,
        project: 'oss-org/daily',
        colleague: 'analyst',
      })
      assert.equal(ossAnalyst.ok, true)
      if (ossAnalyst.ok) {
        assert.equal(ossAnalyst.targetName, 'personal-gemini')
        assert.equal(ossAnalyst.domain, 'personal')
        assert.equal(ossAnalyst.resolvedViaAlias, true)
        assert.equal(ossAnalyst.policy?.workspace, 'C:\\Users\\dev\\repo')
      }

      const workAnalyst = await resolveColleagueViaWorker({
        configPath,
        project: 'acme-work/app',
        colleague: 'analyst',
      })
      assert.equal(workAnalyst.ok, true)
      if (workAnalyst.ok) {
        assert.equal(workAnalyst.targetName, 'work-analyst')
        assert.equal(workAnalyst.domain, 'work')
      }

      const deniedPersonalOnWork = await resolveColleagueViaWorker({
        configPath,
        project: 'acme-work/app',
        colleague: 'personal-gemini',
      })
      assert.equal(deniedPersonalOnWork.ok, false)
      if (!deniedPersonalOnWork.ok) {
        assert.equal(deniedPersonalOnWork.code, 'domain_not_allowed')
      }

      const unlisted = await resolveColleagueViaWorker({
        configPath,
        project: 'unknown-org/secret',
        colleague: 'analyst',
      })
      assert.equal(unlisted.ok, false)
      if (!unlisted.ok) {
        assert.equal(unlisted.code, 'unlisted_project')
        assert.match(unlisted.remediation, /glade-board project add/)
      }

      await writeFile(
        badPath,
        `
[projects."bad/*"]
allowed_domains = []
`,
      )
      await assert.rejects(() => loadTargetsConfig(badPath))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('projects dated observations from config load through board_list_colleagues', async (t) => {
    for (const key of ['GLADE_BOARD_TEAM', 'BOARD_URL']) {
      const previous = process.env[key]
      if (previous !== undefined) {
        delete process.env[key]
        t.after(() => {
          process.env[key] = previous
        })
      }
    }
    const rootDir = await mkdtemp(join(tmpdir(), 'glade-observed-'))
    t.after(() => rm(rootDir, { recursive: true, force: true }))
    const configPath = join(rootDir, 'targets.toml')
    const today = new Date().toISOString().slice(0, 10)
    await writeFile(
      configPath,
      `[targets.analyst]
backend = "ahp"
model = "provider/analyst"
reasoning = "high"
[targets.analyst.observed]
model = "provider/analyst"
reasoning = "high"
at = "${today}"
best_for = ["future-archetype"]
strengths = ["Traces across clients"]
cautions = ["Check older versions"]
evidence = ["board:example", "https://example.org/review"]

[targets.writer]
backend = "claude"
model = "writer"
observed = { model = "writer", at = "2000-01-01" }

[targets.reviewer]
backend = "google"
model = "new"
observed = { model = "old", at = "2000-01-01" }

[targets.coder]
backend = "codex"
model = "coder"
observed = { model = "coder", reasoning = "high", at = "2000-01-01" }
`,
    )
    const { targets } = await loadTargetsConfig(configPath)
    const analyst = targets.find((target) => target.name === 'analyst')
    assert.equal(analyst?.kind, 'colleague')
    assert.deepEqual(analyst.observed, {
      model: 'provider/analyst',
      reasoning: 'high',
      at: today,
      bestFor: ['future-archetype'],
      strengths: ['Traces across clients'],
      cautions: ['Check older versions'],
      evidence: ['board:example', 'https://example.org/review'],
    })
    const statuses = targets.map((target) => {
      assert.equal(target.kind, 'colleague')
      return [target.backend, target.observationStatus] as const
    })
    assert.deepEqual(Object.fromEntries(statuses), {
      ahp: 'current',
      claude: 'aging',
      google: 'model_changed',
      codex: 'reasoning_changed',
    })
    const directory = (await handleBoardMcpToolCall(
      'board_list_colleagues',
      {},
      { rootDir, configPath },
    )) as ColleagueDirectory
    assert.deepEqual(directory.targets, targets)
  })

  it('rejects unknown and invalid observation fields in config load', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-invalid-observed-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const configPath = join(dir, 'targets.toml')
    for (const extra of ['typo = "bad"', 'evidence = ["ok", ""]']) {
      await writeFile(
        configPath,
        `[targets.coder]
backend = "codex"
model = "coder"
[targets.coder.observed]
model = "coder"
at = "2024-02-29"
${extra}
`,
      )
      await assert.rejects(
        loadTargetsConfig(configPath),
        /targets\.coder\.observed/,
      )
    }
  })

  it('scaffolds targets.toml with initTargetsToml and updates policies atomically with addProjectPolicy', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-board-setup-'))
    const configPath = join(dir, 'targets.toml')
    try {
      const init = await initTargetsToml({ configPath })
      assert.equal(init.created, true)
      await addProjectPolicy({
        configPath,
        pattern: 'example-org/*',
        allowedDomains: ['personal', 'work'],
        preferDomain: 'personal',
      })
      const resolved = await resolveColleagueViaWorker({
        configPath,
        project: 'example-org/demo',
        colleague: 'reviewer',
      })
      assert.equal(resolved.ok, true)
      if (resolved.ok) {
        assert.equal(resolved.targetName, 'personal-claude')
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('AHP executor per-thread continuation, opaque refs, and interrupted completion', () => {
  it('reuses per-thread store via opaque threadKey, addresses journal by assignmentId, and fails closed on missing predecessor ref', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-board-ahp-cont-'))
    const logFile = join(dir, 'invocations.jsonl')
    const fakeCodeScript = join(dir, 'fake-code.mjs')
    const fakeBinScript = join(dir, 'fake-agent-delegation.mjs')
    let fakeCode = fakeCodeScript
    let fakeBin = fakeBinScript
    try {
      await writeFile(
        fakeCodeScript,
        `#!/usr/bin/env node
process.stdout.write(JSON.stringify([{ host: { instanceId: "inst-test-1" } }]));
`,
        { mode: 0o755 },
      )
      await chmod(fakeCodeScript, 0o755)

      await writeFile(
        fakeBinScript,
        `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const [cmd, sub, store, reqPath] = process.argv.slice(2);
const req = JSON.parse(readFileSync(reqPath, 'utf8'));
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cmd, sub, store, req }) + '\\n');
if (sub === 'prepare') {
  process.stdout.write(JSON.stringify({ status: 'prepared' }));
} else if (sub === 'launch') {
  process.stdout.write(JSON.stringify({
    status: 'accepted',
    assignment: { version: 1, operation: req.kind, key: req.key, kind: req.kind }
  }));
} else if (sub === 'result') {
  process.stdout.write(JSON.stringify({
    status: 'terminal',
    completion: { status: 'complete', answerText: 'OK ' + req.assignment.kind },
    turn: { state: 'complete', responseParts: [{ kind: 'markdown', content: 'OK ' + req.assignment.kind }] }
  }));
}
`,
        { mode: 0o755 },
      )
      await chmod(fakeBinScript, 0o755)
      if (process.platform === 'win32') {
        fakeCode = join(dir, 'fake-code.cmd')
        await writeFile(
          fakeCode,
          `@echo off\r\n"${process.execPath}" "${fakeCodeScript}" %*\r\n`,
        )
        fakeBin = join(dir, 'fake-agent-delegation.cmd')
        await writeFile(
          fakeBin,
          `@echo off\r\n"${process.execPath}" "${fakeBinScript}" %*\r\n`,
        )
      }

      const executor = createAgentDelegationExecutor({
        target: {
          kind: 'colleague',
          name: 'work-reviewer',
          backend: 'ahp',
          domain: 'work',
          model: 'provider/frontier-model',
          code: fakeCode,
        },
        binaryPath: fakeBin,
        runsDir: join(dir, 'runs'),
        defaultWorkspace: dir,
      })

      const round1 = await executor.executeTurn({
        threadId: 'thread-42',
        attemptId: 'att-1',
        signal: new AbortController().signal,
        assignment: {
          assignmentId: 'assign-1',
          project: { name: 'gladeai/agent-plugins', workspace: dir },
          target: { profile: 'work-reviewer', constraints: {} },
          guidance: { artifactDigest: 'local', revision: 'v1' },
          brief: { promptHash: 'sha256:1', summary: 'Round 1 review' },
          reviewPolicy: 'independent_review',
        },
      })
      assert.equal(round1.outcome, 'completed_turn')
      assert.ok(round1.conversationRef)
      // Opaque conversationRef must not leak host absolute filesystem paths.
      assert.ok(!round1.conversationRef.includes(dir))

      // Malformed/missing predecessor ref must fail closed, never start fresh.
      const badCont = await executor.executeTurn({
        threadId: 'thread-42',
        attemptId: 'att-bad',
        signal: new AbortController().signal,
        assignment: {
          assignmentId: 'assign-bad',
          project: { name: 'gladeai/agent-plugins', workspace: dir },
          target: { profile: 'work-reviewer', constraints: {} },
          guidance: { artifactDigest: 'local', revision: 'v1' },
          brief: { promptHash: 'sha256:bad', summary: 'Should refuse' },
          predecessor: {
            threadId: 'thread-42',
            contributionId: 'contrib-att-1',
          },
          reviewPolicy: 'independent_review',
        },
      })
      assert.equal(badCont.outcome, 'failed')
      assert.equal(badCont.error, 'missing_or_malformed_predecessor_ref')

      const round2 = await executor.executeTurn({
        threadId: 'thread-42',
        attemptId: 'att-2',
        signal: new AbortController().signal,
        assignment: {
          assignmentId: 'assign-2',
          project: { name: 'gladeai/agent-plugins', workspace: dir },
          target: { profile: 'work-reviewer', constraints: {} },
          guidance: { artifactDigest: 'local', revision: 'v1' },
          brief: { promptHash: 'sha256:2', summary: 'Round 2 follow-up' },
          predecessor: {
            threadId: 'thread-42',
            contributionId: 'contrib-att-1',
            conversationRef: round1.conversationRef,
          },
          reviewPolicy: 'independent_review',
        },
      })
      assert.equal(round2.outcome, 'completed_turn')
      assert.equal(round2.summary, 'OK continue')

      const calls = (await readFile(logFile, 'utf8'))
        .trim()
        .split('\n')
        .map(
          (l) =>
            JSON.parse(l) as {
              sub: string
              store: string
              req: Record<string, unknown>
            },
        )
      const launches = calls.filter((c) => c.sub === 'launch')
      assert.equal(launches.length, 2)
      assert.equal(launches[0]!.store, launches[1]!.store)
      assert.equal(launches[0]!.req.kind, 'start')
      assert.ok(launches[0]!.req.config)
      // Verify journal identity uses assignmentId alone (not attemptId).
      const orig0 = launches[0]!.req.original as {
        callId: string
        submissionId: string
      }
      assert.equal(orig0.callId, 'assign-1')
      assert.equal(orig0.submissionId, 'assign-1')
      assert.equal(launches[1]!.req.kind, 'continue')
      assert.equal(launches[1]!.req.config, undefined)
      assert.deepEqual(launches[1]!.req.predecessor, {
        version: 1,
        operation: 'start',
        key: 'work-reviewer',
        kind: 'start',
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('resolves worker-side [projects.*].workspace before assignment path and refuses nonexistent cross-machine paths', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-board-ws-'))
    const localCheckout = join(dir, 'agent-plugins')
    const configPath = join(dir, 'targets.toml')
    try {
      await mkdir(localCheckout, { recursive: true })
      await writeFile(
        configPath,
        `[projects."gladeai/agent-plugins"]
allowed_domains = ["personal", "work"]
prefer_domain = "personal"
workspace = ${JSON.stringify(localCheckout)}
`,
      )

      // Worker's local [projects.*].workspace wins over caller's foreign path.
      const bound = await resolveWorkerWorkspace({
        projectName: 'gladeai/agent-plugins',
        assignmentWorkspace: '/nonexistent/caller/path/agent-plugins',
        configPath,
        defaultWorkspace: dir,
      })
      assert.equal(bound.ok, true)
      if (bound.ok) {
        assert.equal(bound.workspace, localCheckout)
        assert.equal(bound.source, 'project_policy')
      }

      // Unmapped project with a foreign caller path fails closed instead of falling back to defaultWorkspace.
      const missing = await resolveWorkerWorkspace({
        projectName: 'other/repo',
        assignmentWorkspace: '/nonexistent/caller/path/repo',
        configPath,
        defaultWorkspace: dir,
      })
      assert.equal(missing.ok, false)
      if (!missing.ok) {
        assert.match(missing.reason, /refusing to fall back/i)
        assert.match(missing.remediation, /glade-board project add/)
      }

      // Explicitly workspace-independent task (`workspaceMode: "none"`) uses isolated scratch dir.
      const scratchDir = join(dir, 'isolated-scratch')
      const noneRes = await resolveWorkerWorkspace({
        projectName: 'other/repo',
        workspaceMode: 'none',
        scratchDir,
        configPath,
      })
      assert.equal(noneRes.ok, true)
      if (noneRes.ok) {
        assert.equal(noneRes.workspace, scratchDir)
        assert.equal(noneRes.source, 'scratch')
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('evaluates worker presence freshness against record TTL', () => {
    const now = Date.parse('2026-12-14T20:00:00Z')
    const fresh: WorkerPresenceRecord = {
      schemaVersion: 1,
      machineId: 'win:test',
      platform: 'win32',
      updatedAt: '2026-12-14T19:57:00Z',
      ttlMs: 300_000,
      targets: [],
    }
    const stale: WorkerPresenceRecord = {
      ...fresh,
      updatedAt: '2026-12-14T19:50:00Z',
    }
    assert.equal(isWorkerPresenceFresh(fresh, { nowMs: now }), true)
    assert.equal(isWorkerPresenceFresh(stale, { nowMs: now }), false)
  })

  it('enforces worker-side [projects.*].allowed_domains fail-closed', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-board-policy-'))
    const configPath = join(dir, 'targets.toml')
    try {
      await writeFile(
        configPath,
        `[projects."acme-work/*"]
allowed_domains = ["work"]
prefer_domain = "work"
workspace = ${JSON.stringify(dir)}
`,
      )
      const personalExec = createAgentDelegationExecutor({
        target: {
          kind: 'colleague',
          name: 'personal-claude',
          backend: 'claude',
          domain: 'personal',
        },
        binaryPath: '/bin/true',
        runsDir: join(dir, 'runs'),
        configPath,
      })
      const denied = await personalExec.checkProjectPolicy?.('acme-work/secret')
      assert.equal(denied?.allowed, false)

      const workExec = createAgentDelegationExecutor({
        target: {
          kind: 'colleague',
          name: 'work-fable',
          backend: 'ahp',
          domain: 'work',
        },
        binaryPath: '/bin/true',
        runsDir: join(dir, 'runs'),
        configPath,
      })
      const allowed = await workExec.checkProjectPolicy?.('acme-work/secret')
      assert.equal(allowed?.allowed, true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('attests machine identity and enforces machine constraints for cross-machine affinity', () => {
    const exec = createAgentDelegationExecutor({
      target: {
        kind: 'colleague',
        name: 'personal-claude',
        backend: 'claude',
        domain: 'personal',
      },
      binaryPath: '/bin/true',
      runsDir: '/tmp/runs',
      machineId: 'win:TESTBOX',
    })
    assert.equal(exec.attested.machine, 'win:TESTBOX')
    assert.equal(exec.attested.capabilities.steering, false)
  })

  it('fails closed on missing, empty, malformed, and unmatched project policy configurations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-board-failclosed-'))
    try {
      // 1. Empty [projects.*] table: role alias must NOT silently default to work.
      const emptyPoliciesPath = join(dir, 'empty-policies.toml')
      await writeFile(
        emptyPoliciesPath,
        `
[targets.work-fable]
backend = "ahp"
domain = "work"

[targets.personal-claude]
backend = "claude"
domain = "personal"

[aliases.fable]
work = "work-fable"
personal = "personal-claude"
`,
      )
      const aliasNoPolicy = await resolveColleagueViaWorker({
        configPath: emptyPoliciesPath,
        project: 'wycats/personal-repo',
        colleague: 'fable',
      })
      assert.equal(aliasNoPolicy.ok, false)
      if (!aliasNoPolicy.ok) {
        assert.equal(aliasNoPolicy.code, 'unlisted_project')
        assert.match(aliasNoPolicy.remediation, /glade-board project add/)
      }

      // Explicit target name still resolves when no [projects.*] table exists.
      const explicitNoPolicy = await resolveColleagueViaWorker({
        configPath: emptyPoliciesPath,
        project: 'wycats/personal-repo',
        colleague: 'personal-claude',
      })
      assert.equal(explicitNoPolicy.ok, true)

      // 2. Worker-side checkProjectPolicy: missing targets.toml fails closed.
      const missingPath = join(dir, 'missing-targets.toml')
      const missingExec = createAgentDelegationExecutor({
        target: {
          kind: 'colleague',
          name: 'personal-claude',
          backend: 'claude',
          domain: 'personal',
        },
        binaryPath: '/bin/true',
        runsDir: join(dir, 'runs'),
        configPath: missingPath,
      })
      const missingRes = await missingExec.checkProjectPolicy?.('wycats/app')
      assert.equal(missingRes?.allowed, false)

      // 3. Worker-side checkProjectPolicy: empty [projects.*] with domain-scoped target fails closed.
      const emptyPath = join(dir, 'empty-targets.toml')
      await writeFile(
        emptyPath,
        `[targets.personal-claude]
backend = "claude"
domain = "personal"
`,
      )
      const emptyExec = createAgentDelegationExecutor({
        target: {
          kind: 'colleague',
          name: 'personal-claude',
          backend: 'claude',
          domain: 'personal',
        },
        binaryPath: '/bin/true',
        runsDir: join(dir, 'runs'),
        configPath: emptyPath,
      })
      const emptyRes = await emptyExec.checkProjectPolicy?.('wycats/app')
      assert.equal(emptyRes?.allowed, false)

      // 4. Worker-side checkProjectPolicy: malformed targets.toml fails closed.
      const malformedPath = join(dir, 'malformed-targets.toml')
      await writeFile(malformedPath, '[[[ not valid toml')
      const malformedExec = createAgentDelegationExecutor({
        target: {
          kind: 'colleague',
          name: 'personal-claude',
          backend: 'claude',
          domain: 'personal',
        },
        binaryPath: '/bin/true',
        runsDir: join(dir, 'runs'),
        configPath: malformedPath,
      })
      const malformedRes =
        await malformedExec.checkProjectPolicy?.('wycats/app')
      assert.equal(malformedRes?.allowed, false)

      // 5. Worker-side checkProjectPolicy: populated-but-unmatched project fails closed.
      const populatedPath = join(dir, 'populated-targets.toml')
      await writeFile(
        populatedPath,
        `[projects."acme/*"]
allowed_domains = ["work"]
prefer_domain = "work"
`,
      )
      const unmatchedExec = createAgentDelegationExecutor({
        target: {
          kind: 'colleague',
          name: 'work-fable',
          backend: 'ahp',
          domain: 'work',
        },
        binaryPath: '/bin/true',
        runsDir: join(dir, 'runs'),
        configPath: populatedPath,
      })
      const unmatchedRes =
        await unmatchedExec.checkProjectPolicy?.('other/repo')
      assert.equal(unmatchedRes?.allowed, false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('publishes, reads, and merges Board-synced org billing policies without leaking local workspace paths', async () => {
    const { board: createVercelBoard } = await import('@vercel/board')
    const { local } = await import('@vercel/board/backend-local')
    const memBoard = createVercelBoard({ backend: local({ memory: true }) })

    await publishBoardProjectPolicy(memBoard, {
      pattern: 'wycats/*',
      allowedDomains: ['personal', 'work'],
      preferDomain: 'personal',
    })
    await publishBoardProjectPolicy(memBoard, {
      pattern: 'acme/*',
      allowedDomains: ['work'],
      preferDomain: 'work',
    })

    const boardPolicies = await readBoardProjectPolicies(memBoard)
    assert.equal(boardPolicies.length, 2)
    assert.equal(boardPolicies[0]?.pattern, 'acme/*')
    assert.equal(boardPolicies[0]?.workspace, undefined)
    assert.equal(boardPolicies[1]?.pattern, 'wycats/*')
    assert.equal(boardPolicies[1]?.preferDomain, 'personal')

    // Local [projects.*] entry overrides exact pattern and keeps machine-local workspace.
    const merged = mergeProjectPolicies(
      [
        {
          pattern: 'wycats/*',
          allowedDomains: ['personal'],
          preferDomain: 'personal',
          workspace: 'C:\\Users\\dev\\wycats',
        },
      ],
      boardPolicies,
    )
    const acme = merged.find((p) => p.pattern === 'acme/*')
    const wycats = merged.find((p) => p.pattern === 'wycats/*')
    assert.deepEqual(acme?.allowedDomains, ['work'])
    assert.equal(acme?.workspace, undefined)
    assert.deepEqual(wycats?.allowedDomains, ['personal'])
    assert.equal(wycats?.workspace, 'C:\\Users\\dev\\wycats')

    // Worker with empty local [projects.*] authorizes using Board-synced policies.
    const dir = await mkdtemp(join(tmpdir(), 'glade-board-syncpol-'))
    try {
      const emptyPath = join(dir, 'targets.toml')
      await writeFile(
        emptyPath,
        `[targets.personal-claude]
backend = "claude"
domain = "personal"
`,
      )
      const exec = createAgentDelegationExecutor({
        target: {
          kind: 'colleague',
          name: 'personal-claude',
          backend: 'claude',
          domain: 'personal',
        },
        binaryPath: '/bin/true',
        runsDir: join(dir, 'runs'),
        configPath: emptyPath,
        getBoardPolicies: () => readBoardProjectPolicies(memBoard),
      })
      assert.equal(
        (await exec.checkProjectPolicy?.('wycats/demo'))?.allowed,
        true,
      )
      assert.equal(
        (await exec.checkProjectPolicy?.('acme/secret'))?.allowed,
        false,
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
