import { createHmac } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ApiErrorBody } from '../../shared/errors.js'
import type { CollabosResponse, ProjectDto, TaskDto } from '../../shared/types.js'
import { projects } from '../db/schema.js'
import { createCollabo, createTask, TEST_OWNER_SECRET, TestClient, type Collabo } from '../test/client.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'

let database: TestDatabase
beforeAll(async () => {
  database = await createTestDatabase()
})
afterAll(() => database.close())
afterEach(() => vi.useRealTimers())

const codeOf = (result: { body: unknown }) => (result.body as ApiErrorBody).error.code
const list = (client: TestClient) => client.get<CollabosResponse>('/api/session')
const names = async (client: TestClient) => (await list(client)).body.collabos.map((collabo) => collabo.name)

/** Enters another Collabo's code in this browser, as a person would. */
async function enter(client: TestClient, team: Collabo): Promise<void> {
  const result = await client.post('/api/session', { body: { code: team.code } })
  if (result.status !== 200) throw new Error(`enter failed: ${JSON.stringify(result.body)}`)
}

/** One browser that has joined the given Collabos, in order (the last one is open). */
async function browserIn(...teams: Collabo[]): Promise<TestClient> {
  const client = new TestClient()
  for (const team of teams) await enter(client, team)
  return client
}

describe('joining several Collabos from one browser', () => {
  it('adds each Collabo entered, opens the latest, and lists them most recent first', async () => {
    const a = await createCollabo({ name: 'Alpha' })
    const b = await createCollabo({ name: 'Bravo' })
    const client = await browserIn(a, b)

    const result = await list(client)
    expect(result.status).toBe(200)
    expect(result.body.collabos.map((collabo) => collabo.name)).toEqual(['Bravo', 'Alpha'])
    expect(result.body.activeProjectId).toBe(b.projectId)
    expect((await client.get<{ project: ProjectDto }>('/api/project')).body.project.name).toBe('Bravo')
  })

  it('keeps the earlier Collabos when a new one is created or the same code is entered again', async () => {
    const a = await createCollabo({ name: 'Alpha' })
    const client = await browserIn(a)

    const created = await client.post('/api/projects', { body: { name: 'Fresh', creatorName: 'Zed', ownerSecret: TEST_OWNER_SECRET } })
    expect(created.status).toBe(201)
    expect(await names(client)).toEqual(['Fresh', 'Alpha'])

    await enter(client, a)
    expect(await names(client)).toEqual(['Alpha', 'Fresh'])
    expect((await list(client)).body.activeProjectId).toBe(a.projectId)
  })

  it('never puts an access code (or anything secret) in what it lists', async () => {
    const a = await createCollabo({ name: 'Alpha' })
    const b = await createCollabo({ name: 'Bravo' })
    const client = await browserIn(a, b)
    const everything = JSON.stringify([(await list(client)).body, (await client.get('/api/project')).body])
    for (const team of [a, b]) {
      expect(everything).not.toContain(team.code)
      expect(everything).not.toContain(team.code.replaceAll('-', ''))
    }
    expect(everything).not.toMatch(/hash|version|secret/i)
  })

  it('is separate for every browser', async () => {
    const a = await createCollabo({ name: 'Alpha' })
    const b = await createCollabo({ name: 'Bravo' })
    const first = await browserIn(a, b)
    const second = await browserIn(a)
    expect(await names(first)).toEqual(['Bravo', 'Alpha'])
    expect(await names(second)).toEqual(['Alpha'])
  })
})

