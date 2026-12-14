import { execFileSync } from 'node:child_process'
import { chmod, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const dist = fileURLToPath(new URL('../dist/', import.meta.url))
await rm(dist, { recursive: true, force: true })
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc')
execFileSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], {
  cwd: root,
  stdio: 'inherit',
})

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
await chmod(join(dist, 'cli.js'), 0o755).catch(() => undefined)
