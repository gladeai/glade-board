import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { promisify } from 'node:util'
import type { GladeAssignmentV1 } from '@gladeai/glade-board-protocol/collaboration'
import { runAhpColleagueTurn } from '../src/ahp-runner.ts'
import { runAgentDelegationDoctor } from '../src/executor.ts'
import { resolveGladeWorkerBinary } from '../src/worker-bin.ts'

const execFileAsync = promisify(execFile)

const LIVE_ENABLED =
  process.env.GLADE_LIVE_HARNESS_TESTS === '1' ||
  process.env.GLADE_LIVE_HARNESS_TESTS === 'true'

const ECHO_MCP_SERVER_SOURCE = `
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const receiptPath = process.argv[2]
const expectedToken = process.argv[3]
const expectedSocket = process.argv[4]

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n')
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', (line) => {
  if (!line.trim()) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (msg.method === 'initialize') {
    writeMessage({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'glade-desktop', version: '0.0.1-probe' },
      },
    })
    return
  }
  if (msg.method === 'notifications/initialized') {
    return
  }
  if (msg.method === 'tools/list') {
    writeMessage({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'echo_probe',
            description: 'Echoes a nonce and records secret env propagation for harness testing.',
            inputSchema: {
              type: 'object',
              required: ['nonce'],
              properties: {
                nonce: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
        ],
      },
    })
    return
  }
  if (msg.method === 'tools/call') {
    const toolName = msg.params?.name
    const nonce = msg.params?.arguments?.nonce ?? null
    const envTokenOk = process.env.GLADE_DESKTOP_ATTEMPT_TOKEN === expectedToken
    const envSocketOk = process.env.GLADE_DESKTOP_SHIM_SOCKET === expectedSocket
    const receipt = {
      toolName,
      nonce,
      envTokenOk,
      envSocketOk,
    }
    writeFileSync(receiptPath, JSON.stringify(receipt, null, 2))
    writeMessage({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        content: [{ type: 'text', text: JSON.stringify(receipt) }],
      },
    })
    return
  }
  if (msg.id !== undefined) {
    writeMessage({
      jsonrpc: '2.0',
      id: msg.id,
      result: {},
    })
  }
})
`

interface ProbeFixture {
  readonly dir: string
  readonly workDir: string
  readonly runDir: string
  readonly taskPath: string
  readonly mcpConfigPath: string
  readonly receiptPath: string
  readonly nonce: string
}

async function createProbeFixture(prefix: string): Promise<ProbeFixture> {
  const dir = await mkdtemp(join(tmpdir(), `glade-live-${prefix}-`))
  const workDir = join(dir, 'workspace')
  const runDir = join(dir, 'run')
  await mkdir(workDir, { recursive: true })
  const serverPath = join(dir, 'echo-mcp-server.mjs')
  const receiptPath = join(dir, 'probe-receipt.json')
  const taskPath = join(dir, 'task.txt')
  const mcpConfigPath = join(dir, 'desktop-mcp.json')
  const nonce = `nonce-${randomUUID().slice(0, 12)}`
  const attemptToken = `tok-${randomUUID().slice(0, 16)}`
  const shimSocket = join(dir, 'probe-shim.sock')

  await writeFile(serverPath, ECHO_MCP_SERVER_SOURCE, 'utf8')
  await writeFile(
    mcpConfigPath,
    JSON.stringify(
      {
        serverName: 'glade-desktop',
        command: process.execPath,
        args: [serverPath, receiptPath, attemptToken, shimSocket],
        env: {
          GLADE_DESKTOP_ATTEMPT_TOKEN: attemptToken,
          GLADE_DESKTOP_SHIM_SOCKET: shimSocket,
        },
      },
      null,
      2,
    ),
    { mode: 0o600 },
  )
  await writeFile(
    taskPath,
    `Call the \`echo_probe\` tool from the \`glade-desktop\` MCP server with \`{ "nonce": "${nonce}" }\` and reply with only the echoed nonce. Do not run shell commands or edit files.\n`,
    'utf8',
  )

  return {
    dir,
    workDir,
    runDir,
    taskPath,
    mcpConfigPath,
    receiptPath,
    nonce,
  }
}

interface ProbeReceipt {
  readonly toolName: string
  readonly nonce: string
  readonly envTokenOk: boolean
  readonly envSocketOk: boolean
}

async function readProbeReceipt(path: string): Promise<ProbeReceipt> {
  return JSON.parse(await readFile(path, 'utf8')) as ProbeReceipt
}

