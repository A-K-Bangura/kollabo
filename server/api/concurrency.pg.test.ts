import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { dispatchDue } from '../notifications/dispatch.js'
import { queueRemindersFor } from '../notifications/daily.js'
import {
  members,
  memberPhoneVerifications,
  notificationJobs,
  ownershipHistory,
  ownershipTransfers,
  projectOwnerCredentials,
  projects,
} from '../db/schema.js'
import { createCollabo, createTask, TestClient } from '../test/client.js'
import { seedContact, startVerification, verifyCode } from '../test/contacts.js'
import { acceptTransfer, getProof, startTransfer, verifyOwner, withProof } from '../test/owner.js'
import { installFakeProvider } from '../test/provider.js'
import { realPostgresAvailable, startRealPostgres, type RealPostgres } from '../test/real-postgres.js'

/**
 * These run against a real PostgreSQL server (see test/real-postgres.ts), because they are about
 * what happens when requests genuinely overlap. They skip themselves on a machine without one.
 */
const available = realPostgresAvailable()
let server: RealPostgres
beforeAll(async () => {
  if (available) server = await startRealPostgres()
}, 120_000)
afterAll(async () => {
  if (available) await server.stop()
})

const db = () => server.db
const project = async (id: string) => (await db().select().from(projects).where(eq(projects.id, id)))[0]!

