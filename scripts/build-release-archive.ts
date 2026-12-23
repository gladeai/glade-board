// Assemble a self-contained platform release archive for `glade-board`:
//
//   bin/glade-board[.exe]       # native outer CLI + Rust local engine
//   runtime/node[.exe]          # unmodified official Node.js 24 LTS binary (SHA-256 verified)
//   runtime/cli.mjs             # entrypoint importing ./dist/cli.js
//   runtime/package.json        # { name, version, type: "module" }
//   runtime/dist/**             # built @gladeai/glade-board JS + dist/inspector/app.js
//   runtime/node_modules/**     # dereferenced, symlink-free production dependencies
//
// Produces:
//   <out-dir>/glade-board-v<ver>-<platform>.tar.gz  (darwin-arm64, darwin-x64, linux-x64)
//   <out-dir>/glade-board-v<ver>-<platform>.zip     (win32-x64, win32-arm64)
//   <out-dir>/SHA256SUMS                            (updated deterministically)
//
// Usage:
//   node scripts/build-release-archive.ts \
//     --platform darwin-arm64 \
//     --binary /path/to/glade-board \
//     --out-dir /path/to/dist-releases \
//     [--version 0.4.0] \
//     [--node-version 24.24.0] \
//     [--node-binary /path/to/node] \
//     [--cache-dir /path/to/cache]
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DEFAULT_NODE_VERSION = process.env.GLADE_BOARD_NODE_VERSION ?? '24.24.0'
const STRICT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

interface PlatformSpec {
  readonly key: string
  readonly isWindows: boolean
  readonly boardBin: string
  readonly nodeBin: string
  readonly archiveExt: '.tar.gz' | '.zip'
  readonly nodeDistSuffix: string
  readonly nodeDistExt: '.tar.gz' | '.zip'
  readonly nodeDistInternalBin: (nodeVer: string) => string
}

export const PLATFORMS: Readonly<Record<string, PlatformSpec>> = {
  'darwin-arm64': {
    key: 'darwin-arm64',
    isWindows: false,
    boardBin: 'glade-board',
    nodeBin: 'node',
    archiveExt: '.tar.gz',
    nodeDistSuffix: 'darwin-arm64',
    nodeDistExt: '.tar.gz',
    nodeDistInternalBin: (v) => `node-v${v}-darwin-arm64/bin/node`,
  },
  'darwin-x64': {
    key: 'darwin-x64',
    isWindows: false,
    boardBin: 'glade-board',
    nodeBin: 'node',
    archiveExt: '.tar.gz',
    nodeDistSuffix: 'darwin-x64',
    nodeDistExt: '.tar.gz',
    nodeDistInternalBin: (v) => `node-v${v}-darwin-x64/bin/node`,
  },
  'linux-x64': {
    key: 'linux-x64',
    isWindows: false,
    boardBin: 'glade-board',
    nodeBin: 'node',
    archiveExt: '.tar.gz',
    nodeDistSuffix: 'linux-x64',
    nodeDistExt: '.tar.gz',
    nodeDistInternalBin: (v) => `node-v${v}-linux-x64/bin/node`,
  },
  'win32-x64': {
    key: 'win32-x64',
    isWindows: true,
    boardBin: 'glade-board.exe',
    nodeBin: 'node.exe',
    archiveExt: '.zip',
    nodeDistSuffix: 'win-x64',
    nodeDistExt: '.zip',
    nodeDistInternalBin: (v) => `node-v${v}-win-x64/node.exe`,
  },
  'win32-arm64': {
    key: 'win32-arm64',
    isWindows: true,
    boardBin: 'glade-board.exe',
    nodeBin: 'node.exe',
    archiveExt: '.zip',
    nodeDistSuffix: 'win-arm64',
    nodeDistExt: '.zip',
    nodeDistInternalBin: (v) => `node-v${v}-win-arm64/node.exe`,
  },
}

function flagValue(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name)
  if (idx === -1) return undefined
  const val = args[idx + 1]
  if (!val || val.startsWith('--')) {
    throw new Error(`Flag ${name} requires a value`)
  }
  return val
}

