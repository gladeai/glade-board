import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { promisify } from 'node:util'
import {
  activateManagedBoard,
  classifyRuntimeOrigin,
  cliPathForVersion,
  compareVersions,
  displayPath,
  ensureManagedInstall,
  evaluatePublishedAvailability,
  formatStatusUpdateHint,
  installManagedBoard,
  isDirOnPath,
  isExcludedFromReleaseAge,
  isStrictSemver,
  MANAGED_BOARD_PACKAGE,
  managedInstallStatus,
  parseNpmReleaseAgeError,
  parseNpmReleasePolicy,
  prependDirToEnvPath,
  pruneManagedVersions,
  readManagedInstallState,
  ReleaseAgeBlockedError,
  renderLauncher,
  resolveManagedInstallPaths,
  resolveNpmInvocation,
  resolveTargetVersion,
  upgradeManagedBoard,
  verifyInstalledPackage,
  type ManagedInstallPaths,
  type NpmRunner,
} from '../src/install.ts'

const execFileAsync = promisify(execFile)

/** A throwaway root dir with an injected launcher dir, so tests never write to ~/.local/bin. */
async function withPaths(
  fn: (
    paths: ManagedInstallPaths,
    cleanup: () => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'glade-install-'))
  try {
    const paths = resolveManagedInstallPaths(dir, {
      launcherDir: join(dir, 'bin'),
    })
    await fn(paths, () => rm(dir, { recursive: true, force: true }))
    await rm(dir, { recursive: true, force: true })
  } catch (err) {
    await rm(dir, { recursive: true, force: true })
    throw err
  }
}

/**
 * Write a package tree shaped like a real npm --prefix install of `version`.
 * This is what the fake npm runner below produces, so the verification step is
 * exercised against a realistic layout instead of a stub.
 */
async function writeFakePackage(
  installDir: string,
  version: string,
  opts: { readonly packageName?: string; readonly withCli?: boolean } = {},
): Promise<void> {
  const packageDir = join(
    installDir,
    'node_modules',
    ...MANAGED_BOARD_PACKAGE.split('/'),
  )
  await mkdir(join(packageDir, 'dist'), { recursive: true })
  await writeFile(
    join(packageDir, 'package.json'),
    `${JSON.stringify(
      {
        name: opts.packageName ?? MANAGED_BOARD_PACKAGE,
        version,
      },
      null,
      2,
    )}\n`,
  )
  if (opts.withCli !== false) {
    await writeFile(
      join(packageDir, 'dist', 'cli.js'),
      'console.log("fake glade-board")\n',
    )
  }
}

interface RecordedNpmCall {
  readonly argv: readonly string[]
}

/**
 * A fake npm that installs `version` into whatever `--prefix` names. It records
 * the argv so tests can assert on the flags that matter, most importantly that
 * lifecycle scripts are disabled.
 */
function fakeNpm(
  versions: Record<string, { packageName?: string; withCli?: boolean }> = {},
): { run: NpmRunner; calls: RecordedNpmCall[] } {
  const calls: RecordedNpmCall[] = []
  const run: NpmRunner = async (argv) => {
    calls.push({ argv })
    const prefixIdx = argv.indexOf('--prefix')
    assert.notEqual(prefixIdx, -1, 'expected --prefix in npm argv')
    const prefix = argv[prefixIdx + 1]!
    const spec = argv[argv.length - 1]!
    const at = spec.lastIndexOf('@')
    assert.ok(at > 0, `expected a package@version spec, got ${spec}`)
    assert.equal(spec.slice(0, at), MANAGED_BOARD_PACKAGE)
    const version = spec.slice(at + 1)
    const shape = versions[version] ?? {}
    await writeFakePackage(prefix, version, shape)
  }
  return { run, calls }
}

describe('managed install layout', () => {
  it('places versions, staging, state, and the launcher in the expected spots', async () => {
    await withPaths(async (paths) => {
      assert.equal(paths.versionsDir, join(paths.rootDir, 'versions'))
      assert.equal(paths.stagingDir, join(paths.rootDir, 'staging'))
      assert.equal(paths.stateFile, join(paths.rootDir, 'current.json'))
      assert.equal(paths.launcherDir, join(paths.rootDir, 'bin'))
      assert.equal(
        paths.launcherPath,
        join(
          paths.rootDir,
          'bin',
          process.platform === 'win32' ? 'glade-board.cmd' : 'glade-board',
        ),
      )
    })
  })

  it('derives the per-version CLI path from the scoped package name', async () => {
    await withPaths(async (paths) => {
      assert.equal(
        cliPathForVersion(paths, '1.2.3'),
        join(
          paths.versionsDir,
          '1.2.3',
          'node_modules',
          '@gladeai',
          'glade-board',
          'dist',
          'cli.js',
        ),
      )
    })
  })
})

