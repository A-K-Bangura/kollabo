import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ApiErrorBody } from '../../shared/errors.js'
import type { AdminAuditEntryDto, Paged, ResourceDto } from '../../shared/types.js'
import { createCollabo, TestClient } from '../test/client.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'
import { type AdminClient, signedInAdmin } from '../test/admin.js'

let database: TestDatabase
let admin: AdminClient
beforeAll(async () => {
  database = await createTestDatabase()
  admin = await signedInAdmin(database.db, 'Ada Admin')
})
afterAll(() => database.close())

const codeOf = (result: { body: unknown }) => (result.body as ApiErrorBody).error.code
const path = (projectId: string, rest = '') => `/api/admin/projects/${projectId}/resources${rest}`
type One = { resource: ResourceDto }
const trail = async (projectId: string) =>
  (await admin.get<Paged<AdminAuditEntryDto>>(`/api/admin/projects/${projectId}/audit?limit=100`)).body.items

describe('administrators and resources', () => {
  it('see what members added, and can add, edit and remove links in any Collabo, all audited', async () => {
    const team = await createCollabo({ name: 'Admin resources' })
    const fromMember = await team.client.post<One>('/api/resources', {
      body: { title: 'Member link', url: 'https://example.com/members' },
    })
    expect(fromMember.status).toBe(201)

    const seen = await admin.get<{ resources: ResourceDto[] }>(path(team.projectId))
    expect(seen.status).toBe(200)
    expect(seen.body.resources.map((item) => item.title)).toEqual(['Member link'])
    expect(seen.body.resources[0]!.createdBy).toMatchObject({ type: 'member', name: 'Alhaji' })

    const secret = 'https://chat.whatsapp.com/INVITE-SECRET-123?token=abc'
    const created = await admin.post<One>(path(team.projectId), { body: { title: 'Support group', url: secret, description: 'Ask us anything' } })
    expect(created.status).toBe(201)
    // The administrator is named to administrators…
    expect(created.body.resource.createdBy).toMatchObject({ type: 'admin', name: 'Ada Admin' })
    // …and members only ever see "Collabo admin".
    const asMember = (await team.client.get<{ resources: ResourceDto[] }>('/api/resources')).body.resources
    const theirView = asMember.find((item) => item.id === created.body.resource.id)!
    expect(theirView.createdBy).toEqual({ type: 'admin', memberId: null, name: 'Collabo admin' })
    expect(JSON.stringify(asMember)).not.toContain('Ada Admin')

    const edited = await admin.patch<One>(path(team.projectId, `/${created.body.resource.id}`), {
      body: { expectedVersion: 1, title: 'Support group (new)', reason: 'Renamed for clarity' },
    })
    expect(edited.status).toBe(200)
    expect(edited.body.resource).toMatchObject({ title: 'Support group (new)', version: 2, updatedBy: { type: 'admin', name: 'Ada Admin' }, createdBy: { type: 'admin' } })

    const noReason = await admin.delete<ApiErrorBody>(path(team.projectId, `/${created.body.resource.id}`))
    expect(noReason.status).toBe(422)
    expect(codeOf(noReason)).toBe('REASON_REQUIRED')

    const removed = await admin.delete(path(team.projectId, `/${created.body.resource.id}`) + '?reason=Link%20was%20wrong')
    expect(removed.status).toBe(204)

    const actions = (await trail(team.projectId)).filter((row) => row.action.startsWith('resource.'))
    expect(actions.map((row) => row.action)).toEqual(['resource.delete', 'resource.update', 'resource.create'])
    expect(actions[0]).toMatchObject({ reason: 'Link was wrong', targetType: 'resource', targetId: created.body.resource.id })
    expect(actions[1]).toMatchObject({ reason: 'Renamed for clarity' })
    expect(actions[1]!.summary).toMatchObject({ changed: ['title'], host: 'chat.whatsapp.com' })

    // The invite link is a secret: it appears in no audit entry, anywhere.
    expect(JSON.stringify(actions)).not.toContain('INVITE-SECRET')
    expect(JSON.stringify(actions)).not.toContain('token=abc')
  })

  it('a change that changes nothing is not audited', async () => {
    const team = await createCollabo({ name: 'Quiet admin' })
    const { resource } = (await admin.post<One>(path(team.projectId), { body: { title: 'Same', url: 'https://example.com' } })).body
    const before = (await trail(team.projectId)).length
    const same = await admin.patch<One>(path(team.projectId, `/${resource.id}`), { body: { expectedVersion: 1, title: 'Same' } })
    expect(same.status).toBe(200)
    expect((await trail(team.projectId)).length).toBe(before)
  })

  it('uses the same validation as members', async () => {
    const team = await createCollabo({ name: 'Admin validation' })
    for (const url of ['javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', 'example.com']) {
      const result = await admin.post<ApiErrorBody>(path(team.projectId), { body: { title: 'Bad', url } })
      expect(result.status).toBe(400)
      expect(codeOf(result)).toBe('VALIDATION_ERROR')
    }
    expect((await admin.get<{ resources: ResourceDto[] }>(path(team.projectId))).body.resources).toEqual([])
  })

  it("cannot reach one Collabo's resource through another Collabo's address", async () => {
    const alpha = await createCollabo({ name: 'Admin alpha' })
    const beta = await createCollabo({ name: 'Admin beta' })
    const { resource } = (await alpha.client.post<One>('/api/resources', { body: { title: 'Alpha link', url: 'https://example.com/a' } })).body

    expect((await admin.get<{ resources: ResourceDto[] }>(path(beta.projectId))).body.resources).toEqual([])
    const edit = await admin.patch<ApiErrorBody>(path(beta.projectId, `/${resource.id}`), { body: { expectedVersion: 1, title: 'Nope' } })
    expect(edit.status).toBe(404)
    const remove = await admin.delete<ApiErrorBody>(path(beta.projectId, `/${resource.id}`) + '?reason=testing%20isolation')
    expect(remove.status).toBe(404)
    expect((await alpha.client.get<{ resources: ResourceDto[] }>('/api/resources')).body.resources).toHaveLength(1)
  })

  it('the admin routes are for administrators only', async () => {
    const team = await createCollabo({ name: 'Members only' })
    const member = await team.client.get<ApiErrorBody>(path(team.projectId))
    expect(member.status).toBe(401)
    expect(codeOf(member)).toBe('ADMIN_REQUIRED')
    const write = await team.client.post<ApiErrorBody>(path(team.projectId), { body: { title: 'x', url: 'https://example.com' } })
    expect(write.status).toBe(401)
    expect(await new TestClient().get(path(team.projectId))).toMatchObject({ status: 401 })
  })
})