describe('switching with a tap (no code)', () => {
  it('moves to another Collabo this browser joined, and everything after is about that Collabo only', async () => {
    const a = await createCollabo({ name: 'Alpha', creatorName: 'Ann' })
    const b = await createCollabo({ name: 'Bravo', creatorName: 'Bea' })
    await createTask(a.client, { title: 'Alpha secret plan' })
    await createTask(b.client, { title: 'Bravo secret plan' })
    const client = await browserIn(a, b)

    const titles = async () =>
      (await client.get<{ tasks: TaskDto[] }>('/api/tasks')).body.tasks.map((task) => task.title)
    expect(await titles()).toEqual(['Bravo secret plan'])

    const switched = await client.post<{ project: ProjectDto }>('/api/session/switch', { body: { projectId: a.projectId } })
    expect(switched.status).toBe(200)
    expect(switched.body.project).toMatchObject({ id: a.projectId, name: 'Alpha' })
    expect(await titles()).toEqual(['Alpha secret plan'])
    expect((await list(client)).body).toMatchObject({ activeProjectId: a.projectId })
    expect(await names(client)).toEqual(['Alpha', 'Bravo'])

    await client.post('/api/session/switch', { body: { projectId: b.projectId } })
    expect(await titles()).toEqual(['Bravo secret plan'])
  })

  it('does not carry who you are across: a member of one Collabo cannot act in the other', async () => {
    const a = await createCollabo({ name: 'Alpha', creatorName: 'Ann' })
    const b = await createCollabo({ name: 'Bravo', creatorName: 'Bea' })
    const client = await browserIn(a, b)
    client.memberId = b.creator.id
    expect((await client.post('/api/tasks', { body: { title: 'ok', assigneeIds: [b.creator.id] } })).status).toBe(201)

    await client.post('/api/session/switch', { body: { projectId: a.projectId } })
    // Still presenting Bea's id, which is not a member of Alpha.
    const refused = await client.post<ApiErrorBody>('/api/tasks', { body: { title: 'x', assigneeIds: [a.creator.id] } })
    expect(codeOf(refused)).toBe('MEMBER_REQUIRED')
    client.memberId = a.creator.id
    expect((await client.post('/api/tasks', { body: { title: 'x', assigneeIds: [a.creator.id] } })).status).toBe(201)
  })

  it('cannot reach a Collabo whose code this browser never entered, whether or not it exists', async () => {
    const mine = await createCollabo({ name: 'Mine' })
    const theirs = await createCollabo({ name: 'Theirs' })
    const client = await browserIn(mine)
    const before = client.sessionCookie

    for (const projectId of [theirs.projectId, '00000000-0000-4000-8000-000000000000']) {
      const result = await client.post<ApiErrorBody>('/api/session/switch', { body: { projectId } })
      expect(result.status).toBe(404)
      expect(codeOf(result)).toBe('PROJECT_NOT_FOUND')
      expect(result.setCookies).toEqual([])
    }
    expect(client.sessionCookie).toBe(before)
    expect((await client.get<{ project: ProjectDto }>('/api/project')).body.project.name).toBe('Mine')
  })

  it('validates what it is asked', async () => {
    const client = await browserIn(await createCollabo())
    expect((await client.post('/api/session/switch', { body: { projectId: 'nope' } })).status).toBe(400)
    expect((await client.post('/api/session/switch', { body: {} })).status).toBe(400)
    expect((await new TestClient().post('/api/session/switch', { body: { projectId: '00000000-0000-4000-8000-000000000000' } })).status).toBe(404)
  })

  it('cannot be turned into access by editing the cookie', async () => {
    const mine = await createCollabo({ name: 'Mine' })
    const theirs = await createCollabo({ name: 'Theirs' })
    const client = await browserIn(mine)
    const [payload, signature] = client.sessionCookie!.split('.')

    // Add the other Collabo to the payload, keeping the old signature.
    const decoded = JSON.parse(Buffer.from(payload!, 'base64url').toString())
    decoded.w.push([theirs.projectId, 1, decoded.w[0][2]])
    decoded.a = theirs.projectId
    const forged = `${Buffer.from(JSON.stringify(decoded)).toString('base64url')}.${signature}`

    const attacker = new TestClient()
    attacker.setSessionCookie(forged)
    const result = await attacker.get<ApiErrorBody>('/api/tasks')
    expect(result.status).toBe(401)
    expect(codeOf(result)).toBe('SESSION_INVALID')
    expect(result.setCookies.join(';')).toContain('Max-Age=0')

    // The browser dropped it, as told. Presenting it again to the switch endpoint fares no better.
    attacker.setSessionCookie(forged)
    const switched = await attacker.post<ApiErrorBody>('/api/session/switch', { body: { projectId: theirs.projectId } })
    expect(switched.status).toBe(401)
    expect(codeOf(switched)).toBe('SESSION_INVALID')
  })

  it('does not renew the 30 days: switching back to an old Collabo cannot outlast its own entry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const a = await createCollabo({ name: 'Alpha' })
    const b = await createCollabo({ name: 'Bravo' })
    const client = new TestClient()
    await enter(client, a)
    vi.setSystemTime(Date.now() + 20 * 24 * 60 * 60 * 1000)
    await enter(client, b)

    // Day 31: Alpha's own 30 days are over, Bravo's are not. Switching must not revive Alpha.
    vi.setSystemTime(Date.now() + 11 * 24 * 60 * 60 * 1000)
    expect(await names(client)).toEqual(['Bravo'])
    const stale = await client.post<ApiErrorBody>('/api/session/switch', { body: { projectId: a.projectId } })
    expect([401, 404]).toContain(stale.status)
    expect((await client.get<{ project: ProjectDto }>('/api/project')).body.project.name).toBe('Bravo')
  })
})

