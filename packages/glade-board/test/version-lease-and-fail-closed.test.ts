import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  acquireRuntimeVersionLease,
  detectManagedRuntimeVersion,
  detectStaleMcpVersion,
  pruneManagedVersions,
} from '../src/install.ts'
import { localBoardStatus, requireBoardUrl } from '../src/local.ts'
import { handleBoardMcpToolCall } from '../src/mcp.ts'
import { resolveGladeWorkerBinary } from '../src/worker-bin.ts'

describe('version leases, stale MCP detection, and fail-closed localBoardStatus', () => {
  it('fails closed in localBoardStatus and requireBoardUrl when targets.toml is invalid or worker binary is broken, instead of falling back to stale server.json', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-fail-closed-status-'))
    const prevTeam = process.env.GLADE_BOARD_TEAM
    const prevUrl = process.env.BOARD_URL
    delete process.env.GLADE_BOARD_TEAM
    delete process.env.BOARD_URL
    try {
      // Plant a stale server.json to prove we do NOT silently fall through to it.
      await writeFile(
        join(dir, 'server.json'),
        JSON.stringify({
          url: 'http://127.0.0.1:1/api/board',
          inspectorUrl: 'http://127.0.0.1:1',
          port: 1,
          pid: 999999,
          boardDir: join(dir, 'board'),
          startedAt: '2026-12-12T00:00:00.000Z',
        }),
      )

      // 1. Missing/broken explicit worker binary fails closed with source: 'config'.
      const missingBin = join(dir, 'pruned-version', 'bin', 'glade-board')
      const configPath = join(dir, 'targets.toml')
      await writeFile(configPath, '[board]\nteam = "acme"\n')

      const binStatus = await localBoardStatus({
        rootDir: dir,
        configPath,
        binaryPath: missingBin,
      })
      assert.equal(binStatus.running, false)
      if (!binStatus.running) {
        assert.equal(binStatus.source, 'config')
        assert.match(
          binStatus.error ?? '',
          /does not exist or is not executable/,
        )
        assert.equal(binStatus.stalePid, undefined)
      }

      await assert.rejects(
        () =>
          requireBoardUrl({
            rootDir: dir,
            configPath,
            binaryPath: missingBin,
          }),
        (err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err)
          assert.match(msg, /targets\.toml/)
          assert.match(msg, /does not exist or is not executable/)
          assert.doesNotMatch(msg, /No local Board is running/)
          return true
        },
      )

      // 2. Corrupt targets.toml fails closed with source: 'config'.
      const badTomlPath = join(dir, 'bad-targets.toml')
      await writeFile(badTomlPath, '[board\nteam = "broken"\n')
      const tomlStatus = await localBoardStatus({
        rootDir: dir,
        configPath: badTomlPath,
      })
      assert.equal(tomlStatus.running, false)
      if (!tomlStatus.running) {
        assert.equal(tomlStatus.source, 'config')
        assert.ok((tomlStatus.error ?? '').length > 0)
        assert.equal(tomlStatus.stalePid, undefined)
      }

      // 3. Explicit GLADE_BOARD_TEAM short-circuits before consulting broken targets.toml.
      process.env.GLADE_BOARD_TEAM = 'env-team'
      const envTeamStatus = await localBoardStatus({
        rootDir: dir,
        configPath: badTomlPath,
        probeTeamBoard: async () => undefined,
      })
      assert.equal(envTeamStatus.running, true)
      if (envTeamStatus.running) {
        assert.equal(envTeamStatus.source, 'team')
        assert.equal(envTeamStatus.team, 'env-team')
      }
      delete process.env.GLADE_BOARD_TEAM

      // 4. Unreachable BOARD_URL fails closed with source: 'env' rather than falling through to server.json.
      process.env.BOARD_URL = 'http://127.0.0.1:1/api/board'
      const unreachableUrlStatus = await localBoardStatus({
        rootDir: dir,
        configPath: badTomlPath,
      })
      assert.equal(unreachableUrlStatus.running, false)
      if (!unreachableUrlStatus.running) {
        assert.equal(unreachableUrlStatus.source, 'env')
        assert.match(unreachableUrlStatus.error ?? '', /unreachable/)
        assert.equal(unreachableUrlStatus.stalePid, undefined)
      }
      delete process.env.BOARD_URL

      // 5. MCP session_list preserves local session reads and surfaces config errors as a remote:board diagnostic.
      const sessionRes = (await handleBoardMcpToolCall(
        'session_list',
        {},
        {
          rootDir: dir,
          cwd: dir,
          configPath: badTomlPath,
        },
      )) as {
        readonly diagnostics?: readonly {
          readonly source: string
          readonly code: string
        }[]
      }
      assert.ok(
        (sessionRes.diagnostics ?? []).some(
          (d) => d.source === 'remote:board' && d.code === 'unavailable',
        ),
      )

      // 6. MCP board_list_colleagues returns structured config error instead of throwing or misreporting stopped.
      const colleaguesRes = (await handleBoardMcpToolCall(
        'board_list_colleagues',
        {},
        {
          rootDir: dir,
          configPath: badTomlPath,
        },
      )) as {
        readonly boardStatus: {
          readonly running: boolean
          readonly source?: string
          readonly error?: string
        }
        readonly remediation?: string
      }
      assert.equal(colleaguesRes.boardStatus.running, false)
      assert.equal(colleaguesRes.boardStatus.source, 'config')
      assert.ok((colleaguesRes.boardStatus.error ?? '').length > 0)
      assert.equal(colleaguesRes.remediation, undefined)
    } finally {
      if (prevTeam === undefined) delete process.env.GLADE_BOARD_TEAM
      else process.env.GLADE_BOARD_TEAM = prevTeam
      if (prevUrl === undefined) delete process.env.BOARD_URL
      else process.env.BOARD_URL = prevUrl
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('detects managed runtime versions, reports stale MCP drift, and holds an OS lease across pruneManagedVersions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-runtime-lease-'))
    try {
      const versionsDir = join(dir, 'versions')
      const oldVer = '0.7.0-dev.aaa1111.100'
      const newVer = '0.7.0-dev.bbb2222.200'
      const oldEntry = join(
        versionsDir,
        oldVer,
        'runtime',
        'dist',
        'install.js',
      )
      await mkdir(join(versionsDir, oldVer, 'runtime', 'dist'), {
        recursive: true,
      })
      await mkdir(join(versionsDir, newVer, 'bin'), { recursive: true })
      await writeFile(oldEntry, 'export {}\n')
      await writeFile(
        join(dir, 'current.json'),
        JSON.stringify({
          schemaVersion: 2,
          version: newVer,
          origin: 'local-dev',
          binaryPath: join(versionsDir, newVer, 'bin', 'glade-board'),
          nodePath: join(versionsDir, newVer, 'runtime', 'node'),
          cliPath: join(versionsDir, newVer, 'runtime', 'cli.mjs'),
          installedAt: '2026-12-27T00:00:00.000Z',
        }),
      )

      const loc = detectManagedRuntimeVersion(oldEntry)
      assert.ok(loc)
      assert.equal(loc.version, oldVer)
      assert.equal(loc.managedRoot, dir)

      const drift = await detectStaleMcpVersion({
        rootDir: dir,
        resolveFrom: oldEntry,
      })
      assert.ok(drift)
      assert.equal(drift.runningVersion, oldVer)
      assert.equal(drift.installedVersion, newVer)

      const workerBin = await resolveGladeWorkerBinary({ managedRoot: null })
      const lease = await acquireRuntimeVersionLease({
        entryPath: oldEntry,
        workerBin,
      })
      assert.ok(lease)
      assert.equal(lease.active, true)

      try {
        const firstPrune = await pruneManagedVersions({
          rootDir: dir,
          activeVersion: newVer,
          workerBin,
        })
        assert.deepEqual(firstPrune.pruned, [])
        assert.deepEqual(firstPrune.retainedInUse, [oldVer])
      } finally {
        lease.release()
      }

      // Give the helper process a brief moment to exit after stdin EOF on all platforms.
      let secondPrune = await pruneManagedVersions({
        rootDir: dir,
        activeVersion: newVer,
        workerBin,
      })
      for (
        let attempt = 0;
        attempt < 10 && !secondPrune.pruned.includes(oldVer);
        attempt += 1
      ) {
        await new Promise((r) => setTimeout(r, 50))
        secondPrune = await pruneManagedVersions({
          rootDir: dir,
          activeVersion: newVer,
          workerBin,
        })
      }
      assert.deepEqual(secondPrune.pruned, [oldVer])
      assert.deepEqual(secondPrune.retainedInUse, [])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
