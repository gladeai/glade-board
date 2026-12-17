import assert from 'node:assert/strict'
import { execFile as execFileCb } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  createAssignment,
  readCollaborationThread,
} from '@gladeai/glade-board-protocol/collaboration'
import { board as createVercelBoard } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import {
  fetchThreadCheckpoint,
  publishThreadCheckpoint,
} from '../src/checkpoint-cli.ts'
import {
  createVercelBoardHandle,
  ensureCollaborationSchemas,
} from '../src/index.ts'
import {
  exportWorktreeCheckpoint,
  importCheckpointBundle,
  isBlockedSecretPath,
  materializeAttemptWorktree,
} from '../src/worktree.ts'
import { runWorkerTask, type DelegationExecutor } from '../src/worker.ts'

async function makeUserHttpBoard() {
  const serverBoard = createVercelBoard({
    backend: local({ memory: true }),
    authenticate: async () => ({
      kind: 'person' as const,
      id: 'local:user:test-dev',
      handle: 'test-dev',
      name: 'Test Developer',
      email: 'test-dev@example.com',
    }),
  })
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    const url = `http://127.0.0.1${req.url ?? '/'}`
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === 'string') headers.set(k, v)
      else if (Array.isArray(v)) headers.set(k, v.join(', '))
    }
    const method = req.method ?? 'GET'
    const init: RequestInit =
      method === 'GET' || method === 'HEAD'
        ? { method, headers }
        : { method, headers, body: Buffer.concat(chunks) }
    const webRes = await serverBoard.fetch(new Request(url, init))
    res.writeHead(webRes.status, Object.fromEntries(webRes.headers))
    res.end(Buffer.from(await webRes.arrayBuffer()))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  const prevBoardUrl = process.env.BOARD_URL
  const prevBoardToken = process.env.BOARD_TOKEN
  process.env.BOARD_URL = `http://127.0.0.1:${port}/api/board`
  process.env.BOARD_TOKEN = 'test-token'
  const client = createVercelBoard()
  await ensureCollaborationSchemas(client)
  const handle = createVercelBoardHandle(client)
  return {
    handle,
    async close() {
      if (prevBoardUrl === undefined) delete process.env.BOARD_URL
      else process.env.BOARD_URL = prevBoardUrl
      if (prevBoardToken === undefined) delete process.env.BOARD_TOKEN
      else process.env.BOARD_TOKEN = prevBoardToken
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

const execFile = promisify(execFileCb)

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFile('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  })
  return stdout.trim()
}

async function createSampleRepo(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  await git(dir, 'init', '-b', 'main')
  await writeFile(join(dir, 'README.md'), '# Sample\n', 'utf8')
  await writeFile(join(dir, 'hello.txt'), 'line 1\n', 'utf8')
  await git(dir, 'add', '-A')
  await git(dir, 'commit', '-m', 'initial commit')
  return git(dir, 'rev-parse', 'HEAD')
}

test('isBlockedSecretPath blocks .env and private key filenames', () => {
  assert.equal(isBlockedSecretPath('.env'), true)
  assert.equal(isBlockedSecretPath('apps/web/.env.local'), true)
  assert.equal(isBlockedSecretPath('.ssh/id_ed25519'), true)
  assert.equal(isBlockedSecretPath('certs/server.pem'), true)
  assert.equal(isBlockedSecretPath('certs/private.key'), true)
  assert.equal(isBlockedSecretPath('src/index.ts'), false)
  assert.equal(isBlockedSecretPath('README.md'), false)
})

test('worktree checkpoint round-trip: materialize, edit, export thin bundle, import into separate repo', async () => {
  const root = await mkdtemp(join(tmpdir(), 'glade-wt-test-'))
  try {
    const sourceRepo = join(root, 'source-repo')
    const targetRepo = join(root, 'target-repo')
    const gladeRoot = join(root, 'glade-root')
    const baseOid = await createSampleRepo(sourceRepo)
    await execFile('git', [
      '-c',
      'core.autocrlf=false',
      'clone',
      sourceRepo,
      targetRepo,
    ])

    const mat = await materializeAttemptWorktree({
      gladeRootDir: gladeRoot,
      projectName: 'example-org/sample',
      sourceRepoPath: sourceRepo,
      attemptKey: 'att-roundtrip-1',
      revision: baseOid,
    })

    // Worker edits files in isolated worktree (no writable .git inside worktreeDir).
    assert.equal(
      await readFile(join(mat.worktreeDir, 'hello.txt'), 'utf8'),
      'line 1\n',
    )

    // Unchanged worktree returns null (no empty checkpoint bundle).
    const noChange = await exportWorktreeCheckpoint({
      bareDir: mat.bareDir,
      worktreeDir: mat.worktreeDir,
      baseOid: mat.baseOid,
      message: 'noop',
    })
    assert.equal(noChange, null)

    // Make an edit and add a binary file.
    await writeFile(
      join(mat.worktreeDir, 'hello.txt'),
      'line 1\nline 2 from worker\n',
      'utf8',
    )
    const binaryBytes = new Uint8Array([0x00, 0xff, 0x10, 0x20, 0x7f, 0x80])
    await writeFile(join(mat.worktreeDir, 'data.bin'), binaryBytes)

    const exported = await exportWorktreeCheckpoint({
      bareDir: mat.bareDir,
      worktreeDir: mat.worktreeDir,
      baseOid: mat.baseOid,
      message: 'worker checkpoint 1',
    })
    assert.ok(exported)
    assert.equal(exported.baseOid, baseOid)
    assert.deepEqual([...exported.files].sort(), ['data.bin', 'hello.txt'])
    assert.ok(exported.diffstat.includes('hello.txt'))
    assert.ok(exported.bundleBytes.byteLength > 0)

    // Source repo remains untouched.
    assert.equal(
      await readFile(join(sourceRepo, 'hello.txt'), 'utf8'),
      'line 1\n',
    )

    // Import bundle into a separate checkout without touching its working tree.
    const importedOid = await importCheckpointBundle({
      targetRepoPath: targetRepo,
      bundleBytes: exported.bundleBytes,
      expectedSha256: exported.sha256,
      expectedCommitOid: exported.commitOid,
      refName: 'refs/glade/thread-1/r1',
    })
    assert.equal(importedOid, exported.commitOid)
    assert.equal(
      await readFile(join(targetRepo, 'hello.txt'), 'utf8'),
      'line 1\n',
    )
    const fetchedHello = await git(
      targetRepo,
      'show',
      'refs/glade/thread-1/r1:hello.txt',
    )
    assert.equal(fetchedHello, 'line 1\nline 2 from worker')

    // Round 2: materialize from the Round 1 checkpoint bundle cleanly.
    const mat2 = await materializeAttemptWorktree({
      gladeRootDir: gladeRoot,
      projectName: 'example-org/sample',
      sourceRepoPath: sourceRepo,
      attemptKey: 'att-roundtrip-2',
      revision: baseOid,
      inputBundleBytes: exported.bundleBytes,
      inputSha256: exported.sha256,
      inputCommitOid: exported.commitOid,
    })
    assert.equal(mat2.baseOid, exported.commitOid)
    assert.equal(
      await readFile(join(mat2.worktreeDir, 'hello.txt'), 'utf8'),
      'line 1\nline 2 from worker\n',
    )
  } finally {
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    })
  }
})

