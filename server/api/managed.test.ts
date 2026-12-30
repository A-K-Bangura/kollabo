import { eq, sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { hashAccessCode } from '../security/codes.js'
import { normalizeOneTimeSecret } from '../../shared/one-time-secret.js'
import type { ApiErrorBody } from '../../shared/errors.js'
import type {
  AdminAuditEntryDto,
  CollabosResponse,
  EnrollmentDto,
  MemberDto,
  NoteRevisionDto,
  Paged,
  ProjectDto,
  ResourceDto,
  TaskDto,
} from '../../shared/types.js'
import { enrollmentAttempts, memberCredentials, notificationJobs, projects } from '../db/schema.js'
import { purgeExpired } from '../notifications/daily.js'
import { signedInAdmin, type AdminClient } from '../test/admin.js'
import { createCollabo, createTask, signInWithPersonalCode, TestClient, type Collabo } from '../test/client.js'
import { seedContact, startVerification, whatsappOf } from '../test/contacts.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'
import { configure, join, newAttempt, openEnrollment } from '../test/enrollment.js'
import { setStatus } from '../test/helpers.js'
import { acceptTransfer, getProof, ownershipOf, startTransfer, verifyOwner, withProof } from '../test/owner.js'
import { installFakeProvider } from '../test/provider.js'
import { overrideTransport } from '../ziph/transport.js'

let database: TestDatabase
let admin: AdminClient
beforeAll(async () => {
  database = await createTestDatabase()
  admin = await signedInAdmin(database.db, 'Ada Admin')
})
afterAll(() => database.close())
afterEach(() => overrideTransport(null))

const codeOf = (result: { body: unknown }) => (result.body as ApiErrorBody).error.code
const managed = (names = ['Mariama', 'Ibrahim', 'Sia'], name = 'Managed') => createCollabo({ name, mode: 'managed', memberNames: names })
const task = (team: Collabo, names: string[], extra: Record<string, unknown> = {}) =>
  createTask(team.client, { title: 'Day 1', assigneeIds: names.map((name) => team.member(name).id), ...extra })
const tasksOf = async (client: TestClient) => (await client.get<{ tasks: TaskDto[] }>('/api/tasks')).body.tasks
const projectOf = async (client: TestClient) => (await client.get<{ project: ProjectDto }>('/api/project')).body.project

describe('creating a Managed Collabo', () => {
  it('has no shared code: everyone gets their own, the creator is signed in and owns it', async () => {
    const team = await managed()
    expect(team.code).toBe('')
    expect(Object.keys(team.codes).sort()).toEqual(['Alhaji', 'Ibrahim', 'Mariama', 'Sia'])
    for (const code of Object.values(team.codes)) expect(normalizeOneTimeSecret(code)).toBe(code)
    expect(new Set(Object.values(team.codes)).size).toBe(4)

    const mine = await projectOf(team.client)
    expect(mine).toMatchObject({ mode: 'managed', ownerMemberId: team.creator.id, viewer: { memberId: team.creator.id, role: 'owner', canManage: true } })
    const hers = await projectOf(team.as('Mariama'))
    expect(hers.viewer).toEqual({ memberId: team.member('Mariama').id, role: 'participant', canManage: false })
  })

  it('stores only a keyed hash of each code, never the code, and never logs it in the access record', async () => {
    const team = await managed(['Mariama'])
    const rows = await database.db.select().from(memberCredentials).where(eq(memberCredentials.projectId, team.projectId))
    expect(rows).toHaveLength(2)
    const stored = JSON.stringify(rows) + JSON.stringify(await database.db.select().from(projects).where(eq(projects.id, team.projectId)))
    for (const code of Object.values(team.codes)) {
      expect(stored).not.toContain(code)
      expect(stored).not.toContain(code.replaceAll('-', ''))
    }
    for (const row of rows) expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/)
    const events = JSON.stringify(((await database.db.execute(sql`select * from project_access_events where project_id = ${team.projectId}`)) as unknown as { rows: unknown[] }).rows)
    for (const code of Object.values(team.codes)) expect(events).not.toContain(code)
  })

  it('stays Managed for life (the database refuses any change of mode)', async () => {
    const team = await managed(['Mariama'])
    await expect(database.db.update(projects).set({ mode: 'collaborative' }).where(eq(projects.id, team.projectId))).rejects.toThrow()
    const plain = await createCollabo({ name: 'Plain' })
    await expect(database.db.update(projects).set({ mode: 'managed' }).where(eq(projects.id, plain.projectId))).rejects.toThrow()
  })

  it('defaults to Collaborative, and Collaborative is untouched', async () => {
    const team = await createCollabo({ name: 'Default mode' })
    expect(team.mode).toBe('collaborative')
    expect(team.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/)
    expect((await projectOf(team.client)).viewer).toEqual({ memberId: null, role: 'collaborator', canManage: true })
    // Everyone in a Collaborative Collabo can still do everything.
    expect((await createTask(team.as('Mariama'), { title: 'By a teammate', assigneeIds: [team.member('Mariama').id] })).title).toBe('By a teammate')
    expect((await team.as('Ibrahim').post('/api/resources', { body: { title: 'Link', url: 'https://example.com' } })).status).toBe(201)
    expect((await team.as('Ibrahim').post('/api/members', { body: { name: 'Newcomer' } })).status).toBe(201)
  })
})

