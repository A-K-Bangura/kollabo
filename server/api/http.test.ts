import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ApiErrorBody } from '../../shared/errors.js'
import { overrideDatabaseOpener } from '../db/client.js'
import { createCollabo, TestClient } from '../test/client.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'

let database: TestDatabase
beforeAll(async () => {
  database = await createTestDatabase()
})
afterAll(() => database.close())
afterEach(() => vi.restoreAllMocks())

describe('request safety', () => {
  it('refuses writes that a browser sends from another origin', async () => {
    const { client } = await createCollabo()
    const result = await client.post<ApiErrorBody>('/api/members', {
      body: { name: 'Eve' },
      headers: { origin: 'https://evil.example', host: 'collabo.test' },
    })
    expect(result.status).toBe(403)
    expect(result.body.error.code).toBe('FORBIDDEN_ORIGIN')
  })

  it('accepts writes from its own origin', async () => {
    const { client } = await createCollabo()
    const result = await client.post('/api/members', {
      body: { name: 'Same Origin' },
      headers: { origin: 'https://collabo.test', host: 'collabo.test' },
    })
    expect(result.status).toBe(201)
  })

  it('only accepts JSON bodies', async () => {
    const result = await new TestClient().post<ApiErrorBody>('/api/session', {
      rawBody: 'code=ABCD',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    })
    expect(result.status).toBe(415)
    expect(result.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE')
  })

  it('rejects oversized bodies and malformed JSON', async () => {
    const client = new TestClient()
    const huge = await client.post<ApiErrorBody>('/api/session', {
      rawBody: JSON.stringify({ code: 'x'.repeat(200_000) }),
    })
    expect(huge.status).toBe(413)

    const broken = await client.post<ApiErrorBody>('/api/session', { rawBody: '{"code":' })
    expect(broken.status).toBe(400)
    expect(broken.body.error.code).toBe('VALIDATION_ERROR')
  })

  it('marks every response as uncacheable', async () => {
    const { client } = await createCollabo()
    for (const result of [
      await client.get('/api/tasks'),
      await client.get('/api/project'),
      await new TestClient().get('/api/members'),
    ]) {
      expect(result.headers.get('cache-control')).toBe('no-store')
    }
  })
})

describe('routing', () => {
  it('answers unknown paths with 404 and wrong methods with 405 and an Allow header', async () => {
    const { client } = await createCollabo()
    const missing = await client.get<ApiErrorBody>('/api/nope')
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('NOT_FOUND')

    const wrong = await client.send<ApiErrorBody>('PATCH', '/api/members')
    expect(wrong.status).toBe(405)
    expect(wrong.body.error.code).toBe('METHOD_NOT_ALLOWED')
    expect(wrong.headers.get('allow')).toBe('GET, POST')
  })

  it('serves every V1 URL', async () => {
    const { client } = await createCollabo()
    for (const [method, path] of [
      ['GET', '/api/project'],
      ['GET', '/api/members'],
      ['GET', '/api/tasks'],
    ] as const) {
      expect((await client.send(method, path)).status, path).toBe(200)
    }
  })
})

describe('error contract', () => {
  it('uses one { error: { code, message } } shape, with field details for validation', async () => {
    const { client } = await createCollabo()
    const { creator } = await createCollabo()
    const result = await client.post<ApiErrorBody>('/api/tasks', {
      body: { title: '', assigneeIds: [creator.id] },
    })
    expect(result.body).toEqual({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Title is required',
        details: { title: ['Title is required'] },
      },
    })
  })

  it('hides infrastructure failures: generic message to the client, no secrets in logs', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    overrideDatabaseOpener(async () => {
      throw new Error('connect ECONNREFUSED postgres://admin:hunter2@db.internal:5432/prod')
    })

    try {
      const result = await new TestClient().post<ApiErrorBody>('/api/session', {
        body: { code: 'K7QM-2XPA-9WTH' },
      })
      expect(result.status).toBe(500)
      expect(result.body).toEqual({
        error: { code: 'SERVER_ERROR', message: 'Something went wrong on our side. Please try again.' },
      })
      expect(JSON.stringify(result.body)).not.toMatch(/hunter2|postgres|ECONNREFUSED/)
      expect(JSON.stringify(logged.mock.calls)).not.toMatch(/hunter2|postgres:\/\/|K7QM/)
    } finally {
      overrideDatabaseOpener(async () => ({ db: database.db, close: async () => undefined }))
    }
  })

  it('closes the database connection after every request, including failures', async () => {
    let closed = 0
    overrideDatabaseOpener(async () => ({
      db: database.db,
      close: async () => {
        closed += 1
      },
    }))
    try {
      const client = new TestClient()
      await client.get('/api/project') // 401
      await client.post('/api/session', { body: { code: 'nope' } }) // 400
      expect(closed).toBe(2)
    } finally {
      overrideDatabaseOpener(async () => ({ db: database.db, close: async () => undefined }))
    }
  })
})