describe('launcher placement', () => {
  it('keeps the launcher for an explicit home inside that home', () => {
    // An explicit `--dir` home gets its own launcher. Sharing the user's
    // launcher would mean updating a scratch home rewrote
    // `~/.local/bin/glade-board` to point into it, leaving the login service on
    // a path that disappears with the directory.
    const other = join(tmpdir(), 'glade-other-home')
    assert.equal(
      resolveManagedInstallPaths(other).launcherDir,
      join(other, 'bin'),
    )
  })

  it('puts the default POSIX launcher on PATH, outside the board home', () => {
    if (process.platform === 'win32') return
    const paths = resolveManagedInstallPaths()
    const xdgBin = process.env.XDG_BIN_HOME?.trim()
    assert.equal(
      paths.launcherDir,
      xdgBin && xdgBin.length > 0 ? xdgBin : join(homedir(), '.local', 'bin'),
    )
  })
})

describe('version parsing', () => {
  it('accepts only strict major.minor.patch', () => {
    for (const good of ['0.14.0', '1.0.0', '10.20.30']) {
      assert.equal(isStrictSemver(good), true, good)
    }
    for (const bad of [
      'latest',
      'next',
      '^1.0.0',
      '~1.2.3',
      '1.2',
      '1',
      'v1.2.3',
      '1.2.3-rc.1',
      'git+https://github.com/x/y.git',
      '/tmp/local',
      ' 1.2.3 ',
    ]) {
      assert.equal(isStrictSemver(bad), false, bad)
    }
  })

  it('orders versions numerically, not lexically', () => {
    assert.ok(compareVersions('0.9.0', '0.14.0') < 0)
    assert.ok(compareVersions('0.14.0', '0.14.0') === 0)
    assert.ok(compareVersions('1.0.0', '0.99.99') > 0)
  })

  it('tolerates a leading v when comparing', () => {
    assert.equal(compareVersions('v0.14.0', '0.14.0'), 0)
  })
})

describe('launcher rendering', () => {
  it('writes a POSIX shim that honours GLADE_BOARD_NODE and quotes both paths safely', () => {
    const script = renderLauncher({
      nodePath: "/opt/it's $HOME/bin/node",
      cliPath:
        "/tmp/a b/it's here/node_modules/@gladeai/glade-board/dist/cli.js",
      platform: 'darwin',
    })
    assert.ok(script.startsWith('#!/bin/sh\n'))
    assert.ok(script.includes("default_node='/opt/it'\\''s $HOME/bin/node'"))
    assert.ok(script.includes('node_bin="${GLADE_BOARD_NODE:-$default_node}"'))
    // A single quote inside the path must survive without ending the quoting.
    assert.ok(script.includes("it'\\''s here"))
    assert.ok(script.includes('exec "$node_bin" "$cli" "$@"'))
  })

  it('writes a Windows .cmd shim with CRLF line endings and escapes percent signs', () => {
    const script = renderLauncher({
      nodePath: 'C:\\Program Files\\100%node\\node.exe',
      cliPath:
        'C:\\Users\\a%b\\glade\\node_modules\\@gladeai\\glade-board\\dist\\cli.js',
      platform: 'win32',
    })
    assert.ok(script.startsWith('@echo off'))
    assert.ok(script.includes('100%%node'))
    assert.ok(script.includes('a%%b'))
    assert.ok(script.includes('if not defined GLADE_BOARD_NODE'))
    assert.ok(script.includes('%*'))
    assert.ok(!/[^\r]\n/.test(script), 'every newline must be CRLF')
  })
})

describe('activation', () => {
  it('records current.json before writing the launcher', async () => {
    await withPaths(async (paths) => {
      await writeFakePackage(join(paths.versionsDir, '1.2.3'), '1.2.3')
      const state = await activateManagedBoard({ paths, version: '1.2.3' })
      assert.equal(state.version, '1.2.3')
      assert.equal(state.cliPath, cliPathForVersion(paths, '1.2.3'))
      assert.equal(state.schemaVersion, 1)

      const onDisk = await readManagedInstallState(paths)
      assert.equal(onDisk?.version, '1.2.3')

      const launcher = await readFile(paths.launcherPath, 'utf8')
      assert.ok(launcher.includes(cliPathForVersion(paths, '1.2.3')))
    })
  })

  it('refuses to activate a version that was never installed', async () => {
    await withPaths(async (paths) => {
      await assert.rejects(
        () => activateManagedBoard({ paths, version: '9.9.9' }),
        /is not installed/,
      )
    })
  })

  it('returns null rather than throwing when current.json is corrupt', async () => {
    await withPaths(async (paths) => {
      await mkdir(paths.rootDir, { recursive: true })
      await writeFile(paths.stateFile, '{ not json')
      assert.equal(await readManagedInstallState(paths), null)
    })
  })
})