describe('signing in with a personal code', () => {
  it('opens the Collabo as that one person on another device, with no account and no name to pick', async () => {
    const team = await managed()
    const phone = new TestClient()
    const entered = await phone.post<{ project: ProjectDto }>('/api/session', { body: { code: team.codes.Mariama } })
    expect(entered.status).toBe(200)
    expect(entered.body.project.viewer).toMatchObject({ memberId: team.member('Mariama').id, role: 'participant' })
    // No x-member-id header is sent, and none is needed.
    expect((await projectOf(phone)).viewer.memberId).toBe(team.member('Mariama').id)
    expect((await phone.get('/api/tasks')).status).toBe(200)
    // Typing it loosely is fine.
    const loose = new TestClient()
    expect((await loose.post('/api/session', { body: { code: team.codes.Ibrahim!.toLowerCase().replaceAll('-', ' ') } })).status).toBe(200)
  })

  it('answers every wrong code identically, and limits guessing', async () => {
    const team = await managed(['Mariama'])
    const guesser = new TestClient()
    const wrong = await guesser.post<ApiErrorBody>('/api/session', { body: { code: 'AAAAA-BBBBB-CCCCC-DDDDD' } })
    expect(wrong.status).toBe(401)
    expect(codeOf(wrong)).toBe('INVALID_CODE')
    // Someone else's shape of code, or nonsense, is just a format problem.
    expect((await guesser.post('/api/session', { body: { code: 'nope' } })).status).toBe(400)
    // After enough wrong ones from one place, it stops answering.
    // Well-formed but wrong: those are the guesses that count.
    const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
    const guess = (index: number) => Array.from({ length: 4 }, (_, group) => Array.from({ length: 5 }, (_, place) => alphabet[(index * 7 + group * 5 + place * 3) % alphabet.length]).join('')).join('-')
    let limited = false
    for (let index = 0; index < 14; index += 1) {
      const result = await guesser.post('/api/session', { body: { code: guess(index + 1) } })
      if (result.status === 429) limited = true
    }
    expect(limited).toBe(true)
    // The right code from somewhere else still works.
    expect((await new TestClient().post('/api/session', { body: { code: team.codes.Mariama } })).status).toBe(200)
  })

  it('refuses a Managed Collabo’s hidden shared code even if someone somehow knew it', async () => {
    const team = await managed(['Mariama'])
    await database.db.update(projects).set({ accessCodeHash: hashAccessCode('K7QM-2XPA-9WTH') }).where(eq(projects.id, team.projectId))
    const result = await new TestClient().post<ApiErrorBody>('/api/session', { body: { code: 'K7QM-2XPA-9WTH' } })
    expect(result.status).toBe(401)
    expect(codeOf(result)).toBe('INVALID_CODE')
  })

  it('a Collaborative Collabo’s shared code still works exactly as before', async () => {
    const team = await createCollabo({ name: 'Shared code' })
    const entered = await new TestClient().post<{ project: ProjectDto }>('/api/session', { body: { code: team.code } })
    expect(entered.status).toBe(200)
    expect(entered.body.project.mode).toBe('collaborative')
  })

  it('a suspended Managed Collabo says so to someone who holds a valid code, and recovers', async () => {
    const team = await managed(['Mariama'], 'Paused managed')
    await admin.post(`/api/admin/projects/${team.projectId}/suspend`, { body: { reason: 'Reported, case 9' } })
    const result = await new TestClient().post<ApiErrorBody>('/api/session', { body: { code: team.codes.Mariama } })
    expect(result.status).toBe(423)
    expect(codeOf(result)).toBe('PROJECT_SUSPENDED')
    expect(codeOf(await team.as('Mariama').get<ApiErrorBody>('/api/tasks'))).toBe('PROJECT_SUSPENDED')
    await admin.post(`/api/admin/projects/${team.projectId}/reactivate`, { body: {} })
    expect((await team.as('Mariama').get('/api/tasks')).status).toBe(200)
  })

  it('lists and switches Managed Collabos from the browser’s own signed cookie only', async () => {
    const team = await managed(['Mariama'], 'Listed')
    const mariama = team.as('Mariama')
    const list = (await mariama.get<CollabosResponse>('/api/session')).body
    expect(list.collabos.map((item) => item.name)).toEqual(['Listed'])
    const other = await createCollabo({ name: 'Elsewhere' })
    const switched = await mariama.post<{ project: ProjectDto }>('/api/session/switch', { body: { projectId: team.projectId } })
    expect(switched.body.project.viewer.role).toBe('participant')
    expect(codeOf(await mariama.post<ApiErrorBody>('/api/session/switch', { body: { projectId: other.projectId } }))).toBe('PROJECT_NOT_FOUND')
  })
})

