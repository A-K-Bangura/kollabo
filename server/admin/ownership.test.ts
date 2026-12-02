import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ApiErrorBody } from '../../shared/errors.js'
import type {
  AdminAuditEntryDto,
  AdminOwnershipDto,
  AdminOwnershipQueueItemDto,
  AdminSetupGrantResponse,
  Paged,
} from '../../shared/types.js'
import {
  ownerSetupGrants,
  ownershipHistory,
  ownershipTransfers,
  projectOwnerCredentials,
  projects,
} from '../db/schema.js'
import { type AdminClient, signedInAdmin } from '../test/admin.js'
import { createCollabo, createTask, TEST_OWNER_SECRET, TestClient, type Collabo } from '../test/client.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'
import { getProof, ownershipOf, startTransfer, verifyOwner } from '../test/owner.js'

let database: TestDatabase
let admin: AdminClient
beforeAll(async () => {
  database = await createTestDatabase()
  admin = await signedInAdmin(database.db, 'Ada Admin')
})
afterAll(() => database.close())

const path = (projectId: string, tail = '') => `/api/admin/projects/${projectId}/ownership${tail}`
const project = async (id: string) => (await database.db.select().from(projects).where(eq(projects.id, id)))[0]!

/** A Collabo as V2 left it: no owner secret, and (when `unresolved`) no proven owner. */
async function legacy(team: Collabo, state: 'unresolved' | 'setup_required') {
  await database.db.delete(projectOwnerCredentials).where(eq(projectOwnerCredentials.projectId, team.projectId))
  await database.db
    .update(projects)
    .set(state === 'unresolved' ? { ownershipState: 'unresolved', ownerMemberId: null } : { ownershipState: 'setup_required' })
    .where(eq(projects.id, team.projectId))
}

const assign = (team: Collabo, memberName: string, reason = 'Confirmed with the team lead') =>
  admin.post<AdminSetupGrantResponse & ApiErrorBody>(path(team.projectId, '/assign'), {
    body: { memberId: team.member(memberName).id, reason },
  })

function completeSetup(client: TestClient, setupSecret: string, ownerSecret = 'a-fresh-owner-passphrase') {
  return client.post<ApiErrorBody>('/api/owner/setup', { body: { setupSecret, ownerSecret } })
}

describe('a legacy Collabo whose creator cannot be proven', () => {
  it('keeps the board fully usable while owner-only actions stay blocked', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    await legacy(team, 'unresolved')

    expect((await createTask(team.client, { title: 'Still works' })).title).toBe('Still works')
    expect((await team.client.get('/api/tasks')).status).toBe(200)

    const ownership = await ownershipOf(team.client)
    expect(ownership).toMatchObject({ ownerMemberId: null, state: 'unresolved', transfer: null })

    const verify = await verifyOwner(team.client, 'transfer.start', TEST_OWNER_SECRET)
    expect(verify.status).toBe(409)
    expect(verify.body.error.code).toBe('OWNERSHIP_UNRESOLVED')
    expect((await completeSetup(team.client, 'K7QM2-XPA9W-TH4RJ-8DNCE')).status).toBe(409)
    expect((await team.client.get('/api/members')).status).toBe(200)
  })

  it('appears in the administrators’ queue with a hint (and only a hint) about who might be the creator', async () => {
    const team = await createCollabo({ name: 'Queued Co', creatorName: 'Alhaji', memberNames: ['Mariama'] })
    await legacy(team, 'unresolved')

    const queue = await admin.get<Paged<AdminOwnershipQueueItemDto>>('/api/admin/ownership/queue?state=unresolved&limit=100')
    expect(queue.status).toBe(200)
    expect(queue.body.items.find((item) => item.projectId === team.projectId)).toMatchObject({
      projectName: 'Queued Co',
      ownershipState: 'unresolved',
      ownerName: null,
      earliestMember: 'Alhaji',
      activeMembers: 2,
      hasPendingSetup: false,
    })
  })

  it('cannot be claimed with the project code alone: no setup without an administrator’s secret', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    await legacy(team, 'setup_required')

    const noGrant = await completeSetup(team.client, 'K7QM2-XPA9W-TH4RJ-8DNCE')
    expect(noGrant.status).toBe(401)
    expect(noGrant.body.error.code).toBe('SETUP_SECRET_INVALID')

    const notOwner = await completeSetup(team.as('Mariama'), 'K7QM2-XPA9W-TH4RJ-8DNCE')
    expect(notOwner.status).toBe(403)
    expect(notOwner.body.error.code).toBe('OWNER_REQUIRED')
    expect((await project(team.projectId)).ownershipState).toBe('setup_required')
  })

  it('blocks owner-only actions for a named-but-not-set-up owner', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    await legacy(team, 'setup_required')
    const verify = await verifyOwner(team.client, 'transfer.start', 'anything-at-all-123')
    expect(verify.status).toBe(409)
    expect(verify.body.error.code).toBe('OWNER_SETUP_REQUIRED')
  })
})

