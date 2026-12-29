import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ApiErrorBody } from '../../shared/errors.js'
import type { ResourceDto } from '../../shared/types.js'
import { createCollabo, type Collabo, type TestClient } from '../test/client.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'

let database: TestDatabase
beforeAll(async () => {
  database = await createTestDatabase()
})
afterAll(() => database.close())

const codeOf = (result: { body: unknown }) => (result.body as ApiErrorBody).error.code
const detailsOf = (result: { body: unknown }) => (result.body as ApiErrorBody).error.details

type One = { resource: ResourceDto }
const add = (client: TestClient, input: Record<string, unknown> = {}) =>
  client.post<One>('/api/resources', { body: { title: 'Team handbook', url: 'https://docs.google.com/document/d/1/edit', ...input } })
const list = async (client: TestClient) => (await client.get<{ resources: ResourceDto[] }>('/api/resources')).body.resources

describe('resources: the everyday cycle', () => {
  let team: Collabo
  beforeAll(async () => {
    team = await createCollabo({ name: 'Resourceful', creatorName: 'Alhaji', memberNames: ['Mariama', 'Ibrahim'] })
  })

  it('starts empty, and any member can add, see, edit and remove a link', async () => {
    expect(await list(team.client)).toEqual([])

    const created = await add(team.client, { description: '  Read this first  ' })
    expect(created.status).toBe(201)
    expect(created.body.resource).toMatchObject({
      title: 'Team handbook',
      url: 'https://docs.google.com/document/d/1/edit',
      description: 'Read this first',
      version: 1,
      createdBy: { type: 'member', memberId: team.creator.id, name: 'Alhaji' },
      updatedBy: { type: 'member', memberId: team.creator.id, name: 'Alhaji' },
    })
    const id = created.body.resource.id

    // Another person, another browser: it persists, and they can change it.
    const mariama = team.as('Mariama')
    expect((await list(mariama)).map((item) => item.id)).toEqual([id])

    const edited = await mariama.patch<One>(`/api/resources/${id}`, { body: { expectedVersion: 1, title: 'Handbook (v2)' } })
    expect(edited.status).toBe(200)
    expect(edited.body.resource).toMatchObject({
      title: 'Handbook (v2)',
      version: 2,
      // Who made it stays; who last touched it moves.
      createdBy: { name: 'Alhaji' },
      updatedBy: { type: 'member', memberId: team.member('Mariama').id, name: 'Mariama' },
    })
    expect(edited.body.resource.updatedAt >= created.body.resource.updatedAt).toBe(true)

    const removed = await team.as('Ibrahim').delete(`/api/resources/${id}`)
    expect(removed.status).toBe(204)
    expect(await list(team.client)).toEqual([])
  })

  it('lists newest first', async () => {
    const first = await add(team.client, { title: 'First' })
    const second = await add(team.client, { title: 'Second' })
    const titles = (await list(team.client)).map((item) => item.title)
    expect(titles.slice(0, 2)).toEqual(['Second', 'First'])
    for (const created of [first, second]) await team.client.delete(`/api/resources/${created.body.resource.id}`)
  })

  it('clears a description with an empty one, and leaves it alone when not mentioned', async () => {
    const { resource } = (await add(team.client, { description: 'Useful' })).body
    const untouched = await team.client.patch<One>(`/api/resources/${resource.id}`, { body: { expectedVersion: 1, title: 'Renamed' } })
    expect(untouched.body.resource.description).toBe('Useful')
    const cleared = await team.client.patch<One>(`/api/resources/${resource.id}`, { body: { expectedVersion: 2, description: '   ' } })
    expect(cleared.body.resource.description).toBeNull()
    await team.client.delete(`/api/resources/${resource.id}`)
  })

  it('a save that changes nothing leaves no trace', async () => {
    const { resource } = (await add(team.client)).body
    const same = await team.as('Mariama').patch<One>(`/api/resources/${resource.id}`, {
      body: { expectedVersion: 1, title: resource.title, url: resource.url },
    })
    expect(same.status).toBe(200)
    expect(same.body.resource.version).toBe(1)
    expect(same.body.resource.updatedBy.name).toBe('Alhaji')
    await team.client.delete(`/api/resources/${resource.id}`)
  })

  it('refuses an edit made from an out-of-date copy, and writes nothing', async () => {
    const { resource } = (await add(team.client)).body
    await team.client.patch(`/api/resources/${resource.id}`, { body: { expectedVersion: 1, title: 'Mine' } })
    const stale = await team.as('Mariama').patch<ApiErrorBody>(`/api/resources/${resource.id}`, {
      body: { expectedVersion: 1, title: 'Theirs' },
    })
    expect(stale.status).toBe(409)
    expect(codeOf(stale)).toBe('RESOURCE_CONFLICT')
    expect((await list(team.client)).find((item) => item.id === resource.id)?.title).toBe('Mine')
    await team.client.delete(`/api/resources/${resource.id}`)
  })

  it('removing something twice says it is gone', async () => {
    const { resource } = (await add(team.client)).body
    expect((await team.client.delete(`/api/resources/${resource.id}`)).status).toBe(204)
    const again = await team.client.delete<ApiErrorBody>(`/api/resources/${resource.id}`)
    expect(again.status).toBe(404)
    expect(codeOf(again)).toBe('RESOURCE_NOT_FOUND')
  })

  it('keeps who added a link after that person leaves the Collabo', async () => {
    const { resource } = (await add(team.as('Ibrahim'), { title: 'From Ibrahim' })).body
    const left = await team.client.post(`/api/members/${team.member('Ibrahim').id}/deactivate`, { body: { reassignToMemberId: null } })
    expect(left.status).toBe(204)
    const found = (await list(team.client)).find((item) => item.id === resource.id)!
    expect(found.createdBy).toMatchObject({ type: 'member', name: 'Ibrahim', memberId: team.member('Ibrahim').id })
    // A deactivated member can no longer act, though.
    expect((await add(team.as('Ibrahim'))).status).toBe(400)
  })
})