describe('who is acting is decided by the server, never by the request', () => {
  it('refuses a header that names someone else, and changes nothing', async () => {
    const team = await managed()
    const owner = team.creator
    const assigned = await task(team, ['Mariama', 'Ibrahim'])
    const mariama = team.as('Mariama')

    const impersonate = await mariama.put<ApiErrorBody>(`/api/tasks/${assigned.id}/assignees/${owner.id}/status`, {
      body: { status: 'completed', expectedAssigneeVersion: 1 },
      actor: owner.id,
    })
    expect(impersonate.status).toBe(403)
    expect(codeOf(impersonate)).toBe('MEMBER_MISMATCH')

    // Her own id in the header is fine, and so is no header at all.
    const own = await mariama.put(`/api/tasks/${assigned.id}/assignees/${team.member('Mariama').id}/status`, {
      body: { status: 'in_progress', expectedAssigneeVersion: 1 },
      actor: null,
    })
    expect(own.status).toBe(200)
    expect((await tasksOf(team.client))[0]!.assignees.find((a) => a.memberId === team.member('Mariama').id)!.status).toBe('in_progress')
  })

  it('names the actor from the session even when the header says nothing, and in the history', async () => {
    const team = await managed(['Mariama'])
    const assigned = await task(team, ['Mariama'], { assignmentMode: 'any' })
    const done = await team.as('Mariama').put<{ task: TaskDto }>(`/api/tasks/${assigned.id}/assignees/${team.member('Mariama').id}/status`, {
      body: { status: 'completed', expectedAssigneeVersion: 1 },
      actor: null,
    })
    expect(done.body.task.completedBy).toMatchObject({ type: 'member', memberId: team.member('Mariama').id, name: 'Mariama' })
  })

  it('a participant cannot move another person’s progress, and neither can the organiser', async () => {
    const team = await managed()
    const assigned = await task(team, ['Mariama', 'Ibrahim'])
    for (const [who, target] of [
      [team.as('Mariama'), 'Ibrahim'],
      [team.as('Ibrahim'), 'Mariama'],
      [team.client, 'Mariama'],
    ] as const) {
      const result = await setStatus(who, assigned, team.member(target).id, 'completed')
      expect(result.status).toBe(403)
      expect(codeOf(result as never)).toBe('NOT_ASSIGNED')
    }
    expect((await tasksOf(team.client))[0]!.assignees.every((a) => a.status === 'todo')).toBe(true)
  })

  it('a forged or altered session cookie is rejected outright', async () => {
    const team = await managed(['Mariama'])
    const mariama = team.as('Mariama')
    const cookie = mariama.sessionCookie!
    const [payload, signature] = cookie.split('.')
    const fake = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')) as { a: string; w: unknown[][] }
    fake.w[0]![3] = team.creator.id // "I am the organiser"
    const forged = new TestClient()
    forged.setSessionCookie(`${Buffer.from(JSON.stringify(fake)).toString('base64url')}.${signature}`)
    const result = await forged.get<ApiErrorBody>('/api/tasks')
    expect(result.status).toBe(401)
    expect(codeOf(result)).toBe('SESSION_INVALID')
    // A cookie that drops the member (as a shared-code cookie would look) is no use either.
    const bare = new TestClient()
    const stripped = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')) as { w: unknown[][] }
    stripped.w[0]!.length = 3
    bare.setSessionCookie(`${Buffer.from(JSON.stringify(stripped)).toString('base64url')}.${signature}`)
    expect((await bare.get('/api/tasks')).status).toBe(401)
  })

  it('has no way to reach another Collabo or the admin area', async () => {
    const team = await managed(['Mariama'])
    const other = await managed(['Zed'], 'Other managed')
    const mariama = team.as('Mariama')
    expect((await mariama.get<{ tasks: TaskDto[] }>('/api/tasks')).body.tasks).toEqual([])
    const theirs = await task(other, ['Zed'])
    expect(codeOf(await mariama.get<ApiErrorBody>(`/api/tasks/${theirs.id}`))).toBe('TASK_NOT_FOUND')
    // Another Collabo's task does not even appear to exist.
    expect(codeOf(await mariama.put<ApiErrorBody>(`/api/tasks/${theirs.id}/assignees/${other.member('Zed').id}/status`, { body: { status: 'completed', expectedAssigneeVersion: 1 }, actor: null }))).toBe('TASK_NOT_FOUND')
    for (const path of [`/api/admin/projects/${team.projectId}/tasks`, `/api/admin/projects/${other.projectId}/members`, '/api/admin/me']) {
      expect(codeOf(await mariama.get<ApiErrorBody>(path))).toBe('ADMIN_REQUIRED')
    }
    expect(codeOf(await mariama.post<ApiErrorBody>(`/api/admin/projects/${team.projectId}/tasks`, { body: { title: 'x', assigneeIds: [] } }))).toBe('ADMIN_REQUIRED')
  })
})

describe('what a participant may and may not do', () => {
  it('can read everything, and change only their own progress and notes', async () => {
    const team = await managed()
    const assigned = await task(team, ['Mariama', 'Ibrahim'])
    await team.client.post('/api/resources', { body: { title: 'Handbook', url: 'https://example.com/h' } })
    const mariama = team.as('Mariama')

    expect((await tasksOf(mariama)).map((item) => item.id)).toEqual([assigned.id])
    expect((await mariama.get(`/api/tasks/${assigned.id}`)).status).toBe(200)
    expect((await mariama.get(`/api/tasks/${assigned.id}/activity`)).status).toBe(200)
    expect((await mariama.get<{ resources: ResourceDto[] }>('/api/resources')).body.resources).toHaveLength(1)
    expect((await mariama.get<{ members: MemberDto[] }>('/api/members')).body.members).toHaveLength(4)
    expect((await mariama.get('/api/owner')).status).toBe(200)

    const mine = await setStatus(mariama, assigned, team.member('Mariama').id, 'in_progress')
    expect(mine.status).toBe(200)
  })

  it('is refused every management action, with no change made', async () => {
    const team = await managed()
    const assigned = await task(team, ['Mariama'])
    const mariama = team.as('Mariama')
    const attempts = [
      mariama.post<ApiErrorBody>('/api/tasks', { body: { title: 'Mine now', assigneeIds: [team.member('Mariama').id] } }),
      mariama.patch<ApiErrorBody>(`/api/tasks/${assigned.id}`, { body: { expectedVersion: 1, title: 'Renamed' } }),
      mariama.delete<ApiErrorBody>(`/api/tasks/${assigned.id}`),
      mariama.post<ApiErrorBody>(`/api/tasks/${assigned.id}/reopen`, { body: { expectedVersion: 1 } }),
      mariama.post<ApiErrorBody>('/api/resources', { body: { title: 'Mine', url: 'https://example.com' } }),
      mariama.post<ApiErrorBody>('/api/members', { body: { name: 'Friend' } }),
      mariama.patch<ApiErrorBody>(`/api/members/${team.member('Ibrahim').id}`, { body: { name: 'Renamed' } }),
      mariama.delete<ApiErrorBody>(`/api/members/${team.member('Ibrahim').id}`),
      mariama.post<ApiErrorBody>(`/api/members/${team.member('Ibrahim').id}/deactivate`, { body: { reassignToMemberId: null } }),
      mariama.post<ApiErrorBody>(`/api/members/${team.member('Ibrahim').id}/credential/reset`, { body: {} }),
    ]
    for (const result of await Promise.all(attempts)) {
      expect(result.status).toBe(403)
      expect(codeOf(result)).toBe('MANAGER_REQUIRED')
    }
    // And the project-level owner routes, which need the owner AND a PIN.
    expect(codeOf(await mariama.get<ApiErrorBody>('/api/project/enrollment'))).toBe('OWNER_REQUIRED')
    expect(codeOf(await mariama.put<ApiErrorBody>('/api/project/enrollment', { body: { expectedVersion: 0, action: 'open' } }))).toBe('OWNER_REQUIRED')
    expect(codeOf(await mariama.post<ApiErrorBody>('/api/project/regenerate-code', { body: {} }))).toBe('PROJECT_STATE_INVALID')
    expect(codeOf(await mariama.patch<ApiErrorBody>('/api/project/notification-settings', { body: { completion: true } }))).toBe('OWNER_REQUIRED')

    expect((await tasksOf(team.client)).map((item) => item.title)).toEqual(['Day 1'])
    expect((await team.client.get<{ resources: ResourceDto[] }>('/api/resources')).body.resources).toEqual([])
    expect((await team.client.get<{ members: MemberDto[] }>('/api/members')).body.members.map((member) => member.name)).toEqual(['Alhaji', 'Mariama', 'Ibrahim', 'Sia'])
  })

  it('the organiser can do all of it', async () => {
    const team = await managed(['Mariama'])
    const created = await task(team, ['Mariama'])
    expect((await team.client.patch(`/api/tasks/${created.id}`, { body: { expectedVersion: created.version, title: 'Renamed' } })).status).toBe(200)
    expect((await team.client.post('/api/resources', { body: { title: 'Handbook', url: 'https://example.com/h' } })).status).toBe(201)
    expect((await team.client.post(`/api/members/${team.member('Mariama').id}/deactivate`, { body: { reassignToMemberId: team.creator.id } })).status).toBe(204)
    expect((await team.client.delete(`/api/tasks/${created.id}`)).status).toBe(204)
  })

  it('shows who has a working code to the organiser only', async () => {
    const team = await managed(['Mariama'])
    const owner = (await team.client.get<{ members: MemberDto[] }>('/api/members')).body.members
    expect(owner.map((member) => member.hasAccessCode)).toEqual([true, true])
    const participant = (await team.as('Mariama').get<{ members: MemberDto[] }>('/api/members')).body.members
    expect(participant.every((member) => member.hasAccessCode === undefined)).toBe(true)
  })
})

