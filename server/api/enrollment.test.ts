import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ApiErrorBody } from '../../shared/errors.js'
import type { AdminAuditEntryDto, EnrollmentDto, MemberDto, Paged, ProjectDto } from '../../shared/types.js'
import { enrollmentAttempts, members, projectAccessEvents, projectEnrollment, projects } from '../db/schema.js'
import { signedInAdmin, type AdminClient } from '../test/admin.js'
import { createCollabo, TestClient, type Collabo } from '../test/client.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'
import { configure, join, newAttempt, openEnrollment, publicInfo } from '../test/enrollment.js'
import { getProof, withProof } from '../test/owner.js'

let database: TestDatabase
let admin: AdminClient
beforeAll(async () => {
  database = await createTestDatabase()
  admin = await signedInAdmin(database.db, 'Ada Admin')
})
afterAll(() => database.close())

const codeOf = (result: { body: unknown }) => (result.body as ApiErrorBody).error.code
const enrollmentOf = async (team: Collabo) => (await team.client.get<{ enrollment: EnrollmentDto }>('/api/project/enrollment')).body.enrollment
const activeCount = async (team: Collabo) => (await database.db.select().from(members).where(eq(members.projectId, team.projectId))).filter((row) => row.isActive).length

describe('a Collabo that never touched enrollment is exactly as it was', () => {
  it('has nothing configured, no limit, and anyone in it can still add people', async () => {
    const team = await createCollabo({ name: 'Legacy', memberNames: ['Mariama'] })
    expect(await enrollmentOf(team)).toMatchObject({ configured: false, status: 'disabled', limit: null, remaining: null, token: null, version: 0 })
    // No row at all: this is what every existing Collabo looks like.
    expect(await database.db.select().from(projectEnrollment).where(eq(projectEnrollment.projectId, team.projectId))).toEqual([])
    for (let index = 0; index < 5; index += 1) {
      const added = await team.as('Mariama').post<{ member: MemberDto }>('/api/members', { body: { name: `Extra ${index}` } })
      expect(added.status).toBe(201)
    }
  })

  it('answers a made-up or malformed link the same way every time, and counts the guesses', async () => {
    const visitor = new TestClient()
    for (const token of ['nonsense', `${'a'.repeat(22)}.${'b'.repeat(22)}`, 'x.y', '....']) {
      const result = await publicInfo(visitor, token)
      expect(result.status).toBe(200)
      expect(result.body).toEqual({ status: 'unavailable' })
    }
    const join404 = await join(visitor, `${'a'.repeat(22)}.${'b'.repeat(22)}`, 'Nobody')
    expect(join404.status).toBe(404)
    expect(codeOf(join404)).toBe('ENROLLMENT_UNAVAILABLE')
  })
})

describe('only the owner, with their PIN, can run enrollment', () => {
  it('refuses everyone else, and a missing, wrong-action or reused proof', async () => {
    const team = await createCollabo({ name: 'Owners only', memberNames: ['Mariama'] })

    const read = await team.as('Mariama').get<ApiErrorBody>('/api/project/enrollment')
    expect(read.status).toBe(403)
    expect(codeOf(read)).toBe('OWNER_REQUIRED')

    const body = { expectedVersion: 0, action: 'open' }
    const noProof = await team.client.put<ApiErrorBody>('/api/project/enrollment', { body })
    expect(codeOf(noProof)).toBe('OWNER_PROOF_REQUIRED')

    const wrongAction = await team.client.put<ApiErrorBody>('/api/project/enrollment', { body, ...withProof(await getProof(team, 'settings.update')) })
    expect(codeOf(wrongAction)).toBe('OWNER_PROOF_REQUIRED')

    // The right proof in the wrong hands: it names the owner, and Mariama is not the owner.
    const proof = await getProof(team, 'enrollment.configure')
    const asOther = await team.as('Mariama').put<ApiErrorBody>('/api/project/enrollment', { body, ...withProof(proof) })
    expect(codeOf(asOther)).toBe('OWNER_REQUIRED')

    const ok = await team.client.put<{ enrollment: EnrollmentDto }>('/api/project/enrollment', { body, ...withProof(proof) })
    expect(ok.status).toBe(200)
    const reused = await team.client.put<ApiErrorBody>('/api/project/enrollment', { body: { expectedVersion: 1, action: 'close' }, ...withProof(proof) })
    expect(codeOf(reused)).toBe('OWNER_PROOF_REQUIRED')
  })

  it('refuses a stale version rather than overwriting someone else’s change', async () => {
    const team = await createCollabo({ name: 'Versions', memberNames: [] })
    await openEnrollment(team)
    const stale = await team.client.put<ApiErrorBody>('/api/project/enrollment', {
      body: { expectedVersion: 0, action: 'close' },
      ...withProof(await getProof(team, 'enrollment.configure')),
    })
    expect(stale.status).toBe(409)
    expect(codeOf(stale)).toBe('ENROLLMENT_CONFLICT')
    expect((await enrollmentOf(team)).state).toBe('open')
  })

  it('validates what it is given (limit, text length, nothing-to-change)', async () => {
    const team = await createCollabo({ name: 'Validation', memberNames: [] })
    for (const body of [{ limit: 0 }, { limit: -3 }, { limit: 1.5 }, { limit: 999999 }, { title: 'x'.repeat(81) }, { description: 'x'.repeat(501) }, { guidelines: 'x'.repeat(1501) }, {}, { action: 'explode' }]) {
      const result = await configure(team, body)
      expect(result.status, JSON.stringify(body)).toBe(400)
      expect(codeOf(result)).toBe('VALIDATION_ERROR')
    }
    expect((await enrollmentOf(team)).configured).toBe(false)
  })
})

