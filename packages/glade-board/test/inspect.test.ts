import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Board } from '@vercel/board'
import {
  loadPrebuiltInspectorBundle,
  startDelegationInspector,
} from '../src/inspect.ts'

describe('glade-board inspect server', () => {
  it('loads the prebuilt delegation inspector bundle from dist/inspector/app.js', async () => {
    const bundle = await loadPrebuiltInspectorBundle()
    assert.ok(bundle.length > 10_000, 'expected non-empty prebuilt bundle')
    assert.ok(
      bundle.includes('glade.assignment'),
      'expected delegationProjector bundled',
    )
  })

  it('serves the shell HTML, app.js, enforces x-inspect-token, and accepts configured --host headers', async () => {
    const fakeBoard = {
      async me() {
        return { profile: null }
      },
      async request(path: string) {
        return Response.json({ ok: true, path })
      },
    } as unknown as Board

    const running = await startDelegationInspector({
      board: fakeBoard,
      port: 0,
      hosts: ['board.localhost'],
      page: 'console.log("ok")',
    })

    try {
      const pageRes = await fetch(`${running.url}/c/delegation/example`)
      assert.equal(pageRes.status, 200)
      const html = await pageRes.text()
      assert.ok(html.includes('<div id="root"></div>'))
      const token = /<meta name="inspect-token" content="([^"]+)">/.exec(
        html,
      )?.[1]
      assert.ok(token)

      const appRes = await fetch(`${running.url}/app.js`)
      assert.equal(appRes.status, 200)
      assert.equal(await appRes.text(), 'console.log("ok")')

      const unauth = await fetch(`${running.url}/board/me`)
      assert.equal(unauth.status, 403)

      const authed = await fetch(`${running.url}/board/me`, {
        headers: { 'x-inspect-token': token },
      })
      assert.equal(authed.status, 200)
      assert.deepEqual(await authed.json(), { ok: true, path: '/me' })
    } finally {
      await running.close()
    }
  })
})
