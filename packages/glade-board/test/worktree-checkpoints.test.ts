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
import { resolveCheckpointChain } from '../src/checkpoint-chain.ts'
import { createBoardCoordinator } from '../src/coordinator.ts'
import {
  createVercelBoardHandle,
  ensureCollaborationSchemas,
} from '../src/index.ts'
import {
  checkpointPinRefForKey,
  exportWorktreeCheckpoint,
  importCheckpointBundle,
  isBlockedSecretPath,
  materializeAttemptWorktree,
  snapshotLocalWorktreeCheckpoint,
  unpinCheckpointRef,
  verifyWorktreeTree,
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

test('isBlockedSecretPath blocks .env and private key filenames while allowing .env templates', () => {
  assert.equal(isBlockedSecretPath('.env'), true)
  assert.equal(isBlockedSecretPath('apps/web/.env.local'), true)
  assert.equal(isBlockedSecretPath('.env.example.local'), true)
  assert.equal(isBlockedSecretPath('.ssh/id_ed25519'), true)
  assert.equal(isBlockedSecretPath('certs/server.pem'), true)
  assert.equal(isBlockedSecretPath('certs/private.key'), true)
  assert.equal(isBlockedSecretPath('.env.example'), false)
  assert.equal(isBlockedSecretPath('apps/web/.env.example'), false)
  assert.equal(isBlockedSecretPath('apps\\web\\.env.sample'), false)
  assert.equal(isBlockedSecretPath('.env.template'), false)
  assert.equal(isBlockedSecretPath('.env.dist'), false)
  assert.equal(isBlockedSecretPath('.env.schema'), false)
  assert.equal(isBlockedSecretPath('.env.local.example'), false)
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
          kind: 'terminal',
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
          kind: 'terminal',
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
      root,
      '--git-dir',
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

test('snapshotLocalWorktreeCheckpoint captures dirty edits without mutating caller index, supports trackedOnly, and blocks secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'glade-wt-snap-'))
  try {
    const repo = join(root, 'repo')
    const baseOid = await createSampleRepo(repo)

    // Clean repo returns changed: false and no checkpoint bundle.
    const clean = await snapshotLocalWorktreeCheckpoint({ repoPath: repo })
    assert.equal(clean.changed, false)
    assert.equal(clean.baseOid, baseOid)
    assert.equal(clean.headOid, baseOid)
    assert.equal(clean.checkpoint, undefined)

    // Dirty tracked edit + untracked file; also stage a different file to
    // verify the caller's real index stays untouched.
    await writeFile(join(repo, 'hello.txt'), 'line 1\nlocal edit\n', 'utf8')
    await writeFile(join(repo, 'untracked.txt'), 'draft notes\n', 'utf8')
    await writeFile(join(repo, 'README.md'), '# Sample\nstaged line\n', 'utf8')
    await git(repo, 'add', 'README.md')
    const statusBefore = await git(repo, 'status', '--porcelain')

    const full = await snapshotLocalWorktreeCheckpoint({ repoPath: repo })
    assert.equal(full.changed, true)
    assert.ok(full.checkpoint)
    assert.equal(full.checkpoint.baseOid, baseOid)
    assert.deepEqual([...full.checkpoint.files].sort(), [
      'README.md',
      'hello.txt',
      'untracked.txt',
    ])
    assert.equal(await git(repo, 'status', '--porcelain'), statusBefore)

    const tracked = await snapshotLocalWorktreeCheckpoint({
      repoPath: repo,
      trackedOnly: true,
    })
    assert.equal(tracked.changed, true)
    assert.ok(tracked.checkpoint)
    assert.deepEqual([...tracked.checkpoint.files].sort(), [
      'README.md',
      'hello.txt',
    ])

    // Secret file in working tree causes snapshot refusal.
    await writeFile(join(repo, '.env'), 'SECRET_KEY=topsecret\n', 'utf8')
    await assert.rejects(
      () => snapshotLocalWorktreeCheckpoint({ repoPath: repo }),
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

test('--dirty delegation ships unpushed commits + dirty edits, executes on remote-only checkout, and fetchThreadCheckpoint imports the multi-hop chain', async () => {
  const root = await mkdtemp(join(tmpdir(), 'glade-wt-dirty-e2e-'))
  const srv = await makeUserHttpBoard()
  try {
    const bareOrigin = join(root, 'origin.git')
    const callerRepo = join(root, 'caller-repo')
    const workerRepo = join(root, 'worker-repo')
    const reviewerRepo = join(root, 'reviewer-repo')
    const gladeRoot = join(root, 'glade-root')
    const configPath = join(root, 'targets.toml')

    await execFile('git', ['init', '--bare', '-b', 'main', bareOrigin])
    const originOid = await createSampleRepo(callerRepo)
    await git(callerRepo, 'remote', 'add', 'origin', bareOrigin)
    await git(callerRepo, 'push', '-u', 'origin', 'main')

    // Worker and reviewer only have origin's pushed commit (originOid).
    await execFile('git', [
      '-c',
      'core.autocrlf=false',
      'clone',
      bareOrigin,
      workerRepo,
    ])
    await execFile('git', [
      '-c',
      'core.autocrlf=false',
      'clone',
      bareOrigin,
      reviewerRepo,
    ])

    // Caller makes an unpushed local commit AND uncommitted tracked + untracked edits.
    await writeFile(
      join(callerRepo, 'unpushed.txt'),
      'from local commit\n',
      'utf8',
    )
    await git(callerRepo, 'add', 'unpushed.txt')
    await git(callerRepo, 'commit', '-m', 'local unpushed commit')
    await writeFile(
      join(callerRepo, 'hello.txt'),
      'line 1\ncaller dirty edit\n',
      'utf8',
    )
    await writeFile(join(callerRepo, 'draft.txt'), 'untracked wip\n', 'utf8')
    const callerStatusBefore = await git(callerRepo, 'status', '--porcelain')

    await writeFile(
      configPath,
      [
        '[targets.worker-wt]',
        'backend = "claude"',
        'domain = "personal"',
        'model = "claude-test"',
        '',
        '[projects."example-org/*"]',
        'allowed_domains = ["personal"]',
        'prefer_domain = "personal"',
        `workspace = ${JSON.stringify(callerRepo)}`,
        '',
      ].join('\n'),
      'utf8',
    )

    const coordinator = createBoardCoordinator({
      configPath,
    })

    // Refuses incompatible --workspace-mode with --dirty.
    const refused = await coordinator.delegate({
      project: 'example-org/sample',
      colleague: 'worker-wt',
      summary: 'Should refuse workspaceMode none with dirty',
      workspaceMode: 'none',
      dirty: true,
      dirtyRepoPath: callerRepo,
    })
    assert.ok('status' in refused && refused.status === 'refused')
    assert.equal(refused.code, 'invalid_workspace_mode')

    // Delegate with --dirty: auto-resolves base to originOid, uploads bundle,
    // sets workspaceMode="worktree", and leaves project.workspace unstamped.
    const delegated = await coordinator.delegate({
      project: 'example-org/sample',
      colleague: 'worker-wt',
      summary: 'Build on top of my local dirty edits',
      dirty: true,
      dirtyRepoPath: callerRepo,
    })
    assert.ok(!('status' in delegated), 'expected delegation to succeed')
    assert.ok(delegated.inputCheckpoint)
    assert.equal(delegated.inputCheckpoint.baseOid, originOid)
    assert.deepEqual([...delegated.inputCheckpoint.files].sort(), [
      'draft.txt',
      'hello.txt',
      'unpushed.txt',
    ])
    assert.equal(
      await git(callerRepo, 'status', '--porcelain'),
      callerStatusBefore,
    )

    const threadAfterDelegate = readCollaborationThread(
      await srv.handle.readThread(delegated.threadId),
    )
    const assignment = threadAfterDelegate.assignments.at(-1)?.data
    assert.ok(assignment)
    assert.equal(assignment.project.workspaceMode, 'worktree')
    assert.equal(assignment.project.revision, originOid)
    assert.equal(assignment.project.workspace, undefined)
    assert.equal(
      assignment.project.inputCheckpoint?.commitOid,
      delegated.inputCheckpoint.commitOid,
    )

    // Worker executes on workerRepo (which only has originOid), materializes
    // caller's inbound checkpoint, edits on top of it, and exports verdict V.
    const executor: DelegationExecutor = {
      profile: 'worker-wt',
      attested: {
        host: 'claude',
        machine: 'remote-worker',
        accountPrincipal: 'test-user',
        model: 'claude-test',
        modelAttestation: 'per_turn',
        capabilities: {
          streaming: false,
          steering: false,
          liveSkillServing: false,
        },
      },
      async executeTurn({
        assignment: assigned,
        attemptId,
        downloadAttachment,
        signal,
      }) {
        assert.ok(assigned.project.inputCheckpoint)
        assert.ok(downloadAttachment)
        const inputBytes = await downloadAttachment(
          assigned.project.inputCheckpoint.attachmentId,
        )
        const mat = await materializeAttemptWorktree({
          gladeRootDir: gladeRoot,
          projectName: assigned.project.name,
          sourceRepoPath: workerRepo,
          attemptKey: attemptId,
          revision: assigned.project.revision,
          inputBundleBytes: inputBytes,
          inputSha256: assigned.project.inputCheckpoint.sha256,
          inputCommitOid: assigned.project.inputCheckpoint.commitOid,
          signal,
        })
        assert.equal(
          await readFile(join(mat.worktreeDir, 'unpushed.txt'), 'utf8'),
          'from local commit\n',
        )
        assert.equal(
          await readFile(join(mat.worktreeDir, 'draft.txt'), 'utf8'),
          'untracked wip\n',
        )
        assert.equal(
          await readFile(join(mat.worktreeDir, 'hello.txt'), 'utf8'),
          'line 1\ncaller dirty edit\n',
        )

        await writeFile(
          join(mat.worktreeDir, 'hello.txt'),
          'line 1\ncaller dirty edit\nworker follow-up\n',
          'utf8',
        )
        await writeFile(
          join(mat.worktreeDir, 'worker-note.txt'),
          'added by remote worker\n',
          'utf8',
        )
        const checkpointExport = await exportWorktreeCheckpoint({
          bareDir: mat.bareDir,
          worktreeDir: mat.worktreeDir,
          baseOid: mat.baseOid,
          message: `worker checkpoint ${attemptId}`,
          signal,
        })
        assert.ok(checkpointExport)
        return {
          kind: 'terminal',
          outcome: 'completed_turn',
          hasWrittenReply: true,
          summary: 'Extended caller dirty edits in isolated worktree.',
          checkpointExport,
        }
      },
    }

    const outcome = await runWorkerTask({
      board: srv.handle,
      taskId: delegated.threadId,
      executor,
    })
    assert.equal(outcome.status, 'verdict_posted')

    // Fetch on a clean third clone (reviewerRepo) that ONLY has originOid:
    // fetchThreadCheckpoint must reconstruct and unbundle the ancestor chain
    // (originOid -> callerSnapshot -> workerVerdict) automatically.
    const fetched = await fetchThreadCheckpoint({
      handle: srv.handle,
      threadId: delegated.threadId,
      repoPath: reviewerRepo,
    })
    assert.equal(fetched.round, 1)
    assert.equal(
      await readFile(join(reviewerRepo, 'hello.txt'), 'utf8'),
      'line 1\n',
    )
    assert.equal(
      await git(reviewerRepo, 'show', `${fetched.refName}:unpushed.txt`),
      'from local commit',
    )
    assert.equal(
      await git(reviewerRepo, 'show', `${fetched.refName}:draft.txt`),
      'untracked wip',
    )
    assert.equal(
      await git(reviewerRepo, 'show', `${fetched.refName}:hello.txt`),
      'line 1\ncaller dirty edit\nworker follow-up',
    )
    assert.equal(
      await git(reviewerRepo, 'show', `${fetched.refName}:worker-note.txt`),
      'added by remote worker',
    )

    // Re-running fetchThreadCheckpoint is idempotent.
    const refetched = await fetchThreadCheckpoint({
      handle: srv.handle,
      threadId: delegated.threadId,
      repoPath: reviewerRepo,
    })
    assert.equal(refetched.checkpoint.commitOid, fetched.checkpoint.commitOid)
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

test('resolveCheckpointChain + multi-hop materialize hydrate 3-round dirty worktree on empty git-cache and enforce retention barrier', async () => {
  const root = await mkdtemp(join(tmpdir(), 'glade-wt-chain-'))
  const srv = await makeUserHttpBoard()
  try {
    const repo = join(root, 'source')
    const gladeA = join(root, 'glade-machine-a')
    const gladeB = join(root, 'glade-machine-b')
    const originOid = await createSampleRepo(repo)

    // 1. Dirty inbound snapshot above originOid.
    await writeFile(join(repo, 'hello.txt'), 'line 1\ndirty input\n', 'utf8')
    const dirty = await snapshotLocalWorktreeCheckpoint({
      repoPath: repo,
      baseCommit: originOid,
    })
    assert.equal(dirty.changed, true)
    assert.ok(dirty.checkpoint)
    await git(repo, 'checkout', '--', 'hello.txt')

    // 2. Round 1 on Machine A with ref pinning + verifyWorktreeTree.
    const pinR1 = checkpointPinRefForKey('assign-r1-att-1')
    const mat1 = await materializeAttemptWorktree({
      gladeRootDir: gladeA,
      projectName: 'example-org/chain-3r',
      sourceRepoPath: repo,
      attemptKey: 'assign-r1-att-1',
      revision: originOid,
      inputBundleBytes: dirty.checkpoint.bundleBytes,
      inputSha256: dirty.checkpoint.sha256,
      inputCommitOid: dirty.checkpoint.commitOid,
      pinRef: pinR1,
    })
    assert.equal(mat1.pinnedRef, pinR1)
    const verifyClean = await verifyWorktreeTree({
      bareDir: mat1.bareDir,
      worktreeDir: mat1.worktreeDir,
      expectedTreeOid: mat1.treeOid,
    })
    assert.equal(verifyClean.matches, true)

    await writeFile(
      join(mat1.worktreeDir, 'hello.txt'),
      'line 1\ndirty input\nround 1\n',
      'utf8',
    )
    const verifyDrifted = await verifyWorktreeTree({
      bareDir: mat1.bareDir,
      worktreeDir: mat1.worktreeDir,
      expectedTreeOid: mat1.treeOid,
    })
    assert.equal(verifyDrifted.matches, false)

    const exp1 = await exportWorktreeCheckpoint({
      bareDir: mat1.bareDir,
      worktreeDir: mat1.worktreeDir,
      baseOid: mat1.baseOid,
      message: 'round 1',
      pinRef: pinR1,
    })
    assert.ok(exp1)
    assert.equal(exp1.pinnedRef, pinR1)

    // 3. Round 2 on Machine A (incremental on top of r1).
    await writeFile(
      join(mat1.worktreeDir, 'hello.txt'),
      'line 1\ndirty input\nround 1\nround 2\n',
      'utf8',
    )
    const exp2 = await exportWorktreeCheckpoint({
      bareDir: mat1.bareDir,
      worktreeDir: mat1.worktreeDir,
      baseOid: exp1.commitOid,
      message: 'round 2',
      pinRef: pinR1,
    })
    assert.ok(exp2)

    const unpinRes = await unpinCheckpointRef({
      bareDir: mat1.bareDir,
      refName: pinR1,
    })
    assert.equal(unpinRes.unpinned, true)

    // 4. Verify resolveCheckpointChain reconstructs dirty -> r1 -> r2 across linked threads.
    const dirtyRef = {
      attachmentId: 'att-dirty',
      baseOid: dirty.checkpoint.baseOid,
      commitOid: dirty.checkpoint.commitOid,
      treeOid: dirty.checkpoint.treeOid,
      sha256: dirty.checkpoint.sha256,
      files: dirty.checkpoint.files,
      diffstat: dirty.checkpoint.diffstat,
    }
    const r1Ref = {
      attachmentId: 'att-r1',
      baseOid: exp1.baseOid,
      commitOid: exp1.commitOid,
      treeOid: exp1.treeOid,
      sha256: exp1.sha256,
      files: exp1.files,
      diffstat: exp1.diffstat,
    }
    const r2Ref = {
      attachmentId: 'att-r2',
      baseOid: exp2.baseOid,
      commitOid: exp2.commitOid,
      treeOid: exp2.treeOid,
      sha256: exp2.sha256,
      files: exp2.files,
      diffstat: exp2.diffstat,
    }
    const makeFakeThread = (
      threadId: string,
      inputCheckpoint: typeof dirtyRef,
      verdictCheckpoint: typeof dirtyRef,
      predecessorThreadId?: string,
    ) =>
      ({
        threadId,
        assignments: [
          {
            data: {
              project: { inputCheckpoint },
              ...(predecessorThreadId
                ? { predecessor: { threadId: predecessorThreadId } }
                : {}),
            },
          },
        ],
        verdicts: [{ data: { checkpoint: verdictCheckpoint } }],
      }) as unknown as ReturnType<typeof readCollaborationThread>

    const t1 = makeFakeThread('thread-1', dirtyRef, r1Ref)
    const t2 = makeFakeThread('thread-2', r1Ref, r2Ref, 'thread-1')
    const chain = await resolveCheckpointChain({
      target: r2Ref,
      thread: t2,
      readThread: async (id) => {
        if (id === 'thread-1') return t1
        throw new Error(`unexpected thread ${id}`)
      },
    })
    assert.deepEqual(
      chain.map((c) => c.commitOid),
      [dirtyRef.commitOid, r1Ref.commitOid, r2Ref.commitOid],
    )

    // 5. Hydrate dirty -> r1 -> r2 into Machine B's completely empty git-cache.
    const bytesById = new Map([
      ['att-dirty', dirty.checkpoint.bundleBytes],
      ['att-r1', exp1.bundleBytes],
      ['att-r2', exp2.bundleBytes],
    ])
    const mat3 = await materializeAttemptWorktree({
      gladeRootDir: gladeB,
      projectName: 'example-org/chain-3r',
      sourceRepoPath: repo,
      attemptKey: 'assign-r3-att-1',
      revision: originOid,
      inputCheckpointChain: chain.map((hop) => ({
        bundleBytes: bytesById.get(hop.attachmentId)!,
        sha256: hop.sha256,
        commitOid: hop.commitOid,
      })),
      pinRef: checkpointPinRefForKey('assign-r3-att-1'),
    })
    assert.equal(mat3.baseOid, exp2.commitOid)
    assert.equal(
      await readFile(join(mat3.worktreeDir, 'hello.txt'), 'utf8'),
      'line 1\ndirty input\nround 1\nround 2\n',
    )

    // 6. Verify runWorkerTask retention barrier: retain=true keeps worktree alive
    //    through and after upload+verdict, while retain=false (not_sent) deletes
    //    only after publication.
    const retainedMsg = await createAssignment(
      srv.handle,
      'delegation/chain-test',
      {
        assignmentId: 'assign-retain-1',
        project: {
          name: 'example-org/chain-3r',
          workspaceMode: 'worktree',
          revision: originOid,
        },
        target: { profile: 'worker-retain', constraints: {} },
        brief: { summary: 'Retain worktree after verdict', promptHash: 'h1' },
        guidance: { artifactDigest: 'none', revision: 'none' },
        reviewPolicy: 'independent_review',
      },
    )
    const retainedThread = retainedMsg.id
    let sawWorktreeDuringUpload = false
    const origUpload = srv.handle.upload!.bind(srv.handle)
    const wrapHandle = (h: typeof srv.handle): typeof srv.handle => ({
      ...h,
      as(profile: string) {
        return wrapHandle(h.as(profile))
      },
      async upload(input: Parameters<typeof origUpload>[0]) {
        const check = await readFile(
          join(mat3.worktreeDir, 'hello.txt'),
          'utf8',
        )
        sawWorktreeDuringUpload = check.includes('round 2')
        return h.upload!(input)
      },
    })
    const wrappedHandle = wrapHandle(srv.handle)
    const retainOutcome = await runWorkerTask({
      board: wrappedHandle,
      taskId: retainedThread,
      executor: {
        profile: 'worker-retain',
        attested: {
          host: 'claude',
          machine: 'machine-b',
          accountPrincipal: 'test-user',
          model: 'claude-test',
          modelAttestation: 'per_turn',
          capabilities: {
            streaming: false,
            steering: false,
            liveSkillServing: false,
          },
        },
        async executeTurn() {
          return {
            kind: 'terminal',
            outcome: 'completed_turn',
            hasWrittenReply: true,
            summary: 'Retained cleanly',
            checkpointExport: exp2,
            worktree: {
              bareDir: mat3.bareDir,
              worktreeDir: mat3.worktreeDir,
              baseOid: mat3.baseOid,
              treeOid: mat3.treeOid,
              pinnedRef: mat3.pinnedRef,
              retain: true,
            },
          }
        },
      },
    })
    assert.equal(retainOutcome.status, 'verdict_posted')
    assert.equal(sawWorktreeDuringUpload, true)
    assert.equal(
      await readFile(join(mat3.worktreeDir, 'hello.txt'), 'utf8'),
      'line 1\ndirty input\nround 1\nround 2\n',
      'retained worktree must remain on disk after verdict publication',
    )

    // Verify retain=false (not_sent) cleans up unused worktree after verdict publication.
    const unusedDir = join(root, 'unused-wt')
    await mkdir(unusedDir, { recursive: true })
    await writeFile(join(unusedDir, 'temp.txt'), 'unused\n', 'utf8')
    const notSentMsg = await createAssignment(
      srv.handle,
      'delegation/chain-test',
      {
        assignmentId: 'assign-notsent-1',
        project: {
          name: 'example-org/chain-3r',
          workspaceMode: 'worktree',
          revision: originOid,
        },
        target: { profile: 'worker-retain', constraints: {} },
        brief: { summary: 'Not sent worktree cleanup', promptHash: 'h2' },
        guidance: { artifactDigest: 'none', revision: 'none' },
        reviewPolicy: 'independent_review',
      },
    )
    const notSentThread = notSentMsg.id
    const notSentOutcome = await runWorkerTask({
      board: srv.handle,
      taskId: notSentThread,
      executor: {
        profile: 'worker-retain',
        attested: {
          host: 'claude',
          machine: 'machine-b',
          accountPrincipal: 'test-user',
          model: 'claude-test',
          modelAttestation: 'per_turn',
          capabilities: {
            streaming: false,
            steering: false,
            liveSkillServing: false,
          },
        },
        async executeTurn() {
          return {
            kind: 'not_sent',
            outcome: 'failed',
            hasWrittenReply: false,
            summary: 'Pre-dispatch refusal',
            worktree: {
              bareDir: mat3.bareDir,
              worktreeDir: unusedDir,
              baseOid: mat3.baseOid,
              treeOid: mat3.treeOid,
              retain: false,
            },
          }
        },
      },
    })
    assert.equal(notSentOutcome.status, 'verdict_posted')
    await assert.rejects(() => readFile(join(unusedDir, 'temp.txt'), 'utf8'))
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