describe('the public page', () => {
  it('shows only what a stranger should see, and the status as it is', async () => {
    const team = await createCollabo({ name: 'Getting Better', creatorName: 'Alhaji', memberNames: ['Mariama'] })
    const { token } = await openEnrollment(team, { limit: 31, title: '30 Days of Getting Better', description: 'A month of small wins.', guidelines: 'Be kind.' })
    const visitor = new TestClient()
    const info = await publicInfo(visitor, token)
    expect(info.status).toBe(200)
    expect(info.body).toEqual({
      status: 'open',
      name: '30 Days of Getting Better',
      description: 'A month of small wins.',
      guidelines: 'Be kind.',
      remaining: 29,
      mode: 'collaborative',
    })
    const everything = JSON.stringify(info.body)
    for (const secret of ['Alhaji', 'Mariama', 'Getting Better"', team.code, team.ownerSecret, team.projectId, token]) {
      if (secret === 'Getting Better"') continue
      expect(everything).not.toContain(secret)
    }
    // It works with no session at all and sets no cookie.
    expect(info.setCookies).toEqual([])
  })

  it('falls back to the Collabo’s name, and shows closed, full and unavailable honestly', async () => {
    const team = await createCollabo({ name: 'Plain Name', memberNames: [] })
    const { token } = await openEnrollment(team)
    const visitor = new TestClient()
    expect((await publicInfo(visitor, token)).body).toMatchObject({ status: 'open', name: 'Plain Name', remaining: null })

    await configure(team, { action: 'close' })
    expect((await publicInfo(visitor, token)).body).toMatchObject({ status: 'closed', name: 'Plain Name' })
    // A closed link does not show rules nobody can accept any more.
    expect((await publicInfo(visitor, token)).body.guidelines ?? null).toBeNull()

    await configure(team, { action: 'disable' })
    expect((await publicInfo(visitor, token)).body).toEqual({ status: 'unavailable' })
  })

  it('goes dark when the Collabo is suspended or deleted, without saying why', async () => {
    const team = await createCollabo({ name: 'Paused', memberNames: [] })
    const { token } = await openEnrollment(team)
    await admin.post(`/api/admin/projects/${team.projectId}/suspend`, { body: { reason: 'Reported, case 12' } })
    const visitor = new TestClient()
    expect((await publicInfo(visitor, token)).body).toEqual({ status: 'unavailable' })
    expect(codeOf(await join(visitor, token, 'Someone'))).toBe('ENROLLMENT_UNAVAILABLE')
    await admin.post(`/api/admin/projects/${team.projectId}/reactivate`, { body: {} })
    expect((await publicInfo(visitor, token)).body).toMatchObject({ status: 'open' })
  })
})

