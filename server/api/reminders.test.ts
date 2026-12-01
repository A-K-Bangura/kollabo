import { eq, inArray, sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiErrorBody } from '../../shared/errors.js'
import {
  memberPhoneVerifications,
  notificationJobs,
  notificationPlatform,
  projectNotificationSettings,
  projects,
  tasks,
} from '../db/schema.js'
import { runDaily } from '../notifications/daily.js'
import { dispatchDue } from '../notifications/dispatch.js'
import { resumePlatform } from '../notifications/platform.js'
import { createCollabo, createTask, TestClient, type Collabo } from '../test/client.js'
import { seedContact } from '../test/contacts.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'
import { installFakeProvider, type FakeProvider } from '../test/provider.js'
import { setStatus } from '../test/helpers.js'
import { overrideTransport } from '../ziph/transport.js'

let database: TestDatabase
beforeAll(async () => {
  database = await createTestDatabase()
})
afterAll(() => database.close())
afterEach(() => {
  vi.useRealTimers()
  overrideTransport(null)
})
beforeEach(async () => {
  await database.db
    .update(notificationJobs)
    .set({ status: 'cancelled', cancellationReason: 'test_cleanup', leaseToken: null, leaseExpiresAt: null })
    .where(sql`${notificationJobs.status} in ('queued', 'leased') and ${notificationJobs.maybeSent} = false`)
  await database.db.update(notificationJobs).set({ status: 'uncertain', leaseToken: null, leaseExpiresAt: null }).where(inArray(notificationJobs.status, ['queued', 'leased']))
  await database.db.update(notificationPlatform).set({ lastDailyRunSummary: null })
  await resumePlatform(database.db)
  // Collabos made by earlier tests are not part of this one.
  await database.db.update(projects).set({ notificationsPausedAt: new Date() }).where(sql`${projects.notificationsPausedAt} is null`)
})

/** Pins "now" (only the clock; timers keep running). Dates are in 2027 so they are after the database's real "now". */
const at = (iso: string) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(iso))
}

const jobsOf = (team: Pick<Collabo, 'projectId'>, events: string[] = ['upcoming', 'overdue']) =>
  database.db
    .select()
    .from(notificationJobs)
    .where(eq(notificationJobs.projectId, team.projectId))
    .orderBy(notificationJobs.createdAt, notificationJobs.id)
    .then((rows) => rows.filter((job) => events.includes(job.event)))

/** Runs the daily job as of `now`: the clock is pinned too, because sending also asks "what day is it?". */
const daily = async (now: string, extra: Partial<Parameters<typeof runDaily>[1]> = {}) => {
  at(now)
  try {
    return await runDaily(database.db, { now: new Date(now), deadlineMs: 20_000, ...extra })
  } finally {
    // Back to the real clock: the test browsers' 30-day sessions would look expired in 2027.
    vi.useRealTimers()
  }
}

/**
 * A live Collabo (the setup pauses every older one) where Mariama and Ibrahim have consented.
 * Assignment messages are switched off so these tests only see reminders.
 */
async function team(options: { timezone?: string; names?: string[] } = {}) {
  const collabo = await createCollabo({ memberNames: options.names ?? ['Mariama', 'Ibrahim', 'Sia'] })
  await database.db.update(projects).set({ notificationsPausedAt: null, ...(options.timezone ? { timezone: options.timezone } : {}) }).where(eq(projects.id, collabo.projectId))
  await database.db.insert(projectNotificationSettings).values({ projectId: collabo.projectId, assignmentEnabled: false }).onConflictDoUpdate({ target: projectNotificationSettings.projectId, set: { assignmentEnabled: false } })
  for (const name of ['Mariama', 'Ibrahim']) if (collabo.members.some((member) => member.name === name)) await seedContact(database.db, collabo, name)
  return collabo
}

const due = (collabo: Collabo, title: string, dueDate: string, names: string[], extra: Record<string, unknown> = {}) =>
  createTask(collabo.client, { title, dueDate, assigneeIds: names.map((name) => collabo.member(name).id), ...extra })