function runChecked(
  cmd: string,
  argv: readonly string[],
  opts: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {},
): void {
  const res = spawnSync(cmd, argv, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  })
  if (res.error) {
    throw new Error(`Failed to execute ${cmd}: ${res.error.message}`)
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim()
    throw new Error(
      `${cmd} ${argv.join(' ')} failed with exit code ${String(res.status)}${detail ? `: ${detail}` : ''}`,
    )
  }
}

async function sha256File(filePath: string): Promise<string> {
  const bytes = await readFile(filePath)
  return createHash('sha256').update(bytes).digest('hex')
}

async function downloadFile(url: string, destPath: string): Promise<void> {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) {
    throw new Error(`GET ${url} failed with HTTP ${String(res.status)}`)
  }
  const bytes = Buffer.from(await res.arrayBuffer())
  await mkdir(dirname(destPath), { recursive: true })
  await writeFile(destPath, bytes)
}

function parseShaSums(content: string, filename: string): string {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line)
    if (match && match[2]!.trim() === filename) {
      return match[1]!.toLowerCase()
    }
  }
  throw new Error(`SHA-256 entry for ${filename} not found in SHASUMS256.txt`)
}

async function fetchVerifiedNodeBinary(
  spec: PlatformSpec,
  nodeVersion: string,
  cacheDir: string,
  workDir: string,
): Promise<string> {
  const distName = `node-v${nodeVersion}-${spec.nodeDistSuffix}${spec.nodeDistExt}`
  const baseUrl = `https://nodejs.org/dist/v${nodeVersion}`
  const versionCacheDir = join(cacheDir, `node-v${nodeVersion}`)
  await mkdir(versionCacheDir, { recursive: true })

  const shasumsPath = join(versionCacheDir, 'SHASUMS256.txt')
  if (!existsSync(shasumsPath)) {
    console.log(`==> Downloading ${baseUrl}/SHASUMS256.txt`)
    await downloadFile(`${baseUrl}/SHASUMS256.txt`, shasumsPath)
  }
  const shasumsText = await readFile(shasumsPath, 'utf8')
  const expectedSha = parseShaSums(shasumsText, distName)

  const cachedArchive = join(versionCacheDir, distName)
  let needsDownload = !existsSync(cachedArchive)
  if (!needsDownload) {
    const cachedSha = await sha256File(cachedArchive)
    if (cachedSha !== expectedSha) {
      console.log(`==> Cached ${distName} checksum mismatch; re-downloading...`)
      needsDownload = true
    }
  }
  if (needsDownload) {
    console.log(`==> Downloading ${baseUrl}/${distName}`)
    await downloadFile(`${baseUrl}/${distName}`, cachedArchive)
    const actualSha = await sha256File(cachedArchive)
    if (actualSha !== expectedSha) {
      await rm(cachedArchive, { force: true })
      throw new Error(
        `SHA-256 mismatch for ${distName}: expected ${expectedSha}, got ${actualSha}`,
      )
    }
  }
  console.log(`  verified Node.js ${distName} (${expectedSha.slice(0, 12)}…)`)

  const extractDir = join(workDir, 'node-extract')
  await mkdir(extractDir, { recursive: true })
  const internalBin = spec.nodeDistInternalBin(nodeVersion)

  if (spec.nodeDistExt === '.tar.gz') {
    runChecked('tar', ['-xzf', cachedArchive, '-C', extractDir, internalBin])
  } else {
    const unzipRes = spawnSync(
      'unzip',
      ['-q', cachedArchive, internalBin, '-d', extractDir],
      { stdio: 'pipe', encoding: 'utf8' },
    )
    if (unzipRes.error || unzipRes.status !== 0) {
      runChecked('python3', [
        '-c',
        'import sys, zipfile; z=zipfile.ZipFile(sys.argv[1]); z.extract(sys.argv[2], sys.argv[3])',
        cachedArchive,
        internalBin,
        extractDir,
      ])
    }
  }

  const extractedBin = join(extractDir, internalBin)
  if (!existsSync(extractedBin)) {
    throw new Error(
      `Expected extracted Node.js binary at ${extractedBin} but it was not found`,
    )
  }
  return extractedBin
}