describe.skipIf(!available)('on a real PostgreSQL server', () => {
  it('runs the schema, migrations and triggers exactly as production does', async () => {
    const version = await server.pool.query<{ version: string }>('select version()')
    expect(version.rows[0]?.version).toMatch(/^PostgreSQL \d+/)
    const team = await createCollabo({ memberNames: ['Mariama'] })
    expect((await project(team.projectId)).ownershipState).toBe('established')
    await expect(db().update(members).set({ isActive: false }).where(eq(members.id, team.creator.id))).rejects.toThrow()
    await expect(db().update(ownershipHistory).set({ reason: 'x' }).where(eq(ownershipHistory.projectId, team.projectId))).rejects.toThrow()
  })

  describe('ownership transfers', () => {
    it('lets exactly one of many simultaneous acceptances win', async () => {
      const team = await createCollabo({ memberNames: ['Mariama'] })
      const offer = await startTransfer(team, 'Mariama')
      const attempts = Array.from({ length: 8 }, (_, index) =>
        acceptTransfer(team.as('Mariama'), offer.body.transfer.id, offer.body.acceptanceSecret, `winner-candidate-secret-${index}`),
      )
      const results = await Promise.all(attempts)
      expect(results.filter((result) => result.status === 200)).toHaveLength(1)
      expect(results.filter((result) => result.status === 401)).toHaveLength(7)

      expect((await project(team.projectId)).ownerMemberId).toBe(team.member('Mariama').id)
      const history = await db().select().from(ownershipHistory).where(eq(ownershipHistory.projectId, team.projectId))
      expect(history.filter((entry) => entry.event === 'transfer_accepted')).toHaveLength(1)
      const credentials = await db().select().from(projectOwnerCredentials).where(eq(projectOwnerCredentials.projectId, team.projectId))
      expect(credentials).toHaveLength(1)
      // Exactly one of the secrets the racers chose is the real one.
      const winner = results.findIndex((result) => result.status === 200)
      expect((await verifyOwner(team.as('Mariama'), 'transfer.start', `winner-candidate-secret-${winner}`)).status).toBe(200)
    })

    it('settles an acceptance racing a cancellation into ONE outcome, never both', async () => {
      for (let round = 0; round < 6; round += 1) {
        const team = await createCollabo({ memberNames: ['Mariama'] })
        const offer = await startTransfer(team, 'Mariama')
        const cancelProof = await getProof(team, 'transfer.cancel')
        const [accept, cancel] = await Promise.all([
          acceptTransfer(team.as('Mariama'), offer.body.transfer.id, offer.body.acceptanceSecret),
          team.client.delete(`/api/owner/transfers/${offer.body.transfer.id}`, withProof(cancelProof)),
        ])
        const [transfer] = await db().select().from(ownershipTransfers).where(eq(ownershipTransfers.id, offer.body.transfer.id))
        const owner = (await project(team.projectId)).ownerMemberId
        if (accept.status === 200) {
          // The acceptance won: the old owner's cancel is refused either because they are no longer the
          // owner (403) or because there is nothing pending any more (404). Never a success.
          expect([403, 404]).toContain(cancel.status)
          expect(transfer?.status).toBe('accepted')
          expect(owner).toBe(team.member('Mariama').id)
        } else {
          expect(cancel.status).toBe(204)
          expect(transfer?.status).toBe('cancelled')
          expect(owner).toBe(team.creator.id)
        }
      }
    })

    it('never leaves a removed person as the owner when acceptance races their removal', async () => {
      for (let round = 0; round < 6; round += 1) {
        const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
        const offer = await startTransfer(team, 'Mariama')
        const [accept, removal] = await Promise.all([
          acceptTransfer(team.as('Mariama'), offer.body.transfer.id, offer.body.acceptanceSecret),
          team.as('Ibrahim').delete(`/api/members/${team.member('Mariama').id}`),
        ])
        const row = await project(team.projectId)
        const [owner] = await db().select().from(members).where(eq(members.id, row.ownerMemberId!))
        expect(owner?.isActive).toBe(true) // whichever won, the owner is an active member
        if (accept.status === 200) expect(removal.status).toBe(409) // she owns it now: she cannot be removed
        else expect(row.ownerMemberId).toBe(team.creator.id)
      }
    })
  })

  describe('guessing', () => {
    it('lets exactly five of thirty simultaneous owner-secret guesses be evaluated', async () => {
      const team = await createCollabo()
      const results = await Promise.all(
        Array.from({ length: 30 }, (_, index) => verifyOwner(team.client, 'transfer.start', `parallel-guess-${index}-xyz`)),
      )
      const codes = results.map((result) => result.body.error.code)
      expect(codes.filter((code) => code === 'OWNER_SECRET_INVALID')).toHaveLength(5)
      expect(codes.filter((code) => code === 'OWNER_LOCKED')).toHaveLength(25)
    })

    it('lets a phone check absorb only five simultaneous wrong codes', async () => {
      const provider = installFakeProvider()
      const team = await createCollabo({ memberNames: ['Mariama'] })
      const mariama = team.as('Mariama')
      const phone = '+23276555001'
      await startVerification(mariama, phone)
      const real = provider.lastCodeTo(phone)!
      const wrong = real === '000000' ? '111111' : '000000'
      const results = await Promise.all(Array.from({ length: 12 }, () => verifyCode(team.as('Mariama'), wrong, true)))
      expect(results.every((result) => result.status === 401 || result.status === 409)).toBe(true)
      const [challenge] = await db().select().from(memberPhoneVerifications).where(eq(memberPhoneVerifications.projectId, team.projectId))
      expect(challenge?.attempts).toBeLessThanOrEqual(5)
      expect((await verifyCode(mariama, real, true)).status).toBe(409) // the check was closed: even the right code is too late
    })
  })

  describe('sending', () => {
    it('sends every message exactly once however many workers run at the same moment', async () => {
      const provider = installFakeProvider()
      const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim', 'Sia'] })
      for (const name of ['Mariama', 'Ibrahim', 'Sia']) await seedContact(db(), team, name)
      for (let index = 0; index < 4; index += 1) {
        await createTask(team.client, { title: `Task ${index}`, assigneeIds: ['Mariama', 'Ibrahim', 'Sia'].map((name) => team.member(name).id) })
      }
      const queued = await db().select().from(notificationJobs).where(eq(notificationJobs.projectId, team.projectId))
      expect(queued).toHaveLength(12)

      await Promise.all(Array.from({ length: 8 }, () => dispatchDue(db(), { maxJobs: 50, deadlineMs: 15_000 })))
      expect(provider.requests).toHaveLength(12)
      expect(new Set(provider.requests.map((request) => request.idempotencyKey)).size).toBe(12)
      const jobs = await db().select().from(notificationJobs).where(eq(notificationJobs.projectId, team.projectId))
      expect(jobs.every((job) => job.status === 'submitted' && job.attempts === 1)).toBe(true)
    })

    it('has only one of many workers take one particular message', async () => {
      const provider = installFakeProvider()
      const team = await createCollabo({ memberNames: ['Mariama'] })
      await seedContact(db(), team, 'Mariama')
      await createTask(team.client, { title: 'Contested', assigneeIds: [team.member('Mariama').id] })
      const [job] = await db().select().from(notificationJobs).where(eq(notificationJobs.projectId, team.projectId))
      const runs = await Promise.all(Array.from({ length: 10 }, () => dispatchDue(db(), { maxJobs: 1, deadlineMs: 5000, onlyJobId: job!.id })))
      expect(runs.reduce((total, run) => total + run.claimed, 0)).toBe(1)
      expect(provider.requests).toHaveLength(1)
    })

    it('queues each reminder once however many daily runs overlap', async () => {
      installFakeProvider()
      const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
      await db().insert((await import('../db/schema.js')).projectNotificationSettings).values({ projectId: team.projectId, assignmentEnabled: false }).onConflictDoNothing()
      await seedContact(db(), team, 'Mariama')
      await seedContact(db(), team, 'Ibrahim')
      await createTask(team.client, { title: 'Report', dueDate: '2027-03-11', assigneeIds: [team.member('Mariama').id, team.member('Ibrahim').id] })
      const now = new Date('2027-03-10T08:00:00Z')
      const results = await Promise.all(Array.from({ length: 10 }, () => queueRemindersFor(db(), { id: team.projectId, timezone: 'Africa/Freetown' }, now)))
      expect(results.reduce((total, result) => total + result.upcoming, 0)).toBe(2)
      const jobs = await db().select().from(notificationJobs).where(sql`${notificationJobs.projectId} = ${team.projectId} and ${notificationJobs.event} = 'upcoming'`)
      expect(jobs).toHaveLength(2)
    })

    it('queues one message per assignee when the same people are assigned from many requests at once', async () => {
      const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
      await seedContact(db(), team, 'Mariama')
      await seedContact(db(), team, 'Ibrahim')
      const created = await Promise.all(
        Array.from({ length: 6 }, (_, index) => createTask(team.client, { title: `Parallel ${index}`, assigneeIds: [team.member('Mariama').id, team.member('Ibrahim').id] })),
      )
      const jobs = await db().select().from(notificationJobs).where(eq(notificationJobs.projectId, team.projectId))
      expect(jobs).toHaveLength(created.length * 2)
      expect(new Set(jobs.map((job) => job.dedupeKey)).size).toBe(jobs.length)
    })
  })

  describe('many Collabos at once', () => {
    it('creates Collabos in parallel without confusing owners or secrets', async () => {
      const teams = await Promise.all(Array.from({ length: 10 }, (_, index) => createCollabo({ name: `Parallel ${index}`, creatorName: `Owner ${index}`, ownerSecret: `parallel-owner-secret-${index}` })))
      for (const [index, team] of teams.entries()) {
        const row = await project(team.projectId)
        expect(row.ownerMemberId).toBe(team.creator.id)
        expect((await verifyOwner(team.client, 'transfer.start', `parallel-owner-secret-${index}`)).status).toBe(200)
        expect((await verifyOwner(new TestClient(), 'transfer.start', 'x')).status).toBe(401)
      }
    })
  })
})