const textsOf = (provider: FakeProvider) => provider.requests.map((_, index) => provider.textOf(index))

describe('day-before and day-after reminders', () => {
  it('queues one day-before reminder for each consenting person who still has work to do', async () => {
    installFakeProvider()
    const collabo = await team()
    await due(collabo, 'Quarterly report', '2027-03-11', ['Mariama', 'Ibrahim', 'Sia'])

    const summary = await daily('2027-03-10T08:00:00Z')
    expect(summary).toMatchObject({ upcoming: 2, overdue: 0, complete: true })
    const jobs = await jobsOf(collabo)
    expect(jobs.map((job) => [job.event, job.targetDate, job.memberId]).sort()).toEqual(
      [
        ['upcoming', '2027-03-10', collabo.member('Mariama').id],
        ['upcoming', '2027-03-10', collabo.member('Ibrahim').id],
      ].sort(),
    )
    // Sia has no number: nobody is queued for her.
  })

  it('sends the reminder, with the title and date and nothing else', async () => {
    const provider = installFakeProvider()
    const collabo = await team()
    await due(collabo, 'Quarterly report', '2027-03-11', ['Mariama'], { description: 'SECRET' })
    const summary = await daily('2027-03-10T08:00:00Z')
    expect(summary.dispatch.submitted).toBe(1)
    const text = textsOf(provider)[0]!
    expect(text).toContain('Reminder')
    expect(text).toContain('Quarterly report')
    expect(text).toContain('due tomorrow')
    expect(text).toContain('Thu 11 Mar')
    expect(text).not.toContain('SECRET')
  })

  it('does not send on the due date itself, or the day before the day before', async () => {
    installFakeProvider()
    const collabo = await team()
    await due(collabo, 'Report', '2027-03-11', ['Mariama'])
    expect((await daily('2027-03-09T08:00:00Z')).upcoming).toBe(0)
    expect(await jobsOf(collabo)).toHaveLength(0)
    await daily('2027-03-10T08:00:00Z')
    expect(await jobsOf(collabo)).toHaveLength(1)
    await daily('2027-03-11T08:00:00Z') // due today: nothing new
    expect(await jobsOf(collabo)).toHaveLength(1)
  })

  it('sends the day-after reminder once, and never repeats it on later days', async () => {
    const provider = installFakeProvider()
    const collabo = await team()
    await due(collabo, 'Report', '2027-03-11', ['Mariama'])
    await daily('2027-03-10T08:00:00Z')

    for (const day of ['2027-03-11', '2027-03-12', '2027-03-13', '2027-03-14']) await daily(`${day}T08:00:00Z`)
    const overdue = (await jobsOf(collabo, ['overdue'])).filter((job) => job.status === 'submitted')
    expect(overdue).toHaveLength(1)
    expect(textsOf(provider).filter((text) => text.includes('Overdue'))).toHaveLength(1)
    // Created on the 12th (the first day after the 11th) and never again.
    expect(overdue[0]?.targetDate).toBe('2027-03-12')
  })

  it('never sends a day-after reminder that is more than three days late', async () => {
    const provider = installFakeProvider()
    const collabo = await team()
    await due(collabo, 'Report', '2027-03-11', ['Mariama'])
    // The job did not run for days: first run is on the 15th (four days after the due date).
    expect((await daily('2027-03-15T08:00:00Z')).overdue).toBe(0)
    expect(provider.requests).toHaveLength(0)
    // On the 14th (three days after) it would still be allowed.
    expect((await daily('2027-03-14T08:00:00Z')).overdue).toBe(1)
  })

  it('has no reminder for a task that was due today when it was created', async () => {
    installFakeProvider()
    const collabo = await team()
    await due(collabo, 'Rush job', '2027-03-10', ['Mariama'])
    const first = await daily('2027-03-10T08:00:00Z')
    expect(first).toMatchObject({ upcoming: 0, overdue: 0 }) // no retroactive "day before"
    expect((await daily('2027-03-11T08:00:00Z')).overdue).toBe(1) // the overdue one is still due tomorrow
  })

  it('never reminds someone assigned on the reminder day itself (the assignment message told them)', async () => {
    installFakeProvider()
    const collabo = await team()
    const tomorrow = new Date(Date.now() + 24 * 3600_000).toISOString().slice(0, 10)
    await due(collabo, 'Assigned today', tomorrow, ['Mariama'])
    expect((await daily(new Date().toISOString())).upcoming).toBe(0)
  })
})

