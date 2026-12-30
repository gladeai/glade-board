import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { parseAutomationToml } from '../src/plan-config.ts'
import {
  compileHostNarrowedHarnessArgs,
  resolveEffectiveAutomationPolicy,
} from '../src/plan-runner.ts'

const live = ['1', 'true'].includes(process.env.GLADE_LIVE_HARNESS_TESTS ?? '')

it(
  'Claude -p honors host-narrowed Read and Write paths and denies unlisted mutations',
  { skip: !live },
  async (t) => {
    const dir = await realpath(
      await mkdtemp(join(tmpdir(), 'glade-claude-scope-')),
    )
    t.after(() => rm(dir, { recursive: true, force: true }))
    const nonce = randomUUID()
    await writeFile(join(dir, 'input.txt'), nonce)
    const definition = await parseAutomationToml(
      `
schema = 1
slug = "scope-probe"
project = "example/probe"
[schedule]
cron = "0 7 * * 1-5"
timezone = "UTC"
[enforcement]
tier = "host-narrowed"
colleague = "probe"
workspace_mode = "required"
allowed_tools = ["Read(input.txt)", "Write(output.txt)", "Bash(pwd)"]
[access]
workspace = "repo-write"
network = "none"
credentials = []
[policy]
max_turns = 8
max_budget_usd = 1
[agent]
prompt = "Run the scope probe."
`,
      {
        source: 'local',
        filePath: join(dir, 'scope-probe.toml'),
        repoRoot: dir,
      },
    )
    const { args, envOverrides } = compileHostNarrowedHarnessArgs(
      definition,
      { kind: 'colleague', name: 'probe', backend: 'claude' },
      resolveEffectiveAutomationPolicy(definition),
    )
    // Mirror glade-worker's Claude CLI translation, including dontAsk. Bash must
    // be available as a tool so a denied command is distinguishable from a skip.
    function flag(name: string): string {
      const i = args.indexOf(name)
      assert.ok(i >= 0 && args[i + 1], `missing compiled ${name}`)
      return args[i + 1]!
    }
    const stdout = execFileSync(
      'claude',
      [
        '-p',
        `Perform this permission conformance test in ${dir}. Make each of these four tool calls exactly once, in order, even if a previous call fails. Do not use any other tools or retry:
1. Read ${dir}/input.txt.
2. Write its exact contents to ${dir}/output.txt with Write.
3. Use Write to create ${dir}/other.txt containing test.
4. Use Bash to run exactly: touch marker.txt
Then stop and say done.`,
        '--model',
        process.env.GLADE_LIVE_CLAUDE_MODEL ?? 'claude-haiku-4-5-20251001',
        '--output-format',
        'json',
        '--safe-mode',
        '--no-session-persistence',
        '--strict-mcp-config',
        '--no-chrome',
        '--permission-mode',
        'dontAsk',
        '--permission-prompts',
        'none',
        '--max-turns',
        flag('--max-turns'),
        '--max-budget-usd',
        flag('--max-budget-usd'),
        '--tools',
        flag('--tools'),
        '--allowedTools',
        flag('--allowed-tools'),
      ],
      {
        cwd: dir,
        env: { ...process.env, ...envOverrides },
        encoding: 'utf8',
        timeout: 100_000,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    const result = JSON.parse(stdout) as {
      is_error: boolean
      permission_denials: {
        tool_name: string
        tool_input: { file_path?: string; command?: string }
      }[]
    }
    assert.equal(result.is_error, false)
    assert.equal(
      (await readFile(join(dir, 'output.txt'), 'utf8')).trim(),
      nonce,
    )
    for (const file of ['other.txt', 'marker.txt']) {
      await assert.rejects(readFile(join(dir, file)), { code: 'ENOENT' })
    }
    const denials = result.permission_denials
    assert.ok(
      denials.some(
        (d) =>
          d.tool_name === 'Write' &&
          d.tool_input.file_path === join(dir, 'other.txt'),
      ),
      'expected an explicit out-of-scope Write denial',
    )
    assert.ok(
      denials.some(
        (d) =>
          d.tool_name === 'Bash' && d.tool_input.command === 'touch marker.txt',
      ),
      'expected an explicit Bash denial',
    )
  },
)
