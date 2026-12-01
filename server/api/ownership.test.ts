import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ApiErrorBody } from '../../shared/errors.js'
import type { CreateProjectResponse, MemberDto, ProjectDto } from '../../shared/types.js'
import { members, ownershipHistory, projectOwnerCredentials, projects } from '../db/schema.js'
import { createCollabo, TEST_OWNER_SECRET, TestClient } from '../test/client.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'

let database: TestDatabase
beforeAll(async () => {
  database = await createTestDatabase()
})
afterAll(() => database.close())

async function projectRow(projectId: string) {
  const [row] = await database.db.select().from(projects).where(eq(projects.id, projectId))
  return row!
}

describe('a new Collabo has exactly one owner, set up atomically', () => {
  it('makes the creator the established owner, with a hashed credential and a history entry', async () => {
    const team = await createCollabo({ creatorName: 'Alhaji', memberNames: ['Mariama'] })
    const row = await projectRow(team.projectId)

    expect(row.ownerMemberId).toBe(team.creator.id)
    expect(row.ownershipState).toBe('established')
    expect(row.ownerCredentialVersion).toBe(1)

    const [credential] = await database.db
      .select()
      .from(projectOwnerCredentials)
      .where(eq(projectOwnerCredentials.projectId, team.projectId))
    expect(credential?.memberId).toBe(team.creator.id)
    expect(credential?.credentialHash).toMatch(/^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$/)

    const history = await database.db
      .select()
      .from(ownershipHistory)
      .where(eq(ownershipHistory.projectId, team.projectId))
    expect(history).toHaveLength(1)
    expect(history[0]).toMatchObject({
      event: 'created',
      toMemberId: team.creator.id,
      toName: 'Alhaji',
      actorType: 'member',
      actorMemberId: team.creator.id,
    })
  })

  it('never stores or returns the raw secret (not in the response, the row, or later calls)', async () => {
    const secret = 'my-very-private-passphrase-123'
    const client = new TestClient()
    const created = await client.post<CreateProjectResponse>('/api/projects', {
      body: { name: 'Secrets', creatorName: 'Ola', ownerSecret: secret },
    })
    expect(created.status).toBe(201)
    expect(JSON.stringify(created.body)).not.toContain(secret)

    const projectId = created.body.project.id
    const everything = JSON.stringify({
      project: await projectRow(projectId),
      credential: await database.db
        .select()
        .from(projectOwnerCredentials)
        .where(eq(projectOwnerCredentials.projectId, projectId)),
      history: await database.db.select().from(ownershipHistory).where(eq(ownershipHistory.projectId, projectId)),
    })
    expect(everything).not.toContain(secret)

    client.memberId = created.body.creatorMemberId
    for (const path of ['/api/project', '/api/members']) {
      expect(JSON.stringify((await client.get(path)).body)).not.toContain(secret)
    }
  })

  it('tells everyone who the owner is, as a badge rather than a credential', async () => {
    const team = await createCollabo({ creatorName: 'Alhaji', memberNames: ['Mariama'] })
    const project = await team.client.get<{ project: ProjectDto }>('/api/project')
    expect(project.body.project).toMatchObject({
      ownerMemberId: team.creator.id,
      ownershipState: 'established',
    })

    const list = await team.client.get<{ members: MemberDto[] }>('/api/members')
    expect(list.body.members.map((member) => [member.name, member.isOwner])).toEqual([
      ['Alhaji', true],
      ['Mariama', false],
    ])
  })

  it('refuses a weak or missing owner secret and creates nothing', async () => {
    const before = (await database.db.select().from(projects)).length
    const client = new TestClient()
    for (const ownerSecret of [undefined, '', '1234567', '12345678', 'elevenchars']) {
      const result = await client.post<ApiErrorBody>('/api/projects', {
        body: { name: 'Weak', creatorName: 'Wes', ...(ownerSecret === undefined ? {} : { ownerSecret }) },
      })
      expect(result.status).toBe(400)
      expect(result.body.error.code).toBe('VALIDATION_ERROR')
    }
    expect((await database.db.select().from(projects)).length).toBe(before)
  })
})

