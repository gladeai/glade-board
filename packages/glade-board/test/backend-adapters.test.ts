import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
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
import { PROVIDER_ADAPTERS } from '../src/backend-adapters.ts'
import { runSubprocess } from '../src/subprocess.ts'
import { resolveGladeWorkerBinary } from '../src/worker-bin.ts'

async function makeFakeActionWorker(dir: string): Promise<string> {
  const scriptPath = join(dir, 'fake-action-worker.mjs')
  const body = [
    `import { readFileSync } from 'node:fs'`,
    `const args = process.argv.slice(2)`,
    `const cmd = args[1]`,
    `const req = JSON.parse(readFileSync(args[3], 'utf8'))`,
    `if (cmd === 'status') {`,
    `  const state = req.action.key === 'running' ? 'running' : 'stopped'`,
    `  process.stdout.write(JSON.stringify({ owner: { state } }) + '\\n')`,
    `} else if (cmd === 'stop') {`,
    `  const status = req.action.key === 'running' ? 'stopped' : 'not-running'`,
    `  process.stdout.write(JSON.stringify({ status, cooperative: true }) + '\\n')`,
    `} else if (cmd === 'dispose') {`,
    `  if (req.action.key === 'active') {`,
    `    process.stdout.write(JSON.stringify({ status: 'skipped', code: 'active_turn', reason: 'active' }) + '\\n')`,
    `  } else if (req.action.key === 'already') {`,
    `    process.stdout.write(JSON.stringify({ status: 'already-disposed', session: 'ahp-session:/x' }) + '\\n')`,
    `  } else if (req.dryRun) {`,
    `    process.stdout.write(JSON.stringify({ status: 'eligible', session: 'ahp-session:/x' }) + '\\n')`,
    `  } else {`,
    `    process.stdout.write(JSON.stringify({ status: 'disposed', session: 'ahp-session:/x' }) + '\\n')`,
    `  }`,
    `}`,
  ].join('\n')
  if (process.platform === 'win32') {
    await writeFile(scriptPath, body + '\n', 'utf8')
    const cmdPath = join(dir, 'fake-action-worker.cmd')
    await writeFile(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      'utf8',
    )
    return cmdPath
  }
  await writeFile(scriptPath, `#!${process.execPath}\n${body}\n`, 'utf8')
  await chmod(scriptPath, 0o755)
  return scriptPath
}