function shouldSkipRuntimeFile(relName: string): boolean {
  const lower = relName.toLowerCase()
  if (
    lower.endsWith('.d.ts') ||
    lower.endsWith('.d.mts') ||
    lower.endsWith('.d.cts') ||
    lower.endsWith('.map')
  ) {
    return true
  }
  if (
    lower === 'readme.md' ||
    lower === 'changelog.md' ||
    lower === 'history.md' ||
    lower === '.npmignore' ||
    lower === '.eslintrc' ||
    lower === '.prettierrc' ||
    lower === 'tsconfig.json'
  ) {
    return true
  }
  return false
}

async function copyRuntimeTree(
  srcDir: string,
  destDir: string,
  opts: { readonly skipNestedNodeModules?: boolean } = {},
): Promise<void> {
  await mkdir(destDir, { recursive: true })
  const entries = await readdir(srcDir, { withFileTypes: true })
  for (const entry of entries) {
    if (opts.skipNestedNodeModules && entry.name === 'node_modules') continue
    if (entry.name === '.git' || entry.name === '.DS_Store') continue

    const srcPath = join(srcDir, entry.name)
    const destPath = join(destDir, entry.name)
    const realSrc = realpathSync(srcPath)
    const st = await stat(realSrc)

    if (st.isDirectory()) {
      await copyRuntimeTree(realSrc, destPath, opts)
    } else if (st.isFile()) {
      if (shouldSkipRuntimeFile(entry.name)) continue
      await copyFile(realSrc, destPath)
      if (process.platform !== 'win32') {
        await chmod(destPath, st.mode & 0o777)
      }
    }
  }
}

interface PackageJsonShape {
  readonly name?: string
  readonly version?: string
  readonly dependencies?: Readonly<Record<string, string>>
  readonly optionalDependencies?: Readonly<Record<string, string>>
}

function resolveDependencyPackageJson(
  parentPkgJsonPath: string,
  depName: string,
): string | null {
  const parts = depName.split('/')
  let cur = dirname(parentPkgJsonPath)
  while (true) {
    const candidate = join(cur, 'node_modules', ...parts, 'package.json')
    if (existsSync(candidate)) {
      return realpathSync(candidate)
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  try {
    const req = createRequire(parentPkgJsonPath)
    return realpathSync(req.resolve(`${depName}/package.json`))
  } catch {
    return null
  }
}

interface CopyDepRoot {
  readonly pkgJsonPath: string
  readonly parentDestDir: string | null
}

async function copyProductionDependencies(
  roots: readonly CopyDepRoot[],
  runtimeNodeModulesDir: string,
  prePopulatedTopLevel?: ReadonlyMap<string, string>,
): Promise<number> {
  await mkdir(runtimeNodeModulesDir, { recursive: true })

  // Map top-level package name -> realpath already copied into runtime/node_modules/<name>
  const topLevelCopied = new Map<string, string>(prePopulatedTopLevel)
  // Avoid infinite cycles on (realPkgDir -> targetDestDir)
  const visitedDest = new Set<string>()
  let count = 0

  const walk = async (
    parentPkgJsonPath: string,
    parentDestDir: string | null,
  ): Promise<void> => {
    const pkg = JSON.parse(
      await readFile(parentPkgJsonPath, 'utf8'),
    ) as PackageJsonShape
    const depNames = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.optionalDependencies ?? {}),
    ]
    if (depNames.length === 0) return

    for (const depName of depNames) {
      const resolvedPkgJson = resolveDependencyPackageJson(
        parentPkgJsonPath,
        depName,
      )
      if (!resolvedPkgJson) {
        if (pkg.optionalDependencies && depName in pkg.optionalDependencies) {
          continue
        }
        throw new Error(
          `Failed to resolve production dependency "${depName}" from ${parentPkgJsonPath}`,
        )
      }
      const depRealDir = dirname(resolvedPkgJson)
      const existingTop = topLevelCopied.get(depName)
      let destDir: string
      if (!existingTop) {
        topLevelCopied.set(depName, depRealDir)
        destDir = join(runtimeNodeModulesDir, ...depName.split('/'))
      } else if (existingTop === depRealDir) {
        // Already placed at top-level runtime/node_modules/<depName>
        continue
      } else {
        // Different resolved version for same package name: nest under parent
        const baseParent = parentDestDir ?? dirname(runtimeNodeModulesDir)
        destDir = join(baseParent, 'node_modules', ...depName.split('/'))
      }

      const visitKey = `${depRealDir}=>${destDir}`
      if (visitedDest.has(visitKey)) continue
      visitedDest.add(visitKey)

      await copyRuntimeTree(depRealDir, destDir, {
        skipNestedNodeModules: true,
      })
      count += 1
      await walk(resolvedPkgJson, destDir)
    }
  }

  for (const root of roots) {
    await walk(root.pkgJsonPath, root.parentDestDir)
  }
  return count
}

