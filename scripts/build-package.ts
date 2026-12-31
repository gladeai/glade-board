import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, renameSync } from 'node:fs'
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

// Node's rename cannot exchange two non-empty directories. Use the native
// exchange operation where available so linked readers never see a missing dist.
function exchange(staging: string, dist: string): boolean {
  if (process.platform !== 'darwin' && process.platform !== 'linux')
    return false
  const result = spawnSync('python3', [
    '-I',
    '-S',
    '-c',
    `import ctypes, os, sys
libc = ctypes.CDLL(None)
a, b = map(os.fsencode, sys.argv[1:])
if sys.platform == 'darwin':
    result = libc.renamex_np(a, b, 2)  # RENAME_SWAP
else:
    result = libc.renameat2(-100, a, -100, b, 2)  # AT_FDCWD, RENAME_EXCHANGE
sys.exit(result != 0)`,
    staging,
    dist,
  ])
  return result.status === 0
}

export async function stageDist(
  root: string,
  build: (dir: string) => Promise<void>,
) {
  const dist = join(root, 'dist')
  const staging = await mkdtemp(join(root, '.dist-tmp-'))
  try {
    await build(staging)
    await chmod(staging, 0o777 & ~process.umask())
    if (!existsSync(dist)) {
      renameSync(staging, dist)
    } else if (!exchange(staging, dist)) {
      // Portable fallback: keep the renames adjacent and restore on failure.
      const previous = `${staging}-old`
      renameSync(dist, previous)
      try {
        renameSync(staging, dist)
      } catch (err) {
        renameSync(previous, dist)
        throw err
      }
      await rm(previous, { recursive: true, force: true })
    }
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

export async function buildPackage(
  script: string,
  finish?: (dir: string) => Promise<void>,
) {
  const root = fileURLToPath(new URL('..', script))
  const tsc = createRequire(script).resolve('typescript/bin/tsc')
  await stageDist(root, async (dist) => {
    execFileSync(
      process.execPath,
      [tsc, '-p', 'tsconfig.build.json', '--outDir', dist],
      {
        cwd: root,
        stdio: 'inherit',
      },
    )
    const relativeTs = /(from\s+|import\s*\(\s*)(['"])(\.{1,2}\/[^'"]+)\.ts\2/g
    for (const entry of await readdir(dist, {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile()) continue
      const file = join(entry.parentPath, entry.name)
      const name = relative(dist, file).replaceAll('\\', '/')
      let text = await readFile(file, 'utf8')
      if (name.endsWith('.d.ts')) {
        text = text.replace(relativeTs, '$1$2$3.js$2')
        await writeFile(file, text)
      }
      if (relativeTs.test(text)) {
        throw new Error(`dist/${name} still imports a .ts source file`)
      }
      relativeTs.lastIndex = 0
    }
    await finish?.(dist)
  })
}