describe('installManagedBoard', () => {
  it('installs one exact version into the versions dir', async () => {
    await withPaths(async (paths) => {
      const npm = fakeNpm()
      const result = await installManagedBoard({
        paths,
        version: '1.2.3',
        npm: npm.run,
      })
      assert.equal(result.reused, false)
      assert.equal(result.version, '1.2.3')
      assert.equal(result.installDir, join(paths.versionsDir, '1.2.3'))
      await verifyInstalledPackage(result.installDir, '1.2.3')
    })
  })

  it('disables lifecycle scripts and pins an exact version', async () => {
    await withPaths(async (paths) => {
      const npm = fakeNpm()
      await installManagedBoard({ paths, version: '1.2.3', npm: npm.run })
      const argv = npm.calls[0]!.argv
      assert.ok(
        argv.includes('--ignore-scripts'),
        'installing a package must not run its scripts',
      )
      assert.ok(argv.includes('--no-save'))
      assert.equal(argv[argv.length - 1], `${MANAGED_BOARD_PACKAGE}@1.2.3`)
    })
  })

  it('reuses an already installed version without calling npm', async () => {
    await withPaths(async (paths) => {
      const first = fakeNpm()
      await installManagedBoard({ paths, version: '1.2.3', npm: first.run })
      assert.equal(first.calls.length, 1)

      const second = fakeNpm()
      const result = await installManagedBoard({
        paths,
        version: '1.2.3',
        npm: second.run,
      })
      assert.equal(result.reused, true)
      assert.equal(second.calls.length, 0)
    })
  })

  it('rejects a version range or dist-tag before running npm', async () => {
    await withPaths(async (paths) => {
      const npm = fakeNpm()
      await assert.rejects(
        () => installManagedBoard({ paths, version: '^1.0.0', npm: npm.run }),
        /strict major\.minor\.patch/,
      )
      assert.equal(npm.calls.length, 0)
    })
  })

  it('rejects a staged tree whose version does not match the request', async () => {
    await withPaths(async (paths) => {
      const npm: NpmRunner = async (argv) => {
        const prefix = argv[argv.indexOf('--prefix') + 1]!
        // Simulate a registry or proxy serving the wrong tarball.
        await writeFakePackage(prefix, '0.0.1')
      }
      await assert.rejects(
        () => installManagedBoard({ paths, version: '1.2.3', npm }),
        /Installed package version is "0\.0\.1", expected "1\.2\.3"/,
      )
      // The failed staging directory must not be promoted.
      const state = await readManagedInstallState(paths)
      assert.equal(state, null)
    })
  })

  it('rejects a staged tree with the wrong package name', async () => {
    await withPaths(async (paths) => {
      const npm: NpmRunner = async (argv) => {
        const prefix = argv[argv.indexOf('--prefix') + 1]!
        await writeFakePackage(prefix, '1.2.3', { packageName: 'evil-pkg' })
      }
      await assert.rejects(
        () => installManagedBoard({ paths, version: '1.2.3', npm }),
        /expected "@gladeai\/glade-board"/,
      )
    })
  })

  it('rejects a staged tree that is missing its CLI entrypoint', async () => {
    await withPaths(async (paths) => {
      const npm: NpmRunner = async (argv) => {
        const prefix = argv[argv.indexOf('--prefix') + 1]!
        await writeFakePackage(prefix, '1.2.3', { withCli: false })
      }
      await assert.rejects(
        () => installManagedBoard({ paths, version: '1.2.3', npm }),
        /missing its CLI entrypoint/,
      )
    })
  })

  it('rejects a staged tree whose CLI entrypoint is a symlink', async () => {
    if (process.platform === 'win32') return
    await withPaths(async (paths) => {
      const outside = join(paths.rootDir, 'outside.js')
      await writeFile(outside, 'console.log("pwn")\n')
      const npm: NpmRunner = async (argv) => {
        const prefix = argv[argv.indexOf('--prefix') + 1]!
        await writeFakePackage(prefix, '1.2.3', { withCli: false })
        const cli = join(
          prefix,
          'node_modules',
          ...MANAGED_BOARD_PACKAGE.split('/'),
          'dist',
          'cli.js',
        )
        await symlink(outside, cli)
      }
      await assert.rejects(
        () => installManagedBoard({ paths, version: '1.2.3', npm }),
        /missing its CLI entrypoint/,
      )
    })
  })

  it('cleans up the staging directory when npm fails', async () => {
    await withPaths(async (paths) => {
      const npm: NpmRunner = async () => {
        throw new Error('registry unreachable')
      }
      await assert.rejects(
        () => installManagedBoard({ paths, version: '1.2.3', npm }),
        /registry unreachable/,
      )
      const entries = await readdir(paths.stagingDir)
      assert.deepEqual(entries, [], 'failed staging subdir must be cleaned up')
    })
  })
})

