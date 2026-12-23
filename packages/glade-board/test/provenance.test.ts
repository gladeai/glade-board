import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { postVerdictAndHold } from '@gladeai/glade-board-protocol/collaboration'
import {
  CANONICAL_HOST_IDS,
  normalizeOriginHost,
  resolveDelegationProvenance,
  resolveInspectConsumer,
} from '../src/provenance.ts'
import { formatDelegateUsage, parseDelegateCliArgs } from '../src/setup.ts'
import { sanitizedEnv } from '../src/subprocess.ts'
import { httpBoard } from './http-board.ts'

const execFileAsync = promisify(execFile)
const CLI_PATH = fileURLToPath(new URL('../src/cli.ts', import.meta.url))

describe('resolveDelegationProvenance (shared CLI & MCP resolver)', () => {
  const cases: readonly {
    readonly name: string
    readonly input: Parameters<typeof resolveDelegationProvenance>[0]
    readonly expected:
      | {
          readonly ok: true
          readonly kind: 'agent' | 'human'
          readonly reviewer: 'coordinator' | 'human'
          readonly host?: string
          readonly sessionId?: string
          readonly label?: string
          readonly inferredFrom: string
        }
      | {
          readonly ok: false
          readonly code: string
          readonly exitCode: 2
        }
  }[] = [
    {
      name: 'rule 1: GLADE_ORIGIN_KIND=agent wins over TTY and flags',
      input: {
        surface: 'cli',
        flags: { originKind: 'human', originLabel: 'Nested worker check' },
        env: { GLADE_ORIGIN_KIND: 'agent', GLADE_ORIGIN_HOST: 'claude' },
        tty: { stdin: true, stderr: true },
      },
      expected: {
        ok: true,
        kind: 'agent',
        reviewer: 'coordinator',
        host: 'claude-code',
        label: 'Nested worker check',
        inferredFrom: 'env_kind',
      },
    },
    {
      name: 'rule 1: GLADE_ORIGIN_KIND=human overrides harness env when explicitly forced',
      input: {
        surface: 'cli',
        flags: {},
        env: {
          GLADE_ORIGIN_KIND: 'human',
          GLADE_ORIGIN_LABEL: 'Human shell note',
          ANTIGRAVITY_AGENT: '1',
        },
        tty: { stdin: false, stderr: false },
      },
      expected: {
        ok: true,
        kind: 'human',
        reviewer: 'human',
        label: 'Human shell note',
        inferredFrom: 'env_kind',
      },
    },
    {
      name: 'rule 2: --origin-kind human succeeds in non-TTY script without agent evidence',
      input: {
        surface: 'cli',
        flags: { originKind: 'human', reviewer: 'human' },
        env: {},
        tty: { stdin: false, stderr: false },
      },
      expected: {
        ok: true,
        kind: 'human',
        reviewer: 'human',
        inferredFrom: 'flag_kind',
      },
    },
    {
      name: 'rule 2: --origin-kind human refuses when harness env is present',
      input: {
        surface: 'cli',
        flags: { originKind: 'human' },
        env: { ANTIGRAVITY_AGENT: '1' },
        tty: { stdin: false, stderr: false },
      },
      expected: {
        ok: false,
        code: 'conflicting_origin_kind',
        exitCode: 2,
      },
    },
    {
      name: 'rule 2: --origin-kind human refuses when --origin-session is passed',
      input: {
        surface: 'cli',
        flags: { originKind: 'human', originSessionId: 'sess-1' },
        env: {},
        tty: { stdin: false, stderr: false },
      },
      expected: {
        ok: false,
        code: 'conflicting_origin_kind',
        exitCode: 2,
      },
    },
    {
      name: 'rule 3: --origin-session implies agent/coordinator and beats GLADE_ORIGIN_SESSION_ID',
      input: {
        surface: 'cli',
        flags: {
          originSessionId: 'flag-sess',
          originLabel: 'Inspecting parser',
        },
        env: { GLADE_ORIGIN_SESSION_ID: 'env-sess' },
        tty: { stdin: true, stderr: true },
      },
      expected: {
        ok: true,
        kind: 'agent',
        reviewer: 'coordinator',
        sessionId: 'flag-sess',
        label: 'Inspecting parser',
        inferredFrom: 'session',
      },
    },
    {
      name: 'rule 4: Antigravity harness env infers host + sessionId',
      input: {
        surface: 'cli',
        flags: { originLabel: 'Delegating audit' },
        env: {
          ANTIGRAVITY_AGENT: '1',
          ANTIGRAVITY_CONVERSATION_ID: 'conv-abc',
        },
        tty: { stdin: false, stderr: false },
      },
      expected: {
        ok: true,
        kind: 'agent',
        reviewer: 'coordinator',
        host: 'antigravity',
        sessionId: 'conv-abc',
        label: 'Delegating audit',
        inferredFrom: 'harness_env',
      },
    },
    {
      name: 'rule 4: Claude Code harness env infers canonical claude-code host',
      input: {
        surface: 'cli',
        flags: { originLabel: 'Delegating fix', reviewer: 'human' },
        env: { CLAUDECODE: '1' },
        tty: { stdin: false, stderr: false },
      },
      expected: {
        ok: true,
        kind: 'agent',
        reviewer: 'human',
        host: 'claude-code',
        label: 'Delegating fix',
        inferredFrom: 'harness_env',
      },
    },
    {
      name: 'rule 4: Codex harness env infers codex host + thread sessionId',
      input: {
        surface: 'cli',
        flags: { originLabel: 'Running review' },
        env: { CODEX_THREAD_ID: 'codex-123' },
        tty: { stdin: false, stderr: false },
      },
      expected: {
        ok: true,
        kind: 'agent',
        reviewer: 'coordinator',
        host: 'codex',
        sessionId: 'codex-123',
        label: 'Running review',
        inferredFrom: 'harness_env',
      },
    },
    {
      name: 'rule 4: agent callers must pass --origin-label (never inherit GLADE_ORIGIN_LABEL)',
      input: {
        surface: 'cli',
        flags: {},
        env: {
          ANTIGRAVITY_AGENT: '1',
          GLADE_ORIGIN_LABEL: 'stale env label',
        },
        tty: { stdin: false, stderr: false },
      },
      expected: {
        ok: false,
        code: 'missing_origin_label',
        exitCode: 2,
      },
    },
    {
      name: 'rule 5: interactive TTY defaults to human/human (ignoring piped stdout)',
      input: {
        surface: 'cli',
        flags: {},
        env: {},
        tty: { stdin: true, stderr: true },
      },
      expected: {
        ok: true,
        kind: 'human',
        reviewer: 'human',
        inferredFrom: 'tty',
      },
    },
    {
      name: 'rule 6: unrecognized non-TTY caller fails closed with exit code 2',
      input: {
        surface: 'cli',
        flags: {},
        env: {},
        tty: { stdin: false, stderr: false },
      },
      expected: {
        ok: false,
        code: 'missing_non_tty_provenance',
        exitCode: 2,
      },
    },
    {
      name: 'precedence parity: GLADE_ORIGIN_HOST beats --origin-host and normalizes claude',
      input: {
        surface: 'cli',
        flags: {
          originKind: 'agent',
          originHost: 'codex',
          originLabel: 'Checking parity',
        },
        env: { GLADE_ORIGIN_HOST: 'CLAUDE' },
        tty: { stdin: false, stderr: false },
      },
      expected: {
        ok: true,
        kind: 'agent',
        reviewer: 'coordinator',
        host: 'claude-code',
        label: 'Checking parity',
        inferredFrom: 'flag_kind',
      },
    },
    {
      name: 'MCP surface pins agent/coordinator and requires originLabel',
      input: {
        surface: 'mcp',
        flags: { originHost: 'claude', originLabel: 'Reviewing PR' },
        env: {},
      },
      expected: {
        ok: true,
        kind: 'agent',
        reviewer: 'coordinator',
        host: 'claude-code',
        label: 'Reviewing PR',
        inferredFrom: 'mcp',
      },
    },
    {
      name: 'MCP surface refuses missing originLabel',
      input: {
        surface: 'mcp',
        flags: {},
        env: { GLADE_ORIGIN_LABEL: 'ignored for agents' },
      },
      expected: {
        ok: false,
        code: 'missing_origin_label',
        exitCode: 2,
      },
    },
  ]

  for (const tc of cases) {
    it(tc.name, () => {
      const actual = resolveDelegationProvenance(tc.input)
      if (!tc.expected.ok) {
        assert.equal(actual.ok, false)
        assert.equal(actual.code, tc.expected.code)
        assert.equal(actual.exitCode, tc.expected.exitCode)
        assert.ok(actual.remediation.length > 0)
        return
      }
      assert.equal(actual.ok, true)
      assert.equal(actual.origin.kind, tc.expected.kind)
      assert.equal(actual.reviewer, tc.expected.reviewer)
      assert.equal(actual.origin.host, tc.expected.host)
      assert.equal(actual.origin.sessionId, tc.expected.sessionId)
      assert.equal(actual.origin.label, tc.expected.label)
      assert.equal(actual.inferredFrom, tc.expected.inferredFrom)
    })
  }

  it('exports canonical host IDs and normalizes aliases consistently', () => {
    assert.deepEqual(CANONICAL_HOST_IDS, [
      'antigravity',
      'claude-code',
      'codex',
      'copilot',
      'vscode-copilot',
    ])
    assert.equal(normalizeOriginHost('claude'), 'claude-code')
    assert.equal(normalizeOriginHost('  CLAUDE  '), 'claude-code')
    assert.equal(normalizeOriginHost('Antigravity'), 'antigravity')
    assert.equal(normalizeOriginHost('   '), undefined)

    const vscodeProv = resolveDelegationProvenance({
      surface: 'mcp',
      flags: { originLabel: 'Delegating from VS Code' },
      env: {
        AI_AGENT: 'github_copilot_vscode_agent',
        COPILOT_CLI: '1',
        COPILOT_AGENT_SESSION_ID: 'vsc-sess-42',
      },
    })
    assert.equal(vscodeProv.ok, true)
    assert.equal(vscodeProv.origin.host, 'vscode-copilot')
    assert.equal(vscodeProv.origin.sessionId, 'vsc-sess-42')
  })

  it('resolves inspect consumer identity from env, flags, and harness vars', () => {
    assert.deepEqual(
      resolveInspectConsumer({
        env: {
          GLADE_ORIGIN_HOST: 'claude',
          ANTIGRAVITY_CONVERSATION_ID: 'conv-1',
        },
        originHost: 'codex',
      }),
      { host: 'claude-code', sessionId: 'conv-1' },
    )
    assert.deepEqual(
      resolveInspectConsumer({
        env: { GLADE_ORIGIN_SESSION_ID: 'env-sess' },
        originHost: 'codex',
        sessionId: 'flag-sess',
      }),
      { host: 'codex', sessionId: 'flag-sess' },
    )
  })
})

