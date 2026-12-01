import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ApiErrorBody } from '../../shared/errors.js'
import {
  members,
  ownershipHistory,
  ownershipTransfers,
  projectOwnerCredentials,
  projects,
} from '../db/schema.js'
import { createCollabo, TEST_OWNER_SECRET, type Collabo } from '../test/client.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'
import {
  acceptTransfer,
  getProof,
  ownershipOf,
  startTransfer,
  verifyOwner,
  withProof,
} from '../test/owner.js'

let database: TestDatabase
beforeAll(async () => {
  database = await createTestDatabase()
})
afterAll(() => database.close())

async function offer(team: Collabo, recipient = 'Mariama') {
  const result = await startTransfer(team, recipient)
  expect(result.status).toBe(201)
  return { id: result.body.transfer.id, secret: result.body.acceptanceSecret }
}

const project = async (id: string) => (await database.db.select().from(projects).where(eq(projects.id, id)))[0]!
const history = (id: string) =>
  database.db.select().from(ownershipHistory).where(eq(ownershipHistory.projectId, id)).orderBy(ownershipHistory.id)

describe('starting a transfer', () => {
  it('records a pending offer, shows it to everyone, and leaves the owner in charge', async () => {
    const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
    const { id, secret } = await offer(team)

    expect(secret).toMatch(/^[2-9A-HJKMNP-Z]{5}(-[2-9A-HJKMNP-Z]{5}){3}$/)
    const seen = await ownershipOf(team.as('Ibrahim'))
    expect(seen.ownerMemberId).toBe(team.creator.id)
    expect(seen.transfer).toMatchObject({
      id,
      initiatorName: 'Alhaji',
      recipientName: 'Mariama',
      recipientMemberId: team.member('Mariama').id,
    })
    // 24 hours, give or take the test's own runtime.
    const left = new Date(seen.transfer!.expiresAt).getTime() - Date.now()
    expect(left).toBeGreaterThan(23.9 * 3600_000)
    expect(left).toBeLessThanOrEqual(24 * 3600_000)
    expect((await project(team.projectId)).ownerMemberId).toBe(team.creator.id)
  })

  it('shows the acceptance secret once and keeps only a hash (never in the log, the API, or the database)', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const { secret } = await offer(team)

    const everything = JSON.stringify([
      await database.db.select().from(ownershipTransfers),
      await history(team.projectId),
      (await team.client.get('/api/owner')).body,
      (await team.as('Mariama').get('/api/owner')).body,
      (await team.client.get('/api/project')).body,
    ])
    expect(everything).not.toContain(secret)
    expect(everything).not.toContain(secret.replaceAll('-', ''))
    const [row] = await database.db.select().from(ownershipTransfers).where(eq(ownershipTransfers.projectId, team.projectId))
    expect(row?.secretHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('allows only one pending transfer', async () => {
    const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
    await offer(team, 'Mariama')
    const second = await startTransfer(team, 'Ibrahim')
    expect(second.status).toBe(409)
    expect(second.body.error.code).toBe('TRANSFER_EXISTS')
  })

  it('only offers to a different, active member of this Collabo', async () => {
    const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
    await team.client.delete(`/api/members/${team.member('Ibrahim').id}`)

    const toRemoved = await startTransfer(team, 'Ibrahim')
    expect(toRemoved.status).toBe(404)

    const other = await createCollabo({ name: 'Other', creatorName: 'Zed', memberNames: [] })
    const toStranger = await team.client.post<ApiErrorBody>('/api/owner/transfers', {
      body: { recipientMemberId: other.creator.id },
      ...withProof(await getProof(team, 'transfer.start')),
    })
    expect(toStranger.status).toBe(404)
    expect(await ownershipOf(team.client)).toMatchObject({ transfer: null })
  })

  it('refuses everyone but the owner', async () => {
    const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
    const result = await team.as('Mariama').post<ApiErrorBody>('/api/owner/transfers', {
      body: { recipientMemberId: team.member('Ibrahim').id },
      ...withProof(await getProof(team, 'transfer.start')),
    })
    expect(result.status).toBe(403)
    expect(result.body.error.code).toBe('OWNER_REQUIRED')
  })
})

describe('accepting a transfer', () => {
  it('needs the separate secret AND a new owner secret, then makes the recipient the one owner', async () => {
    const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
    const { id, secret } = await offer(team)
    const mariama = team.as('Mariama')

    const accepted = await acceptTransfer(mariama, id, secret, 'mariama-chose-this-one')
    expect(accepted.status).toBe(200)
    expect(accepted.body.ownership).toMatchObject({ ownerMemberId: team.member('Mariama').id, state: 'established', transfer: null })

    const row = await project(team.projectId)
    expect(row.ownerMemberId).toBe(team.member('Mariama').id)
    expect(row.ownerCredentialVersion).toBe(2)

    const members_ = await team.client.get<{ members: Array<{ name: string; isOwner: boolean }> }>('/api/members')
    expect(members_.body.members.filter((member) => member.isOwner).map((member) => member.name)).toEqual(['Mariama'])

    const events = (await history(team.projectId)).map((event) => event.event)
    // 'proof_issued' is the audit record of the owner presenting their secret to start the transfer.
    expect(events).toEqual(['created', 'proof_issued', 'transfer_started', 'transfer_accepted', 'credential_set'])
  })

  it('takes power from the old owner at once: secret, proofs and owner-only actions all stop', async () => {
    const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
    const staleProof = await getProof(team, 'transfer.start')
    const { id, secret } = await offer(team)
    await acceptTransfer(team.as('Mariama'), id, secret, 'mariama-chose-this-one')

    const oldVerify = await verifyOwner(team.client, 'transfer.start', TEST_OWNER_SECRET)
    expect(oldVerify.status).toBe(403)
    expect(oldVerify.body.error.code).toBe('OWNER_REQUIRED')

    const oldProofUse = await team.client.post<ApiErrorBody>('/api/owner/transfers', {
      body: { recipientMemberId: team.member('Ibrahim').id },
      ...withProof(staleProof),
    })
    expect(oldProofUse.body.error.code).toBe('OWNER_REQUIRED')

    // The new owner uses their own secret; the old owner's does not work for them either.
    expect((await verifyOwner(team.as('Mariama'), 'transfer.start', TEST_OWNER_SECRET)).status).toBe(401)
    expect((await verifyOwner(team.as('Mariama'), 'transfer.start', 'mariama-chose-this-one')).status).toBe(200)

    const [credential] = await database.db.select().from(projectOwnerCredentials).where(eq(projectOwnerCredentials.projectId, team.projectId))
    expect(credential?.memberId).toBe(team.member('Mariama').id)
  })

  it('does not hand over to someone who merely selected the recipient’s name', async () => {
    const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
    const { id } = await offer(team)

    // Anyone holding the project code can pick Mariama's name. Without the secret that is worth nothing.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await acceptTransfer(team.as('Mariama'), id, `WRONG-GUESS-NUMBER-${attempt}`.slice(0, 23), 'attacker-chosen-secret')
      expect(result.status).toBe(400) // malformed: not even counted as a guess
    }
    const guess = await acceptTransfer(team.as('Mariama'), id, 'K7QM2-XPA9W-TH4RJ-8DNCE')
    expect(guess.status).toBe(401)
    expect(guess.body.error.code).toBe('TRANSFER_INVALID')
    expect((await project(team.projectId)).ownerMemberId).toBe(team.creator.id)
  })

  it('refuses the right secret from anyone but the named recipient', async () => {
    const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
    const { id, secret } = await offer(team)

    const bystander = await acceptTransfer(team.as('Ibrahim'), id, secret)
    expect(bystander.status).toBe(401)
    expect(bystander.body.error.code).toBe('TRANSFER_INVALID')
    const owner = await acceptTransfer(team.client, id, secret)
    expect(owner.body.error.code).toBe('TRANSFER_INVALID')
    expect((await project(team.projectId)).ownerMemberId).toBe(team.creator.id)

    // The secret was not burned by their attempts.
    expect((await acceptTransfer(team.as('Mariama'), id, secret)).status).toBe(200)
  })

  it('refuses a weak new owner secret before any attempt is counted', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const { id, secret } = await offer(team)
    const weak = await acceptTransfer(team.as('Mariama'), id, secret, '12345678')
    expect(weak.status).toBe(400)
    const [row] = await database.db.select().from(ownershipTransfers).where(eq(ownershipTransfers.id, id))
    expect(row).toMatchObject({ attempts: 0, status: 'pending' })
  })

  it('cancels the transfer after five wrong secrets, even if the right one follows', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const { id, secret } = await offer(team)
    const mariama = team.as('Mariama')

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await acceptTransfer(mariama, id, 'K7QM2-XPA9W-TH4RJ-8DNCE')).body.error.code).toBe('TRANSFER_INVALID')
    }
    const late = await acceptTransfer(mariama, id, secret)
    expect(late.status).toBe(401)
    expect((await project(team.projectId)).ownerMemberId).toBe(team.creator.id)
    expect(await ownershipOf(team.client)).toMatchObject({ transfer: null })
    expect((await history(team.projectId)).at(-1)).toMatchObject({ event: 'transfer_cancelled', reason: 'Too many wrong acceptance attempts' })

    // The owner can simply start again.
    expect((await startTransfer(team, 'Mariama')).status).toBe(201)
  })

  it('cannot be accepted twice (the second try finds nothing pending)', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const { id, secret } = await offer(team)
    expect((await acceptTransfer(team.as('Mariama'), id, secret)).status).toBe(200)
    expect((await acceptTransfer(team.as('Mariama'), id, secret)).status).toBe(401)
  })

  it('lets only one of two simultaneous acceptances win, leaving exactly one owner', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const { id, secret } = await offer(team)
    const results = await Promise.all([
      acceptTransfer(team.as('Mariama'), id, secret, 'first-browser-secret-1'),
      acceptTransfer(team.as('Mariama'), id, secret, 'second-browser-secret-2'),
    ])
    expect(results.map((result) => result.status).sort()).toEqual([200, 401])

    const row = await project(team.projectId)
    expect(row.ownerMemberId).toBe(team.member('Mariama').id)
    const winner = results.findIndex((result) => result.status === 200)
    const winningSecret = ['first-browser-secret-1', 'second-browser-secret-2'][winner]!
    expect((await verifyOwner(team.as('Mariama'), 'transfer.start', winningSecret)).status).toBe(200)
    const accepted = (await history(team.projectId)).filter((event) => event.event === 'transfer_accepted')
    expect(accepted).toHaveLength(1)
  })

  it('fails if the recipient was removed meanwhile, leaving the owner in place', async () => {
    const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
    const { id, secret } = await offer(team)
    expect((await team.client.delete(`/api/members/${team.member('Mariama').id}`)).status).toBe(204)

    // A removed member cannot act at all, so this is refused before the transfer is even looked at.
    const result = await acceptTransfer(team.as('Mariama'), id, secret)
    expect(result.status).toBe(400)
    expect(result.body.error.code).toBe('MEMBER_REQUIRED')
    expect((await project(team.projectId)).ownerMemberId).toBe(team.creator.id)
    expect((await database.db.select().from(members).where(eq(members.id, team.member('Mariama').id)))[0]?.isActive).toBe(false)
  })

  it('cannot be accepted after the day is up, and a new one can then be started', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const { id, secret } = await offer(team)
    await database.db
      .update(ownershipTransfers)
      .set({ expiresAt: sql`now() - interval '1 minute'` })
      .where(eq(ownershipTransfers.id, id))

    const late = await acceptTransfer(team.as('Mariama'), id, secret)
    expect(late.status).toBe(401)
    expect(late.body.error.code).toBe('TRANSFER_INVALID')
    expect((await project(team.projectId)).ownerMemberId).toBe(team.creator.id)
    expect(await ownershipOf(team.client)).toMatchObject({ transfer: null })
    expect((await history(team.projectId)).map((event) => event.event)).toContain('transfer_expired')
    expect((await startTransfer(team, 'Mariama')).status).toBe(201)
  })

  it('is refused when the owner’s secret moved on after the offer (credential version check)', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const { id, secret } = await offer(team)
    // Simulates a reset happening without the transfer being cancelled with it.
    await database.db.update(projects).set({ ownerCredentialVersion: 9 }).where(eq(projects.id, team.projectId))
    expect((await acceptTransfer(team.as('Mariama'), id, secret)).status).toBe(401)
    expect((await project(team.projectId)).ownerMemberId).toBe(team.creator.id)
  })
})