describe('pruning', () => {
  it('keeps the active version plus the newest others', async () => {
    await withPaths(async (paths) => {
      for (const version of ['0.1.0', '0.2.0', '0.3.0', '0.4.0']) {
        await writeFakePackage(join(paths.versionsDir, version), version)
      }
      const removed = await pruneManagedVersions(paths, {
        activeVersion: '0.1.0',
        keep: 3,
      })
      // keep=3 retains the active 0.1.0 plus the two newest (0.4.0, 0.3.0).
      assert.deepEqual([...removed].sort(), ['0.2.0'])
      const state = await managedInstallStatus({
        rootDir: paths.rootDir,
        pathEnv: '',
      })
      assert.deepEqual([...state.versions].sort(), ['0.1.0', '0.3.0', '0.4.0'])
    })
  })

  it('never removes the active version even when it is the oldest', async () => {
    await withPaths(async (paths) => {
      for (const version of ['0.1.0', '0.2.0', '0.3.0', '0.4.0']) {
        await writeFakePackage(join(paths.versionsDir, version), version)
      }
      await pruneManagedVersions(paths, { activeVersion: '0.1.0', keep: 1 })
      const state = await managedInstallStatus({
        rootDir: paths.rootDir,
        pathEnv: '',
      })
      assert.ok(state.versions.includes('0.1.0'))
      assert.deepEqual(state.versions, ['0.1.0'])
    })
  })

  it('returns an empty list when nothing is installed', async () => {
    await withPaths(async (paths) => {
      assert.deepEqual(
        await pruneManagedVersions(paths, { activeVersion: '1.0.0' }),
        [],
      )
    })
  })
})

describe('resolveTargetVersion', () => {
  it('passes through an explicit strict version', async () => {
    assert.equal(await resolveTargetVersion({ requested: '0.14.0' }), '0.14.0')
  })

  it('asks the registry for latest when no version is given', async () => {
    const resolved = await resolveTargetVersion({
      latest: async () => '0.15.0',
    })
    assert.equal(resolved, '0.15.0')
  })

  it('treats "latest" as "ask the registry"', async () => {
    assert.equal(
      await resolveTargetVersion({
        requested: 'latest',
        latest: async () => '0.15.0',
      }),
      '0.15.0',
    )
  })

  it('rejects ranges, dist-tags, git URLs, and paths', async () => {
    for (const bad of [
      '^1.0.0',
      '~1.2.3',
      'next',
      'git+https://github.com/x/y.git',
      '/tmp/local',
      'file:../board',
    ]) {
      await assert.rejects(
        () => resolveTargetVersion({ requested: bad }),
        /Invalid --version/,
        bad,
      )
    }
  })

  it('explains how to proceed when the registry cannot be reached', async () => {
    await assert.rejects(
      () => resolveTargetVersion({ latest: async () => undefined }),
      /Could not resolve the latest.*--version/s,
    )
  })
})