describe('resources in suspended and deleted Collabos', () => {
  it('a suspended Collabo refuses every member request, and an administrator can still fix it', async () => {
    const team = await createCollabo({ name: 'Paused resources' })
    const { resource } = (await team.client.post<One>('/api/resources', { body: { title: 'Before', url: 'https://example.com/before' } })).body
    await admin.post(`/api/admin/projects/${team.projectId}/suspend`, { body: { reason: 'Reported abuse, case 7' } })

    for (const attempt of [
      team.client.get<ApiErrorBody>('/api/resources'),
      team.client.post<ApiErrorBody>('/api/resources', { body: { title: 'During', url: 'https://example.com/during' } }),
      team.client.patch<ApiErrorBody>(`/api/resources/${resource.id}`, { body: { expectedVersion: 1, title: 'During' } }),
      team.client.delete<ApiErrorBody>(`/api/resources/${resource.id}`),
    ]) {
      const result = await attempt
      expect(result.status).toBe(423)
      expect(codeOf(result)).toBe('PROJECT_SUSPENDED')
    }

    // An administrator may still tidy up (suspension is about members; that is how tasks already work).
    const tidy = await admin.delete(path(team.projectId, `/${resource.id}`) + '?reason=Abusive%20link')
    expect(tidy.status).toBe(204)

    await admin.post(`/api/admin/projects/${team.projectId}/reactivate`, { body: {} })
    expect((await team.client.get<{ resources: ResourceDto[] }>('/api/resources')).body.resources).toEqual([])
  })

  it('a deleted Collabo cannot be changed by anyone until it is recovered, and its links come back with it', async () => {
    const team = await createCollabo({ name: 'Gone resources' })
    const { resource } = (await team.client.post<One>('/api/resources', { body: { title: 'Survivor', url: 'https://example.com/survivor' } })).body
    await admin.post(`/api/admin/projects/${team.projectId}/delete`, { body: { reason: 'Owner asked us to delete it' } })

    expect((await team.client.get<ApiErrorBody>('/api/resources')).status).toBe(401)
    expect((await team.client.post<ApiErrorBody>('/api/resources', { body: { title: 'x', url: 'https://example.com' } })).status).toBe(401)

    // An administrator can look, but not change.
    expect((await admin.get<{ resources: ResourceDto[] }>(path(team.projectId))).body.resources).toHaveLength(1)
    for (const attempt of [
      admin.post<ApiErrorBody>(path(team.projectId), { body: { title: 'x', url: 'https://example.com' } }),
      admin.patch<ApiErrorBody>(path(team.projectId, `/${resource.id}`), { body: { expectedVersion: 1, title: 'x' } }),
      admin.delete<ApiErrorBody>(path(team.projectId, `/${resource.id}`) + '?reason=not%20allowed'),
    ]) {
      const result = await attempt
      expect(result.status).toBe(409)
      expect(codeOf(result)).toBe('PROJECT_STATE_INVALID')
    }

    await admin.post(`/api/admin/projects/${team.projectId}/restore`, { body: {} })
    const back = new TestClient()
    await back.post('/api/session', { body: { code: team.code } })
    back.memberId = team.creator.id
    expect((await back.get<{ resources: ResourceDto[] }>('/api/resources')).body.resources.map((item) => item.title)).toEqual(['Survivor'])
  })
})