describe('an administrator resolves ownership', () => {
  it('names an owner, hands over a single-use secret once, and audits who, why, before and after', async () => {
    const team = await createCollabo({ name: 'Resolve me', memberNames: ['Mariama'] })
    await legacy(team, 'unresolved')

    const result = await assign(team, 'Mariama')
    expect(result.status).toBe(200)
    expect(result.body.setupSecret).toMatch(/^[2-9A-HJKMNP-Z]{5}(-[2-9A-HJKMNP-Z]{5}){3}$/)
    expect(result.body.ownership).toMatchObject({ state: 'setup_required', ownerName: 'Mariama', credentialSet: false })
    expect(result.body.ownership.pendingSetup).toMatchObject({ purpose: 'admin_assignment', attemptsLeft: 5 })

    const row = await project(team.projectId)
    expect(row).toMatchObject({ ownerMemberId: team.member('Mariama').id, ownershipState: 'setup_required' })

    const audit = await admin.get<Paged<AdminAuditEntryDto>>(`/api/admin/projects/${team.projectId}/audit?limit=50`)
    expect(audit.body.items[0]).toMatchObject({
      action: 'ownership.assign',
      reason: 'Confirmed with the team lead',
      adminName: 'Ada Admin',
      summary: { from: { ownerName: null, state: 'unresolved' }, to: { ownerName: 'Mariama', state: 'setup_required' } },
    })
    // The secret is in the one response that issued it and nowhere else.
    const everywhere = JSON.stringify([
      audit.body,
      (await admin.get(path(team.projectId))).body,
      await database.db.select().from(ownerSetupGrants),
      await database.db.select().from(ownershipHistory),
      (await team.client.get('/api/project')).body,
    ])
    expect(everywhere).not.toContain(result.body.setupSecret)
  })

  it('lets the named member finish setup with the secret and their own owner secret, exactly once', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    await legacy(team, 'unresolved')
    const { setupSecret } = (await assign(team, 'Mariama')).body
    const mariama = team.as('Mariama')

    // Someone else holding the project code cannot use it, and that does not spend it.
    expect((await completeSetup(team.client, setupSecret)).body.error.code).toBe('OWNER_REQUIRED')
    expect((await completeSetup(mariama, setupSecret, '12345678')).status).toBe(400) // weak: refused early

    const done = await completeSetup(mariama, setupSecret.toLowerCase().replaceAll('-', ' '), 'mariamas-own-passphrase')
    expect(done.status).toBe(200)
    expect(await ownershipOf(team.client)).toMatchObject({ ownerMemberId: team.member('Mariama').id, state: 'established' })
    expect((await verifyOwner(mariama, 'transfer.start', 'mariamas-own-passphrase')).status).toBe(200)

    const again = await completeSetup(mariama, setupSecret, 'another-passphrase-1')
    expect(again.status).toBe(409) // already set up: nothing left to do
    const [grant] = await database.db.select().from(ownerSetupGrants).where(eq(ownerSetupGrants.projectId, team.projectId))
    expect(grant).toMatchObject({ status: 'used' })
    expect((await project(team.projectId)).ownerCredentialVersion).toBeGreaterThan(1)
  })

  it('revokes the grant after five wrong secrets, and only a new one from an administrator works', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    await legacy(team, 'setup_required')
    const first = (await admin.post<AdminSetupGrantResponse>(path(team.projectId, '/setup-grant'), { body: { reason: 'Creator asked' } })).body
    const owner = team.client // the creator is the owner of this Collabo

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await completeSetup(owner, 'K7QM2-XPA9W-TH4RJ-8DNCE')).body.error.code).toBe('SETUP_SECRET_INVALID')
    }
    expect((await completeSetup(owner, first.setupSecret)).status).toBe(401)

    const second = (await admin.post<AdminSetupGrantResponse>(path(team.projectId, '/setup-grant'), { body: { reason: 'Issued again after lockout' } })).body
    expect(second.setupSecret).not.toBe(first.setupSecret)
    expect((await completeSetup(owner, second.setupSecret)).status).toBe(200)
  })

  it('invalidates the old grant when a new one is issued, and refuses an expired one', async () => {
    const team = await createCollabo()
    await legacy(team, 'setup_required')
    const reissue = async () =>
      (await admin.post<AdminSetupGrantResponse>(path(team.projectId, '/setup-grant'), { body: { reason: 'Re-issue it' } })).body
    const old = await reissue()
    const current = await reissue()
    expect((await completeSetup(team.client, old.setupSecret)).status).toBe(401)

    await database.db
      .update(ownerSetupGrants)
      .set({ expiresAt: sql`now() - interval '1 minute'` })
      .where(eq(ownerSetupGrants.projectId, team.projectId))
    expect((await completeSetup(team.client, current.setupSecret)).status).toBe(401)
    expect((await project(team.projectId)).ownershipState).toBe('setup_required')
  })

  it('refuses to guess: a reason is mandatory and the member must be an active member of that Collabo', async () => {
    const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
    const other = await createCollabo({ name: 'Elsewhere' })
    await legacy(team, 'unresolved')

    const noReason = await admin.post<ApiErrorBody>(path(team.projectId, '/assign'), { body: { memberId: team.creator.id } })
    expect(noReason.status).toBe(400)

    const stranger = await admin.post<ApiErrorBody>(path(team.projectId, '/assign'), {
      body: { memberId: other.creator.id, reason: 'Wrong Collabo on purpose' },
    })
    expect(stranger.status).toBe(404)

    await team.client.delete(`/api/members/${team.member('Ibrahim').id}`)
    const removed = await admin.post<ApiErrorBody>(path(team.projectId, '/assign'), {
      body: { memberId: team.member('Ibrahim').id, reason: 'Removed member' },
    })
    expect(removed.status).toBe(404)
    expect((await project(team.projectId)).ownershipState).toBe('unresolved')
  })
})

