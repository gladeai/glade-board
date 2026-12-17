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
  platformPackageName,
  resolveGladeWorkerBinary,
  SUPPORTED_PLATFORM_PACKAGES,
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
  it('maps all five supported OS/arch targets to lockstep platform packages', () => {
    assert.deepEqual(Object.keys(SUPPORTED_PLATFORM_PACKAGES).sort(), [
      'darwin-arm64',
      'darwin-x64',
      'linux-x64',
      'win32-arm64',
      'win32-x64',
    ])
    assert.equal(
      platformPackageName('darwin', 'arm64'),
      '@gladeai/glade-board-darwin-arm64',
    )
    assert.equal(
      platformPackageName('darwin', 'x64'),
      '@gladeai/glade-board-darwin-x64',
    )
    assert.equal(
      platformPackageName('linux', 'x64'),
      '@gladeai/glade-board-linux-x64',
    )
    assert.equal(
      platformPackageName('win32', 'x64'),
      '@gladeai/glade-board-win32-x64',
    )
    assert.equal(
      platformPackageName('win32', 'arm64'),
      '@gladeai/glade-board-win32-arm64',
    )
    assert.equal(platformPackageName('linux', 'arm64'), null)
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

  it('resolves the bundled binary from the installed lockstep platform optionalDependency', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'glade-worker-bin-pkg-'))
    try {
      const consumerFile = join(dir, 'consumer.mjs')
      await writeFile(consumerFile, 'export {}\n')
      const pkgDir = join(
        dir,
        'node_modules',
        '@gladeai',
        'glade-board-darwin-arm64',
      )
      const binPath = join(pkgDir, 'bin', 'glade-worker')
      await mkdir(join(pkgDir, 'bin'), { recursive: true })
      await writeFile(
        join(pkgDir, 'package.json'),
        JSON.stringify({
          name: '@gladeai/glade-board-darwin-arm64',
          version: '0.1.0',
        }),
      )
      await makeExecutable(binPath)

      const resolved = await resolveGladeWorkerBinary({
        env: {},
        platform: 'darwin',
        arch: 'arm64',
        resolveFrom: pathToFileURL(consumerFile),
        repoRoot: join(dir, 'empty-repo'),
        allowPathFallback: false,
      })
      assert.equal(await realpath(resolved), await realpath(binPath))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('falls back to CARGO_TARGET_DIR release/debug builds during local development', async () => {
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
        allowPathFallback: false,
      })
      assert.equal(resolvedDebug, debugBin)

      const releaseBin = join(cargoTarget, 'release', 'glade-worker')
      await makeExecutable(releaseBin)
      const resolvedRelease = await resolveGladeWorkerBinary({
        env: { CARGO_TARGET_DIR: cargoTarget, CARGO_HOME: join(dir, 'cargo') },
        platform: 'darwin',
        arch: 'arm64',
        resolveFrom: pathToFileURL(consumerFile),
        repoRoot: join(dir, 'empty-repo'),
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
            allowPathFallback: false,
          }),
        /Expected optional dependency @gladeai\/glade-board-linux-x64.*cargo build --release -p glade-worker/s,
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