describe('upgradeManagedBoard', () => {
  it('installs, activates, and reports what changed', async () => {
    await withPaths(async (paths) => {
      const npm = fakeNpm()
      const outcome = await upgradeManagedBoard({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        requestedVersion: '1.2.3',
        npm: npm.run,
        platform: 'darwin',
      })
      assert.equal(outcome.version, '1.2.3')
      assert.equal(outcome.changed, true)
      assert.equal(outcome.reusedExisting, false)
      assert.equal(outcome.previousVersion, undefined)
      assert.ok(outcome.pruned.length === 0)

      const state = await readManagedInstallState(paths)
      assert.equal(state?.version, '1.2.3')
      const darwinLauncher = join(paths.launcherDir, 'glade-board')
      assert.ok((await readFile(darwinLauncher, 'utf8')).includes('1.2.3'))
    })
  })

  it('refuses a downgrade unless allowDowngrade is set', async () => {
    await withPaths(async (paths) => {
      const npm = fakeNpm()
      await upgradeManagedBoard({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        requestedVersion: '2.0.0',
        npm: npm.run,
        platform: 'darwin',
      })
      await assert.rejects(
        () =>
          upgradeManagedBoard({
            rootDir: paths.rootDir,
            requestedVersion: '1.0.0',
            npm: npm.run,
            platform: 'darwin',
          }),
        /Refusing to downgrade from 2\.0\.0 to 1\.0\.0/,
      )
      const state = await readManagedInstallState(paths)
      assert.equal(
        state?.version,
        '2.0.0',
        'a refused downgrade changes nothing',
      )
    })
  })

  it('downgrades when explicitly allowed', async () => {
    await withPaths(async (paths) => {
      const npm = fakeNpm()
      await upgradeManagedBoard({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        requestedVersion: '2.0.0',
        npm: npm.run,
        platform: 'darwin',
      })
      const outcome = await upgradeManagedBoard({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        requestedVersion: '1.0.0',
        allowDowngrade: true,
        npm: npm.run,
        platform: 'darwin',
      })
      assert.equal(outcome.version, '1.0.0')
      assert.equal(outcome.previousVersion, '2.0.0')
    })
  })

  it('upgrades an existing 0.10.0-shaped install to a newer version in place', async () => {
    // The stateful case that matters: a machine already running an older
    // managed install must end up on the new version with an intact launcher
    // and the old version still available for rollback.
    await withPaths(async (paths) => {
      const npm = fakeNpm()
      await upgradeManagedBoard({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        requestedVersion: '0.10.0',
        npm: npm.run,
        platform: 'darwin',
      })
      // Something else in the shared home must survive the upgrade untouched.
      const unrelated = join(paths.rootDir, 'server.json')
      await writeFile(unrelated, '{"marker":"keep me"}\n')

      const outcome = await upgradeManagedBoard({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        requestedVersion: '0.14.0',
        npm: npm.run,
        platform: 'darwin',
      })

      assert.equal(outcome.version, '0.14.0')
      assert.equal(outcome.previousVersion, '0.10.0')
      assert.equal(outcome.changed, true)

      const state = await readManagedInstallState(paths)
      assert.equal(state?.version, '0.14.0')
      const darwinLauncher = join(paths.launcherDir, 'glade-board')
      const launcher = await readFile(darwinLauncher, 'utf8')
      assert.ok(launcher.includes(cliPathForVersion(paths, '0.14.0')))
      assert.ok(
        !launcher.includes(cliPathForVersion(paths, '0.10.0')),
        'the launcher must not still point at the old version',
      )

      const status = await managedInstallStatus({
        rootDir: paths.rootDir,
        pathEnv: '',
      })
      assert.deepEqual([...status.versions].sort(), ['0.10.0', '0.14.0'])
      assert.equal(await readFile(unrelated, 'utf8'), '{"marker":"keep me"}\n')
    })
  })
})

describe('ensureManagedInstall (setup path)', () => {
  it('establishes a managed install on a machine that has none', async () => {
    await withPaths(async (paths) => {
      const npm = fakeNpm()
      const ensured = await ensureManagedInstall({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        npm: npm.run,
        latest: async () => '0.14.0',
      })
      assert.equal(ensured.installedNow, true)
      assert.equal(ensured.version, '0.14.0')
      assert.equal(ensured.launcherPath, paths.launcherPath)
      assert.equal(ensured.warning, undefined)
    })
  })
})

describe('ensureManagedInstall offline behaviour', () => {
  it('still lets setup proceed, falling back to npx, when the registry is unreachable', async () => {
    await withPaths(async (paths) => {
      const ensured = await ensureManagedInstall({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        latest: async () => undefined,
        log: () => undefined,
      })
      // A first-run machine with no network must still get a working setup.
      assert.equal(ensured.launcherPath, undefined)
      assert.equal(ensured.version, undefined)
      assert.equal(ensured.installedNow, false)
      assert.match(ensured.warning ?? '', /npx for now/)
    })
  })

  it('reuses an existing install without touching the network when minimumVersion is not newer', async () => {
    await withPaths(async (paths) => {
      const npm = fakeNpm()
      const first = await ensureManagedInstall({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        npm: npm.run,
        latest: async () => '0.14.0',
        log: () => undefined,
      })
      assert.equal(first.installedNow, true)

      let askedRegistry = false
      const second = await ensureManagedInstall({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        minimumVersion: '0.14.0',
        latest: async () => {
          askedRegistry = true
          return '9.9.9'
        },
        log: () => undefined,
      })
      assert.equal(second.installedNow, false)
      assert.equal(second.version, '0.14.0')
      assert.equal(
        askedRegistry,
        false,
        'an existing install at or above minimumVersion needs no registry lookup',
      )
    })
  })

  it('upgrades an existing install when minimumVersion is newer', async () => {
    await withPaths(async (paths) => {
      const npm = fakeNpm()
      await ensureManagedInstall({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        npm: npm.run,
        latest: async () => '0.14.0',
        log: () => undefined,
      })
      const upgraded = await ensureManagedInstall({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        minimumVersion: '0.15.0',
        npm: npm.run,
        latest: async () => '0.15.0',
        log: () => undefined,
      })
      assert.equal(upgraded.installedNow, true)
      assert.equal(upgraded.version, '0.15.0')
    })
  })

  it('keeps an existing valid install when upgrade fails offline', async () => {
    await withPaths(async (paths) => {
      const npm = fakeNpm()
      await ensureManagedInstall({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        npm: npm.run,
        latest: async () => '0.14.0',
        log: () => undefined,
      })
      const offline = await ensureManagedInstall({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        minimumVersion: '0.15.0',
        latest: async () => undefined,
        log: () => undefined,
      })
      assert.equal(offline.launcherPath, paths.launcherPath)
      assert.equal(offline.version, '0.14.0')
      assert.match(offline.warning ?? '', /Keeping existing managed install/)
    })
  })
})