describe('when access to one Collabo ends, the others are untouched', () => {
  it('a new code ends only that Collabo here, and the browser can carry on in another without a code', async () => {
    const a = await createCollabo({ name: 'Alpha' })
    const b = await createCollabo({ name: 'Bravo' })
    const client = await browserIn(a, b) // Bravo is open
    expect((await a.client.post('/api/project/regenerate-code')).status).toBe(200) // someone renews Alpha's code
    await client.post('/api/session/switch', { body: { projectId: b.projectId } })

    // Alpha is no longer listed; Bravo (open) is unaffected.
    expect(await names(client)).toEqual(['Bravo'])
    expect((await client.get('/api/tasks')).status).toBe(200)
  })

  it('when the open Collabo ends, only it is forgotten, and the browser keeps the rest', async () => {
    const a = await createCollabo({ name: 'Alpha' })
    const b = await createCollabo({ name: 'Bravo' })
    const client = await browserIn(a, b) // Bravo open
    expect((await b.client.post('/api/project/regenerate-code')).status).toBe(200)

    const ended = await client.get<ApiErrorBody>('/api/tasks')
    expect(ended.status).toBe(401)
    expect(codeOf(ended)).toBe('SESSION_INVALID')
    // The cookie was rewritten, not cleared: it still holds Alpha.
    expect(ended.setCookies.join(';')).not.toContain('Max-Age=0')

    const after = await list(client)
    expect(after.body.collabos.map((collabo) => collabo.name)).toEqual(['Alpha'])
    expect(after.body.activeProjectId).toBeNull()
    expect((await client.get<ApiErrorBody>('/api/tasks')).status).toBe(401)
    expect((await client.post('/api/session/switch', { body: { projectId: a.projectId } })).status).toBe(200)
    expect((await client.get('/api/tasks')).status).toBe(200)
  })

  it('a switch to a Collabo whose code changed since is refused with "enter the new code", and drops just that one', async () => {
    const a = await createCollabo({ name: 'Alpha' })
    const b = await createCollabo({ name: 'Bravo' })
    const client = await browserIn(a, b)
    await a.client.post('/api/project/regenerate-code')

    const result = await client.post<ApiErrorBody>('/api/session/switch', { body: { projectId: a.projectId } })
    expect(result.status).toBe(401)
    expect(codeOf(result)).toBe('SESSION_INVALID')
    expect(await names(client)).toEqual(['Bravo'])
    // The new code brings it back.
    const newCode = (await a.client.post<{ accessCode: string }>('/api/project/regenerate-code')).body.accessCode
    expect((await client.post('/api/session', { body: { code: newCode } })).status).toBe(200)
    expect(await names(client)).toEqual(['Alpha', 'Bravo'])
  })

  it('a suspended Collabo stays listed (as paused) and does not affect the others; a deleted one disappears', async () => {
    const a = await createCollabo({ name: 'Alpha' })
    const b = await createCollabo({ name: 'Bravo' })
    const c = await createCollabo({ name: 'Charlie' })
    const client = await browserIn(a, b, c)

    await database.db.update(projects).set({ status: 'suspended' }).where(eq(projects.id, b.projectId))
    await database.db.update(projects).set({ status: 'deleted' }).where(eq(projects.id, a.projectId))

    const result = await list(client)
    expect(result.body.collabos).toEqual([
      { id: c.projectId, name: 'Charlie', status: 'active' },
      { id: b.projectId, name: 'Bravo', status: 'suspended' },
    ])

    // Tapping the paused one switches to it, and it says so; the rest still work.
    expect((await client.post('/api/session/switch', { body: { projectId: b.projectId } })).status).toBe(200)
    const paused = await client.get<ApiErrorBody>('/api/tasks')
    expect(paused.status).toBe(423)
    expect(codeOf(paused)).toBe('PROJECT_SUSPENDED')
    expect((await client.post('/api/session/switch', { body: { projectId: c.projectId } })).status).toBe(200)
    expect((await client.get('/api/tasks')).status).toBe(200)

    await database.db.update(projects).set({ status: 'active' }).where(eq(projects.id, b.projectId))
    expect((await client.post('/api/session/switch', { body: { projectId: b.projectId } })).status).toBe(200)
    expect((await client.get('/api/tasks')).status).toBe(200)
  })
})