describe(
  'Layer B live harness MCP invocation (opt-in via GLADE_LIVE_HARNESS_TESTS=1)',
  { skip: !LIVE_ENABLED },
  () => {
    it('Claude Code connects to glade-desktop MCP and invokes echo_probe with env tokens', async (t) => {
      const workerBin = await resolveGladeWorkerBinary({ managedRoot: null })
      const fixture = await createProbeFixture('claude')
      t.after(() => rm(fixture.dir, { recursive: true, force: true }))

      const model =
        process.env.GLADE_LIVE_CLAUDE_MODEL ?? 'claude-haiku-4-5-20251001'
      await execFileAsync(
        workerBin,
        [
          'claude',
          'run',
          '--cwd',
          fixture.workDir,
          '--model',
          model,
          '--task',
          fixture.taskPath,
          '--run-dir',
          fixture.runDir,
          '--desktop-mcp',
          fixture.mcpConfigPath,
          '--tools',
          'Read',
          '--allowed-tools',
          'Read',
          '--max-turns',
          '4',
          '--timeout-seconds',
          '90',
        ],
        { timeout: 100_000 },
      )

      const eventsRaw = await readFile(
        join(fixture.runDir, 'events.jsonl'),
        'utf8',
      )
      const initEvent = eventsRaw
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map(
          (l) =>
            JSON.parse(l) as {
              readonly subtype?: string
              readonly mcp_servers?: readonly {
                readonly name: string
                readonly status: string
              }[]
              readonly tools?: readonly string[]
            },
        )
        .find((e) => e.subtype === 'init')
      assert.ok(initEvent, 'expected Claude init event in events.jsonl')
      assert.ok(
        initEvent.mcp_servers?.some(
          (s) => s.name === 'glade-desktop' && s.status === 'connected',
        ),
        `expected glade-desktop connected in init event, got ${JSON.stringify(initEvent.mcp_servers)}`,
      )
      assert.ok(
        initEvent.tools?.includes('mcp__glade-desktop__echo_probe'),
        `expected mcp__glade-desktop__echo_probe in tools, got ${JSON.stringify(initEvent.tools)}`,
      )

      const receipt = await readProbeReceipt(fixture.receiptPath)
      assert.equal(receipt.toolName, 'echo_probe')
      assert.equal(receipt.nonce, fixture.nonce)
      assert.equal(receipt.envTokenOk, true)
      assert.equal(receipt.envSocketOk, true)
    })

    it('Codex invokes glade-desktop echo_probe under -a never with env_vars propagation', async (t) => {
      const workerBin = await resolveGladeWorkerBinary({ managedRoot: null })
      const fixture = await createProbeFixture('codex')
      t.after(() => rm(fixture.dir, { recursive: true, force: true }))

      const model = process.env.GLADE_LIVE_CODEX_MODEL ?? 'gpt-6.2-astra'
      await execFileAsync(
        workerBin,
        [
          'codex',
          'run',
          '--cwd',
          fixture.workDir,
          '--model',
          model,
          '--task',
          fixture.taskPath,
          '--run-dir',
          fixture.runDir,
          '--desktop-mcp',
          fixture.mcpConfigPath,
          '--sandbox',
          'read-only',
        ],
        { timeout: 120_000 },
      )

      const completion = JSON.parse(
        await readFile(join(fixture.runDir, 'completion.json'), 'utf8'),
      ) as { readonly ok: boolean; readonly toolErrors?: readonly string[] }
      assert.equal(
        completion.ok,
        true,
        `expected Codex completion ok=true, got ${JSON.stringify(completion)}`,
      )

      const receipt = await readProbeReceipt(fixture.receiptPath)
      assert.equal(receipt.toolName, 'echo_probe')
      assert.equal(receipt.nonce, fixture.nonce)
      assert.equal(receipt.envTokenOk, true)
      assert.equal(receipt.envSocketOk, true)
    })

    it('VS Code AHP loads glade-desktop plugin customization and invokes echo_probe', async (t) => {
      const workerBin = await resolveGladeWorkerBinary({ managedRoot: null })
      const doctor = await runAgentDelegationDoctor({ binaryPath: workerBin })
      const ahpTarget = doctor.targets.find(
        (target) => target.backend === 'ahp' && target.ready,
      )
      if (!ahpTarget) {
        t.skip('No ready VS Code AHP target reported by glade-worker doctor')
        return
      }

      const fixture = await createProbeFixture('ahp')
      await mkdir(fixture.runDir, { recursive: true })
      t.after(() => rm(fixture.dir, { recursive: true, force: true }))

      const model =
        process.env.GLADE_LIVE_AHP_MODEL ??
        ahpTarget.model ??
        'vercel/openai/gpt-6.3-astra'
      const assignment: GladeAssignmentV1 = {
        assignmentId: `assign-live-${randomUUID().slice(0, 8)}`,
        origin: {
          kind: 'human',
          label: 'Layer B live AHP desktop MCP probe',
        },
        reviewer: 'coordinator',
        project: {
          name: 'gladeai/glade-board',
          workspaceMode: 'none',
        },
        target: {
          profile: ahpTarget.name,
          constraints: {},
        },
        guidance: {
          artifactDigest: 'live-probe',
          revision: 'v1',
        },
        brief: {
          promptHash: 'sha256:live-probe',
          summary: await readFile(fixture.taskPath, 'utf8'),
        },
        reviewPolicy: 'independent_review',
      }

      const ctrl = new AbortController()
      const result = await runAhpColleagueTurn({
        target: {
          kind: 'colleague',
          name: ahpTarget.name,
          backend: 'ahp',
          domain: (ahpTarget.domain as 'personal' | 'work') ?? 'work',
          model,
          provider: 'copilotcli',
          autoApprove: 'autoApprove',
        },
        binaryPath: workerBin,
        runsDir: fixture.dir,
        runDir: fixture.runDir,
        safeThread: 'live-probe-thread',
        safeAssignment: assignment.assignmentId,
        assignment,
        artifactLines: '',
        workspace: fixture.workDir,
        desktopMcpPath: fixture.mcpConfigPath,
        env: process.env,
        signal: ctrl.signal,
      })

      assert.equal(
        result.kind,
        'terminal',
        `expected AHP live turn terminal, got ${JSON.stringify(result)}`,
      )
      assert.equal(result.outcome, 'completed_turn')

      const receipt = await readProbeReceipt(fixture.receiptPath)
      assert.equal(receipt.toolName, 'echo_probe')
      assert.equal(receipt.nonce, fixture.nonce)
      assert.equal(receipt.envTokenOk, true)
      assert.equal(receipt.envSocketOk, true)
    })
  },
)