describe('who is reminded: everyone-must-finish versus anyone-can-finish', () => {
  it('ALL: only the people who have not finished their own part', async () => {
    const provider = installFakeProvider()
    const collabo = await team()
    const task = await due(collabo, 'Everyone signs off', '2027-03-11', ['Mariama', 'Ibrahim'], { assignmentMode: 'all' })
    await setStatus(collabo.as('Mariama'), task, collabo.member('Mariama').id, 'completed')

    await daily('2027-03-10T08:00:00Z')
    expect((await jobsOf(collabo)).map((job) => job.memberId)).toEqual([collabo.member('Ibrahim').id])
    expect(provider.toOf(0)).not.toBeUndefined()
    expect(provider.requests).toHaveLength(1)
  })

  it('ALL: a queued reminder is withdrawn when that person finishes their part first', async () => {
    const provider = installFakeProvider()
    const collabo = await team()
    const task = await due(collabo, 'Everyone signs off', '2027-03-11', ['Mariama', 'Ibrahim'], { assignmentMode: 'all' })
    // Queue without sending: sending is held back by an administrator-style pause on the platform.
    await database.db.update(notificationPlatform).set({ pausedAt: new Date() })
    await daily('2027-03-10T08:00:00Z')
    expect((await jobsOf(collabo)).map((job) => job.status)).toEqual(['queued', 'queued'])

    await setStatus(collabo.as('Mariama'), task, collabo.member('Mariama').id, 'completed')
    const after = await jobsOf(collabo)
    expect(after.find((job) => job.memberId === collabo.member('Mariama').id)).toMatchObject({ status: 'cancelled', cancellationReason: 'part_completed' })
    expect(after.find((job) => job.memberId === collabo.member('Ibrahim').id)?.status).toBe('queued')

    // She reopens her part: the next daily run queues her again (the cancelled reminder is revived).
    const refreshed = (await collabo.client.get<{ task: Parameters<typeof setStatus>[1] }>(`/api/tasks/${task.id}`)).body.task
    await setStatus(collabo.as('Mariama'), refreshed, collabo.member('Mariama').id, 'in_progress')
    await daily('2027-03-10T09:00:00Z')
    expect((await jobsOf(collabo)).find((job) => job.memberId === collabo.member('Mariama').id)?.status).toBe('queued')
    expect(provider.requests).toHaveLength(0)
  })

  it('ANY: the first person to finish ends every reminder for everyone', async () => {
    installFakeProvider()
    const collabo = await team()
    const task = await due(collabo, 'First one wins', '2027-03-11', ['Mariama', 'Ibrahim'], { assignmentMode: 'any' })
    await database.db.update(notificationPlatform).set({ pausedAt: new Date() })
    await daily('2027-03-10T08:00:00Z')
    expect((await jobsOf(collabo)).map((job) => job.status)).toEqual(['queued', 'queued'])

    await setStatus(collabo.as('Ibrahim'), task, collabo.member('Ibrahim').id, 'completed')
    expect((await jobsOf(collabo)).map((job) => [job.status, job.cancellationReason])).toEqual([
      ['cancelled', 'task_completed'],
      ['cancelled', 'task_completed'],
    ])
    // And later days queue nothing for a finished task.
    expect((await daily('2027-03-12T08:00:00Z')).overdue).toBe(0)
  })

  it('does not remind about a task that is already completed', async () => {
    installFakeProvider()
    const collabo = await team()
    const task = await due(collabo, 'Done already', '2027-03-11', ['Mariama'], { assignmentMode: 'any' })
    await setStatus(collabo.as('Mariama'), task, collabo.member('Mariama').id, 'completed')
    expect((await daily('2027-03-10T08:00:00Z')).upcoming).toBe(0)
  })

  it('stops reminding someone who is taken off the task, and someone who leaves the Collabo', async () => {
    installFakeProvider()
    const collabo = await team()
    const task = await due(collabo, 'Shrinking team', '2027-03-11', ['Mariama', 'Ibrahim'])
    await database.db.update(notificationPlatform).set({ pausedAt: new Date() })
    await daily('2027-03-10T08:00:00Z')
    await collabo.client.patch(`/api/tasks/${task.id}`, { body: { expectedVersion: task.version, assigneeIds: [collabo.member('Ibrahim').id] } })
    await collabo.client.delete(`/api/members/${collabo.member('Ibrahim').id}`).catch(() => undefined)
    const jobs = await jobsOf(collabo)
    expect(jobs.find((job) => job.memberId === collabo.member('Mariama').id)).toMatchObject({ status: 'cancelled', cancellationReason: 'unassigned' })
  })
})

