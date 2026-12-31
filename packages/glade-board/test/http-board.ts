import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { buffer } from 'node:stream/consumers'
import type { TestContext } from 'node:test'
import {
  createAssignment,
  type AssignmentOrigin,
} from '@gladeai/glade-board-protocol/collaboration'
import { board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import {
  createVercelBoardHandle,
  ensureCollaborationSchemas,
} from '../src/index.ts'

export async function httpBoard(
  t: TestContext,
  intercept?: (url: URL) => Response | undefined,
  beforeEnsureSchemas?: (client: ReturnType<typeof board>) => Promise<void>,
) {
  const backend = board({
    backend: local({ memory: true }),
    authenticate: async () => ({
      kind: 'person' as const,
      id: 'local:user:test',
      handle: 'test',
      name: 'Test User',
      email: 'test@example.com',
    }),
  })
  let corrupt: Buffer | undefined
  const server = createServer(async (req, res) => {
    const ac = new AbortController()
    res.on('close', () => {
      if (!res.writableEnded) ac.abort()
    })
    const url = new URL(`http://127.0.0.1${req.url}`)
    const response =
      intercept?.(url) ??
      (await backend.fetch(
        new Request(url, {
          method: req.method ?? 'GET',
          headers: req.headers as Record<string, string>,
          signal: ac.signal,
          ...(req.method !== 'GET' && req.method !== 'HEAD'
            ? { body: await buffer(req) }
            : {}),
        }),
      ))
    if (res.writableEnded || res.destroyed) return
    const bytes = Buffer.from(await response.arrayBuffer())
    if (corrupt && bytes.equals(corrupt)) bytes[0] = 0x41
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(bytes)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}/api/board`
  const env = {
    BOARD_URL: url,
    BOARD_TOKEN: 'test-token',
    GLADE_BOARD_TEAM: '',
  }
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  t.after(async () => {
    server.closeAllConnections()
    await server[Symbol.asyncDispose]()
  })
  const client = board()
  if (beforeEnsureSchemas) {
    await beforeEnsureSchemas(client)
  }
  await ensureCollaborationSchemas(client)
  const handle = createVercelBoardHandle(client)
  return {
    handle,
    client,
    corruptDownload(payload: Buffer) {
      corrupt = payload
    },
    async assign(assignmentId: string, origin?: AssignmentOrigin) {
      return createAssignment(handle, 'delegation/sample', {
        assignmentId,
        ...(origin ? { origin, reviewer: 'coordinator' } : {}),
        project: { name: 'example/sample', workspaceMode: 'none' },
        target: { profile: 'worker', constraints: {} },
        guidance: { artifactDigest: 'local', revision: 'v1' },
        brief: {
          promptHash: `sha256:${assignmentId}`,
          summary: 'Review the changes',
        },
        reviewPolicy: 'independent_review',
      })
    },
  }
}