describe('resetting and overriding an established owner', () => {
  it('reset destroys the secret, ends old proofs, cancels a waiting transfer and needs a fresh setup', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const staleProof = await getProof(team, 'transfer.start')
    const offered = await startTransfer(team, 'Mariama', staleProof)
    expect(offered.status).toBe(201)

    const reset = await admin.post<AdminSetupGrantResponse>(path(team.projectId, '/reset-secret'), {
      body: { reason: 'Owner forgot their PIN' },
    })
    expect(reset.status).toBe(200)
    expect(reset.body.ownership).toMatchObject({ state: 'setup_required', credentialSet: false, transfer: null })

    expect(await database.db.select().from(projectOwnerCredentials).where(eq(projectOwnerCredentials.projectId, team.projectId))).toHaveLength(0)
    const old = await verifyOwner(team.client, 'transfer.start', TEST_OWNER_SECRET)
    expect(old.body.error.code).toBe('OWNER_SETUP_REQUIRED')
    expect(await database.db.select().from(ownershipTransfers).where(eq(ownershipTransfers.projectId, team.projectId))).toMatchObject([{ status: 'cancelled' }])

    expect((await completeSetup(team.client, reset.body.setupSecret, 'reset-and-chosen-anew')).status).toBe(200)
    expect((await verifyOwner(team.client, 'transfer.start', 'reset-and-chosen-anew')).status).toBe(200)
    expect((await verifyOwner(team.client, 'transfer.start', TEST_OWNER_SECRET)).status).toBe(401)

    const audit = await admin.get<Paged<AdminAuditEntryDto>>(`/api/admin/projects/${team.projectId}/audit?limit=20`)
    expect(audit.body.items[0]).toMatchObject({
      action: 'ownership.reset_secret',
      reason: 'Owner forgot their PIN',
      summary: { from: { state: 'established' }, to: { state: 'setup_required' } },
    })
  })

  it('refuses to reset a secret that does not exist', async () => {
    const team = await createCollabo()
    await legacy(team, 'setup_required')
    const result = await admin.post<ApiErrorBody>(path(team.projectId, '/reset-secret'), { body: { reason: 'Nothing to reset' } })
    expect(result.status).toBe(409)
  })

  it('reassigning removes the old owner’s power, and then lets that person be removed like anyone else', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    expect((await team.client.delete(`/api/members/${team.creator.id}`)).status).toBe(409)

    const result = await assign(team, 'Mariama', 'Original owner has left the organisation')
    expect(result.status).toBe(200)
    expect(await database.db.select().from(projectOwnerCredentials).where(eq(projectOwnerCredentials.projectId, team.projectId))).toHaveLength(0)
    expect((await verifyOwner(team.client, 'transfer.start', TEST_OWNER_SECRET)).body.error.code).toBe('OWNER_SETUP_REQUIRED')

    expect((await team.as('Mariama').delete(`/api/members/${team.creator.id}`)).status).toBe(204)
    const events = (await database.db.select().from(ownershipHistory).where(eq(ownershipHistory.projectId, team.projectId)).orderBy(ownershipHistory.id)).map((row) => row.event)
    expect(events).toEqual(['created', 'admin_assigned', 'setup_granted'])
  })

  it('cancels a waiting transfer on request, audited, and says so when there is none', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    expect((await startTransfer(team, 'Mariama')).status).toBe(201)

    const gone = await admin.post(path(team.projectId, '/cancel-transfer'), { body: { reason: 'Recipient left the project' } })
    expect(gone.status).toBe(204)
    expect(await ownershipOf(team.client)).toMatchObject({ transfer: null })
    const again = await admin.post<ApiErrorBody>(path(team.projectId, '/cancel-transfer'), { body: { reason: 'Nothing waiting' } })
    expect(again.status).toBe(404)

    const audit = await admin.get<Paged<AdminAuditEntryDto>>(`/api/admin/projects/${team.projectId}/audit?limit=20`)
    expect(audit.body.items.some((entry) => entry.action === 'ownership.cancel_transfer' && entry.reason === 'Recipient left the project')).toBe(true)
  })

  it('shows administrators the full story without any secret or hash', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    await startTransfer(team, 'Mariama')
    const detail = await admin.get<{ ownership: AdminOwnershipDto }>(path(team.projectId))
    expect(detail.status).toBe(200)
    expect(detail.body.ownership).toMatchObject({
      ownerName: 'Alhaji',
      state: 'established',
      credentialSet: true,
      transfer: { recipientName: 'Mariama' },
      transferStatusCounts: { pending: 1 },
    })
    expect(detail.body.ownership.history.map((entry) => entry.event)).toContain('transfer_started')
    expect(JSON.stringify(detail.body)).not.toMatch(/\$argon2|secretHash|credentialHash|[0-9a-f]{64}/)
  })

  it('will not touch a deleted Collabo', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    await admin.post(`/api/admin/projects/${team.projectId}/delete`, { body: { reason: 'Requested by its owner' } })
    const result = await assign(team, 'Mariama')
    expect(result.status).toBe(409)
    expect(result.body.error.code).toBe('PROJECT_STATE_INVALID')
  })
})

