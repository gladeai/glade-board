// Build and activate a temporary `local-dev` managed install of `glade-board`
// from this checkout so Workbench, the launchd/Windows supervisor, the shell
// CLI, and MCP all run the same matched Rust + TypeScript pair without cutting
// a GitHub Release.
//
// Usage:
//   pnpm install:local [--release | --debug] [--no-build] [--no-service]
//                      [--dir <home>] [--launcher-dir <dir>]
//
// Return to the published release channel anytime with:
//   glade-board update
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  displayPath,
  MANAGED_STATE_SCHEMA_VERSION,
  resolveManagedInstallPaths,
} from '../packages/glade-board/src/install.ts'
import { restartBoardService } from '../packages/glade-board/src/service.ts'
import { releasePlatformKey } from '../packages/glade-board/src/worker-bin.ts'
import { PLATFORMS, stageBundleTree } from './build-release-archive.ts'
import {
  MACOS_BUNDLE_IDENTIFIER,
  type SignMacOsBinaryResult,
  signMacOsBinary,
} from './macos-codesign.ts'

function flagValue(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name)
  if (idx === -1) return undefined
  const next = args[idx + 1]
  if (!next || next.startsWith('--')) {
    throw new Error(`Flag "${name}" requires a value.`)
  }
  return next
}

function runInherited(cmd: string, args: readonly string[], cwd: string): void {
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: 'inherit',
    env: process.env,
  })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(' ')} exited with status ${String(res.status ?? 1)}`,
    )
  }
}

function runCapture(cmd: string, args: readonly string[], cwd: string): string {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: process.env,
  })
  if (res.error || res.status !== 0) return ''
  return res.stdout.trim()
}

function resolveCargoTargetDir(repoRoot: string): string {
  const envTarget = process.env.CARGO_TARGET_DIR?.trim()
  if (envTarget) return resolve(envTarget)

  const metadataOut = runCapture(
    'cargo',
    [
      'metadata',
      '--manifest-path',
      join(repoRoot, 'crates', 'glade-worker', 'Cargo.toml'),
      '--no-deps',
      '--format-version',
      '1',
    ],
    repoRoot,
  )
  if (metadataOut) {
    try {
      const parsed = JSON.parse(metadataOut) as { target_directory?: string }
      if (parsed.target_directory) return resolve(parsed.target_directory)
    } catch {
      // fall back below
    }
  }
  return join(repoRoot, 'target')
}

async function writeFileAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${String(process.pid)}-${randomUUID().slice(0, 8)}`
  await writeFile(tmp, content, { encoding: 'utf8', mode: 0o600 })
  await rename(tmp, path)
}

async function installLauncherPointer(
  launcherPath: string,
  targetBinary: string,
  isWindows: boolean,
): Promise<void> {
  await mkdir(dirname(launcherPath), { recursive: true })
  if (isWindows) {
    const tmp = `${launcherPath}.tmp-${String(process.pid)}-${randomUUID().slice(0, 8)}.exe`
    await copyFile(targetBinary, tmp)
    await rename(tmp, launcherPath)
    const headlessSrc = join(dirname(targetBinary), 'glade-boardw.exe')
    if (existsSync(headlessSrc)) {
      const headlessDest = join(dirname(launcherPath), 'glade-boardw.exe')
      const hTmp = `${headlessDest}.tmp-${String(process.pid)}-${randomUUID().slice(0, 8)}.exe`
      await copyFile(headlessSrc, hTmp)
      await rename(hTmp, headlessDest)
    }
    return
  }

  const tmp = join(
    dirname(launcherPath),
    `.glade-board.tmp-${String(process.pid)}-${randomUUID().slice(0, 8)}`,
  )
  await symlink(targetBinary, tmp)
  await rename(tmp, launcherPath)
}

