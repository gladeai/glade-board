import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  hasHelpFlag,
  parseFleetCliArgs,
  resolveCliHelp,
} from '../src/cli-args.ts'
import { FLEET_CONTROL_CHANNEL } from '../src/fleet.ts'
import { httpBoard } from './http-board.ts'

const execFileAsync = promisify(execFile)
const CLI_PATH = fileURLToPath(new URL('../src/cli.ts', import.meta.url))

async function runCli(
  args: readonly string[],
  envOverrides: Readonly<Record<string, string | undefined>> = {},
): Promise<{
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}> {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [CLI_PATH, ...args],
      { env, timeout: 10_000 },
    )
    return { code: 0, stdout, stderr }
  } catch (err) {
    const failed = err as {
      readonly code?: number
      readonly stdout?: string
      readonly stderr?: string
    }
    return {
      code: typeof failed.code === 'number' ? failed.code : 1,
      stdout: failed.stdout ?? '',
      stderr: failed.stderr ?? '',
    }
  }
}

describe('CLI subcommand --help resolution and strict fleet parsing', () => {
  it('detects --help and -h without misreading flag values or post-separator args', () => {
    assert.equal(hasHelpFlag(['--help']), true)
    assert.equal(hasHelpFlag(['--wait', '-h']), true)
    assert.equal(
      hasHelpFlag(['--version', '--help'], new Set(['--version'])),
      true,
    )
    assert.equal(hasHelpFlag(['--reason', '-h'], new Set(['--reason'])), false)
    assert.equal(hasHelpFlag(['--', '--help']), false)
  })

  it('resolves top-level, nested, and `help <topic>` invocations', () => {
    const fleetUpdate = resolveCliHelp(['fleet', 'update', '--help'])
    assert.equal(fleetUpdate.kind, 'help')
    assert.match(fleetUpdate.text, /glade-board fleet update/)
    assert.match(fleetUpdate.text, /--wait/)

    const helpFleetUpdate = resolveCliHelp(['help', 'fleet', 'update'])
    assert.equal(helpFleetUpdate.kind, 'help')
    assert.equal(helpFleetUpdate.text, fleetUpdate.text)

    const fleetTop = resolveCliHelp(['fleet', '--help'])
    assert.equal(fleetTop.kind, 'help')
    assert.match(fleetTop.text, /fleet update/)
    assert.match(fleetTop.text, /fleet status/)

    const cancelWithDashHReason = resolveCliHelp([
      'cancel',
      'msg_1',
      '--assignment-id',
      'a1',
      '--reason',
      '-h',
    ])
    assert.equal(cancelWithDashHReason.kind, 'none')

    const unknownTopic = resolveCliHelp(['help', 'nonexistent'])
    assert.equal(unknownTopic.kind, 'unknown_help_topic')
  })

  it('parses valid fleet update and fleet status args and rejects unknown flags fail-closed', () => {
    assert.deepEqual(
      parseFleetCliArgs([
        'update',
        '--version',
        '0.5.4',
        '--machine',
        'mac:dev',
        '--machine',
        'win:box',
        '--wait',
        '--timeout',
        '45',
        '--json',
        '--dir',
        '/tmp/home',
        '--config',
        '/tmp/targets.toml',
      ]),
      {
        subcommand: 'update',
        requestedVersion: '0.5.4',
        targetMachines: ['mac:dev', 'win:box'],
        wait: true,
        timeoutMs: 45_000,
        json: true,
      },
    )

    assert.deepEqual(parseFleetCliArgs(['status', 'msg_123', '--json']), {
      subcommand: 'status',
      threadId: 'msg_123',
      json: true,
    })

    assert.equal(parseFleetCliArgs(['update', '--help']).subcommand, 'help')
    assert.equal(parseFleetCliArgs(['status', '-h']).subcommand, 'help')

    assert.throws(
      () => parseFleetCliArgs(['update', '--dry-run']),
      /Unknown flag "--dry-run"/,
    )
    assert.throws(
      () => parseFleetCliArgs(['update', '--machines', 'win:box']),
      /Unknown flag "--machines"/,
    )
    assert.throws(
      () => parseFleetCliArgs(['update', 'unexpected-positional']),
      /Unexpected argument "unexpected-positional"/,
    )
    assert.throws(
      () => parseFleetCliArgs(['update', '--timeout', 'abc']),
      /Invalid --timeout "abc"/,
    )
    assert.throws(
      () => parseFleetCliArgs(['update', '--timeout', '0']),
      /Invalid --timeout "0"/,
    )
    assert.throws(
      () => parseFleetCliArgs(['status']),
      /Missing required <threadId>/,
    )
    assert.throws(
      () => parseFleetCliArgs(['status', 'msg_1', '--bogus']),
      /Unknown flag "--bogus"/,
    )
    assert.throws(
      () => parseFleetCliArgs(['bogus']),
      /Unknown fleet subcommand "bogus"/,
    )
  })

  it('prints help for `fleet update --help` without posting a live fleet update to the Board', async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'glade-board-cli-help-'))
    const board = await httpBoard(t)
    try {
      const env = {
        GLADE_BOARD_HOME: tmp,
        AGENT_DELEGATION_CONFIG: join(tmp, 'targets.toml'),
      }

      for (const argv of [
        ['fleet', 'update', '--help'],
        ['fleet', 'update', '-h'],
        ['fleet', 'update', '--wait', '--help'],
        ['fleet', 'status', '--help'],
        ['fleet', '--help'],
        ['help', 'fleet', 'update'],
      ]) {
        const res = await runCli(argv, env)
        assert.equal(
          res.code,
          0,
          `expected exit 0 for ${argv.join(' ')}, got ${String(res.code)} (stderr: ${res.stderr})`,
        )
        assert.match(res.stdout, /Usage:/)
      }

      // Unknown flags on `fleet update` must fail closed before posting.
      const unknownFlag = await runCli(['fleet', 'update', '--dry-run'], env)
      assert.notEqual(unknownFlag.code, 0)
      assert.match(unknownFlag.stderr, /Unknown flag "--dry-run"/)

      // Verify zero fleet update directives were posted to the live Board.
      const page = await board.client.channel(FLEET_CONTROL_CHANNEL).messages()
      assert.equal(page.messages.length, 0)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('prints help cleanly with zero side effects for mutating and server subcommands', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'glade-board-subcmd-help-'))
    try {
      const env = {
        BOARD_URL: undefined,
        GLADE_BOARD_HOME: tmp,
        AGENT_DELEGATION_CONFIG: join(tmp, 'targets.toml'),
      }
      for (const argv of [
        ['setup', '--help'],
        ['update', '--help'],
        ['up', '--help'],
        ['stop', '--help'],
        ['init', '--help'],
        ['project', 'add', '--help'],
        ['inspect', '--help'],
        ['delegate', '--help'],
        ['cancel', '--help'],
        ['review', '--help'],
        ['unblock', '--help'],
        ['fetch', '--help'],
        ['publish', '--help'],
        ['gc', '--help'],
        ['desktop-mcp', '--help'],
        ['mcp', '--help'],
        ['status', '--help'],
        ['logs', '--help'],
        ['targets', '--help'],
        ['worker', '--help'],
      ]) {
        const res = await runCli(argv, env)
        assert.equal(
          res.code,
          0,
          `expected exit 0 for ${argv.join(' ')}, got ${String(res.code)} (stderr: ${res.stderr})`,
        )
        assert.match(res.stdout, /Usage:/)
      }
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })
})