describe('resources: what is accepted', () => {
  let team: Collabo
  beforeAll(async () => {
    team = await createCollabo({ name: 'Validation' })
  })

  it.each([
    'javascript:alert(document.cookie)',
    'JAVASCRIPT:alert(1)',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'file:///etc/passwd',
    'ftp://example.com/x',
    'example.com',
    'not a url',
    'https://',
    'https://user:password@example.com/private',
    'http:/example.com',
    '',
  ])('refuses the address %j', async (url) => {
    const result = await add(team.client, { url })
    expect(result.status).toBe(400)
    expect(codeOf(result)).toBe('VALIDATION_ERROR')
    expect(JSON.stringify(detailsOf(result))).toContain('url')
  })

  it('refuses an unsafe address on edit too, and leaves the old one in place', async () => {
    const { resource } = (await add(team.client)).body
    const result = await team.client.patch<ApiErrorBody>(`/api/resources/${resource.id}`, {
      body: { expectedVersion: 1, url: 'javascript:alert(1)' },
    })
    expect(result.status).toBe(400)
    expect((await list(team.client)).find((item) => item.id === resource.id)?.url).toBe(resource.url)
    await team.client.delete(`/api/resources/${resource.id}`)
  })

  it('needs a title, and keeps titles and descriptions within their limits', async () => {
    expect((await add(team.client, { title: '   ' })).status).toBe(400)
    expect((await add(team.client, { title: 'x'.repeat(121) })).status).toBe(400)
    expect((await add(team.client, { description: 'x'.repeat(501) })).status).toBe(400)
    const { body } = await add(team.client, { title: 'x'.repeat(120), description: 'y'.repeat(500) })
    await team.client.delete(`/api/resources/${body.resource.id}`)
  })

  it('refuses an edit that changes nothing at all, and unknown versions', async () => {
    const { resource } = (await add(team.client)).body
    expect((await team.client.patch(`/api/resources/${resource.id}`, { body: { expectedVersion: 1 } })).status).toBe(400)
    expect((await team.client.patch(`/api/resources/${resource.id}`, { body: { title: 'No version' } })).status).toBe(400)
    await team.client.delete(`/api/resources/${resource.id}`)
  })

  it('stores a normalised address and keeps text as text (no HTML interpretation)', async () => {
    const { resource } = (
      await add(team.client, { title: '<img src=x onerror=alert(1)>', url: '  HTTPS://Example.com  ', description: '<script>alert(1)</script>' })
    ).body
    expect(resource.url).toBe('https://example.com/')
    expect(resource.title).toBe('<img src=x onerror=alert(1)>')
    expect(resource.description).toBe('<script>alert(1)</script>')
    await team.client.delete(`/api/resources/${resource.id}`)
  })

  it('takes the Collabo from the session, never from the request', async () => {
    const other = await createCollabo({ name: 'Elsewhere' })
    const sneaky = await add(team.client, { projectId: other.projectId, project_id: other.projectId })
    expect(sneaky.status).toBe(201)
    expect(await list(other.client)).toEqual([])
    expect((await list(team.client)).map((item) => item.id)).toContain(sneaky.body.resource.id)
    await team.client.delete(`/api/resources/${sneaky.body.resource.id}`)
  })
})