function pruneWithNativeBinary(
  binaryPath: string,
  rootDir: string,
  activeVersion: string,
): { readonly pruned: readonly string[]; readonly retainedInUse: readonly string[] } {
  const res = spawnSync(
    binaryPath,
    [
      'install',
      'prune',
      '--dir',
      rootDir,
      '--active-version',
      activeVersion,
      '--json',
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, GLADE_BOARD_DISPATCHED: '1' },
      windowsHide: true,
    },
  )
  if (res.status !== 0) {
    return { pruned: [], retainedInUse: [] }
  }
  try {
    const parsed = JSON.parse(res.stdout) as {
      readonly pruned?: readonly string[]
      readonly retainedInUse?: readonly string[]
    }
    return {
      pruned: parsed.pruned ?? [],
      retainedInUse: parsed.retainedInUse ?? [],
    }
  } catch {
    return { pruned: [], retainedInUse: [] }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) {
    console.log(
      'Usage: pnpm install:local [--release | --debug] [--no-build] [--no-service] [--no-sign] [--sign-identity <id>] [--dir <home>] [--launcher-dir <dir>]',
    )
    return
  }

  const useDebug = args.includes('--debug')
  const profile: 'debug' | 'release' = useDebug ? 'debug' : 'release'
  const skipBuild = args.includes('--no-build')
  const skipService = args.includes('--no-service')
  const skipSign = args.includes('--no-sign')
  const signIdentityArg = flagValue(args, '--sign-identity')
  const rootDirArg = flagValue(args, '--dir')
  const launcherDirArg = flagValue(args, '--launcher-dir')

  const platformKey = releasePlatformKey()
  if (!platformKey || !PLATFORMS[platformKey]) {
    throw new Error(
      `Unsupported platform ${process.platform}-${process.arch} for local install.`,
    )
  }
  const spec = PLATFORMS[platformKey]!

  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const boardPkg = JSON.parse(
    await readFile(
      join(repoRoot, 'packages', 'glade-board', 'package.json'),
      'utf8',
    ),
  ) as { version?: string }
  const baseVersion = (boardPkg.version ?? '0.0.0').replace(/^v/, '')
  const fullSha = runCapture('git', ['rev-parse', 'HEAD'], repoRoot)
  const shortSha = fullSha ? fullSha.slice(0, 7) : 'local'
  const dirty =
    runCapture('git', ['status', '--porcelain'], repoRoot).length > 0
  const buildEpoch = Math.floor(Date.now() / 1000)
  // Same-second rebuilds must get distinct trees, even at the same commit.
  const devVersion = `${baseVersion}-dev.${shortSha}${dirty ? '.dirty' : ''}.${String(buildEpoch)}-${randomUUID().slice(0, 8)}`

  if (!skipBuild) {
    console.log(`==> Building TypeScript packages (pnpm build)...`)
    runInherited('pnpm', ['build'], repoRoot)

    console.log(`==> Building Rust binary (cargo build --${profile})...`)
    const cargoArgs = [
      'build',
      '--manifest-path',
      join(repoRoot, 'crates', 'glade-worker', 'Cargo.toml'),
      '--bin',
      'glade-board',
      ...(spec.isWindows ? ['--bin', 'glade-boardw'] : []),
      ...(profile === 'release' ? ['--release'] : []),
    ]
    runInherited('cargo', cargoArgs, repoRoot)
  }

  const targetDir = resolveCargoTargetDir(repoRoot)
  const builtBinary = join(targetDir, profile, spec.boardBin)
  if (!existsSync(builtBinary)) {
    throw new Error(
      `Built binary not found at ${builtBinary}. Run without --no-build or check CARGO_TARGET_DIR.`,
    )
  }

  const paths = resolveManagedInstallPaths(rootDirArg, {
    launcherDir: launcherDirArg,
  })
  await mkdir(paths.versionsDir, { recursive: true })
  if (!spec.isWindows) {
    await chmod(paths.rootDir, 0o700).catch(() => undefined)
  }

  // Keep staging outside the native pruner's `*-dev.*` match.
  const stagingDir = join(paths.versionsDir, `.staging-${randomUUID()}`)
  const targetDirFinal = join(paths.versionsDir, devVersion)
  await mkdir(stagingDir)

  try {
    const nodeBinaryPath = realpathSync(process.execPath)
    const staged = await stageBundleTree({
      repoRoot,
      stageDir: stagingDir,
      spec,
      version: devVersion,
      binaryPath: builtBinary,
      headlessBinaryPath: spec.isWindows
        ? join(targetDir, profile, 'glade-boardw.exe')
        : undefined,
      nodeBinaryPath,
    })

    // On macOS, sign `bin/glade-board` with a stable `com.gladeai.glade-board`
    // identifier (using the local dev certificate when provisioned) so macOS
    // TCC / LaunchAgent attribution stays durable across rebuilds. `runtime/node`
    // is left untouched to preserve Node.js Foundation's official Developer ID
    // signature and V8 JIT entitlements.
    let signingResult: SignMacOsBinaryResult | null = null
    if (process.platform === 'darwin' && !skipSign) {
      signingResult = signMacOsBinary(staged.binaryPath, {
        identity: signIdentityArg,
        identifier: MACOS_BUNDLE_IDENTIFIER,
      })
    }

    // Smoke-check staged binary before flipping current.json
    const verCheck = spawnSync(staged.binaryPath, ['--version'], {
      encoding: 'utf8',
      env: { ...process.env, GLADE_BOARD_DISPATCHED: '1' },
    })
    if (verCheck.status !== 0) {
      throw new Error(
        `Staged binary --version failed: ${verCheck.stderr || verCheck.stdout}`,
      )
    }

    // Let rename fail on a populated target. Only the lease-aware native
    // pruner may remove a previously published version.
    await rename(stagingDir, targetDirFinal)

    const finalBin = join(targetDirFinal, 'bin', spec.boardBin)
    const finalNode = join(targetDirFinal, 'runtime', spec.nodeBin)
    const finalCli = join(targetDirFinal, 'runtime', 'cli.mjs')

    const state = {
      schemaVersion: MANAGED_STATE_SCHEMA_VERSION,
      version: devVersion,
      origin: 'local-dev' as const,
      upgradeHint: 'run `glade-board update` to return to the release channel',
      binaryPath: finalBin,
      nodePath: finalNode,
      cliPath: finalCli,
      installedAt: new Date().toISOString(),
      ...(fullSha ? { sourceSha: fullSha } : {}),
      sourceDirty: dirty,
    }
    await writeFileAtomic(
      paths.stateFile,
      `${JSON.stringify(state, null, 2)}\n`,
    )
    await installLauncherPointer(paths.launcherPath, finalBin, spec.isWindows)

    console.log(
      `\n==> Activated temporary local-dev install: ${devVersion} (${profile}, ${String(staged.depCount)} prod deps)`,
    )
    console.log(`  State:    ${displayPath(paths.stateFile, homedir())}`)
    console.log(`  Launcher: ${displayPath(paths.launcherPath, homedir())}`)
    if (signingResult) {
      const id = signingResult.signature.identifier ?? MACOS_BUNDLE_IDENTIFIER
      if (signingResult.selected.mode === 'certificate') {
        console.log(
          `  Signing:  ${id} (${signingResult.selected.label}, durable)`,
        )
      } else if (signingResult.selected.mode === 'adhoc-explicit') {
        console.log(`  Signing:  ${id} (ad-hoc, explicit)`)
      } else {
        console.log(
          `  Signing:  ${id} (ad-hoc fallback — run \`pnpm macos:setup-dev-cert\` once for durable macOS identity across rebuilds)`,
        )
      }
    }

    if (!skipService) {
      const restarted = await restartBoardService({
        rootDir: rootDirArg,
        launcherPath: paths.launcherPath,
        workerBin: finalBin,
      }).catch((err: unknown) => ({
        restarted: false,
        migrated: false,
        detail: err instanceof Error ? err.message : String(err),
      }))
      console.log(
        restarted.restarted
          ? `  Service:  restarted (${restarted.detail})`
          : `  Service:  ${restarted.detail}`,
      )
    }

    // Prune after service restart so the previous supervisor has released its
    // version lease; any IDE-hosted MCP servers still holding older versions
    // remain protected on disk until they exit.
    const pruneReport = pruneWithNativeBinary(finalBin, paths.rootDir, devVersion)
    if (pruneReport.pruned.length > 0) {
      console.log(`  Pruned:   ${pruneReport.pruned.join(', ')}`)
    }
    if (pruneReport.retainedInUse.length > 0) {
      console.log(
        `  Retained (in use): ${pruneReport.retainedInUse.join(', ')}`,
      )
    }

    console.log(
      `\nNote: local-dev is temporary. Run \`glade-board update\` anytime to return to the release channel (or cut a newer release and run \`glade-board fleet update\`).`,
    )
  } catch (err) {
    await rm(stagingDir, { recursive: true, force: true }).catch(
      () => undefined,
    )
    throw err
  }
}

await main()