describe('CLI delegate strict flag parsing, usage spec, and sanitizedEnv', () => {
  it('rejects unknown flags fail-closed so typos cannot flip reviewer defaults', () => {
    assert.throws(
      () =>
        parseDelegateCliArgs(
          ['work-astra', 'check parser', '--reviwer', 'coordinator'],
          'example/app',
        ),
      /Unknown flag "--reviwer"/,
    )
  })

  it('generates delegate usage from one flag spec including reviewer and origin flags', () => {
    const usage = formatDelegateUsage()
    for (const flag of [
      '--reviewer',
      '--origin-kind',
      '--origin-host',
      '--origin-session',
      '--origin-label',
      '--workspace-mode',
      '--dirty',
      '--json',
    ]) {
      assert.ok(usage.includes(flag), `expected usage to include ${flag}`)
    }
  })

  it('stamps GLADE_ORIGIN_KIND=agent in worker sanitizedEnv()', () => {
    const env = sanitizedEnv()
    assert.equal(env.GLADE_ORIGIN_KIND, 'agent')
  })
})

describe('CLI end-to-end provenance refusal and inspect --role owner|observer', () => {
  it('exits with code 2 when invoked non-interactively without provenance', async () => {
    const cleanEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      SYSTEMROOT: process.env.SYSTEMROOT,
      COMSPEC: process.env.COMSPEC,
    }
    await assert.rejects(
      execFileAsync(
        process.execPath,
        [
          CLI_PATH,
          'delegate',
          '--project',
          'example/app',
          '--colleague',
          'worker',
          '--summary',
          'Non-interactive script test',
        ],
        { env: cleanEnv },
      ),
      (err: unknown) => {
        const rec = err as { code?: number; stderr?: string }
        assert.equal(rec.code, 2)
        assert.match(
          rec.stderr ?? '',
          /missing_non_tty_provenance|--origin-kind human --reviewer human/,
        )
        return true
      },
    )
  })

  it('glade-board inspect defaults to observer and settles coordinator verdicts with --role owner', async (t) => {
    const { handle, assign } = await httpBoard(t)
    const { id: threadId } = await assign('assign-cli-inspect-role', {
      kind: 'agent',
      host: 'codex',
      sessionId: 'sess-cli-owner',
      label: 'CLI inspect settle test',
    })
    const worker = handle.as('worker')
    const { held } = await worker.tasks.claim(threadId)
    await postVerdictAndHold(worker, held, threadId, {
      assignmentId: 'assign-cli-inspect-role',
      attemptId: 'att-1',
      contributionId: 'contrib-1',
      outcome: 'completed_turn',
      hasWrittenReply: true,
      summary: 'Done',
    })

    const cliEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GLADE_ORIGIN_HOST: 'codex',
      GLADE_ORIGIN_SESSION_ID: 'sess-cli-owner',
    }

    // Default (--role observer): does NOT settle.
    const observerOut = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'inspect', threadId, '--json'],
      { env: cliEnv },
    )
    const observerView = JSON.parse(observerOut.stdout) as {
      settledOnRead?: boolean
      receipts: unknown[]
      taskState?: { state?: string }
    }
    assert.equal(observerView.settledOnRead, undefined)
    assert.equal(observerView.receipts.length, 0)
    assert.notEqual(observerView.taskState?.state, 'completed')

    // Explicit --role owner: writes glade.receipt@1 and settles to completed.
    const ownerOut = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'inspect', threadId, '--role', 'owner', '--json'],
      { env: cliEnv },
    )
    const ownerView = JSON.parse(ownerOut.stdout) as {
      settledOnRead?: boolean
      receipts: unknown[]
      taskState?: { state?: string }
    }
    assert.equal(ownerView.settledOnRead, true)
    assert.equal(ownerView.receipts.length, 1)
    assert.equal(ownerView.taskState?.state, 'completed')
  })
})