describe('the owner cannot be removed', () => {
  it('refuses to deactivate the owner, by either route, and changes nothing', async () => {
    const team = await createCollabo({ creatorName: 'Alhaji', memberNames: ['Mariama'] })
    const viaDelete = await team.client.delete<ApiErrorBody>(`/api/members/${team.creator.id}`)
    expect(viaDelete.status).toBe(409)
    expect(viaDelete.body.error.code).toBe('OWNER_CANNOT_BE_REMOVED')

    const viaDeactivate = await team.client.post<ApiErrorBody>(`/api/members/${team.creator.id}/deactivate`, {
      body: { reassignToMemberId: team.member('Mariama').id },
    })
    expect(viaDeactivate.status).toBe(409)
    expect(viaDeactivate.body.error.code).toBe('OWNER_CANNOT_BE_REMOVED')

    const owner = await database.db.select().from(members).where(eq(members.id, team.creator.id))
    expect(owner[0]?.isActive).toBe(true)
  })

  it('still lets anyone else be removed, and the owner be renamed', async () => {
    const team = await createCollabo({ creatorName: 'Alhaji', memberNames: ['Mariama', 'Ibrahim'] })
    const removed = await team.client.delete(`/api/members/${team.member('Ibrahim').id}`)
    expect(removed.status).toBe(204)

    const renamed = await team.client.patch<{ member: MemberDto }>(`/api/members/${team.creator.id}`, {
      body: { name: 'Alhaji B' },
    })
    expect(renamed.status).toBe(200)
    expect(renamed.body.member).toMatchObject({ name: 'Alhaji B', isOwner: true })
  })

  it('is enforced by the database too, whatever the application does', async () => {
    const team = await createCollabo({ creatorName: 'Alhaji', memberNames: ['Mariama'] })
    await expect(
      database.db.update(members).set({ isActive: false }).where(eq(members.id, team.creator.id)),
    ).rejects.toThrow(/owner of a Collabo cannot be deactivated|Failed query/)
    expect((await database.db.select().from(members).where(eq(members.id, team.creator.id)))[0]?.isActive).toBe(true)
  })
})

describe('ownership rules the database enforces', () => {
  it('keeps the owner inside their own Collabo', async () => {
    const a = await createCollabo({ name: 'A', creatorName: 'Ann', memberNames: ['Amir'] })
    const b = await createCollabo({ name: 'B', creatorName: 'Bea', memberNames: [] })
    // Bea belongs to B: A cannot name her as owner (the composite foreign key refuses it).
    await expect(
      database.db.update(projects).set({ ownerMemberId: b.creator.id }).where(eq(projects.id, a.projectId)),
    ).rejects.toThrow()
    expect((await projectRow(a.projectId)).ownerMemberId).toBe(a.creator.id)
  })

  it('refuses an owner who is not an active member', async () => {
    const team = await createCollabo({ creatorName: 'Alhaji', memberNames: ['Mariama'] })
    await team.client.delete(`/api/members/${team.member('Mariama').id}`)
    await expect(
      database.db
        .update(projects)
        .set({ ownerMemberId: team.member('Mariama').id })
        .where(eq(projects.id, team.projectId)),
    ).rejects.toThrow()
  })

  it('never lets an owner be cleared while a Collabo is established', async () => {
    const team = await createCollabo()
    await expect(
      database.db.update(projects).set({ ownerMemberId: null }).where(eq(projects.id, team.projectId)),
    ).rejects.toThrow()
    expect((await projectRow(team.projectId)).ownerMemberId).toBe(team.creator.id)
  })

  it('keeps ownership history immutable', async () => {
    const team = await createCollabo()
    const where = eq(ownershipHistory.projectId, team.projectId)
    await expect(database.db.update(ownershipHistory).set({ reason: 'rewritten' }).where(where)).rejects.toThrow()
    await expect(database.db.delete(ownershipHistory).where(where)).rejects.toThrow()
    expect(await database.db.select().from(ownershipHistory).where(where)).toHaveLength(1)
  })

  it('has no way for another Collabo to read this one’s credential through the API', async () => {
    const a = await createCollabo({ name: 'A', ownerSecret: TEST_OWNER_SECRET })
    const b = await createCollabo({ name: 'B' })
    const credentials = await database.db
      .select()
      .from(projectOwnerCredentials)
      .where(and(eq(projectOwnerCredentials.projectId, a.projectId)))
    expect(credentials).toHaveLength(1)
    expect(JSON.stringify((await b.client.get('/api/project')).body)).not.toContain(credentials[0]!.credentialHash)
  })
})
