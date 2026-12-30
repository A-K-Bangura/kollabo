import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ApiErrorBody } from '../../shared/errors.js'
import type { MemberDto } from '../../shared/types.js'
import { enrollmentAttempts, members, projectEnrollment } from '../db/schema.js'
import { createCollabo, TestClient } from '../test/client.js'
import { configure, join, newAttempt, openEnrollment } from '../test/enrollment.js'
import { getProof, withProof } from '../test/owner.js'
import { realPostgresAvailable, startRealPostgres, type RealPostgres } from '../test/real-postgres.js'

/**
 * Capacity and idempotency are claims about simultaneous requests, so they are proven against a REAL PostgreSQL
 * server (row locks, triggers), not the in-process one that runs a single query at a time. They skip themselves on a
 * machine without one.
 */
const available = realPostgresAvailable()
let server: RealPostgres
beforeAll(async () => {
  if (available) server = await startRealPostgres()
}, 120_000)
afterAll(async () => {
  if (available) await server.stop()
})

const activeCount = async (projectId: string) =>
  (await server.db.select().from(members).where(eq(members.projectId, projectId))).filter((row) => row.isActive).length
const codeOf = (result: { body: unknown }) => (result.body as ApiErrorBody).error.code

describe.skipIf(!available)('capacity and idempotency under real concurrency', () => {
  it('never lets simultaneous sign-ups exceed the limit: 30 people, 5 places', async () => {
    const team = await createCollabo({ name: 'Race', creatorName: 'Organiser', memberNames: [] })
    const { token } = await openEnrollment(team, { limit: 6 })
    const results = await Promise.all(Array.from({ length: 30 }, (_, index) => join(new TestClient(), token, `Person ${index}`)))

    const joined = results.filter((result) => result.status === 201)
    const refused = results.filter((result) => result.status === 409)
    expect(joined).toHaveLength(5)
    expect(refused).toHaveLength(25)
    expect(new Set(refused.map(codeOf))).toEqual(new Set(['ENROLLMENT_FULL']))
    expect(await activeCount(team.projectId)).toBe(6)
    const [row] = await server.db.select().from(projectEnrollment).where(eq(projectEnrollment.projectId, team.projectId))
    expect(row).toMatchObject({ state: 'closed', closedReason: 'full' })
    // Nobody joined twice, and every winner is a distinct member.
    expect(new Set(joined.map((result) => result.body.member.id)).size).toBe(5)
  })

  it('the very last place goes to exactly one of many simultaneous requests, whoever they are', async () => {
    for (let round = 0; round < 4; round += 1) {
      const team = await createCollabo({ name: `Last place ${round}`, memberNames: ['Mariama'] })
      const { token } = await openEnrollment(team)
      await configure(team, { limit: 3 })
      await configure(team, { action: 'close' }).catch(() => undefined)
      await configure(team, { action: 'open' })
      const results = await Promise.all(Array.from({ length: 12 }, (_, index) => join(new TestClient(), token, `Runner ${round}-${index}`)))
      expect(results.filter((result) => result.status === 201)).toHaveLength(1)
      expect(await activeCount(team.projectId)).toBe(3)
    }
  })

  it('ten simultaneous submissions of the SAME sign-up create exactly one member', async () => {
    const team = await createCollabo({ name: 'Double tap', memberNames: [] })
    const { token } = await openEnrollment(team, { limit: 4 })
    const attempt = newAttempt()
    const results = await Promise.all(Array.from({ length: 10 }, () => join(new TestClient(), token, 'Tapper', attempt)))
    expect(results.filter((result) => result.status === 201)).toHaveLength(1)
    expect(results.filter((result) => result.status === 200)).toHaveLength(9)
    expect(new Set(results.map((result) => result.body.member.id)).size).toBe(1)
    expect(await activeCount(team.projectId)).toBe(2)
    expect(await server.db.select().from(enrollmentAttempts).where(eq(enrollmentAttempts.projectId, team.projectId))).toHaveLength(1)
  })

  it('sign-ups and the owner adding people by hand share the same places', async () => {
    const team = await createCollabo({ name: 'Mixed', creatorName: 'Organiser', memberNames: [] })
    const { token } = await openEnrollment(team, { limit: 6 })
    const proofs = await Promise.all(Array.from({ length: 4 }, () => getProof(team, 'members.add')))
    const byHand = proofs.map((proof, index) =>
      team.client.post<{ members: MemberDto[] } & ApiErrorBody>('/api/members', { body: { name: `Added ${index}` }, ...withProof(proof) }),
    )
    const publicly = Array.from({ length: 8 }, (_, index) => join(new TestClient(), token, `Public ${index}`))
    const results = await Promise.all([...byHand, ...publicly])

    expect(results.filter((result) => result.status === 201)).toHaveLength(5)
    const failures = results.filter((result) => result.status !== 201)
    expect(failures.length).toBe(7)
    // Whoever loses is told the truth about why: the Collabo is full, or the link closed behind the last place.
    for (const code of failures.map(codeOf)) expect(['PROJECT_FULL', 'ENROLLMENT_FULL', 'ENROLLMENT_CLOSED']).toContain(code)
    expect(await activeCount(team.projectId)).toBe(6)
  })

  it('the database trigger alone holds the line against simultaneous inserts that skip the application', async () => {
    const team = await createCollabo({ name: 'Trigger only', memberNames: ['Mariama'] })
    await openEnrollment(team)
    await configure(team, { limit: 5 })
    const attempts = await Promise.allSettled(
      Array.from({ length: 20 }, (_, index) => server.db.insert(members).values({ projectId: team.projectId, name: `Raw ${index}` })),
    )
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(3)
    expect(attempts.filter((attempt) => attempt.status === 'rejected')).toHaveLength(17)
    expect(await activeCount(team.projectId)).toBe(5)
  })

  it('simultaneous reactivations cannot overfill the Collabo either', async () => {
    const team = await createCollabo({ name: 'Comebacks', memberNames: ['A', 'B', 'C', 'D'] })
    await openEnrollment(team)
    for (const name of ['A', 'B', 'C', 'D']) await team.client.post(`/api/members/${team.member(name).id}/deactivate`, { body: { reassignToMemberId: null } })
    await configure(team, { limit: 3 })
    expect(await activeCount(team.projectId)).toBe(1)
    const proofs = await Promise.all(Array.from({ length: 4 }, () => getProof(team, 'members.add')))
    const results = await Promise.all(
      ['A', 'B', 'C', 'D'].map((name, index) =>
        team.client.post<ApiErrorBody>(`/api/members/${team.member(name).id}/reactivate`, { body: {}, ...withProof(proofs[index]!) }),
      ),
    )
    expect(results.filter((result) => result.status === 200)).toHaveLength(2)
    expect(new Set(results.filter((result) => result.status !== 200).map(codeOf))).toEqual(new Set(['PROJECT_FULL']))
    expect(await activeCount(team.projectId)).toBe(3)
  })
})