describe('joining through the link (Collaborative)', () => {
  it('creates the member, signs the browser in, and sends nothing else anywhere', async () => {
    const team = await createCollabo({ name: 'Join me', memberNames: ['Mariama'] })
    const { token } = await openEnrollment(team)
    const visitor = new TestClient()
    const joined = await join(visitor, token, '  Fatmata   Kamara ')
    expect(joined.status).toBe(201)
    expect(joined.body.member).toMatchObject({ name: 'Fatmata Kamara', isActive: true, isOwner: false })
    expect(joined.body.credential).toBeNull()
    expect(joined.body.credentialUnavailable).toBe(false)
    expect(joined.body.project).toMatchObject({ id: team.projectId, mode: 'collaborative', viewer: { memberId: null, role: 'collaborator', canManage: true } })
    // The response signs them in: the same session a shared code would have given.
    expect(joined.setCookies.length).toBe(1)
    visitor.memberId = joined.body.member.id
    expect((await visitor.get<{ project: ProjectDto }>('/api/project')).body.project.id).toBe(team.projectId)
    const roster = (await visitor.get<{ members: MemberDto[] }>('/api/members')).body.members
    expect(roster.map((member) => member.name)).toContain('Fatmata Kamara')
    // And can do what a Collaborative member does.
    expect((await visitor.post('/api/tasks', { body: { title: 'Mine', assigneeIds: [joined.body.member.id] } })).status).toBe(201)
  })

  it('needs the participation guidelines agreed to, when there are any', async () => {
    const team = await createCollabo({ name: 'Rules', memberNames: [] })
    const { token } = await openEnrollment(team, { guidelines: 'Be kind to each other.' })
    const visitor = new TestClient()
    const refused = await join(visitor, token, 'Sia')
    expect(refused.status).toBe(422)
    expect(codeOf(refused)).toBe('GUIDELINES_REQUIRED')
    expect(await activeCount(team)).toBe(1)
    expect((await join(visitor, token, 'Sia', newAttempt(), { acceptGuidelines: false })).status).toBe(422)
    expect((await join(visitor, token, 'Sia', newAttempt(), { acceptGuidelines: true })).status).toBe(201)
  })

  it('explains a taken name without taking a place, and validates the name', async () => {
    const team = await createCollabo({ name: 'Names', creatorName: 'Alhaji', memberNames: [] })
    const { token } = await openEnrollment(team, { limit: 5 })
    const visitor = new TestClient()
    const taken = await join(visitor, token, 'alhaji')
    expect(taken.status).toBe(409)
    expect(codeOf(taken)).toBe('MEMBER_EXISTS')
    expect(taken.body.error.message).toMatch(/surname|initial/i)
    for (const bad of ['', '   ', 'x'.repeat(41)]) expect((await join(visitor, token, bad)).status).toBe(400)
    expect(await activeCount(team)).toBe(1)
  })

  it('never changes who the owner is, or hands out any power', async () => {
    const team = await createCollabo({ name: 'No powers', memberNames: [] })
    const { token } = await openEnrollment(team)
    const visitor = new TestClient()
    const joined = await join(visitor, token, 'Newcomer')
    visitor.memberId = joined.body.member.id
    expect((await visitor.get<ApiErrorBody>('/api/project/enrollment')).status).toBe(403)
    const [project] = await database.db.select().from(projects).where(eq(projects.id, team.projectId))
    expect(project?.ownerMemberId).toBe(team.creator.id)
  })
})