describe('how Vercel delivers requests to the single function', () => {
  // vercel.json rewrites /api/<anything> to /api?__route=<anything>. These requests look exactly
  // like what the function receives in production, so nested routes must work in that shape too.
  const rewritten = (path: string) => {
    const [pathname, query = ''] = path.split('?')
    const params = new URLSearchParams([['__route', pathname!.replace(/^\/api\//, '')], ...new URLSearchParams(query)])
    return `/api?${params}`
  }

  it('serves nested routes (members/:id/..., tasks/:id/assignees/:id/status, admin/..., auth/...)', async () => {
    const { client, creator } = await createCollabo()
    const task = (await client.post<{ task: { id: string } }>('/api/tasks', { body: { title: 'Nested', assigneeIds: [creator.id] } })).body.task

    const activity = await client.get<{ activity: unknown[] }>(rewritten(`/api/tasks/${task.id}/activity`))
    expect(activity.status).toBe(200)
    expect(activity.body.activity.length).toBeGreaterThan(0)

    const rename = await client.patch<{ member: { name: string } }>(rewritten(`/api/members/${creator.id}`), { body: { name: 'Renamed' } })
    expect(rename.status).toBe(200)
    expect(rename.body.member.name).toBe('Renamed')

    const progress = await client.put<{ task: { status: string } }>(rewritten(`/api/tasks/${task.id}/assignees/${creator.id}/status`), {
      body: { status: 'in_progress', expectedAssigneeVersion: 1 },
    })
    expect(progress.status).toBe(200)

    const admin = await new TestClient().get<ApiErrorBody>(rewritten('/api/admin/me'))
    expect(admin.status).toBe(401)
    expect(admin.body.error.code).toBe('ADMIN_REQUIRED')
    const signIn = await new TestClient().post<ApiErrorBody>(rewritten('/api/auth/sign-in/email'), {
      body: { email: 'nobody@example.com', password: 'whatever password' },
      headers: { origin: 'https://collabo.test' },
    })
    expect(signIn.status).toBe(401)
  })

  it('keeps the request body, the query string and the cookies intact', async () => {
    const { client } = await createCollabo()
    const created = await client.post<{ members: unknown[] }>(rewritten('/api/members'), { body: { names: ['Ada', 'Bo'] } })
    expect(created.status).toBe(201)
    expect(created.body.members).toHaveLength(2)

    // A real query parameter survives the rewrite and the routing parameter never reaches a handler.
    const page = await client.get<{ items: unknown[] }>(rewritten('/api/admin/projects?limit=5'))
    expect(page.status).toBe(401)
    const removed = await client.delete(rewritten('/api/members/not-a-uuid'))
    expect(removed.status).toBe(400)

    // The Collabo switcher's routes arrive the same way.
    const own = (await client.get<{ project: { id: string } }>('/api/project')).body.project.id
    const switched = await client.post<{ project: { id: string } }>(rewritten('/api/session/switch'), { body: { projectId: own } })
    expect(switched.status).toBe(200)
    expect((await client.get<{ collabos: unknown[] }>(rewritten('/api/session'))).body.collabos).toHaveLength(1)
    expect((await client.delete(rewritten(`/api/session/${own}`))).status).toBe(204)
  })

  it('still answers unknown routes and wrong methods in the standard way', async () => {
    const { client } = await createCollabo()
    const missing = await client.get<ApiErrorBody>(rewritten('/api/nope/at/all'))
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe('NOT_FOUND')
    const bare = await client.get<ApiErrorBody>('/api?__route=')
    expect(bare.status).toBe(404)
    const wrong = await client.send<ApiErrorBody>('PATCH', rewritten('/api/members'))
    expect(wrong.status).toBe(405)
  })

  it('applies the same origin protection after the rewrite', async () => {
    const { client } = await createCollabo()
    const result = await client.post<ApiErrorBody>(rewritten('/api/members'), {
      body: { name: 'Eve' },
      headers: { origin: 'https://evil.example', host: 'collabo.test' },
    })
    expect(result.status).toBe(403)
    expect(result.body.error.code).toBe('FORBIDDEN_ORIGIN')
  })
})

describe('deployment configuration', () => {
  it('routes every /api path to the single function with an explicit rewrite, before the SPA fallback', async () => {
    const { readFile, readdir } = await import('node:fs/promises')
    const config = JSON.parse(await readFile(new URL('../../vercel.json', import.meta.url), 'utf8')) as {
      rewrites: { source: string; destination: string }[]
    }
    const api = config.rewrites.findIndex((rule) => rule.source === '/api/:route*')
    const spa = config.rewrites.findIndex((rule) => rule.destination === '/index.html')
    expect(config.rewrites[api]?.destination).toBe('/api?__route=:route*')
    expect(api).toBeGreaterThanOrEqual(0)
    expect(api).toBeLessThan(spa)

    // One function, and no catch-all file name that Vercel only honours for a single path segment.
    const files = await readdir(new URL('../../api', import.meta.url), { recursive: true })
    expect(files.filter((file) => /\.(ts|js|mjs)$/.test(file))).toEqual(['index.ts'])
    expect(files.some((file) => file.includes('['))).toBe(false)
  })
})