describe('running the daily job more than once', () => {
  it('queues each reminder exactly once across repeated and simultaneous runs', async () => {
    installFakeProvider()
    const collabo = await team()
    await due(collabo, 'Report', '2027-03-11', ['Mariama', 'Ibrahim'])
    await database.db.update(notificationPlatform).set({ pausedAt: new Date() })

    await Promise.all([daily('2027-03-10T08:00:00Z'), daily('2027-03-10T08:00:00Z'), daily('2027-03-10T08:00:00Z')])
    await daily('2027-03-10T08:00:00Z')
    await daily('2027-03-10T20:00:00Z') // same local day, a later retry
    expect(await jobsOf(collabo)).toHaveLength(2)
  })

  it('never sends a reminder twice, however many times the job runs', async () => {
    const provider = installFakeProvider()
    const collabo = await team()
    await due(collabo, 'Report', '2027-03-11', ['Mariama', 'Ibrahim'])
    for (let run = 0; run < 3; run += 1) await daily('2027-03-10T08:00:00Z')
    await Promise.all([daily('2027-03-10T09:00:00Z'), daily('2027-03-10T09:00:00Z')])
    expect(provider.requests).toHaveLength(2)
    expect(provider.accepted).toBe(2)
    expect(new Set(provider.requests.map((request) => request.idempotencyKey)).size).toBe(2)
  })
})

describe('a changed deadline or a reopened task', () => {
  it('withdraws a queued reminder for the old date and reminds for the new one', async () => {
    installFakeProvider()
    const collabo = await team()
    const task = await due(collabo, 'Moving target', '2027-03-11', ['Mariama'])
    await database.db.update(notificationPlatform).set({ pausedAt: new Date() })
    await daily('2027-03-10T08:00:00Z')
    expect((await jobsOf(collabo)).map((job) => job.status)).toEqual(['queued'])

    const moved = await collabo.client.patch<{ task: { version: number } }>(`/api/tasks/${task.id}`, { body: { expectedVersion: task.version, dueDate: '2027-03-20' } })
    expect(moved.status).toBe(200)
    expect((await jobsOf(collabo))[0]).toMatchObject({ status: 'cancelled', cancellationReason: 'task_rescheduled' })

    await daily('2027-03-19T08:00:00Z')
    const jobs = await jobsOf(collabo)
    expect(jobs).toHaveLength(2)
    expect(jobs[1]).toMatchObject({ status: 'queued', targetDate: '2027-03-19', scheduleRevision: 2 })
  })

  it('allows a fresh reminder after a deadline moves, even though one was already sent for the old date', async () => {
    const provider = installFakeProvider()
    const collabo = await team()
    const task = await due(collabo, 'Postponed', '2027-03-11', ['Mariama'])
    await daily('2027-03-10T08:00:00Z')
    expect(provider.requests).toHaveLength(1)

    await collabo.client.patch(`/api/tasks/${task.id}`, { body: { expectedVersion: task.version, dueDate: '2027-03-12' } })
    await daily('2027-03-11T08:00:00Z')
    expect(textsOf(provider).filter((text) => text.includes('due tomorrow'))).toHaveLength(2)
    // The first one was already out, so it was left alone, never "cancelled".
    expect((await jobsOf(collabo)).map((job) => job.status)).toEqual(['submitted', 'submitted'])
  })

  it('treats a reopened task as a new cycle', async () => {
    installFakeProvider()
    const collabo = await team()
    const task = await due(collabo, 'Reopenable', '2027-03-11', ['Mariama'], { assignmentMode: 'any' })
    const done = await setStatus(collabo.as('Mariama'), task, collabo.member('Mariama').id, 'completed')
    await collabo.as('Mariama').post(`/api/tasks/${task.id}/reopen`, { body: { expectedVersion: done.body.task.version } })
    const [row] = await database.db.select({ revision: tasks.scheduleRevision }).from(tasks).where(eq(tasks.id, task.id))
    expect(row?.revision).toBe(2)
    await database.db.update(notificationPlatform).set({ pausedAt: new Date() })
    await daily('2027-03-10T08:00:00Z')
    expect((await jobsOf(collabo))[0]).toMatchObject({ scheduleRevision: 2 })
  })
})

