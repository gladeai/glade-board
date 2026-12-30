import { chmod, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as buildBundle } from 'tsdown'
import { buildPackage } from '../../../scripts/build-package.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)
await buildPackage(import.meta.url, async (dist) => {
  await chmod(join(dist, 'cli.js'), 0o755).catch(() => undefined)

  // Prebuild the browser inspector bundle (React + @vercel/board/inspector + delegationProjector)
  // into dist/inspector/app.js so runtime installs need zero UI dependencies.
  const boardPkgDir = dirname(require.resolve('@vercel/board/package.json'))
  const inspectorStyle = await readFile(
    join(boardPkgDir, 'inspector/style.css'),
    'utf8',
  )
  await buildBundle({
    config: false,
    cwd: root,
    entry: { app: 'scripts/inspector-entry.tsx' },
    outDir: join(dist, 'inspector'),
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
    dts: false,
    clean: true,
    hash: false,
    fixedExtension: false,
    outExtensions: () => ({ js: '.js' }),
    deps: { alwaysBundle: [/.*/], onlyBundle: false },
    define: {
      'process.env.NODE_ENV': '"production"',
      INSPECTOR_STYLE: JSON.stringify(inspectorStyle),
    },
    logLevel: 'warn',
  })
})