describe('RFC 0009 Slice 3: exhaustive ProviderBackendAdapter and <backend> dispose seams', () => {
  it('registers all four backends exhaustively', () => {
    assert.deepEqual(Object.keys(PROVIDER_ADAPTERS).sort(), [
      'ahp',
      'claude',
      'codex',
      'google',
    ])
  })

  it('ahpAdapter excludes saved_assignment and maps status/dispose outcomes accurately', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-ahp-adapter-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const fakeBin = await makeFakeActionWorker(dir)
    const op = 'a'.repeat(64)

    const savedRes = await PROVIDER_ADAPTERS.ahp.disposeHostSession(
      {
        backend: 'ahp',
        targetKind: 'saved_assignment',
        runDir: dir,
      },
      { dryRun: false, binaryPath: fakeBin },
    )
    assert.equal(savedRes.outcome, 'unsupported')
    assert.equal(savedRes.code, 'saved_assignment_excluded')

    assert.equal(
      await PROVIDER_ADAPTERS.ahp.checkLiveness(
        {
          backend: 'ahp',
          runDir: dir,
          actionStore: dir,
          actionRef: {
            version: 1,
            operation: op,
            key: 'running',
            kind: 'start',
          },
        },
        { binaryPath: fakeBin },
      ),
      'alive',
    )
    assert.equal(
      await PROVIDER_ADAPTERS.ahp.checkLiveness(
        {
          backend: 'ahp',
          runDir: dir,
          actionStore: dir,
          actionRef: {
            version: 1,
            operation: op,
            key: 'stopped',
            kind: 'start',
          },
        },
        { binaryPath: fakeBin },
      ),
      'stopped',
    )

    const eligible = await PROVIDER_ADAPTERS.ahp.disposeHostSession(
      {
        backend: 'ahp',
        runDir: dir,
        actionStore: dir,
        actionRef: { version: 1, operation: op, key: 'ok', kind: 'start' },
      },
      { dryRun: true, binaryPath: fakeBin },
    )
    assert.equal(eligible.outcome, 'eligible')

    const active = await PROVIDER_ADAPTERS.ahp.disposeHostSession(
      {
        backend: 'ahp',
        runDir: dir,
        actionStore: dir,
        actionRef: { version: 1, operation: op, key: 'active', kind: 'start' },
      },
      { dryRun: false, binaryPath: fakeBin },
    )
    assert.equal(active.outcome, 'still_active')
    assert.equal(active.code, 'active_turn')

    const already = await PROVIDER_ADAPTERS.ahp.disposeHostSession(
      {
        backend: 'ahp',
        runDir: dir,
        actionStore: dir,
        actionRef: { version: 1, operation: op, key: 'already', kind: 'start' },
      },
      { dryRun: false, binaryPath: fakeBin },
    )
    assert.equal(already.outcome, 'disposed')
    assert.equal(already.code, 'already_disposed')
  })

  it('claudeAdapter disposes delegated sessions across worktree/required/none while preserving interactive siblings and runs/', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-claude-adapter-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const workerBin = await resolveGladeWorkerBinary()
    const claudeDir = join(dir, 'claude-home')

    const interactiveId = 'aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb'
    const sharedProj = join(claudeDir, 'projects', '-srv-repo-demo')
    await mkdir(sharedProj, { recursive: true })
    await writeFile(
      join(sharedProj, `${interactiveId}.jsonl`),
      '{"type":"user","message":{"role":"user","content":"interactive human"}}\n',
      'utf8',
    )

    const modes = [
      {
        mode: 'required',
        id: '11111111-aaaa-bbbb-cccc-000000000001',
        projDir: sharedProj,
        expectDirRemoved: false,
      },
      {
        mode: 'worktree',
        id: '11111111-aaaa-bbbb-cccc-000000000002',
        projDir: join(
          claudeDir,
          'projects',
          '-srv-demo--local-share-glade-board-worktrees-assign-wt-1',
        ),
        expectDirRemoved: true,
      },
      {
        mode: 'none',
        id: '11111111-aaaa-bbbb-cccc-000000000003',
        projDir: join(
          claudeDir,
          'projects',
          '-srv-demo--local-share-glade-board-runs-assign-none-att-1-scratch',
        ),
        expectDirRemoved: true,
      },
    ] as const

    for (const entry of modes) {
      const runDir = join(dir, 'runs', entry.mode, 'runner')
      await mkdir(runDir, { recursive: true })
      await mkdir(entry.projDir, { recursive: true })
      await writeFile(
        join(entry.projDir, `${entry.id}.jsonl`),
        '{"type":"user","message":{"role":"user","content":"delegated turn"}}\n',
        'utf8',
      )
      await writeFile(
        join(runDir, 'intent.json'),
        JSON.stringify({ sessionId: entry.id }),
        'utf8',
      )
      await writeFile(
        join(runDir, 'completion.json'),
        JSON.stringify({ sessionId: entry.id, ok: true }),
        'utf8',
      )
      await writeFile(
        join(runDir, 'final.txt'),
        `final-${entry.mode}\n`,
        'utf8',
      )

      const handle = {
        backend: 'claude' as const,
        runDir,
        nativeSessionId: entry.id,
        claudeDir,
      }
      assert.equal(
        await PROVIDER_ADAPTERS.claude.checkLiveness(handle, {
          binaryPath: workerBin,
        }),
        'stopped',
      )

      const dry = await PROVIDER_ADAPTERS.claude.disposeHostSession(handle, {
        dryRun: true,
        binaryPath: workerBin,
      })
      assert.equal(dry.outcome, 'eligible')
      assert.equal(existsSync(join(entry.projDir, `${entry.id}.jsonl`)), true)

      const applied = await PROVIDER_ADAPTERS.claude.disposeHostSession(
        handle,
        { dryRun: false, binaryPath: workerBin },
      )
      assert.equal(applied.outcome, 'disposed')
      assert.equal(existsSync(join(entry.projDir, `${entry.id}.jsonl`)), false)
      assert.equal(existsSync(entry.projDir), !entry.expectDirRemoved)
      // Readable runs/ transcript MUST survive disposal.
      assert.equal(
        await readFile(join(runDir, 'final.txt'), 'utf8'),
        `final-${entry.mode}\n`,
      )
    }

    // Negative control: interactive Claude session sharing the repo cwd survived untouched!
    assert.equal(existsSync(join(sharedProj, `${interactiveId}.jsonl`)), true)
  })

  it('codexAdapter and googleAdapter verify provenance, liveness, and dry-run eligibility via glade-worker', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-codex-google-adapter-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const workerBin = await resolveGladeWorkerBinary()

    // 1. Codex
    const codexRun = join(dir, 'codex-run')
    const codexHome = join(dir, 'codex-home')
    await mkdir(codexRun, { recursive: true })
    await mkdir(codexHome, { recursive: true })
    const tid = '22222222-3333-4444-5555-666666666666'
    await writeFile(
      join(codexRun, 'intent.json'),
      JSON.stringify({ provider: 'codex', codexHome }),
      'utf8',
    )
    assert.equal(
      await PROVIDER_ADAPTERS.codex.checkLiveness({
        backend: 'codex',
        runDir: codexRun,
      }),
      'unverified',
    )
    await writeFile(
      join(codexRun, 'completion.json'),
      JSON.stringify({ provider: 'codex', codexHome, threadId: tid, ok: true }),
      'utf8',
    )
    await writeFile(
      join(codexRun, 'events.jsonl'),
      `{"type":"thread.started","thread_id":"${tid}"}\n{"type":"turn.completed"}\n`,
      'utf8',
    )
    assert.equal(
      await PROVIDER_ADAPTERS.codex.checkLiveness({
        backend: 'codex',
        runDir: codexRun,
      }),
      'stopped',
    )
    const codexDry = await PROVIDER_ADAPTERS.codex.disposeHostSession(
      {
        backend: 'codex',
        runDir: codexRun,
        nativeSessionId: tid,
        codexHome,
      },
      { dryRun: true, binaryPath: workerBin },
    )
    assert.equal(codexDry.outcome, 'eligible')

    // 2. Google (Antigravity)
    const googleRun = join(dir, 'google-run')
    const googleLineage = join(dir, 'google-lineage')
    await mkdir(googleRun, { recursive: true })
    await mkdir(googleLineage, { recursive: true })
    const cid = '33333333-4444-5555-6666-777777777777'
    await writeFile(
      join(googleRun, 'intent.json'),
      JSON.stringify({
        provider: 'antigravity',
        model: 'gemini-4-neon',
        lineage: googleLineage,
      }),
      'utf8',
    )
    await writeFile(
      join(googleRun, 'completion.json'),
      JSON.stringify({
        provider: 'antigravity',
        conversationId: cid,
        ok: true,
      }),
      'utf8',
    )
    await writeFile(
      join(googleLineage, 'owner.json'),
      JSON.stringify({ pid: process.pid, dir: googleRun }),
      'utf8',
    )
    assert.equal(
      await PROVIDER_ADAPTERS.google.checkLiveness({
        backend: 'google',
        runDir: googleRun,
      }),
      'alive',
    )
    const googleActive = await PROVIDER_ADAPTERS.google.disposeHostSession(
      {
        backend: 'google',
        runDir: googleRun,
        nativeSessionId: cid,
      },
      { dryRun: true, binaryPath: workerBin },
    )
    assert.equal(googleActive.outcome, 'still_active')

    await rm(join(googleLineage, 'owner.json'))
    assert.equal(
      await PROVIDER_ADAPTERS.google.checkLiveness({
        backend: 'google',
        runDir: googleRun,
      }),
      'stopped',
    )
    const googleDry = await PROVIDER_ADAPTERS.google.disposeHostSession(
      {
        backend: 'google',
        runDir: googleRun,
        nativeSessionId: cid,
      },
      { dryRun: true, binaryPath: workerBin },
    )
    assert.equal(googleDry.outcome, 'eligible')
  })

  it('ahpAdapter.stopAttempt invokes action stop and excludes saved_assignment', async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-ahp-stop-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const fakeBin = await makeFakeActionWorker(dir)
    const op = 'b'.repeat(64)

    const saved = await PROVIDER_ADAPTERS.ahp.stopAttempt?.(
      {
        backend: 'ahp',
        targetKind: 'saved_assignment',
        runDir: dir,
        actionStore: dir,
        actionRef: { version: 1, operation: op, key: 'running', kind: 'start' },
      },
      { binaryPath: fakeBin },
    )
    assert.equal(saved, 'unverified')

    const stopped = await PROVIDER_ADAPTERS.ahp.stopAttempt?.(
      {
        backend: 'ahp',
        runDir: dir,
        actionStore: dir,
        actionRef: { version: 1, operation: op, key: 'running', kind: 'start' },
      },
      { binaryPath: fakeBin },
    )
    assert.equal(stopped, 'stopped')

    const idle = await PROVIDER_ADAPTERS.ahp.stopAttempt?.(
      {
        backend: 'ahp',
        runDir: dir,
        actionStore: dir,
        actionRef: { version: 1, operation: op, key: 'stopped', kind: 'start' },
      },
      { binaryPath: fakeBin },
    )
    assert.equal(idle, 'not_running')
  })

  it(
    'runSubprocess escalates SIGTERM to SIGKILL on Unix when child ignores SIGTERM',
    { skip: process.platform === 'win32' },
    async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'glade-sigkill-'))
      t.after(() => rm(dir, { recursive: true, force: true }))
      const readyPath = join(dir, 'ready')
      const ctrl = new AbortController()
      const proc = runSubprocess(
        process.execPath,
        [
          '-e',
          `const fs = require('node:fs'); process.on('SIGTERM', () => {}); fs.writeFileSync(${JSON.stringify(readyPath)}, 'ok'); setInterval(() => {}, 1000);`,
        ],
        { env: process.env, signal: ctrl.signal },
      )
      const waitDeadline = Date.now() + 10_000
      while (!existsSync(readyPath) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.equal(existsSync(readyPath), true, 'child installed SIGTERM trap')
      const abortAt = Date.now()
      ctrl.abort()
      const res = await proc
      const elapsedMs = Date.now() - abortAt
      assert.equal(res.signal, 'SIGKILL')
      assert.ok(elapsedMs >= 2500 && elapsedMs < 10_000, `elapsed=${elapsedMs}`)
    },
  )
})