describe('ALL and ANY tasks, notes and contact settings keep their rules', () => {
  it('ALL: each person completes their own part; the task completes only when everyone has', async () => {
    const team = await managed()
    const assigned = await task(team, ['Mariama', 'Ibrahim', 'Sia'])
    const afterMariama = await setStatus(team.as('Mariama'), assigned, team.member('Mariama').id, 'completed')
    expect((afterMariama.body as { task: TaskDto }).task.status).not.toBe('completed')
    const afterIbrahim = await setStatus(team.as('Ibrahim'), (afterMariama.body as { task: TaskDto }).task, team.member('Ibrahim').id, 'completed')
    expect((afterIbrahim.body as { task: TaskDto }).task.status).not.toBe('completed')
    const afterSia = await setStatus(team.as('Sia'), (afterIbrahim.body as { task: TaskDto }).task, team.member('Sia').id, 'completed')
    expect((afterSia.body as { task: TaskDto }).task.status).toBe('completed')
  })

  it('ANY: the first to finish completes it for the group, recorded against the real person', async () => {
    const team = await managed()
    const assigned = await task(team, ['Mariama', 'Ibrahim'], { assignmentMode: 'any' })
    const done = await setStatus(team.as('Ibrahim'), assigned, team.member('Ibrahim').id, 'completed')
    const finished = (done.body as { task: TaskDto }).task
    expect(finished.status).toBe('completed')
    expect(finished.completedBy).toMatchObject({ memberId: team.member('Ibrahim').id, name: 'Ibrahim' })
    // The other assignee cannot keep going on a finished task.
    expect(codeOf((await setStatus(team.as('Mariama'), finished, team.member('Mariama').id, 'in_progress')) as never)).toBe('TASK_COMPLETED')
  })

  it('notes: assignees only, versioned, history kept, and nobody edits as someone else', async () => {
    const team = await managed()
    const assigned = await task(team, ['Mariama'])
    const note = (client: TestClient, content: string, version: number) =>
      client.put<{ task: TaskDto } & ApiErrorBody>(`/api/tasks/${assigned.id}/note`, { body: { content, expectedNoteVersion: version }, actor: null })

    expect((await note(team.as('Mariama'), 'First thoughts', 0)).status).toBe(200)
    expect(codeOf(await note(team.as('Ibrahim'), 'Not mine', 1))).toBe('NOT_ASSIGNED')
    expect(codeOf(await note(team.client, 'Organiser, not assigned', 1))).toBe('NOT_ASSIGNED')
    const stale = await note(team.as('Mariama'), 'Out of date', 0)
    expect(stale.status).toBe(409)
    expect(codeOf(stale)).toBe('NOTE_CONFLICT')
    expect((await note(team.as('Mariama'), 'Second thoughts', 1)).status).toBe(200)
    const revisions = (await team.client.get<{ revisions: NoteRevisionDto[] }>(`/api/tasks/${assigned.id}/note/revisions`)).body.revisions
    expect(revisions.map((revision) => revision.content)).toEqual(['Second thoughts', 'First thoughts'])
  })

  it('WhatsApp settings are each person’s own, taken from the session', async () => {
    installFakeProvider()
    const team = await managed(['Mariama', 'Ibrahim'])
    const mariama = team.as('Mariama')
    expect((await whatsappOf(mariama)).state).toBe('none')
    const started = await startVerification(mariama, '+23276555777')
    expect(started.status).toBe(200)
    // Another member's id in the header is refused rather than obeyed.
    const spoof = await mariama.post<ApiErrorBody>('/api/me/whatsapp/start-verification', { body: { phone: '+23276555778' }, actor: team.member('Ibrahim').id })
    expect(codeOf(spoof)).toBe('MEMBER_MISMATCH')
    expect((await whatsappOf(team.as('Ibrahim'))).pending).toBeNull()
  })
})