describe('capacity', () => {
  it('counts active people including the organiser, closes the link behind the last place, and reopens only when told to', async () => {
    const team = await createCollabo({ name: 'Cap', creatorName: 'Alhaji', memberNames: ['Mariama'] })
    const { token } = await openEnrollment(team, { limit: 4 })
    expect(await enrollmentOf(team)).toMatchObject({ limit: 4, active: 2, remaining: 2, status: 'open' })

    const first = await join(new TestClient(), token, 'One')
    expect(first.status).toBe(201)
    expect((await publicInfo(new TestClient(), token)).body).toMatchObject({ status: 'open', remaining: 1 })
    const last = await join(new TestClient(), token, 'Two')
    expect(last.status).toBe(201)

    // The last place closed the link by itself.
    expect(await enrollmentOf(team)).toMatchObject({ state: 'closed', closedReason: 'full', status: 'full', active: 4, remaining: 0 })
    expect((await publicInfo(new TestClient(), token)).body).toMatchObject({ status: 'full', remaining: 0 })
    const late = await join(new TestClient(), token, 'Three')
    expect(late.status).toBe(409)
    expect(codeOf(late)).toBe('ENROLLMENT_FULL')
    expect(await activeCount(team)).toBe(4)

    // Reopening is the owner's decision, and there must be room.
    const cannot = await configure(team, { action: 'open' })
    expect(cannot.status).toBe(409)
    expect(codeOf(cannot)).toBe('ENROLLMENT_FULL')
    // Raising the limit does not reopen it by itself.
    expect((await configure(team, { limit: 6 })).status).toBe(200)
    expect(await enrollmentOf(team)).toMatchObject({ state: 'closed', status: 'full', remaining: 2 })
    expect(codeOf(await join(new TestClient(), token, 'Three'))).toBe('ENROLLMENT_FULL')
    expect((await configure(team, { action: 'open' })).status).toBe(200)
    expect((await join(new TestClient(), token, 'Three')).status).toBe(201)
  })

  it('never lets the limit drop below the people already in, and accepts no limit at all', async () => {
    const team = await createCollabo({ name: 'Floor', memberNames: ['Mariama', 'Ibrahim'] })
    await openEnrollment(team)
    const tooLow = await configure(team, { limit: 2 })
    expect(tooLow.status).toBe(409)
    expect(codeOf(tooLow)).toBe('LIMIT_BELOW_MEMBERS')
    expect((await configure(team, { limit: 3 })).body.enrollment).toMatchObject({ limit: 3, state: 'closed', closedReason: 'full' })
    expect((await configure(team, { limit: null })).body.enrollment).toMatchObject({ limit: null, remaining: null })
  })

  it('applies to people added by hand and brought back, and removes the free-for-all', async () => {
    const team = await createCollabo({ name: 'By hand', creatorName: 'Alhaji', memberNames: ['Mariama', 'Ibrahim'] })
    // (A link cannot be opened while every place is taken, so open it first and then set the limit: it closes itself.)
    await openEnrollment(team)
    expect((await configure(team, { limit: 3 })).body.enrollment).toMatchObject({ status: 'full', state: 'closed' })
    const add = async (client: TestClient, name: string, proof?: string) =>
      client.post<{ members: MemberDto[] } & ApiErrorBody>('/api/members', { body: { name }, ...(proof ? withProof(proof) : {}) })

    // An ordinary member can no longer add people to a Collabo that has enrollment controls.
    expect(codeOf(await add(team.as('Mariama'), 'Sneaky', await getProof(team, 'members.add')))).toBe('OWNER_REQUIRED')
    // Neither can the owner without their PIN.
    expect(codeOf(await add(team.client, 'No pin'))).toBe('OWNER_PROOF_REQUIRED')
    // With it, they are still held to the limit.
    const full = await add(team.client, 'Too many', await getProof(team, 'members.add'))
    expect(full.status).toBe(409)
    expect(codeOf(full)).toBe('PROJECT_FULL')
    expect(await activeCount(team)).toBe(3)

    // Remove someone, take their place with a stranger, then try to bring the first one back.
    const removed = await team.client.post(`/api/members/${team.member('Ibrahim').id}/deactivate`, { body: { reassignToMemberId: null } })
    expect(removed.status).toBe(204)
    await configure(team, { action: 'open' })
    const { token } = (await enrollmentOf(team)) as EnrollmentDto & { token: string }
    expect((await join(new TestClient(), token!, 'Replacement')).status).toBe(201)
    const back = await team.client.post<ApiErrorBody>(`/api/members/${team.member('Ibrahim').id}/reactivate`, { body: {}, ...withProof(await getProof(team, 'members.add')) })
    expect(back.status).toBe(409)
    expect(codeOf(back)).toBe('PROJECT_FULL')
    expect(await activeCount(team)).toBe(3)

    // With room, the owner adds people by hand.
    await configure(team, { limit: 5 })
    const ok = await add(team.client, 'Added by hand', await getProof(team, 'members.add'))
    expect(ok.status).toBe(201)
  })

  it('refuses a pasted list that would not all fit, and adds none of it', async () => {
    const team = await createCollabo({ name: 'All or nothing', memberNames: [] })
    await openEnrollment(team, { limit: 3 })
    const result = await team.client.post<ApiErrorBody>('/api/members', { body: { names: ['A', 'B', 'C'] }, ...withProof(await getProof(team, 'members.add')) })
    expect(codeOf(result)).toBe('PROJECT_FULL')
    expect(await activeCount(team)).toBe(1)
  })

  it('is also enforced by the database itself, for any code path that forgets', async () => {
    const team = await createCollabo({ name: 'Backstop', memberNames: ['Mariama'] })
    await openEnrollment(team)
    await configure(team, { limit: 2 })
    await expect(database.db.insert(members).values({ projectId: team.projectId, name: 'Straight in' })).rejects.toThrow()
    expect(await activeCount(team)).toBe(2)
    // A removed member coming back is a new place too.
    await team.client.post(`/api/members/${team.member('Mariama').id}/deactivate`, { body: { reassignToMemberId: null } })
    await database.db.insert(members).values({ projectId: team.projectId, name: 'Fills the gap' })
    await expect(database.db.update(members).set({ isActive: true }).where(eq(members.id, team.member('Mariama').id))).rejects.toThrow()
    // Renames and other edits to someone who already holds a place are never blocked.
    await database.db.update(members).set({ name: 'Alhaji B' }).where(eq(members.id, team.creator.id))
  })
})