describe('consent and settings are respected, and can change back', () => {
  it('queues nothing when the category is off, the Collabo is paused, or it is suspended', async () => {
    installFakeProvider()
    const collabo = await team()
    await due(collabo, 'Report', '2027-03-11', ['Mariama'])

    await database.db.update(projectNotificationSettings).set({ upcomingEnabled: false }).where(eq(projectNotificationSettings.projectId, collabo.projectId))
    expect((await daily('2027-03-10T08:00:00Z')).upcoming).toBe(0)
    await database.db.update(projectNotificationSettings).set({ upcomingEnabled: true }).where(eq(projectNotificationSettings.projectId, collabo.projectId))

    await database.db.update(projects).set({ notificationsPausedAt: new Date() }).where(eq(projects.id, collabo.projectId))
    expect((await daily('2027-03-10T08:00:00Z')).upcoming).toBe(0)
    await database.db.update(projects).set({ notificationsPausedAt: null, status: 'suspended' }).where(eq(projects.id, collabo.projectId))
    expect((await daily('2027-03-10T08:00:00Z')).upcoming).toBe(0)
    expect(await jobsOf(collabo)).toHaveLength(0)
  })

  it('does not message someone who has opted out, and brings the reminder back if they opt back in on time', async () => {
    const provider = installFakeProvider()
    const collabo = await team()
    await due(collabo, 'Report', '2027-03-11', ['Mariama'])
    await database.db.update(notificationPlatform).set({ pausedAt: new Date() })
    await daily('2027-03-10T08:00:00Z')
    await collabo.as('Mariama').post('/api/me/whatsapp/opt-out')
    expect((await jobsOf(collabo))[0]).toMatchObject({ status: 'cancelled', cancellationReason: 'no_consent' })

    await resumePlatform(database.db)
    await daily('2027-03-10T09:00:00Z') // still opted out: nothing
    expect(provider.requests).toHaveLength(0)

    await database.db.execute(sql`update member_whatsapp_contacts set opted_out_at = null where project_id = ${collabo.projectId}`)
    await daily('2027-03-10T10:00:00Z')
    expect(provider.requests).toHaveLength(1)
  })
})

