import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { projectOwnerCredentials, projects } from './schema.js'
import { createCollabo } from '../test/client.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'
import { hasFailures } from './verify.js'
import { ownershipReport, verifyV3 } from './verify-v3.js'

let database: TestDatabase
beforeAll(async () => {
  database = await createTestDatabase()
})
afterAll(() => database.close())

const find = (checks: Awaited<ReturnType<typeof verifyV3>>, start: string) => checks.find((check) => check.name.startsWith(start))

describe('the V3 health check and legacy owner report', () => {
  it('is clean for a healthy deployment, and sees every safeguard', async () => {
    await createCollabo()
    const checks = await verifyV3(database.db)
    expect(hasFailures(checks)).toBe(false)
    expect(find(checks, 'Database safeguards')?.count).toBe(0)
    expect(find(checks, 'Rows: Collabos')?.count).toBeGreaterThan(0)
  })

  it('reports legacy Collabos waiting for an administrator, with a hint and never an owner it guessed', async () => {
    const team = await createCollabo({ name: 'Legacy Co', creatorName: 'Alhaji', memberNames: ['Mariama'] })
    await database.db.delete(projectOwnerCredentials).where(eq(projectOwnerCredentials.projectId, team.projectId))
    await database.db.update(projects).set({ ownershipState: 'unresolved', ownerMemberId: null }).where(eq(projects.id, team.projectId))

    const checks = await verifyV3(database.db)
    expect(hasFailures(checks)).toBe(false) // a Collabo awaiting resolution is a warning, not a broken invariant
    expect(find(checks, 'Collabos whose owner is not confirmed')).toMatchObject({ severity: 'warning' })

    const report = await ownershipReport(database.db)
    expect(report.byState).toMatchObject({ unresolved: 1 })
    expect(report.waiting.find((row) => row.projectId === team.projectId)).toMatchObject({
      name: 'Legacy Co',
      ownershipState: 'unresolved',
      currentOwner: null,
      earliestMember: 'Alhaji',
      activeMembers: 2,
      pendingSetup: false,
    })
  })

  it('flags a broken invariant as a failure', async () => {
    const team = await createCollabo()
    await database.db.delete(projectOwnerCredentials).where(eq(projectOwnerCredentials.projectId, team.projectId))
    const checks = await verifyV3(database.db)
    expect(find(checks, 'Collabos marked established without an owner secret')).toMatchObject({ severity: 'failure', count: 1 })
    expect(hasFailures(checks)).toBe(true)
  })

  it('notices a missing safeguard', async () => {
    await database.db.execute(sql`drop trigger notification_jobs_payload_frozen on notification_jobs`)
    const checks = await verifyV3(database.db)
    expect(find(checks, 'Database safeguards')).toMatchObject({ severity: 'failure', count: 1 })
  })
})