async function updateSha256Sums(
  outDir: string,
  archiveName: string,
  sha256Hex: string,
): Promise<void> {
  const sumsPath = join(outDir, 'SHA256SUMS')
  const entries = new Map<string, string>()
  if (existsSync(sumsPath)) {
    const existing = await readFile(sumsPath, 'utf8')
    for (const rawLine of existing.split(/\r?\n/)) {
      const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(rawLine.trim())
      if (match) {
        entries.set(match[2]!.trim(), match[1]!.toLowerCase())
      }
    }
  }
  entries.set(archiveName, sha256Hex.toLowerCase())
  const sorted = [...entries.entries()].sort(([a], [b]) => a.localeCompare(b))
  const text = `${sorted.map(([file, hex]) => `${hex}  ${file}`).join('\n')}\n`
  await writeFile(sumsPath, text, 'utf8')
}

async function packArchive(
  stageDir: string,
  outPath: string,
  archiveExt: '.tar.gz' | '.zip',
): Promise<void> {
  await mkdir(dirname(outPath), { recursive: true })
  await rm(outPath, { force: true })

  if (archiveExt === '.tar.gz') {
    runChecked('tar', ['-czf', outPath, '-C', stageDir, 'bin', 'runtime'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    })
    return
  }

  const zipRes = spawnSync('zip', ['-rq', outPath, 'bin', 'runtime'], {
    cwd: stageDir,
    stdio: 'pipe',
    encoding: 'utf8',
  })
  if (zipRes.error || zipRes.status !== 0) {
    runChecked('python3', [
      '-c',
      [
        'import os, sys, zipfile',
        'stage, out = sys.argv[1], sys.argv[2]',
        'with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:',
        '  for top in ("bin", "runtime"):',
        '    for root, _, files in os.walk(os.path.join(stage, top)):',
        '      for f in sorted(files):',
        '        full = os.path.join(root, f)',
        '        arc = os.path.relpath(full, stage).replace(os.sep, "/")',
        '        z.write(full, arc)',
      ].join('\n'),
      stageDir,
      outPath,
    ])
  }
}

export interface StageBundleOptions {
  readonly repoRoot: string
  readonly stageDir: string
  readonly spec: PlatformSpec
  readonly version: string
  readonly binaryPath: string
  readonly headlessBinaryPath?: string | undefined
  readonly nodeBinaryPath: string
}