describe('cancelling a transfer', () => {
  it('lets the owner withdraw it with a fresh proof, after which the secret is useless', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const { id, secret } = await offer(team)

    const noProof = await team.client.delete<ApiErrorBody>(`/api/owner/transfers/${id}`)
    expect(noProof.body.error.code).toBe('OWNER_PROOF_REQUIRED')

    const cancelled = await team.client.delete(`/api/owner/transfers/${id}`, withProof(await getProof(team, 'transfer.cancel')))
    expect(cancelled.status).toBe(204)
    expect((await acceptTransfer(team.as('Mariama'), id, secret)).status).toBe(401)
    expect((await history(team.projectId)).at(-1)).toMatchObject({ event: 'transfer_cancelled', reason: 'Withdrawn by the owner' })
  })

  it('is withdrawn automatically when the owner changes their secret', async () => {
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const { id, secret } = await offer(team)
    await team.client.put('/api/owner/secret', {
      body: { newOwnerSecret: 'brand-new-owner-passphrase' },
      ...withProof(await getProof(team, 'pin.change')),
    })
    expect(await ownershipOf(team.client)).toMatchObject({ transfer: null })
    expect((await acceptTransfer(team.as('Mariama'), id, secret)).status).toBe(401)
  })

  it('cannot reach another Collabo’s transfer', async () => {
    const a = await createCollabo({ name: 'A', creatorName: 'Ann', memberNames: ['Amir'] })
    const b = await createCollabo({ name: 'B', creatorName: 'Bea', memberNames: ['Bo'] })
    const inB = await offer(b, 'Bo')

    const cancel = await a.client.delete<ApiErrorBody>(`/api/owner/transfers/${inB.id}`, withProof(await getProof(a, 'transfer.cancel')))
    expect(cancel.status).toBe(404)
    const accept = await acceptTransfer(a.as('Amir'), inB.id, inB.secret)
    expect(accept.status).toBe(401)
    expect((await project(b.projectId)).ownerMemberId).toBe(b.creator.id)
    expect(await ownershipOf(b.client)).toMatchObject({ transfer: { id: inB.id } })
  })
})