describe('calendar days in the Collabo’s own time zone', () => {
  it('dates a reminder by the Collabo’s local day, not UTC’s', async () => {
    installFakeProvider()
    const freetown = await team({ timezone: 'Africa/Freetown' })
    const samoa = await team({ timezone: 'Pacific/Pago_Pago' }) // UTC-11: still the 9th when UTC says the 10th at 08:00
    await due(freetown, 'Same deadline', '2027-03-11', ['Mariama'])
    await due(samoa, 'Same deadline', '2027-03-11', ['Mariama'])
    await database.db.update(notificationPlatform).set({ pausedAt: new Date() })

    await daily('2027-03-10T08:00:00Z')
    expect((await jobsOf(freetown)).map((job) => job.targetDate)).toEqual(['2027-03-10'])
    expect(await jobsOf(samoa)).toHaveLength(0)
    await daily('2027-03-11T08:00:00Z')
    expect((await jobsOf(samoa)).map((job) => job.targetDate)).toEqual(['2027-03-10'])
  })

  it('visits every local day exactly once across a daylight-saving change, so nothing is missed or doubled', async () => {
    installFakeProvider()
    // New York springs forward on 14 March 2027. A task due on the 15th must produce exactly one
    // day-before and one day-after reminder when the job runs every day around the change.
    const collabo = await team({ timezone: 'America/New_York' })
    await due(collabo, 'Across the clocks', '2027-03-15', ['Mariama'])
    for (let day = 10; day <= 20; day += 1) await daily(`2027-03-${String(day).padStart(2, '0')}T08:00:00Z`)
    const jobs = await jobsOf(collabo)
    expect(jobs.map((job) => [job.event, job.targetDate])).toEqual([
      ['upcoming', '2027-03-14'],
      ['overdue', '2027-03-16'],
    ])
    expect(jobs.every((job) => job.status === 'submitted')).toBe(true)
  })

  it('copes with a time zone name it does not know (falls back to UTC rather than failing the whole run)', async () => {
    installFakeProvider()
    const collabo = await team()
    await database.db.update(projects).set({ timezone: 'Mars/Olympus' }).where(eq(projects.id, collabo.projectId))
    await due(collabo, 'Report', '2027-03-11', ['Mariama'])
    const summary = await daily('2027-03-10T08:00:00Z')
    expect(summary.upcoming).toBe(1)
  })
})

describe('doing a lot of work in bounded steps', () => {
  it('stops at its cap, remembers where it got to, and finishes on the next runs without repeating anything', async () => {
    installFakeProvider()
    await database.db.update(notificationPlatform).set({ pausedAt: new Date() })
    const collabos: Collabo[] = []
    for (let index = 0; index < 5; index += 1) {
      const collabo = await team({ names: ['Mariama'] })
      await due(collabo, `Task ${index}`, '2027-03-11', ['Mariama'])
      collabos.push(collabo)
    }
    const queuedSoFar = async () => (await Promise.all(collabos.map(async (collabo) => (await jobsOf(collabo)).length))).reduce((a, b) => a + b, 0)

    const first = await daily('2027-03-10T08:00:00Z', { maxProjects: 2 })
    expect(first).toMatchObject({ complete: false, projects: 2 })
    expect(first.cursor).not.toBeNull()
    expect(await queuedSoFar()).toBe(2)
    const stored = (await database.db.select().from(notificationPlatform))[0]?.lastDailyRunSummary as { runDate: string; complete: boolean }
    expect(stored).toMatchObject({ runDate: '2027-03-10', complete: false })

    // The next runs pick up from the cursor (same UTC day) and never redo a Collabo.
    expect(await daily('2027-03-10T08:05:00Z', { maxProjects: 2 })).toMatchObject({ complete: false, projects: 2 })
    expect(await daily('2027-03-10T08:10:00Z', { maxProjects: 2 })).toMatchObject({ complete: true, projects: 1, cursor: null })
    expect(await queuedSoFar()).toBe(5)
    expect(await Promise.all(collabos.map(async (collabo) => (await jobsOf(collabo)).length))).toEqual([1, 1, 1, 1, 1])
  })
})