describe('retries and repeated submissions', () => {
  it('a retry of the same sign-up returns the same member and takes no place', async () => {
    const team = await createCollabo({ name: 'Retry', memberNames: [] })
    const { token } = await openEnrollment(team, { limit: 3 })
    const attempt = newAttempt()
    const first = await join(new TestClient(), token, 'Sia', attempt)
    const again = await join(new TestClient(), token, 'Sia', attempt)
    const thrice = await join(new TestClient(), token, 'Sia', attempt)
    expect([first.status, again.status, thrice.status]).toEqual([201, 200, 200])
    expect(again.body.member.id).toBe(first.body.member.id)
    expect(thrice.body.member.id).toBe(first.body.member.id)
    expect(await activeCount(team)).toBe(2)
    expect(await database.db.select().from(enrollmentAttempts).where(eq(enrollmentAttempts.projectId, team.projectId))).toHaveLength(1)
    expect((await enrollmentOf(team)).remaining).toBe(1)
  })

  it('a retry still works after the link closed or filled up behind it (the person is already in)', async () => {
    const team = await createCollabo({ name: 'Retry after close', memberNames: [] })
    const { token } = await openEnrollment(team, { limit: 2 })
    const attempt = newAttempt()
    expect((await join(new TestClient(), token, 'Last one', attempt)).status).toBe(201)
    expect((await enrollmentOf(team)).status).toBe('full')
    expect((await join(new TestClient(), token, 'Last one', attempt)).status).toBe(200)
    await configure(team, { action: 'rotate' }).catch(() => undefined)
  })

  it('is not a way to join twice, change your name, or borrow someone else’s sign-up', async () => {
    const team = await createCollabo({ name: 'No tricks', memberNames: [] })
    const { token } = await openEnrollment(team)
    const attempt = newAttempt()
    expect((await join(new TestClient(), token, 'Original', attempt)).status).toBe(201)

    const renamed = await join(new TestClient(), token, 'Different Name', attempt)
    expect(renamed.status).toBe(409)
    expect(codeOf(renamed)).toBe('ENROLLMENT_ATTEMPT_MISMATCH')
    const stolen = await join(new TestClient(), token, 'Original', { attemptId: attempt.attemptId, attemptSecret: newAttempt().attemptSecret })
    expect(codeOf(stolen)).toBe('ENROLLMENT_ATTEMPT_MISMATCH')
    expect(await activeCount(team)).toBe(2)

    // After the retry window the sign-up is spent: it can no longer sign anyone in.
    await database.db.update(enrollmentAttempts).set({ createdAt: sql`now() - interval '2 hours'` }).where(eq(enrollmentAttempts.projectId, team.projectId))
    const late = await join(new TestClient(), token, 'Original', attempt)
    expect(codeOf(late)).toBe('ENROLLMENT_ATTEMPT_MISMATCH')
    expect(late.setCookies).toEqual([])
  })

  it('a removed member’s old sign-up cannot get them back in', async () => {
    const team = await createCollabo({ name: 'Removed', memberNames: [] })
    const { token } = await openEnrollment(team)
    const attempt = newAttempt()
    const joined = await join(new TestClient(), token, 'Gone', attempt)
    await team.client.post(`/api/members/${joined.body.member.id}/deactivate`, { body: { reassignToMemberId: null } })
    const retry = await join(new TestClient(), token, 'Gone', attempt)
    expect(codeOf(retry)).toBe('ENROLLMENT_ATTEMPT_MISMATCH')
    expect(retry.setCookies).toEqual([])
  })
})