export async function stageBundleTree(opts: StageBundleOptions): Promise<{
  readonly binaryPath: string
  readonly nodePath: string
  readonly cliPath: string
  readonly depCount: number
}> {
  const { repoRoot, stageDir, spec, version, binaryPath, nodeBinaryPath } = opts
  const boardPkgDir = join(repoRoot, 'packages', 'glade-board')
  const boardPkgJsonPath = join(boardPkgDir, 'package.json')
  const boardDistDir = join(boardPkgDir, 'dist')
  const desktopPkgDir = join(repoRoot, 'packages', 'desktop')
  const desktopPkgJsonPath = join(desktopPkgDir, 'package.json')
  const desktopDistDir = join(desktopPkgDir, 'dist')

  if (!existsSync(binaryPath)) {
    throw new Error(`Native binary not found at ${binaryPath}`)
  }
  if (!existsSync(nodeBinaryPath)) {
    throw new Error(`Node.js binary not found at ${nodeBinaryPath}`)
  }
  if (!existsSync(join(boardDistDir, 'cli.js'))) {
    throw new Error(
      `Built CLI not found at ${join(boardDistDir, 'cli.js')}. Run \`pnpm build\` first.`,
    )
  }
  if (!existsSync(join(boardDistDir, 'inspector', 'app.js'))) {
    throw new Error(
      `Built inspector asset not found at ${join(boardDistDir, 'inspector', 'app.js')}. Run \`pnpm build\` first.`,
    )
  }
  if (!existsSync(join(desktopDistDir, 'index.js'))) {
    throw new Error(
      `Built desktop broker not found at ${join(desktopDistDir, 'index.js')}. Run \`pnpm build\` first.`,
    )
  }

  const stageBinDir = join(stageDir, 'bin')
  const stageRuntimeDir = join(stageDir, 'runtime')
  await mkdir(stageBinDir, { recursive: true })
  await mkdir(stageRuntimeDir, { recursive: true })

  // 1. Native outer glade-board binary (+ Windows GUI-subsystem glade-boardw.exe)
  const stagedBoardBin = join(stageBinDir, spec.boardBin)
  await copyFile(binaryPath, stagedBoardBin)
  if (!spec.isWindows && process.platform !== 'win32') {
    await chmod(stagedBoardBin, 0o755)
  }
  if (spec.isWindows) {
    const headlessCandidate = opts.headlessBinaryPath
      ? resolve(opts.headlessBinaryPath)
      : join(dirname(binaryPath), 'glade-boardw.exe')
    if (!existsSync(headlessCandidate)) {
      throw new Error(
        `Windows headless supervisor binary glade-boardw.exe not found at ${headlessCandidate}`,
      )
    }
    await copyFile(headlessCandidate, join(stageBinDir, 'glade-boardw.exe'))
  }

  // 2. Unmodified official Node.js binary
  const stagedNodeBin = join(stageRuntimeDir, spec.nodeBin)
  await copyFile(nodeBinaryPath, stagedNodeBin)
  if (!spec.isWindows && process.platform !== 'win32') {
    await chmod(stagedNodeBin, 0o755)
  }

  // 3. runtime/cli.mjs + runtime/package.json + runtime/dist/**
  const stagedCliPath = join(stageRuntimeDir, 'cli.mjs')
  await writeFile(
    stagedCliPath,
    "#!/usr/bin/env node\nimport './dist/cli.js'\n",
    'utf8',
  )
  await writeFile(
    join(stageRuntimeDir, 'package.json'),
    `${JSON.stringify(
      {
        name: '@gladeai/glade-board',
        version,
        type: 'module',
      },
      null,
      2,
    )}\n`,
    'utf8',
  )
  await copyRuntimeTree(boardDistDir, join(stageRuntimeDir, 'dist'))

  // 4. Symlink-free dereferenced production node_modules (including @vercel/board,
  //    @gladeai/glade-board-desktop, and its pinned @playwright/mcp runtime)
  const runtimeNodeModulesDir = join(stageRuntimeDir, 'node_modules')
  const stagedDesktopPkgDir = join(
    runtimeNodeModulesDir,
    '@gladeai',
    'glade-board-desktop',
  )
  await mkdir(stagedDesktopPkgDir, { recursive: true })
  await copyFile(desktopPkgJsonPath, join(stagedDesktopPkgDir, 'package.json'))
  if (existsSync(join(desktopPkgDir, 'LICENSE'))) {
    await copyFile(
      join(desktopPkgDir, 'LICENSE'),
      join(stagedDesktopPkgDir, 'LICENSE'),
    )
  }
  await copyRuntimeTree(desktopDistDir, join(stagedDesktopPkgDir, 'dist'))

  const prePopulated = new Map<string, string>([
    ['@gladeai/glade-board-desktop', realpathSync(desktopPkgDir)],
  ])
  const depCount =
    1 +
    (await copyProductionDependencies(
      [
        { pkgJsonPath: boardPkgJsonPath, parentDestDir: null },
        {
          pkgJsonPath: desktopPkgJsonPath,
          parentDestDir: stagedDesktopPkgDir,
        },
      ],
      runtimeNodeModulesDir,
      prePopulated,
    ))
  const vbCliPath = join(
    runtimeNodeModulesDir,
    '@vercel',
    'board',
    'dist',
    'cli.mjs',
  )
  if (!existsSync(vbCliPath)) {
    throw new Error(
      `Staged runtime is missing @vercel/board CLI at ${vbCliPath}`,
    )
  }
  const stagedDesktopEntry = join(stagedDesktopPkgDir, 'dist', 'index.js')
  const stagedPlaywrightMcp = join(
    runtimeNodeModulesDir,
    '@playwright',
    'mcp',
    'package.json',
  )
  const stagedPlaywrightCore = join(
    runtimeNodeModulesDir,
    'playwright-core',
    'package.json',
  )
  for (const requiredPath of [
    stagedDesktopEntry,
    stagedPlaywrightMcp,
    stagedPlaywrightCore,
  ]) {
    if (!existsSync(requiredPath)) {
      throw new Error(
        `Staged desktop runtime is missing required artifact at ${requiredPath}`,
      )
    }
  }

  return {
    binaryPath: stagedBoardBin,
    nodePath: stagedNodeBin,
    cliPath: stagedCliPath,
    depCount,
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const platformKey = flagValue(args, '--platform')
  const binaryArg = flagValue(args, '--binary')
  const headlessBinaryArg = flagValue(args, '--headless-binary')
  const outDirArg = flagValue(args, '--out-dir')
  const nodeVersion = flagValue(args, '--node-version') ?? DEFAULT_NODE_VERSION
  const nodeBinaryOverride = flagValue(args, '--node-binary')
  const cacheDirArg =
    flagValue(args, '--cache-dir') ?? join(tmpdir(), 'glade-board-node-cache')

  if (!platformKey || !binaryArg || !outDirArg) {
    console.error(
      'Usage: node scripts/build-release-archive.ts --platform <darwin-arm64|darwin-x64|linux-x64|win32-x64|win32-arm64> --binary <path> --out-dir <dir> [--headless-binary <path>] [--version <x.y.z>] [--node-version <x.y.z>] [--node-binary <path>] [--cache-dir <dir>]',
    )
    process.exit(1)
  }

  const spec = PLATFORMS[platformKey]
  if (!spec) {
    throw new Error(
      `Unsupported platform "${platformKey}". Supported: ${Object.keys(PLATFORMS).join(', ')}`,
    )
  }

  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const boardPkgJsonPath = join(
    repoRoot,
    'packages',
    'glade-board',
    'package.json',
  )
  const boardPkg = JSON.parse(
    await readFile(boardPkgJsonPath, 'utf8'),
  ) as PackageJsonShape
  const version = (
    flagValue(args, '--version') ??
    boardPkg.version ??
    ''
  ).replace(/^v/, '')
  if (!STRICT_SEMVER.test(version)) {
    throw new Error(`Invalid strict semver version "${version}"`)
  }
  if (!STRICT_SEMVER.test(nodeVersion)) {
    throw new Error(`Invalid Node.js version "${nodeVersion}"`)
  }

  const binaryPath = resolve(binaryArg)
  const outDir = resolve(outDirArg)
  const cacheDir = resolve(cacheDirArg)
  const workDir = await mkdtemp(join(tmpdir(), `glade-release-${spec.key}-`))

  try {
    const nodeBinaryPath = nodeBinaryOverride
      ? resolve(nodeBinaryOverride)
      : await fetchVerifiedNodeBinary(spec, nodeVersion, cacheDir, workDir)

    const stageDir = join(workDir, 'stage')
    const { depCount } = await stageBundleTree({
      repoRoot,
      stageDir,
      spec,
      version,
      binaryPath,
      headlessBinaryPath: headlessBinaryArg,
      nodeBinaryPath,
    })

    // 5. Pack archive and update SHA256SUMS
    const archiveName = `glade-board-v${version}-${spec.key}${spec.archiveExt}`
    const archivePath = join(outDir, archiveName)
    await packArchive(stageDir, archivePath, spec.archiveExt)
    const digest = await sha256File(archivePath)
    await updateSha256Sums(outDir, archiveName, digest)

    const archiveStat = await stat(archivePath)
    const mb = (archiveStat.size / (1024 * 1024)).toFixed(1)
    console.log(
      `==> Built ${basename(archivePath)} (${mb} MiB, ${String(depCount)} prod deps, sha256=${digest.slice(0, 12)}…)`,
    )
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main()
}