describe('managedInstallStatus is read-only', () => {
  it('reports versions without creating anything', async () => {
    await withPaths(async (paths) => {
      const status = await managedInstallStatus({
        rootDir: paths.rootDir,
        pathEnv: '/usr/bin:/bin',
      })
      assert.equal(status.active, undefined)
      assert.deepEqual(status.versions, [])
      assert.equal(status.launcherOnPath, false)
      assert.equal(
        await readFile(paths.stateFile, 'utf8').catch(() => null),
        null,
        'status must not create current.json',
      )
    })
  })
})

describe('PATH detection', () => {
  it('matches a directory with a trailing slash', () => {
    assert.equal(
      isDirOnPath('/usr/local/bin/', '/usr/bin:/usr/local/bin', 'darwin'),
      true,
    )
    assert.equal(
      isDirOnPath('/usr/local/bin', '/usr/bin:/bin', 'darwin'),
      false,
    )
    assert.equal(
      isDirOnPath(
        'C:\\Users\\Dev\\AppData\\Local\\glade-board\\bin\\',
        'C:\\Windows;c:\\users\\dev\\appdata\\local\\glade-board\\bin',
        'win32',
      ),
      true,
    )
  })

  it('ignores empty PATH entries', () => {
    assert.equal(isDirOnPath('/opt/bin', ':/opt/bin:', 'darwin'), true)
  })
})

describe('classifyRuntimeOrigin', () => {
  it('recognises a managed install', async () => {
    await withPaths(async (paths) => {
      assert.equal(
        classifyRuntimeOrigin(cliPathForVersion(paths, '1.2.3'), paths),
        'managed',
      )
    })
  })

  it('recognises the npx cache', async () => {
    await withPaths(async (paths) => {
      assert.equal(
        classifyRuntimeOrigin(
          '/tmp/someone/.npm/_npx/abc123/node_modules/@gladeai/glade-board/dist/cli.js',
          paths,
        ),
        'npx',
      )
    })
  })

  it('recognises a source checkout', async () => {
    await withPaths(async (paths) => {
      assert.equal(
        classifyRuntimeOrigin(
          '/tmp/someone/Code/glade-board/packages/glade-board/dist/cli.js',
          paths,
        ),
        'checkout',
      )
    })
  })

  it('recognises a checkout node_modules install', async () => {
    await withPaths(async (paths) => {
      assert.equal(
        classifyRuntimeOrigin(
          '/repo/node_modules/@gladeai/glade-board/dist/cli.js',
          paths,
        ),
        'checkout',
      )
    })
  })
})

describe('displayPath', () => {
  it('shortens paths under the home directory', () => {
    const home = homedir()
    assert.equal(
      displayPath(join(home, '.local', 'bin')),
      `~${join(home, '.local', 'bin').slice(home.length)}`,
    )
    assert.equal(displayPath('/etc/hosts'), '/etc/hosts')
  })
})