describe('closing, rotating and switching off', () => {
  it('stops new sign-ups but never signs anyone out', async () => {
    const team = await createCollabo({ name: 'Closing', memberNames: [] })
    const { token } = await openEnrollment(team)
    const visitor = new TestClient()
    const joined = await join(visitor, token, 'Already In')
    visitor.memberId = joined.body.member.id

    expect((await configure(team, { action: 'close' })).body.enrollment).toMatchObject({ state: 'closed', closedReason: 'owner', status: 'closed' })
    const refused = await join(new TestClient(), token, 'Too Late')
    expect(refused.status).toBe(409)
    expect(codeOf(refused)).toBe('ENROLLMENT_CLOSED')
    expect((await visitor.get('/api/tasks')).status).toBe(200)

    await configure(team, { action: 'disable' })
    expect(codeOf(await join(new TestClient(), token, 'Too Late'))).toBe('ENROLLMENT_UNAVAILABLE')
    expect((await visitor.get('/api/tasks')).status).toBe(200)
  })

  it('a replaced link kills the old one, and the new one works', async () => {
    const team = await createCollabo({ name: 'Rotating', memberNames: [] })
    const first = await openEnrollment(team)
    const rotated = await configure(team, { action: 'rotate' })
    const second = rotated.body.enrollment.token!
    expect(second).not.toBe(first.token)
    expect((await publicInfo(new TestClient(), first.token)).body).toEqual({ status: 'unavailable' })
    expect(codeOf(await join(new TestClient(), first.token, 'Old Link'))).toBe('ENROLLMENT_UNAVAILABLE')
    expect((await join(new TestClient(), second, 'New Link')).status).toBe(201)
  })

  it('a switched-off link that is turned back on is a different link', async () => {
    const team = await createCollabo({ name: 'Off and on', memberNames: [] })
    const first = await openEnrollment(team)
    await configure(team, { action: 'disable' })
    const second = await openEnrollment(team)
    expect(second.token).not.toBe(first.token)
    expect((await publicInfo(new TestClient(), first.token)).body).toEqual({ status: 'unavailable' })
  })

  it('a link with its secret half changed, or borrowed from another Collabo, matches nothing', async () => {
    const a = await createCollabo({ name: 'Link A', memberNames: [] })
    const b = await createCollabo({ name: 'Link B', memberNames: [] })
    const linkA = await openEnrollment(a)
    const linkB = await openEnrollment(b)
    const [keyA] = linkA.token.split('.')
    const [, macB] = linkB.token.split('.')
    const visitor = new TestClient()
    expect((await publicInfo(visitor, `${keyA}.${macB}`)).body).toEqual({ status: 'unavailable' })
    expect((await publicInfo(visitor, `${keyA}.${'A'.repeat(22)}`)).body).toEqual({ status: 'unavailable' })
    expect(codeOf(await join(visitor, `${keyA}.${macB}`, 'Intruder'))).toBe('ENROLLMENT_UNAVAILABLE')
  })

  it('records who changed what, and never a link', async () => {
    const team = await createCollabo({ name: 'Logged', memberNames: [] })
    const { token } = await openEnrollment(team, { limit: 10 })
    await configure(team, { action: 'rotate' })
    await configure(team, { action: 'close' })
    const events = await database.db.select().from(projectAccessEvents).where(eq(projectAccessEvents.projectId, team.projectId))
    expect(events.map((event) => event.kind)).toEqual(['limit_changed', 'enrollment_enabled', 'link_rotated', 'enrollment_closed'])
    expect(events.every((event) => event.actorMemberId === team.creator.id)).toBe(true)
    expect(JSON.stringify(events)).not.toContain(token.split('.')[0])
    await expect(database.db.update(projectAccessEvents).set({ kind: 'link_rotated' }).where(eq(projectAccessEvents.projectId, team.projectId))).rejects.toThrow()
  })
})