describe('resources: identity', () => {
  it('reading needs only the Collabo code; changing things needs a chosen name', async () => {
    const team = await createCollabo({ name: 'Names' })
    await add(team.client)
    const nameless = team.client.clone()
    nameless.memberId = null
    expect(await list(nameless)).toHaveLength(1)
    const refused = await add(nameless)
    expect(refused.status).toBe(400)
    expect(codeOf(refused)).toBe('MEMBER_REQUIRED')
    const asStranger = await add(team.client.clone(), { title: 'x' })
    expect(asStranger.status).toBe(201)
    // A name from a different Collabo is not accepted either.
    const other = await createCollabo({ name: 'Other names' })
    const foreign = team.client.clone()
    foreign.memberId = other.creator.id
    const nope = await add(foreign)
    expect(nope.status).toBe(400)
    expect(codeOf(nope)).toBe('MEMBER_REQUIRED')
  })

  it('does not need the owner PIN: it is a shared-code feature', async () => {
    const team = await createCollabo({ name: 'No PIN' })
    const result = await add(team.as('Mariama'))
    expect(result.status).toBe(201)
    expect(await team.as('Ibrahim').delete(`/api/resources/${result.body.resource.id}`)).toMatchObject({ status: 204 })
  })

  it('needs a session at all', async () => {
    const { TestClient } = await import('../test/client.js')
    const stranger = new TestClient()
    for (const result of [
      await stranger.get<ApiErrorBody>('/api/resources'),
      await stranger.post<ApiErrorBody>('/api/resources', { body: { title: 'x', url: 'https://example.com' } }),
      await stranger.patch<ApiErrorBody>('/api/resources/00000000-0000-4000-8000-000000000000', { body: { expectedVersion: 1, title: 'x' } }),
      await stranger.delete<ApiErrorBody>('/api/resources/00000000-0000-4000-8000-000000000000'),
    ]) {
      expect(result.status).toBe(401)
      expect(codeOf(result)).toBe('UNAUTHENTICATED')
    }
  })
})

describe('resources: Collabos cannot see or touch each other', () => {
  it("another Collabo's member cannot list, edit or remove a resource", async () => {
    const alpha = await createCollabo({ name: 'Alpha' })
    const beta = await createCollabo({ name: 'Beta' })
    const { resource } = (await add(alpha.client, { title: 'Alpha only' })).body

    expect(await list(beta.client)).toEqual([])

    const edit = await beta.client.patch<ApiErrorBody>(`/api/resources/${resource.id}`, { body: { expectedVersion: 1, title: 'Hijacked' } })
    expect(edit.status).toBe(404)
    expect(codeOf(edit)).toBe('RESOURCE_NOT_FOUND')

    const remove = await beta.client.delete<ApiErrorBody>(`/api/resources/${resource.id}`)
    expect(remove.status).toBe(404)
    expect(codeOf(remove)).toBe('RESOURCE_NOT_FOUND')

    // Untouched.
    const still = await list(alpha.client)
    expect(still).toHaveLength(1)
    expect(still[0]).toMatchObject({ title: 'Alpha only', version: 1 })
  })

  it('answers 404 for an unknown id and 400 for a malformed one, like tasks', async () => {
    const team = await createCollabo({ name: 'Ids' })
    const missing = await team.client.delete<ApiErrorBody>('/api/resources/00000000-0000-4000-8000-000000000000')
    expect(missing.status).toBe(404)
    const malformed = await team.client.delete<ApiErrorBody>('/api/resources/not-an-id')
    expect(malformed.status).toBe(400)
    expect(codeOf(malformed)).toBe('VALIDATION_ERROR')
  })

  it('the database itself refuses a creator from another Collabo', async () => {
    const { sql } = await import('drizzle-orm')
    const alpha = await createCollabo({ name: 'DB alpha' })
    const beta = await createCollabo({ name: 'DB beta' })
    await expect(
      database.db.execute(
        sql`insert into project_resources (project_id, title, url, created_by_member_id, updated_by_member_id)
            values (${alpha.projectId}, 'x', 'https://example.com', ${beta.creator.id}, ${beta.creator.id})`,
      ),
    ).rejects.toThrow()
  })

  it('the database itself refuses a non-http address, an empty title, and a row with no author', async () => {
    const { sql } = await import('drizzle-orm')
    const team = await createCollabo({ name: 'DB checks' })
    const insert = (title: string, url: string, member: string | null) =>
      database.db.execute(
        sql`insert into project_resources (project_id, title, url, created_by_member_id, updated_by_member_id)
            values (${team.projectId}, ${title}, ${url}, ${member}, ${member})`,
      )
    await expect(insert('ok', 'javascript:alert(1)', team.creator.id)).rejects.toThrow()
    await expect(insert('ok', 'data:text/html,hi', team.creator.id)).rejects.toThrow()
    await expect(insert('ok', 'https://exa mple.com', team.creator.id)).rejects.toThrow()
    await expect(insert('   ', 'https://example.com', team.creator.id)).rejects.toThrow()
    await expect(insert('ok', 'https://example.com', null)).rejects.toThrow()
    await expect(insert('ok', 'https://example.com', team.creator.id)).resolves.toBeDefined()
  })
})