describe('a programme: the roster is a snapshot, and late joiners are added on purpose', () => {
  it('Day 0 is assigned to who is in; a late joiner is added by the organiser; Day 1 covers everyone then', async () => {
    const team = await managed([], 'Programme')
    const { token } = await openEnrollment(team, { limit: 31 })
    const joinAs = async (name: string) => {
      const phone = new TestClient()
      const joined = await join(phone, token, name)
      expect(joined.status).toBe(201)
      return { phone, id: joined.body.member.id }
    }
    const early = await joinAs('Early Bird')
    const day0 = await createTask(team.client, { title: 'Day 0: onboarding', assigneeIds: [team.creator.id, early.id], assignmentMode: 'all' })

    // Someone joins after Day 0 was assigned: they can see it, but it is not theirs until the organiser adds them.
    const late = await joinAs('Late Joiner')
    expect((await tasksOf(late.phone)).map((item) => item.title)).toEqual(['Day 0: onboarding'])
    const notYet = await setStatus(late.phone, day0, late.id, 'completed')
    expect(notYet.status).toBe(404)

    const patched = await team.client.patch<{ task: TaskDto }>(`/api/tasks/${day0.id}`, {
      body: { expectedVersion: day0.version, assigneeIds: [team.creator.id, early.id, late.id] },
    })
    expect(patched.status).toBe(200)
    const nowTheirs = await setStatus(late.phone, patched.body.task, late.id, 'completed')
    expect(nowTheirs.status).toBe(200)
    // The others' parts are exactly as they were: completing one person's part does not complete anyone else's.
    const after = (await tasksOf(team.client))[0]!
    expect(after.status).not.toBe('completed')
    expect(after.assignees.filter((assignee) => assignee.status === 'completed').map((assignee) => assignee.memberId)).toEqual([late.id])

    // Day 1 is the whole current roster, each completing independently.
    const roster = (await team.client.get<{ members: MemberDto[] }>('/api/members')).body.members.filter((member) => member.isActive)
    const day1 = await createTask(team.client, { title: 'Day 1', assigneeIds: roster.map((member) => member.id), assignmentMode: 'all' })
    expect(day1.assignees.map((assignee) => assignee.memberId).sort()).toEqual(roster.map((member) => member.id).sort())
    const first = await setStatus(early.phone, day1, early.id, 'completed')
    expect((first.body as { task: TaskDto }).task.status).not.toBe('completed')
    expect((first.body as { task: TaskDto }).task.assignees.find((assignee) => assignee.memberId === late.id)!.status).toBe('todo')
  })
})

describe('notifications still go only to people who opted in', () => {
  it('joining sends nothing, a retry sends nothing, and an assignment reaches only the opted-in assignee, once', async () => {
    installFakeProvider()
    const team = await managed(['Mariama', 'Ibrahim'], 'Notify')
    const jobs = async () => (await database.db.select().from(notificationJobs).where(eq(notificationJobs.projectId, team.projectId))).length
    const { token } = await openEnrollment(team)
    const attempt = newAttempt()
    await join(new TestClient(), token, 'Opted Out', attempt)
    await join(new TestClient(), token, 'Opted Out', attempt)
    expect(await jobs()).toBe(0)

    await seedContact(database.db, team, 'Mariama')
    await task(team, ['Mariama', 'Ibrahim'])
    expect(await jobs()).toBe(1)
    const [job] = await database.db.select().from(notificationJobs).where(eq(notificationJobs.projectId, team.projectId))
    expect(job).toMatchObject({ memberId: team.member('Mariama').id, event: 'assignment' })
  })
})