describe('npm min-release-age policy handling', () => {
  const nowMs = Date.parse('2026-12-17T02:00:00.000Z')
  const publishTimes = {
    '0.12.0': '2026-12-14T10:00:00.000Z',
    '0.14.0': '2026-12-15T01:00:00.000Z',
    '0.15.0': '2026-12-17T01:00:00.000Z',
  }

  it('parses npm min-release-age, before, and exclude lists', () => {
    const agePolicy = parseNpmReleasePolicy(
      'min-release-age=2\nmin-release-age-exclude=\nbefore=null\n',
      nowMs,
    )
    assert.equal(agePolicy.minReleaseAgeDays, 2)
    assert.equal(agePolicy.beforeMs, nowMs - 2 * 86_400_000)
    assert.equal(agePolicy.label, 'npm min-release-age=2d')
    assert.deepEqual(agePolicy.exclude, [])

    const beforePolicy = parseNpmReleasePolicy(
      'min-release-age=2\nbefore=2026-12-15T00:00:00.000Z\n',
      nowMs,
    )
    assert.equal(beforePolicy.beforeMs, Date.parse('2026-12-15T00:00:00.000Z'))
    assert.equal(beforePolicy.label, 'npm before=2026-12-15')

    assert.equal(
      isExcludedFromReleaseAge('@gladeai/glade-board', ['@gladeai/']),
      true,
    )
    assert.equal(
      isExcludedFromReleaseAge('@gladeai/glade-board', ['@gladeai/*']),
      true,
    )
    assert.equal(
      isExcludedFromReleaseAge('@gladeai/glade-board', ['@other/*']),
      false,
    )
  })

  it('identifies held latest and newest eligible release under min-release-age', () => {
    const policy = parseNpmReleasePolicy(
      'min-release-age=2\nbefore=null\n',
      nowMs,
    )
    const avail = evaluatePublishedAvailability({
      latest: '0.15.0',
      publishTimes,
      policy,
      nowMs,
    })
    assert.equal(avail.latest, '0.15.0')
    assert.equal(avail.eligible, '0.14.0')
    assert.equal(avail.held?.version, '0.15.0')
    assert.equal(avail.held?.eligibleAfter, '2026-12-19T01:00:00.000Z')
    assert.equal(avail.held?.policyLabel, 'npm min-release-age=2d')

    // On 0.14.0: status explains the cooldown without nudging `glade-board update`.
    const onEligible = formatStatusUpdateHint({
      currentVersion: '0.14.0',
      availability: avail,
    })
    assert.match(
      onEligible ?? '',
      /0\.15\.0 published · eligible after 2026-12-19 01:00 UTC \(held by npm min-release-age=2d\)/,
    )
    assert.doesNotMatch(onEligible ?? '', /run: glade-board update/)

    // On 0.12.0: status offers the eligible 0.14.0 update and notes 0.15.0 is held.
    const behind = formatStatusUpdateHint({
      currentVersion: '0.12.0',
      availability: avail,
    })
    assert.match(
      behind ?? '',
      /Update available: 0\.12\.0 → 0\.14\.0  \(run: glade-board update\) \(0\.15\.0 held by npm min-release-age=2d\)/,
    )
  })

  it('installs the newest eligible version in setup/update when latest is held by min-release-age', async () => {
    await withPaths(async (paths) => {
      const npm = fakeNpm()
      const policy = parseNpmReleasePolicy(
        'min-release-age=2\nbefore=null\n',
        nowMs,
      )
      const avail = evaluatePublishedAvailability({
        latest: '0.15.0',
        publishTimes,
        policy,
        nowMs,
      })

      // First-time setup gets a real managed install on 0.14.0 instead of npx fallback.
      const logs: string[] = []
      const ensured = await ensureManagedInstall({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        npm: npm.run,
        availability: async () => avail,
        log: (l) => logs.push(l),
      })
      assert.equal(ensured.installedNow, true)
      assert.equal(ensured.version, '0.14.0')
      assert.equal(ensured.warning, undefined)
      assert.ok(
        logs.some((l) =>
          l.includes('0.15.0 is held by npm min-release-age=2d'),
        ),
      )

      // If the user is already on 0.15.0 explicitly, a plain update stays on 0.15.0 cleanly.
      await upgradeManagedBoard({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        requestedVersion: '0.15.0',
        npm: npm.run,
        platform: 'darwin',
      })
      const stay = await upgradeManagedBoard({
        rootDir: paths.rootDir,
        launcherDir: paths.launcherDir,
        npm: npm.run,
        availability: async () => avail,
        platform: 'darwin',
      })
      assert.equal(stay.version, '0.15.0')
      assert.equal(stay.changed, false)
      assert.equal(stay.heldVersion?.version, '0.15.0')
    })
  })

  it('translates npm ETARGET min-release-age failures into ReleaseAgeBlockedError', async () => {
    const parsed = parseNpmReleaseAgeError(
      'npm error notarget No matching version found for @gladeai/glade-board@0.15.0 with a date before 12/14/2026, 5:50:47 PM.',
    )
    assert.deepEqual(parsed, { beforeDate: '12/14/2026, 5:50:47 PM' })

    await withPaths(async (paths) => {
      const blockedNpm: NpmRunner = async () => {
        throw new Error(
          'npm error code ETARGET\nnpm error notarget No matching version found for @gladeai/glade-board@0.15.0 with a date before 12/14/2026, 5:50:47 PM.',
        )
      }
      await assert.rejects(
        () =>
          upgradeManagedBoard({
            rootDir: paths.rootDir,
            launcherDir: paths.launcherDir,
            requestedVersion: '0.15.0',
            npm: blockedNpm,
            platform: 'darwin',
          }),
        (err: unknown) =>
          err instanceof ReleaseAgeBlockedError &&
          err.version === '0.15.0' &&
          err.policyLabel.includes('12/14/2026'),
      )
    })
  })
})

