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

describe('the V3.1 additions to the health check', () => {
  it('counts resource links, and reports plainly when migration 0009 has not been applied', async () => {
    const own = await createTestDatabase()
    try {
      const team = await createCollabo()
      await team.client.post('/api/resources', { body: { title: 'Handbook', url: 'https://example.com/handbook' } })
      const healthy = await verifyV3(own.db)
      expect(find(healthy, 'V3.1 migration')).toMatchObject({ count: 0 })
      expect(find(healthy, 'Resource links that are not http')).toMatchObject({ count: 0 })
      expect(find(healthy, 'Rows: Resource links')?.count).toBeGreaterThanOrEqual(0)
      expect(hasFailures(healthy)).toBe(false)

      await own.db.execute(sql`drop table project_resources`)
      const behind = await verifyV3(own.db)
      expect(find(behind, 'V3.1 migration')).toMatchObject({ count: 1, severity: 'failure' })
      expect(hasFailures(behind)).toBe(true)
      expect(find(behind, 'Rows: Resource links')).toBeUndefined()
    } finally {
      await own.close()
    }
  })
})

describe('the V3.2 additions to the health check', () => {
  it('is clean when healthy, flags an owner who cannot sign in, and names a missing migration', async () => {
    const own = await createTestDatabase()
    try {
      const team = await createCollabo({ mode: 'managed', memberNames: ['Mariama'] })
      const healthy = await verifyV3(own.db)
      expect(find(healthy, 'V3.2 migration')).toMatchObject({ count: 0 })
      expect(find(healthy, 'Managed Collabos whose owner has no working')).toMatchObject({ count: 0 })
      expect(find(healthy, 'Rows: Managed Collabos')?.count).toBeGreaterThanOrEqual(1)
      expect(hasFailures(healthy)).toBe(false)

      await own.db.execute(sql`update member_credentials set revoked_at = now() where member_id = ${team.creator.id}`)
      const locked = await verifyV3(own.db)
      expect(find(locked, 'Managed Collabos whose owner has no working')).toMatchObject({ count: 1, severity: 'failure' })
      expect(hasFailures(locked)).toBe(true)

      await own.db.execute(sql`drop table project_access_events, enrollment_attempts, member_credentials, project_enrollment cascade`)
      const behind = await verifyV3(own.db)
      expect(find(behind, 'V3.2 migration')).toMatchObject({ count: 1, severity: 'failure' })
      expect(find(behind, 'Rows: Managed Collabos')).toBeUndefined()
    } finally {
      await own.close()
    }
  })
})