describe('personal codes: reset, removal and logout', () => {
  it('a reset gives a new code, kills the old one and every session on it, and needs the organiser’s PIN', async () => {
    const team = await managed()
    const mariama = team.as('Mariama')
    const old = team.codes.Mariama!
    const url = `/api/members/${team.member('Mariama').id}/credential/reset`

    expect(codeOf(await mariama.post<ApiErrorBody>(url, { body: {} }))).toBe('MANAGER_REQUIRED')
    expect(codeOf(await team.client.post<ApiErrorBody>(url, { body: {} }))).toBe('OWNER_PROOF_REQUIRED')
    expect(codeOf(await team.client.post<ApiErrorBody>(url, { body: {}, ...withProof(await getProof(team, 'settings.update')) }))).toBe('OWNER_PROOF_REQUIRED')

    const reset = await team.client.post<{ credential: { memberId: string; name: string; code: string } }>(url, { body: {}, ...withProof(await getProof(team, 'credential.reset')) })
    expect(reset.status).toBe(200)
    const fresh = reset.body.credential.code
    expect(fresh).not.toBe(old)
    expect(reset.body.credential).toMatchObject({ memberId: team.member('Mariama').id, name: 'Mariama' })

    // Her signed-in phone is out; the old code is dead; the new one works.
    const dead = await mariama.get<ApiErrorBody>('/api/tasks')
    expect(dead.status).toBe(401)
    expect(codeOf(dead)).toBe('SESSION_INVALID')
    expect(codeOf(await new TestClient().post<ApiErrorBody>('/api/session', { body: { code: old } }))).toBe('INVALID_CODE')
    expect((await signInWithPersonalCode(fresh).then((client) => client.get('/api/tasks'))).status).toBe(200)
    // Nobody else was affected.
    expect((await team.as('Ibrahim').get('/api/tasks')).status).toBe(200)
  })

  it('the organiser resetting their own code stays signed in on the screen that shows it', async () => {
    const team = await managed(['Mariama'])
    const reset = await team.client.post<{ credential: { code: string } }>(`/api/members/${team.creator.id}/credential/reset`, { body: {}, ...withProof(await getProof(team, 'credential.reset')) })
    expect(reset.status).toBe(200)
    expect(reset.setCookies).toHaveLength(1)
    expect((await team.client.get('/api/tasks')).status).toBe(200)
    expect(codeOf(await new TestClient().post<ApiErrorBody>('/api/session', { body: { code: team.codes.Alhaji } }))).toBe('INVALID_CODE')
  })

  it('removing a member ends their access at once, and bringing them back issues a fresh code', async () => {
    const team = await managed()
    const ibrahim = team.as('Ibrahim')
    const old = team.codes.Ibrahim!
    expect((await team.client.post(`/api/members/${team.member('Ibrahim').id}/deactivate`, { body: { reassignToMemberId: null } })).status).toBe(204)

    expect(codeOf(await ibrahim.get<ApiErrorBody>('/api/tasks'))).toBe('SESSION_INVALID')
    expect(codeOf(await new TestClient().post<ApiErrorBody>('/api/session', { body: { code: old } }))).toBe('INVALID_CODE')
    const row = (await database.db.select().from(memberCredentials).where(eq(memberCredentials.memberId, team.member('Ibrahim').id)))[0]!
    expect(row.revokedAt).not.toBeNull()

    const back = await team.client.post<{ member: MemberDto; credential: { code: string } }>(`/api/members/${team.member('Ibrahim').id}/reactivate`, { body: {}, ...withProof(await getProof(team, 'members.add')) })
    expect(back.status).toBe(200)
    expect(back.body.credential.code).not.toBe(old)
    expect(codeOf(await new TestClient().post<ApiErrorBody>('/api/session', { body: { code: old } }))).toBe('INVALID_CODE')
    expect((await signInWithPersonalCode(back.body.credential.code).then((client) => client.get('/api/tasks'))).status).toBe(200)
  })

  it('removing someone keeps what they did: history, tasks and their name', async () => {
    const team = await managed()
    const assigned = await task(team, ['Mariama', 'Ibrahim'], { assignmentMode: 'any' })
    await setStatus(team.as('Mariama'), assigned, team.member('Mariama').id, 'completed')
    await team.client.post(`/api/members/${team.member('Mariama').id}/deactivate`, { body: { reassignToMemberId: null } })
    const after = (await tasksOf(team.client))[0]!
    expect(after.completedBy).toMatchObject({ memberId: team.member('Mariama').id, name: 'Mariama' })
    const roster = (await team.client.get<{ members: MemberDto[] }>('/api/members')).body.members
    expect(roster.find((member) => member.name === 'Mariama')).toMatchObject({ isActive: false })
  })

  it('logging out ends this browser’s access only, and the code gets back in', async () => {
    const team = await managed(['Mariama'])
    const mariama = team.as('Mariama')
    const second = await signInWithPersonalCode(team.codes.Mariama!)
    expect((await mariama.delete('/api/session')).status).toBe(204)
    expect(codeOf(await mariama.get<ApiErrorBody>('/api/tasks'))).toBe('UNAUTHENTICATED')
    // Logging out of one browser does not log out another.
    expect((await second.get('/api/tasks')).status).toBe(200)
    expect((await signInWithPersonalCode(team.codes.Mariama!).then((client) => client.get('/api/tasks'))).status).toBe(200)
  })

  it('a reset drops the entry from the browser’s list of Collabos too', async () => {
    const team = await managed(['Mariama'], 'Dropped')
    const mariama = team.as('Mariama')
    await team.client.post(`/api/members/${team.member('Mariama').id}/credential/reset`, { body: {}, ...withProof(await getProof(team, 'credential.reset')) })
    expect((await mariama.get<CollabosResponse>('/api/session')).body.collabos).toEqual([])
  })

  it('keeps no trace of any code in the access log, and records who issued and reset', async () => {
    const team = await managed(['Mariama'])
    await team.client.post(`/api/members/${team.member('Mariama').id}/credential/reset`, { body: {}, ...withProof(await getProof(team, 'credential.reset')) })
    const events = ((await database.db.execute(sql`select kind, actor_member_id, subject_member_id from project_access_events where project_id = ${team.projectId} order by id`)) as unknown as { rows: Array<{ kind: string; actor_member_id: string | null; subject_member_id: string }> }).rows
    expect(events.map((event) => event.kind)).toEqual(['credential_issued', 'credential_issued', 'credential_reset'])
    expect(events.at(-1)).toMatchObject({ actor_member_id: team.creator.id, subject_member_id: team.member('Mariama').id })
  })
})