test('exportWorktreeCheckpoint refuses secret files like .env', async () => {
  const root = await mkdtemp(join(tmpdir(), 'glade-wt-secret-'))
  try {
    const sourceRepo = join(root, 'source-repo')
    const gladeRoot = join(root, 'glade-root')
    const baseOid = await createSampleRepo(sourceRepo)
    const mat = await materializeAttemptWorktree({
      gladeRootDir: gladeRoot,
      projectName: 'example-org/secret-test',
      sourceRepoPath: sourceRepo,
      attemptKey: 'att-secret-1',
      revision: baseOid,
    })
    await writeFile(join(mat.worktreeDir, '.env'), 'API_KEY=secret\n', 'utf8')
    await assert.rejects(
      () =>
        exportWorktreeCheckpoint({
          bareDir: mat.bareDir,
          worktreeDir: mat.worktreeDir,
          baseOid: mat.baseOid,
          message: 'should fail',
        }),
      /potential secret file\(s\): \.env/,
    )
  } finally {
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    })
  }
})

test('runWorkerTask uploads worktree checkpoint attachment onto Board verdict and imports cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'glade-wt-e2e-'))
  const srv = await makeUserHttpBoard()
  try {
    const sourceRepo = join(root, 'source-repo')
    const targetRepo = join(root, 'target-repo')
    const gladeRoot = join(root, 'glade-root')
    const baseOid = await createSampleRepo(sourceRepo)
    await execFile('git', [
      '-c',
      'core.autocrlf=false',
      'clone',
      sourceRepo,
      targetRepo,
    ])

    const { handle } = srv
    const msg = await createAssignment(handle, 'delegation/sample', {
      assignmentId: 'assign-wt-e2e-1',
      project: {
        name: 'example-org/sample',
        workspaceMode: 'worktree',
        revision: baseOid,
      },
      target: {
        profile: 'worker-wt',
        constraints: { host: 'claude' },
      },
      guidance: { artifactDigest: 'local', revision: 'v1' },
      brief: { promptHash: 'sha256:e2e', summary: 'Update hello.txt' },
      reviewPolicy: 'independent_review',
    })

    const executor: DelegationExecutor = {
      profile: 'worker-wt',
      attested: {
        host: 'claude',
        machine: 'test-machine',
        accountPrincipal: 'test-user',
        model: 'claude-test',
        modelAttestation: 'per_turn',
        capabilities: {
          streaming: false,
          steering: false,
          liveSkillServing: false,
        },
      },
      async executeTurn({ assignment, attemptId, signal }) {
        const mat = await materializeAttemptWorktree({
          gladeRootDir: gladeRoot,
          projectName: assignment.project.name,
          sourceRepoPath: sourceRepo,
          attemptKey: attemptId,
          revision: assignment.project.revision,
          signal,
        })
        await writeFile(
          join(mat.worktreeDir, 'hello.txt'),
          'updated via board checkpoint\n',
          'utf8',
        )
        const checkpointExport = await exportWorktreeCheckpoint({
          bareDir: mat.bareDir,
          worktreeDir: mat.worktreeDir,
          baseOid: mat.baseOid,
          message: `checkpoint ${attemptId}`,
          signal,
        })
        assert.ok(checkpointExport)
        return {
          outcome: 'completed_turn',
          hasWrittenReply: true,
          summary: 'Updated hello.txt in isolated worktree.',
          checkpointExport,
        }
      },
    }

    const outcome = await runWorkerTask({
      board: handle,
      taskId: msg.id,
      executor,
    })
    assert.equal(outcome.status, 'verdict_posted')

    const thread = await handle.readThread(msg.id)
    const view = readCollaborationThread(thread)
    const verdict = view.verdicts.at(-1)
    assert.ok(verdict)
    assert.ok(verdict.data.checkpoint)
    assert.equal(verdict.data.checkpoint.baseOid, baseOid)
    assert.deepEqual(verdict.data.checkpoint.files, ['hello.txt'])
    assert.ok(verdict.data.summary.includes('glade-board fetch'))

    // Download the Board attachment and import into targetRepo.
    assert.ok(handle.download)
    const downloadedBytes = await handle.download(
      verdict.data.checkpoint.attachmentId,
    )
    await importCheckpointBundle({
      targetRepoPath: targetRepo,
      bundleBytes: downloadedBytes,
      expectedSha256: verdict.data.checkpoint.sha256,
      expectedCommitOid: verdict.data.checkpoint.commitOid,
      refName: `refs/glade/${msg.id}/r1`,
    })
    const content = await git(
      targetRepo,
      'show',
      `refs/glade/${msg.id}/r1:hello.txt`,
    )
    assert.equal(content, 'updated via board checkpoint')
  } finally {
    await srv.close()
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    })
  }
})

