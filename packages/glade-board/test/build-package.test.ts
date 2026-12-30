import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import { stageDist } from '../../../scripts/build-package.ts'

it('keeps the published dist readable through a failed build and replaces it only on success', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'glade-build-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const published = join(root, 'dist', 'index.js')
  await stageDist(root, async (dir) => {
    await writeFile(join(dir, 'index.js'), 'old')
    await writeFile(join(dir, 'obsolete.js'), '')
  })
  await assert.rejects(
    stageDist(root, async (dir) => {
      await writeFile(join(dir, 'index.js'), 'partial')
      assert.equal(await readFile(published, 'utf8'), 'old')
      throw new Error('inspector build failed')
    }),
    /inspector build failed/,
  )
  assert.equal(await readFile(published, 'utf8'), 'old')
  await stageDist(root, async (dir) => {
    await writeFile(join(dir, 'index.js'), 'new')
    assert.equal(await readFile(published, 'utf8'), 'old')
  })
  assert.equal(await readFile(published, 'utf8'), 'new')
  assert.deepEqual(await readdir(join(root, 'dist')), ['index.js'])
  assert.deepEqual(await readdir(root), ['dist'])
})