describe('ownership in a Managed Collabo', () => {
  it('moves the organiser’s powers with the transfer, and takes them from the old owner', async () => {
    const team = await managed()
    const offer = await startTransfer(team, 'Mariama')
    expect(offer.status).toBe(201)
    // Only the intended recipient, signed in as themselves, can accept.
    expect((await acceptTransfer(team.as('Ibrahim'), offer.body.transfer.id, offer.body.acceptanceSecret)).status).toBe(401)
    const accepted = await acceptTransfer(team.as('Mariama'), offer.body.transfer.id, offer.body.acceptanceSecret, 'a-brand-new-owner-secret')
    expect(accepted.status).toBe(200)

    expect((await ownershipOf(team.as('Mariama'))).ownerMemberId).toBe(team.member('Mariama').id)
    expect((await projectOf(team.as('Mariama'))).viewer).toMatchObject({ role: 'owner', canManage: true })
    expect((await projectOf(team.client)).viewer).toMatchObject({ role: 'participant', canManage: false })
    // The old owner is an ordinary participant now.
    const oldOwner = await team.client.post<ApiErrorBody>('/api/tasks', { body: { title: 'Not any more', assigneeIds: [team.creator.id] } })
    expect(codeOf(oldOwner)).toBe('MANAGER_REQUIRED')
    expect(codeOf(await team.client.get<ApiErrorBody>('/api/project/enrollment'))).toBe('OWNER_REQUIRED')
    // And the new one can.
    expect((await createTask(team.as('Mariama'), { title: 'New owner’s task', assigneeIds: [team.member('Mariama').id] })).title).toBe('New owner’s task')
    // The old owner can no longer even ask for a proof: they are not the owner.
    const proof = await verifyOwner(team.client, 'credential.reset', team.ownerSecret)
    expect(proof.status).toBe(403)
    expect(codeOf(proof)).toBe('OWNER_REQUIRED')
  })

  it('cannot be offered to someone who has no way to sign in to accept it', async () => {
    const team = await managed(['Mariama'])
    await database.db.delete(memberCredentials).where(eq(memberCredentials.memberId, team.member('Mariama').id))
    const offer = await startTransfer(team, 'Mariama')
    expect(offer.status).toBe(409)
    expect(codeOf(offer)).toBe('CREDENTIAL_REQUIRED')
  })

  it('keeps the owner PIN in force for every sensitive action, signed in or not', async () => {
    const team = await managed(['Mariama'])
    expect(codeOf(await team.client.post<ApiErrorBody>('/api/members', { body: { name: 'Friend' } }))).toBe('OWNER_PROOF_REQUIRED')
    const added = await team.client.post<{ credentials: Array<{ name: string; code: string }> }>('/api/members', { body: { name: 'Friend' }, ...withProof(await getProof(team, 'members.add')) })
    expect(added.status).toBe(201)
    expect(added.body.credentials).toHaveLength(1)
    expect((await signInWithPersonalCode(added.body.credentials[0]!.code).then((client) => projectOf(client))).viewer.role).toBe('participant')
  })
})

describe('joining a Managed Collabo through the public link', () => {
  it('signs the person in as themselves, shows their code once, and gives them no powers', async () => {
    const team = await managed(['Mariama'], 'Programme')
    const { token } = await openEnrollment(team)
    const phone = new TestClient()
    const joined = await join(phone, token, 'Fatmata')
    expect(joined.status).toBe(201)
    expect(joined.body.credential?.code).toMatch(/^[A-Z0-9]{5}(-[A-Z0-9]{5}){3}$/)
    expect(joined.body.project).toMatchObject({ mode: 'managed', viewer: { memberId: joined.body.member.id, role: 'participant', canManage: false } })

    // Signed in from the response alone: no header, no name to pick.
    expect((await projectOf(phone)).viewer.memberId).toBe(joined.body.member.id)
    expect(codeOf(await phone.post<ApiErrorBody>('/api/tasks', { body: { title: 'x', assigneeIds: [] } }))).toBe('MANAGER_REQUIRED')

    // The code opens it from another device, and only as her.
    const laptop = await signInWithPersonalCode(joined.body.credential!.code)
    expect((await projectOf(laptop)).viewer.memberId).toBe(joined.body.member.id)
  })

  it('an interrupted response can be retried: the same member, the same code, no second place', async () => {
    const team = await managed([], 'Flaky network')
    const { token } = await openEnrollment(team, { limit: 4 })
    const attempt = newAttempt()
    const first = await join(new TestClient(), token, 'Sia', attempt)
    // The response never arrived. The browser tries again with the same sign-up.
    const retry = await join(new TestClient(), token, 'Sia', attempt)
    expect([first.status, retry.status]).toEqual([201, 200])
    expect(retry.body.member.id).toBe(first.body.member.id)
    expect(retry.body.credential?.code).toBe(first.body.credential?.code)
    expect(retry.setCookies).toHaveLength(1)
    expect((await enrollmentRemaining(team))).toBe(2)

    // A stranger cannot ask for it with a different secret.
    const stranger = await join(new TestClient(), token, 'Sia', { attemptId: attempt.attemptId, attemptSecret: newAttempt().attemptSecret })
    expect(codeOf(stranger)).toBe('ENROLLMENT_ATTEMPT_MISMATCH')
    expect(stranger.setCookies).toEqual([])
  })

  it('keeps no readable copy of the code, and erases even the sealed one when told or when it expires', async () => {
    const team = await managed([], 'Sealed')
    const { token } = await openEnrollment(team)
    const attempt = newAttempt()
    const joined = await join(new TestClient(), token, 'Kadiatu', attempt)
    const code = joined.body.credential!.code
    const stored = JSON.stringify(await database.db.select().from(enrollmentAttempts).where(eq(enrollmentAttempts.projectId, team.projectId))) + JSON.stringify(await database.db.select().from(memberCredentials).where(eq(memberCredentials.projectId, team.projectId)))
    expect(stored).not.toContain(code)
    expect(stored).not.toContain(code.replaceAll('-', ''))
    const [sealed] = await database.db.select().from(enrollmentAttempts).where(eq(enrollmentAttempts.projectId, team.projectId))
    expect(sealed?.sealedCredential).toBeTruthy()

    // "I saved it": the sealed copy goes, and a later retry signs in but cannot show the code again.
    const confirmed = await new TestClient().post(`/api/enroll/${token}/confirm`, { body: attempt })
    expect(confirmed.status).toBe(204)
    const after = await join(new TestClient(), token, 'Kadiatu', attempt)
    expect(after.status).toBe(200)
    expect(after.body.credential).toBeNull()
    expect(after.body.credentialUnavailable).toBe(true)

    // Without confirming, the daily job removes it once it has expired.
    const second = newAttempt()
    await join(new TestClient(), token, 'Another', second)
    await database.db.update(enrollmentAttempts).set({ sealedExpiresAt: sql`now() - interval '1 minute'` })
    expect((await purgeExpired(database.db)).sealedCodes).toBeGreaterThanOrEqual(1)
    const late = await join(new TestClient(), token, 'Another', second)
    expect(late.body.credential).toBeNull()
  })

  it('a reset after joining means the old sign-up can no longer sign anyone in or show anything', async () => {
    const team = await managed([], 'Reset after join')
    const { token } = await openEnrollment(team)
    const attempt = newAttempt()
    const joined = await join(new TestClient(), token, 'Lost Code', attempt)
    const reset = await team.client.post<{ credential: { code: string } }>(`/api/members/${joined.body.member.id}/credential/reset`, { body: {}, ...withProof(await getProof(team, 'credential.reset')) })
    expect(reset.status).toBe(200)
    const replay = await join(new TestClient(), token, 'Lost Code', attempt)
    expect(replay.setCookies).toEqual([])
    expect(replay.body.credential).toBeNull()
    expect(JSON.stringify(replay.body)).not.toContain(reset.body.credential.code)
  })

  it('closing sign-up does not sign anyone out, and capacity applies', async () => {
    const team = await managed([], 'Closing managed')
    const { token } = await openEnrollment(team)
    const phone = new TestClient()
    await join(phone, token, 'Stays In')
    await configure(team, { action: 'close' })
    expect((await phone.get('/api/tasks')).status).toBe(200)
    expect(codeOf(await join(new TestClient(), token, 'Too Late'))).toBe('ENROLLMENT_CLOSED')
  })

  it('works the same for a Collaborative and a Managed Collabo’s public page', async () => {
    const team = await managed([], 'Page')
    const { token } = await openEnrollment(team, { description: 'Hello' })
    const info = (await new TestClient().get<{ mode: string; status: string }>(`/api/enroll/${token}`)).body
    expect(info).toMatchObject({ status: 'open', mode: 'managed' })
  })
})