test('fetchThreadCheckpoint and publishThreadCheckpoint honor publish policy and refuse overwriting existing remote branches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'glade-wt-pub-'))
  const srv = await makeUserHttpBoard()
  try {
    const bareOrigin = join(root, 'origin.git')
    const sourceRepo = join(root, 'source-repo')
    const coordRepo = join(root, 'coord-repo')
    const gladeRoot = join(root, 'glade-root')

    await execFile('git', ['init', '--bare', '-b', 'main', bareOrigin])
    const baseOid = await createSampleRepo(sourceRepo)
    await git(sourceRepo, 'remote', 'add', 'origin', bareOrigin)
    await git(sourceRepo, 'push', '-u', 'origin', 'main')
    await execFile('git', [
      '-c',
      'core.autocrlf=false',
      'clone',
      bareOrigin,
      coordRepo,
    ])

    const { handle } = srv
    const msg = await createAssignment(handle, 'delegation/sample', {
      assignmentId: 'assign-wt-pub-1',
      project: {
        name: 'example-org/sample',
        workspaceMode: 'worktree',
        revision: baseOid,
      },
      target: {
        profile: 'worker-wt',
        constraints: { host: 'claude' },
      },
      guidance: { artifactDigest: 'local', revision: 'v1' },
      brief: { promptHash: 'sha256:pub', summary: 'Publish test' },
      reviewPolicy: 'independent_review',
    })

    const executor: DelegationExecutor = {
      profile: 'worker-wt',
      attested: {
        host: 'claude',
        machine: 'test-machine',
        accountPrincipal: 'test-user',
        model: 'claude-test',
        modelAttestation: 'per_turn',
        capabilities: {
          streaming: false,
          steering: false,
          liveSkillServing: false,
        },
      },
      async executeTurn({ assignment, attemptId, signal }) {
        const mat = await materializeAttemptWorktree({
          gladeRootDir: gladeRoot,
          projectName: assignment.project.name,
          sourceRepoPath: sourceRepo,
          attemptKey: attemptId,
          revision: assignment.project.revision,
          signal,
        })
        await writeFile(
          join(mat.worktreeDir, 'hello.txt'),
          'promoted via publish\n',
          'utf8',
        )
        const checkpointExport = await exportWorktreeCheckpoint({
          bareDir: mat.bareDir,
          worktreeDir: mat.worktreeDir,
          baseOid: mat.baseOid,
          message: `checkpoint ${attemptId}`,
          signal,
        })
        assert.ok(checkpointExport)
        return {
          outcome: 'completed_turn',
          hasWrittenReply: true,
          summary: 'Ready to promote.',
          checkpointExport,
        }
      },
    }

    const outcome = await runWorkerTask({
      board: handle,
      taskId: msg.id,
      executor,
    })
    assert.equal(outcome.status, 'verdict_posted')

    // Fetch imports without mutating coordRepo's working tree.
    const fetched = await fetchThreadCheckpoint({
      handle,
      threadId: msg.id,
      repoPath: coordRepo,
    })
    assert.equal(fetched.round, 1)
    assert.equal(
      await readFile(join(coordRepo, 'hello.txt'), 'utf8'),
      'line 1\n',
    )
    assert.equal(
      await git(coordRepo, 'show', `${fetched.refName}:hello.txt`),
      'promoted via publish',
    )

    // publish = "never" refuses pushing to origin.
    await assert.rejects(
      () =>
        publishThreadCheckpoint({
          handle,
          threadId: msg.id,
          repoPath: coordRepo,
          localConfig: {
            targets: [],
            aliases: [],
            projects: [
              {
                pattern: 'example-org/*',
                allowedDomains: ['personal'],
                preferDomain: 'personal',
                publish: 'never',
              },
            ],
          },
        }),
      /publish = "never"/,
    )

    // Explicit publish pushes a fresh branch to origin.
    const published = await publishThreadCheckpoint({
      handle,
      threadId: msg.id,
      repoPath: coordRepo,
      branch: 'glade/test-promote',
    })
    assert.equal(published.branch, 'glade/test-promote')
    const remoteRef = await git(
      bareOrigin,
      'rev-parse',
      'refs/heads/glade/test-promote',
    )
    assert.equal(remoteRef, published.checkpoint.commitOid)

    // Re-publishing to the same branch refuses to overwrite.
    await assert.rejects(
      () =>
        publishThreadCheckpoint({
          handle,
          threadId: msg.id,
          repoPath: coordRepo,
          branch: 'glade/test-promote',
        }),
      /already exists on origin/,
    )
  } finally {
    await srv.close()
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    })
  }
})