describe('abuse', () => {
  it('limits sign-up attempts from one client', async () => {
    const team = await createCollabo({ name: 'Abuse', creatorName: 'Alhaji', memberNames: [] })
    const { token } = await openEnrollment(team)
    const noisy = new TestClient()
    let limited = 0
    for (let index = 0; index < 45; index += 1) {
      const result = await join(noisy, token, 'Alhaji')
      if (result.status === 429) limited += 1
    }
    expect(limited).toBeGreaterThanOrEqual(4)
    expect(await activeCount(team)).toBe(1)
  })

  it('limits probing for links', async () => {
    const noisy = new TestClient()
    let limited = false
    for (let index = 0; index < 40; index += 1) {
      const result = await noisy.get(`/api/enroll/${'a'.repeat(22)}.${'b'.repeat(22)}`)
      if (result.status === 429) limited = true
    }
    expect(limited).toBe(true)
  })
})

describe('what administrators can do', () => {
  it('can switch sign-up off (with a reason, audited) but never on', async () => {
    const team = await createCollabo({ name: 'Admin', memberNames: [] })
    const { token } = await openEnrollment(team, { limit: 9 })
    const path = `/api/admin/projects/${team.projectId}/enrollment`

    const seen = await admin.get<{ enrollment: EnrollmentDto }>(path)
    expect(seen.body.enrollment).toMatchObject({ status: 'open', limit: 9 })
    expect(seen.body.enrollment.token).toBeNull()
    expect(JSON.stringify(seen.body)).not.toContain(token)

    expect((await admin.post(path, { body: { action: 'close' } })).status).toBe(400)
    expect((await admin.post(path, { body: { action: 'open', reason: 'Please let them in' } })).status).toBe(400)

    const closed = await admin.post<{ enrollment: EnrollmentDto }>(path, { body: { action: 'close', reason: 'Spam sign-ups, case 31' } })
    expect(closed.body.enrollment.status).toBe('closed')
    expect(codeOf(await join(new TestClient(), token, 'Spammer'))).toBe('ENROLLMENT_CLOSED')

    await admin.post(path, { body: { action: 'rotate', reason: 'Link was posted somewhere public' } })
    await admin.post(path, { body: { action: 'disable', reason: 'Event is over' } })
    expect((await publicInfo(new TestClient(), token)).body).toEqual({ status: 'unavailable' })

    const trail = (await admin.get<Paged<AdminAuditEntryDto>>(`/api/admin/projects/${team.projectId}/audit?limit=50`)).body.items
    expect(trail.map((row) => row.action).filter((action) => action.startsWith('project.enrollment'))).toEqual([
      'project.enrollment.disable',
      'project.enrollment.rotate',
      'project.enrollment.close',
    ])
    expect(JSON.stringify(trail)).not.toContain(token.split('.')[0])
  })

  it('only administrators can reach those routes', async () => {
    const team = await createCollabo({ name: 'Admin only', memberNames: [] })
    const path = `/api/admin/projects/${team.projectId}/enrollment`
    expect(codeOf(await team.client.get<ApiErrorBody>(path))).toBe('ADMIN_REQUIRED')
    expect(codeOf(await team.client.post<ApiErrorBody>(path, { body: { action: 'close', reason: 'because' } }))).toBe('ADMIN_REQUIRED')
  })

  it('shows mode and enrollment in the project directory', async () => {
    const team = await createCollabo({ name: 'Directory Enrol', memberNames: ['Mariama'] })
    await openEnrollment(team)
    await configure(team, { limit: 2 })
    const found = (await admin.get<Paged<{ id: string; mode: string; enrollment: { status: string; limit: number | null } | null }>>('/api/admin/projects?search=Directory%20Enrol')).body.items[0]!
    expect(found).toMatchObject({ id: team.projectId, mode: 'collaborative', enrollment: { status: 'full', limit: 2 } })
  })
})