describe('who can reach what', () => {
  it('keeps project sessions out of the admin routes, and admins out of the project’s owner routes', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const asMember = await team.client.get<ApiErrorBody>('/api/admin/ownership/queue')
    expect(asMember.status).toBe(401)
    expect(asMember.body.error.code).toBe('ADMIN_REQUIRED')
    const assignAsMember = await team.client.post<ApiErrorBody>(path(team.projectId, '/assign'), {
      body: { memberId: team.creator.id, reason: 'Trying my luck' },
      headers: { origin: 'https://collabo.test' },
    })
    expect(assignAsMember.status).toBe(401)

    // An administrator has no project session, so the project-owner routes have nothing to act for.
    const asAdmin = await admin.get<ApiErrorBody>('/api/owner')
    expect(asAdmin.status).toBe(401)
    expect((await new TestClient().get('/api/admin/ownership/queue')).status).toBe(401)
  })

  it('never lets one Collabo’s members read or change another’s ownership', async () => {
    const a = await createCollabo({ name: 'A', memberNames: ['Amir'] })
    const b = await createCollabo({ name: 'B', creatorName: 'Bea', memberNames: ['Bo'] })
    const seenByB = await ownershipOf(b.client)
    expect(seenByB.ownerMemberId).toBe(b.creator.id)
    expect(seenByB.ownerMemberId).not.toBe(a.creator.id)
    // A's owner proves their own secret, which authorises nothing in B.
    const proof = await getProof(a, 'transfer.start')
    const intoB = await b.client.post<ApiErrorBody>('/api/owner/transfers', {
      body: { recipientMemberId: b.member('Bo').id },
      headers: { 'x-owner-proof': proof },
    })
    expect(intoB.status).toBe(403)
    expect(await ownershipOf(b.client)).toMatchObject({ transfer: null })
  })
})