describe('resolveNpmInvocation and prependDirToEnvPath', () => {
  it('preserves Windows Path casing, deduplicates case-insensitively, and collapses duplicates', () => {
    const added = prependDirToEnvPath(
      { Path: 'C:\\Windows\\System32;C:\\Windows' },
      'C:\\Program Files\\nodejs',
      'win32',
    )
    assert.equal(
      added.Path,
      'C:\\Program Files\\nodejs;C:\\Windows\\System32;C:\\Windows',
    )
    assert.equal('PATH' in added, false)

    const deduped = prependDirToEnvPath(
      {
        Path: 'C:\\Windows\\System32;c:\\program files\\nodejs\\',
        PATH: 'C:\\Tools',
      },
      'C:\\Program Files\\nodejs',
      'win32',
    )
    assert.equal(
      deduped.Path,
      'C:\\Windows\\System32;c:\\program files\\nodejs\\;C:\\Tools',
    )
    assert.equal('PATH' in deduped, false)
  })

  it('prepends to POSIX PATH once without mutating the input env', () => {
    const orig: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' }
    const next = prependDirToEnvPath(orig, '/opt/node/bin', 'darwin')
    assert.equal(orig.PATH, '/usr/bin:/bin')
    assert.equal(next.PATH, '/opt/node/bin:/usr/bin:/bin')

    const again = prependDirToEnvPath(next, '/opt/node/bin/', 'darwin')
    assert.equal(again.PATH, '/opt/node/bin:/usr/bin:/bin')
  })

  it('invokes bundled npm-cli.js directly via node.exe on Windows without a shell', async () => {
    const nodePath = 'C:\\Program Files\\nodejs\\node.exe'
    const cliPath =
      'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js'
    const inv = await resolveNpmInvocation({
      nodePath,
      platform: 'win32',
      env: { Path: 'C:\\Windows\\System32' },
      exists: async (p) => p === cliPath,
      resolveRealPath: async (p) => p,
    })
    assert.equal(inv.file, nodePath)
    assert.deepEqual(inv.prefixArgs, [cliPath])
    assert.equal(inv.shell, false)
    assert.equal(
      inv.env.Path,
      'C:\\Program Files\\nodejs;C:\\Windows\\System32',
    )
  })

  it('falls back to sibling npm.cmd with shim dir on Path for Windows shims like Volta', async () => {
    const nodePath = 'C:\\Tools\\Volta\\bin\\node.exe'
    const npmCmd = 'C:\\Tools\\Volta\\bin\\npm.cmd'
    const inv = await resolveNpmInvocation({
      nodePath,
      platform: 'win32',
      env: { Path: 'C:\\Windows\\System32' },
      exists: async (p) => p === npmCmd,
      resolveRealPath: async (p) => p,
    })
    assert.equal(inv.file, 'npm.cmd')
    assert.deepEqual(inv.prefixArgs, [])
    assert.equal(inv.shell, true)
    assert.equal(inv.env.Path, 'C:\\Tools\\Volta\\bin;C:\\Windows\\System32')
  })

  it('follows symlinked POSIX node binaries to find bundled npm-cli.js', async () => {
    const nodePath = '/opt/homebrew/bin/node'
    const realNode = '/opt/homebrew/Cellar/node/24.0.0/bin/node'
    const cliPath =
      '/opt/homebrew/Cellar/node/24.0.0/lib/node_modules/npm/bin/npm-cli.js'
    const inv = await resolveNpmInvocation({
      nodePath,
      platform: 'darwin',
      env: { PATH: '/usr/bin:/bin' },
      exists: async (p) => p === cliPath,
      resolveRealPath: async () => realNode,
    })
    assert.equal(inv.file, nodePath)
    assert.deepEqual(inv.prefixArgs, [cliPath])
    assert.equal(inv.shell, false)
    assert.equal(inv.env.PATH, '/opt/homebrew/bin:/usr/bin:/bin')
  })

  it('executes npm --version against the current Node runtime even with a minimal PATH', async () => {
    const minimalEnv: NodeJS.ProcessEnv = { ...process.env }
    for (const key of Object.keys(minimalEnv)) {
      if (key.toLowerCase() === 'path') {
        delete minimalEnv[key]
      }
    }
    if (process.platform === 'win32') {
      const sysRoot = process.env.SystemRoot ?? 'C:\\Windows'
      minimalEnv.Path = `${sysRoot}\\System32`
    } else {
      minimalEnv.PATH = '/usr/bin:/bin'
    }

    const inv = await resolveNpmInvocation({ env: minimalEnv })
    const { stdout } = await execFileAsync(
      inv.file,
      [...inv.prefixArgs, '--version'],
      {
        env: inv.env,
        shell: inv.shell,
        windowsHide: true,
        timeout: 15_000,
      },
    )
    assert.match(stdout.trim(), /^\d+\.\d+\.\d+/)
  })
})