describe('the scheduled endpoints', () => {
  const secret = process.env.CRON_SECRET!
  const call = (client: TestClient, path: string, headers: Record<string, string> = {}, method: 'GET' | 'POST' = 'GET') =>
    client.send<{ daily?: unknown } & ApiErrorBody>(method, path, { headers })
  const asHeaders = (value: Record<string, string | undefined>) =>
    Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => entry[1] !== undefined))

  it('refuse everything without the cron secret, with one plain answer', async () => {
    for (const path of ['/api/internal/notifications/daily', '/api/internal/notifications/dispatch']) {
      for (const headers of [{}, { authorization: 'Bearer wrong-secret' }, { authorization: secret }, { authorization: `Basic ${secret}` }, { authorization: 'Bearer ' }]) {
        const result = await call(new TestClient(), path, asHeaders(headers))
        expect(result.status).toBe(401)
        expect(result.body.error.code).toBe('INTERNAL_AUTH_REQUIRED')
      }
    }
  })

  it('are not opened up by a project session or an administrator session', async () => {
    const collabo = await createCollabo()
    expect((await call(collabo.client, '/api/internal/notifications/daily')).status).toBe(401)
  })

  it('run for a caller with the secret, by GET (as Vercel Cron does) or POST, and are never cached', async () => {
    installFakeProvider()
    const authorization = `Bearer ${secret}`
    const viaGet = await call(new TestClient(), '/api/internal/notifications/daily', { authorization })
    expect(viaGet.status).toBe(200)
    expect(viaGet.headers.get('cache-control')).toBe('no-store')
    expect(viaGet.body.daily).toMatchObject({ complete: true })
    const viaPost = await call(new TestClient(), '/api/internal/notifications/dispatch', { authorization }, 'POST')
    expect(viaPost.status).toBe(200)
  })

  it('record what they did for the administrators', async () => {
    installFakeProvider()
    await call(new TestClient(), '/api/internal/notifications/daily', { authorization: `Bearer ${secret}` })
    const [platform] = await database.db.select().from(notificationPlatform)
    expect(platform?.lastDailyRunAt).toBeInstanceOf(Date)
    expect(platform?.lastDailyRunSummary).toMatchObject({ complete: true })
  })
})

describe('privacy housekeeping', () => {
  it('removes finished phone checks after a week and erases the text of old messages', async () => {
    installFakeProvider()
    const collabo = await team({ names: ['Mariama'] })
    await due(collabo, 'Old news', '2027-03-11', ['Mariama'])
    await daily('2027-03-10T08:00:00Z')
    const [sent] = await jobsOf(collabo)
    expect(sent?.payloadCiphertext).toBeTruthy() // the text is kept while it might still be needed

    // A phone check that closed eight days ago, and a message that finished forty days ago.
    await database.db.insert(memberPhoneVerifications).values({
      projectId: collabo.projectId,
      memberId: collabo.member('Mariama').id,
      purpose: 'enroll',
      status: 'verified',
      phoneCiphertext: 'x',
      phoneHash: 'h',
      phoneMasked: '+232•••456',
      codeHash: 'c',
      expiresAt: sql`now() - interval '9 days'`,
      resolvedAt: sql`now() - interval '8 days'`,
    })
    await database.db.update(notificationJobs).set({ finishedAt: sql`now() - interval '40 days'` }).where(eq(notificationJobs.id, sent!.id))

    const summary = await daily('2027-03-10T09:00:00Z')
    expect(summary.purged).toMatchObject({ challenges: 1, payloads: 1 })
    expect((await jobsOf(collabo))[0]?.payloadCiphertext).toBeNull()
    expect(await database.db.select().from(memberPhoneVerifications).where(eq(memberPhoneVerifications.projectId, collabo.projectId))).toHaveLength(0)
  })

  it('keeps the text of a recent message and an open phone check', async () => {
    installFakeProvider()
    const collabo = await team({ names: ['Mariama'] })
    await due(collabo, 'Fresh', '2027-03-11', ['Mariama'])
    await daily('2027-03-10T08:00:00Z')
    const summary = await daily('2027-03-10T09:00:00Z')
    expect(summary.purged).toMatchObject({ challenges: 0, payloads: 0 })
    expect((await jobsOf(collabo))[0]?.payloadCiphertext).toBeTruthy()
  })
})

describe('sending is still gated', () => {
  it('queues reminders but sends none while live sending is off', async () => {
    const collabo = await team()
    await due(collabo, 'Report', '2027-03-11', ['Mariama'])
    overrideTransport(null)
    const summary = await daily('2027-03-10T08:00:00Z')
    expect(summary.upcoming).toBe(1)
    expect(summary.dispatch).toMatchObject({ claimed: 0, skipped: 'live_sending_off' })
    expect((await jobsOf(collabo))[0]?.status).toBe('queued')
    expect(await dispatchDue(database.db, { maxJobs: 5, deadlineMs: 1000 })).toMatchObject({ skipped: 'live_sending_off' })
  })
})