describe('leaving and forgetting', () => {
  it('leaving the open Collabo keeps the others available to switch to', async () => {
    const a = await createCollabo({ name: 'Alpha' })
    const b = await createCollabo({ name: 'Bravo' })
    const client = await browserIn(a, b)

    expect((await client.delete('/api/session')).status).toBe(204)
    expect((await client.get<ApiErrorBody>('/api/project')).status).toBe(401)
    const after = await list(client)
    expect(after.body.collabos.map((collabo) => collabo.name)).toEqual(['Alpha'])
    expect(after.body.activeProjectId).toBeNull()

    expect((await client.post('/api/session/switch', { body: { projectId: a.projectId } })).status).toBe(200)
    expect((await client.get('/api/project')).status).toBe(200)
    // Leaving the last one signs the browser out completely.
    expect((await client.delete('/api/session')).status).toBe(204)
    expect(client.sessionCookie).toBeUndefined()
    expect((await list(client)).body).toEqual({ activeProjectId: null, collabos: [] })
  })

  it('forgets any one Collabo by id, idempotently, without leaving the open one', async () => {
    const a = await createCollabo({ name: 'Alpha' })
    const b = await createCollabo({ name: 'Bravo' })
    const client = await browserIn(a, b) // Bravo open

    expect((await client.delete(`/api/session/${a.projectId}`)).status).toBe(204)
    expect((await client.delete(`/api/session/${a.projectId}`)).status).toBe(204)
    expect(await names(client)).toEqual(['Bravo'])
    expect((await client.get('/api/project')).status).toBe(200)
    expect((await client.delete('/api/session/not-an-id')).status).toBe(400)

    // Forgetting is only about this browser: the code still works to rejoin.
    await enter(client, a)
    expect(await names(client)).toEqual(['Alpha', 'Bravo'])
  })
})

describe('asking what a browser has joined', () => {
  it('is a normal empty answer with no cookie, and sets nothing', async () => {
    const result = await new TestClient().get<CollabosResponse>('/api/session')
    expect(result.status).toBe(200)
    expect(result.body).toEqual({ activeProjectId: null, collabos: [] })
    expect(result.setCookies).toEqual([])
    expect(result.headers.get('cache-control')).toBe('no-store')
  })

  it('treats a damaged cookie as nothing and asks the browser to drop it', async () => {
    const client = new TestClient()
    client.setSessionCookie('garbage.garbage')
    const result = await list(client)
    expect(result.status).toBe(200)
    expect(result.body.collabos).toEqual([])
    expect(result.setCookies.join(';')).toContain('Max-Age=0')
  })

  it('leaves the cookie alone when nothing needs cleaning', async () => {
    const client = await browserIn(await createCollabo())
    expect((await list(client)).setCookies).toEqual([])
  })

  it('still accepts a session cookie issued before this existed', async () => {
    const team = await createCollabo({ name: 'Old session' })
    const [project] = await database.db.select().from(projects).where(eq(projects.id, team.projectId))
    const exp = Math.floor(Date.now() / 1000) + 1000
    const payload = Buffer.from(JSON.stringify({ p: team.projectId, v: project!.sessionVersion, exp })).toString('base64url')
    const signature = createHmac('sha256', process.env.SESSION_SECRET!).update(payload).digest('base64url')

    const legacy = new TestClient()
    legacy.setSessionCookie(`${payload}.${signature}`)
    expect((await legacy.get<{ project: ProjectDto }>('/api/project')).body.project.name).toBe('Old session')
    expect((await list(legacy)).body.activeProjectId).toBe(team.projectId)
    // And it can now hold more.
    const other = await createCollabo({ name: 'Another' })
    await enter(legacy, other)
    expect(await names(legacy)).toEqual(['Another', 'Old session'])
  })

  it('holds at most 20, forgetting the least recently used', async () => {
    const client = new TestClient()
    const first = await createCollabo({ name: 'First' })
    await enter(client, first)
    for (let index = 0; index < 20; index += 1) await enter(client, await createCollabo({ name: `Team ${index}` }))

    const result = await list(client)
    expect(result.body.collabos).toHaveLength(20)
    expect(result.body.collabos.some((collabo) => collabo.name === 'First')).toBe(false)
    expect(result.body.collabos[0]!.name).toBe('Team 19')
    expect(client.sessionCookie!.length).toBeLessThan(3500)
  })

  it('is not an admin or project route in disguise: the new routes exist only as specified', async () => {
    const client = await browserIn(await createCollabo())
    expect((await client.send('PUT', '/api/session')).status).toBe(405)
    expect((await client.post('/api/session/00000000-0000-4000-8000-000000000000')).status).toBe(405)
    expect((await client.get('/api/session/switch')).status).toBe(405)
  })
})
