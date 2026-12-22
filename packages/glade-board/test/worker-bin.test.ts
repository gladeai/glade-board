import assert from 'node:assert/strict'
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  boardBinaryFilename,
  releasePlatformKey,
  resolveGladeWorkerBinary,
  SUPPORTED_RELEASE_PLATFORMS,
  workerBinaryFilename,
} from '../src/worker-bin.ts'

async function makeExecutable(filePath: string): Promise<void> {
  await mkdir(join(filePath, '..'), { recursive: true })
  await writeFile(filePath, '#!/bin/sh\necho ok\n', { mode: 0o755 })
  if (process.platform !== 'win32') {
    await chmod(filePath, 0o755)
  }
}

describe('worker-bin lockstep platform resolution', () => {
  it('maps all five supported OS/arch targets to GitHub Releases platform keys and filenames', () => {
    assert.deepEqual([...SUPPORTED_RELEASE_PLATFORMS].sort(), [
      'darwin-arm64',
      'darwin-x64',
      'linux-x64',
      'win32-arm64',
      'win32-x64',
    ])
    assert.equal(releasePlatformKey('darwin', 'arm64'), 'darwin-arm64')
    assert.equal(releasePlatformKey('darwin', 'x64'), 'darwin-x64')
    assert.equal(releasePlatformKey('linux', 'x64'), 'linux-x64')
    assert.equal(releasePlatformKey('win32', 'x64'), 'win32-x64')
    assert.equal(releasePlatformKey('win32', 'arm64'), 'win32-arm64')
    assert.equal(releasePlatformKey('linux', 'arm64'), null)
    assert.equal(boardBinaryFilename('darwin'), 'glade-board')
    assert.equal(boardBinaryFilename('win32'), 'glade-board.exe')
    assert.equal(workerBinaryFilename('darwin'), 'glade-worker')
    assert.equal(workerBinaryFilename('win32'), 'glade-worker.exe')
  })

  it('prefers explicit path, then GLADE_WORKER_BIN, then legacy AGENT_DELEGATION_BIN', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-worker-bin-override-'))
    try {
      const explicitBin = join(dir, 'explicit-worker')
      const envBin = join(dir, 'env-worker')
      const legacyBin = join(dir, 'legacy-worker')
      await makeExecutable(explicitBin)
      await makeExecutable(envBin)
      await makeExecutable(legacyBin)

      assert.equal(
        await resolveGladeWorkerBinary({
          explicitPath: explicitBin,
          env: {
            GLADE_WORKER_BIN: envBin,
            AGENT_DELEGATION_BIN: legacyBin,
          },
          allowPathFallback: false,
        }),
        explicitBin,
      )
      assert.equal(
        await resolveGladeWorkerBinary({
          env: {
            GLADE_WORKER_BIN: envBin,
            AGENT_DELEGATION_BIN: legacyBin,
          },
          allowPathFallback: false,
        }),
        envBin,
      )
      assert.equal(
        await resolveGladeWorkerBinary({
          env: { AGENT_DELEGATION_BIN: legacyBin },
          allowPathFallback: false,
        }),
        legacyBin,
      )

      await assert.rejects(
        () =>
          resolveGladeWorkerBinary({
            explicitPath: join(dir, 'does-not-exist'),
            env: {},
            allowPathFallback: false,
          }),
        /does not exist or is not executable/,
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('resolves the sibling native glade-board binary in a self-contained release archive layout', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-worker-bin-sibling-'))
    try {
      const consumerFile = join(dir, 'runtime', 'dist', 'worker-bin.js')
      await mkdir(join(dir, 'runtime', 'dist'), { recursive: true })
      await writeFile(consumerFile, 'export {}\n')
      const binPath = join(dir, 'bin', 'glade-board')
      await makeExecutable(binPath)

      const resolved = await resolveGladeWorkerBinary({
        env: {},
        platform: 'darwin',
        arch: 'arm64',
        resolveFrom: pathToFileURL(consumerFile),
        repoRoot: join(dir, 'empty-repo'),
        managedRoot: join(dir, 'empty-managed'),
        allowPathFallback: false,
      })
      assert.equal(await realpath(resolved), await realpath(binPath))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('resolves the active managed install binary from current.json when no sibling binary exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-worker-bin-managed-'))
    try {
      const consumerFile = join(dir, 'consumer.mjs')
      await writeFile(consumerFile, 'export {}\n')
      const managedRoot = join(dir, 'managed')
      const binPath = join(
        managedRoot,
        'versions',
        '0.5.0',
        'bin',
        'glade-board',
      )
      await makeExecutable(binPath)
      await writeFile(
        join(managedRoot, 'current.json'),
        JSON.stringify({
          schemaVersion: 2,
          version: '0.5.0',
          origin: 'managed',
          binaryPath: binPath,
          nodePath: join(managedRoot, 'versions', '0.5.0', 'runtime', 'node'),
          cliPath: join(managedRoot, 'versions', '0.5.0', 'runtime', 'cli.mjs'),
          installedAt: '2026-12-22T00:00:00.000Z',
        }),
      )

      const resolved = await resolveGladeWorkerBinary({
        env: {},
        platform: 'darwin',
        arch: 'arm64',
        resolveFrom: pathToFileURL(consumerFile),
        repoRoot: join(dir, 'empty-repo'),
        managedRoot: managedRoot,
        allowPathFallback: false,
      })
      assert.equal(await realpath(resolved), await realpath(binPath))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('falls back to CARGO_TARGET_DIR release/debug builds (glade-board or glade-worker) during local development', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-worker-bin-cargo-'))
    try {
      const consumerFile = join(dir, 'consumer.mjs')
      await writeFile(consumerFile, 'export {}\n')
      const cargoTarget = join(dir, 'cargo-target')
      const debugBin = join(cargoTarget, 'debug', 'glade-worker')
      await makeExecutable(debugBin)

      const resolvedDebug = await resolveGladeWorkerBinary({
        env: { CARGO_TARGET_DIR: cargoTarget, CARGO_HOME: join(dir, 'cargo') },
        platform: 'darwin',
        arch: 'arm64',
        resolveFrom: pathToFileURL(consumerFile),
        repoRoot: join(dir, 'empty-repo'),
        managedRoot: join(dir, 'empty-managed'),
        allowPathFallback: false,
      })
      assert.equal(resolvedDebug, debugBin)

      const releaseBin = join(cargoTarget, 'release', 'glade-board')
      await makeExecutable(releaseBin)
      const resolvedRelease = await resolveGladeWorkerBinary({
        env: { CARGO_TARGET_DIR: cargoTarget, CARGO_HOME: join(dir, 'cargo') },
        platform: 'darwin',
        arch: 'arm64',
        resolveFrom: pathToFileURL(consumerFile),
        repoRoot: join(dir, 'empty-repo'),
        managedRoot: join(dir, 'empty-managed'),
        allowPathFallback: false,
      })
      assert.equal(resolvedRelease, releaseBin)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('throws an actionable error (with no silent download) when no binary is found', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-worker-bin-missing-'))
    try {
      const consumerFile = join(dir, 'consumer.mjs')
      await writeFile(consumerFile, 'export {}\n')
      await assert.rejects(
        () =>
          resolveGladeWorkerBinary({
            env: { CARGO_HOME: join(dir, 'empty-cargo') },
            platform: 'linux',
            arch: 'x64',
            resolveFrom: pathToFileURL(consumerFile),
            repoRoot: join(dir, 'empty-repo'),
            managedRoot: join(dir, 'empty-managed'),
            allowPathFallback: false,
          }),
        /Could not locate the native glade-board \/ glade-worker binary for linux\/x64.*linux-x64.*cargo build --release -p glade-worker/s,
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