async function enrollmentRemaining(team: Collabo): Promise<number | null> {
  return (await team.client.get<{ enrollment: EnrollmentDto }>('/api/project/enrollment')).body.enrollment.remaining
}

describe('administrators', () => {
  it('keep their reach over a Managed Collabo, and see its mode', async () => {
    const team = await managed(['Mariama'], 'Admin sees managed')
    const made = await admin.post<{ task: TaskDto }>(`/api/admin/projects/${team.projectId}/tasks`, { body: { title: 'By admin', assigneeIds: [team.member('Mariama').id] } })
    expect(made.status).toBe(201)
    const listing = (await admin.get<Paged<{ id: string; mode: string }>>('/api/admin/projects?search=Admin%20sees%20managed')).body.items[0]!
    expect(listing).toMatchObject({ id: team.projectId, mode: 'managed' })
    const members = (await admin.get<{ members: MemberDto[] }>(`/api/admin/projects/${team.projectId}/members`)).body.members
    expect(members.every((member) => member.hasAccessCode === true)).toBe(true)
  })

  it('can reset a lost code (with a reason, audited, and no code in the log) so a locked-out organiser can get back in', async () => {
    const team = await managed(['Mariama'], 'Locked out owner')
    const url = `/api/admin/projects/${team.projectId}/members/${team.creator.id}/credential/reset`
    const noReason = await admin.post<ApiErrorBody>(url, { body: {} })
    expect(noReason.status).toBe(422)
    expect(codeOf(noReason)).toBe('REASON_REQUIRED')
    const reset = await admin.post<{ credential: { code: string } }>(url, { body: { reason: 'Organiser lost their phone, identified by call' } })
    expect(reset.status).toBe(200)
    // The organiser signs back in with the code the administrator passed on privately.
    const back = await signInWithPersonalCode(reset.body.credential.code)
    expect((await projectOf(back)).viewer).toMatchObject({ role: 'owner', canManage: true })
    expect(codeOf(await team.client.get<ApiErrorBody>('/api/tasks'))).toBe('SESSION_INVALID')
    const trail = (await admin.get<Paged<AdminAuditEntryDto>>(`/api/admin/projects/${team.projectId}/audit?limit=20`)).body.items
    expect(trail.find((row) => row.action === 'member.credential_reset')).toMatchObject({ reason: 'Organiser lost their phone, identified by call' })
    expect(JSON.stringify(trail)).not.toContain(reset.body.credential.code)
  })

  it('cannot hand ownership to someone who cannot sign in', async () => {
    const team = await managed(['Mariama'], 'Reassign managed')
    await database.db.delete(memberCredentials).where(eq(memberCredentials.memberId, team.member('Mariama').id))
    const result = await admin.post<ApiErrorBody>(`/api/admin/projects/${team.projectId}/ownership/assign`, { body: { memberId: team.member('Mariama').id, reason: 'Owner has left' } })
    expect(result.status).toBe(409)
    expect(codeOf(result)).toBe('CREDENTIAL_REQUIRED')
  })

  it('rotating the code signs everyone out, and personal codes sign them back in', async () => {
    const team = await managed(['Mariama'], 'Rotated managed')
    await admin.post(`/api/admin/projects/${team.projectId}/rotate-code`, { body: { reason: 'Suspected leak' } })
    expect(codeOf(await team.as('Mariama').get<ApiErrorBody>('/api/tasks'))).toBe('SESSION_INVALID')
    expect((await signInWithPersonalCode(team.codes.Mariama!).then((client) => client.get('/api/tasks'))).status).toBe(200)
  })

  it('is refused membership by hand beyond capacity like anyone else', async () => {
    const team = await managed(['Mariama'], 'Admin capacity')
    await openEnrollment(team)
    await configure(team, { limit: 2 })
    const result = await admin.post<ApiErrorBody>(`/api/admin/projects/${team.projectId}/members`, { body: { name: 'One too many' } })
    expect(result.status).toBe(409)
    expect(codeOf(result)).toBe('PROJECT_FULL')
  })
})
