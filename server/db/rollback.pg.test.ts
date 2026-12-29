import { readFileSync } from 'node:fs'
import path from 'node:path'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createCollabo, createTask } from '../test/client.js'
import { realPostgresAvailable, startRealPostgres, type RealPostgres } from '../test/real-postgres.js'

/**
 * The documented rollback script is run for real (PostgreSQL, the migrations applied, V3 data present):
 * it must remove every V3 object and nothing else, V2 must keep working on what is left, and the
 * migrations must apply again afterwards.
 */
const available = realPostgresAvailable()
let server: RealPostgres
beforeAll(async () => {
  if (available) server = await startRealPostgres()
}, 120_000)
afterAll(async () => {
  if (available) await server.stop()
})

const tablesNamed = async (pattern: string) =>
  (await server.pool.query<{ table_name: string }>(`select table_name from information_schema.tables where table_schema = 'public' and table_name ~ $1 order by 1`, [pattern])).rows.map((row) => row.table_name)

describe.skipIf(!available)('docs/V3_ROLLBACK.sql', () => {
  it('removes the V3 schema, keeps every V2 row, and lets the migrations run again', async () => {
    const team = await createCollabo({ name: 'Survives', memberNames: ['Mariama'] })
    await createTask(team.client, { title: 'A V2 task', assigneeIds: [team.member('Mariama').id] })
    expect((await tablesNamed('^(owner|ownership|notification|member_whatsapp|member_phone|project_owner|project_notification)')).length).toBeGreaterThanOrEqual(12)

    const sql = readFileSync(path.resolve(import.meta.dirname, '../../docs/V3_ROLLBACK.sql'), 'utf8')
    await server.pool.query(sql)

    expect(await tablesNamed('^(owner_|ownership_|notification_|member_whatsapp|member_phone|project_owner|project_notification)')).toEqual([])
    const columns = await server.pool.query<{ column_name: string }>(
      `select column_name from information_schema.columns where table_name in ('projects','tasks') and column_name in ('owner_member_id','ownership_state','owner_credential_version','timezone','notifications_paused_at','schedule_revision')`,
    )
    expect(columns.rows).toEqual([])
    const types = await server.pool.query(`select typname from pg_type where typname in ('ownership_state','notification_event','provider_health','transfer_status')`)
    expect(types.rows).toEqual([])
    const triggers = await server.pool.query(`select tgname from pg_trigger where not tgisinternal and tgname in ('members_owner_must_stay_active','notification_jobs_payload_frozen','ownership_history_no_update')`)
    expect(triggers.rows).toEqual([])

    // V2 is intact and still works on what is left (including the V2 append-only guards).
    expect((await server.pool.query(`select count(*)::int as n from tasks where title = 'A V2 task'`)).rows[0]).toEqual({ n: 1 })
    expect((await server.pool.query(`select count(*)::int as n from task_assignees`)).rows[0]!.n).toBeGreaterThanOrEqual(1)
    await server.pool.query(`update members set is_active = false where name = 'Mariama'`) // no owner guard any more
    await expect(server.pool.query(`update task_activity set actor_name = 'x'`)).rejects.toThrow(/append-only/)

    // Re-applying the migrations brings V3 back cleanly.
    await migrate(server.db as never, { migrationsFolder: path.resolve(import.meta.dirname, 'migrations') })
    expect((await tablesNamed('^notification_jobs$'))).toEqual(['notification_jobs'])
    const projects = await server.pool.query(`select ownership_state from projects where name = 'Survives'`)
    expect(projects.rows).toEqual([{ ownership_state: 'unresolved' }]) // back in the admin queue, as a legacy Collabo would be
  })
})

describe.skipIf(!available)('docs/V3_1_ROLLBACK.sql', () => {
  it('removes only the resources table, leaves V3 and its data alone, and lets the migration run again', async () => {
    const team = await createCollabo({ name: 'Keeps its V3', memberNames: ['Mariama'] })
    await createTask(team.client, { title: 'Still here', assigneeIds: [team.member('Mariama').id] })
    const added = await team.client.post('/api/resources', { body: { title: 'Handbook', url: 'https://example.com/handbook' } })
    expect(added.status).toBe(201)
    expect(await tablesNamed('^project_resources$')).toEqual(['project_resources'])
    const journalBefore = (await server.pool.query<{ n: number }>(`select count(*)::int as n from drizzle.__drizzle_migrations`)).rows[0]!.n

    const sql = readFileSync(path.resolve(import.meta.dirname, '../../docs/V3_1_ROLLBACK.sql'), 'utf8')
    await server.pool.query(sql)

    expect(await tablesNamed('^project_resources$')).toEqual([])
    // V3 is intact: ownership, messaging, tasks.
    expect((await tablesNamed('^(owner_|ownership_|notification_|member_whatsapp|member_phone|project_owner|project_notification)')).length).toBeGreaterThanOrEqual(12)
    expect((await server.pool.query(`select count(*)::int as n from tasks where title = 'Still here'`)).rows[0]).toEqual({ n: 1 })
    expect((await server.pool.query<{ n: number }>(`select count(*)::int as n from drizzle.__drizzle_migrations`)).rows[0]!.n).toBe(journalBefore - 1)

    await migrate(server.db as never, { migrationsFolder: path.resolve(import.meta.dirname, 'migrations') })
    expect(await tablesNamed('^project_resources$')).toEqual(['project_resources'])
    expect((await server.pool.query(`select count(*)::int as n from project_resources`)).rows[0]).toEqual({ n: 0 })
  })
})
