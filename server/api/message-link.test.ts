import { randomUUID } from 'node:crypto'
import { eq, inArray, sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getNotificationOverview } from '../admin/notifications.js'
import { notificationJobs, projects } from '../db/schema.js'
import { resetEnvCache } from '../env.js'
import { runDaily } from '../notifications/daily.js'
import { dispatchDue, providerKey } from '../notifications/dispatch.js'
import { resumePlatform } from '../notifications/platform.js'
import { sealPayload } from '../security/contact-crypto.js'
import { buildWhatsappText } from '../ziph/payload.js'
import { createCollabo, createTask, type Collabo } from '../test/client.js'
import { seedContact, startVerification, whatsappOf } from '../test/contacts.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'
import { getProof, withProof } from '../test/owner.js'
import { installFakeProvider, outcomes, type FakeProvider } from '../test/provider.js'

/**
 * V3.1: every message Collabo sends ends with the website's address, applied before the body is
 * frozen, never changing a body that was already attempted, and never holding up task management.
 */
const SITE = 'https://collabo.test' // from server/test/setup-env.ts

let database: TestDatabase
beforeAll(async () => {
  database = await createTestDatabase()
})
afterAll(() => database.close())

const savedEnv = process.env.APP_BASE_URL
const setSite = (value: string | undefined) => {
  if (value === undefined) delete process.env.APP_BASE_URL
  else process.env.APP_BASE_URL = value
  resetEnvCache()
}
afterEach(() => {
  setSite(savedEnv)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

// Dispatching is global (a worker takes whatever is due), so every test starts from an empty queue.
beforeEach(async () => {
  await database.db
    .update(notificationJobs)
    .set({ status: 'cancelled', cancellationReason: 'test_cleanup', leaseToken: null, leaseExpiresAt: null })
    .where(sql`${notificationJobs.status} in ('queued', 'leased') and ${notificationJobs.maybeSent} = false`)
  await database.db
    .update(notificationJobs)
    .set({ status: 'uncertain', leaseToken: null, leaseExpiresAt: null })
    .where(inArray(notificationJobs.status, ['queued', 'leased']))
  await resumePlatform(database.db)
})

const dispatch = (max = 20) => dispatchDue(database.db, { maxJobs: max, deadlineMs: 10_000 })
const jobsOf = (team: Pick<Collabo, 'projectId'>) =>
  database.db.select().from(notificationJobs).where(eq(notificationJobs.projectId, team.projectId)).orderBy(notificationJobs.createdAt, notificationJobs.id)
const makeDue = (projectId: string) =>
  database.db.update(notificationJobs).set({ nextAttemptAt: sql`now() - interval '1 second'` }).where(eq(notificationJobs.projectId, projectId))
const textsOf = (provider: FakeProvider) => provider.requests.map((_, index) => provider.textOf(index))

async function team(options: { owner?: boolean } = {}) {
  const collabo = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
  const phones: Record<string, string> = {
    Mariama: await seedContact(database.db, collabo, 'Mariama'),
    Ibrahim: await seedContact(database.db, collabo, 'Ibrahim'),
  }
  if (options.owner) phones.Alhaji = await seedContact(database.db, collabo, 'Alhaji')
  return { collabo, phones }
}
const assign = (collabo: Collabo, title: string, names: string[], extra: Record<string, unknown> = {}) =>
  createTask(collabo.client, { title, assigneeIds: names.map((name) => collabo.member(name).id), ...extra })

/** The footer, exactly once, last, with the address alone on its line, and nothing else that looks like a link. */
function expectFooter(text: string, site = SITE) {
  expect(text.endsWith(`\n\nVisit Collabo:\n${site}`)).toBe(true)
  expect(text.split('Visit Collabo:')).toHaveLength(2)
  expect(text.split(site)).toHaveLength(2)
  expect(text.split('\n').filter((line) => line === site)).toHaveLength(1)
  expect(text.match(/https?:\/\/\S+/g)).toEqual([site])
  expect(Buffer.byteLength(text)).toBeLessThan(4096)
}

describe('every kind of message ends with the website address', () => {
  it('assignments, including someone added to an existing task', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team()
    const task = await assign(collabo, 'Review the dashboard', ['Mariama'], { dueDate: '2027-01-05' })
    await dispatch()
    await collabo.client.patch(`/api/tasks/${task.id}`, {
      body: { expectedVersion: task.version, assigneeIds: [collabo.member('Mariama').id, collabo.member('Ibrahim').id] },
    })
    await dispatch()

    const texts = textsOf(provider)
    expect(texts).toHaveLength(2) // Mariama on creation, Ibrahim when added: nobody twice
    for (const text of texts) {
      // What the message says is exactly what it said before V3.1...
      expect(text.startsWith('Collabo · Test Collabo\nYou’ve been assigned a task: “Review the dashboard”')).toBe(true)
      // ...plus the way back.
      expectFooter(text)
    }
    expect(texts[0]).toContain('due Tue 5 Jan')
  })

  it('whole-task completion', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team({ owner: true })
    await collabo.client.patch('/api/project/notification-settings', { body: { completion: true }, ...withProof(await getProof(collabo, 'settings.update')) })
    const task = await assign(collabo, 'Ship it', ['Mariama'], { assignmentMode: 'any' })
    await collabo.as('Mariama').put(`/api/tasks/${task.id}/assignees/${collabo.member('Mariama').id}/status`, {
      body: { status: 'completed', expectedAssigneeVersion: task.assignees[0]!.version },
    })
    await dispatch()

    const done = textsOf(provider).filter((text) => text.includes('has been completed'))
    expect(done).toHaveLength(1)
    expect(done[0]!.startsWith('Collabo · Test Collabo\nDone: “Ship it” has been completed.')).toBe(true)
    expectFooter(done[0]!)
  })

  it('the day-before and the overdue reminders', async () => {
    const provider = installFakeProvider()
    // Reminders look at every Collabo's dates, so keep earlier test Collabos out of this run.
    await database.db.update(projects).set({ notificationsPausedAt: new Date() }).where(sql`${projects.notificationsPausedAt} is null`)
    const { collabo } = await team()
    await database.db.update(projects).set({ notificationsPausedAt: null }).where(eq(projects.id, collabo.projectId))
    await database.db.execute(sql`insert into project_notification_settings (project_id, assignment_enabled) values (${collabo.projectId}, false) on conflict (project_id) do update set assignment_enabled = false`)
    await assign(collabo, 'Quarterly report', ['Mariama'], { dueDate: '2027-03-11' })

    const day = async (iso: string) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date(iso))
      try {
        await runDaily(database.db, { now: new Date(iso), deadlineMs: 20_000 })
      } finally {
        vi.useRealTimers()
      }
    }
    await day('2027-03-10T08:00:00Z') // due tomorrow
    await day('2027-03-12T08:00:00Z') // yesterday was the due date

    const texts = textsOf(provider)
    const upcoming = texts.filter((text) => text.includes('is due tomorrow'))
    const overdue = texts.filter((text) => text.includes('Overdue:'))
    expect(upcoming).toHaveLength(1)
    expect(overdue).toHaveLength(1)
    for (const text of [...upcoming, ...overdue]) {
      expect(text.startsWith('Collabo · Test Collabo\n')).toBe(true)
      expect(text).toContain('Quarterly report')
      expectFooter(text)
    }
  })

  it('the verification code, which still reads (and parses) as it did', async () => {
    const provider = installFakeProvider()
    const collabo = await createCollabo({ memberNames: ['Mariama'] })
    const phone = '+23276555101'
    const started = await startVerification(collabo.as('Mariama'), phone)
    expect(started.status).toBe(200)
    expect(started.body.verification.delivery).toBe('sent')

    const text = provider.textOf(0)
    expect(text).toMatch(/^Your Collabo verification code is \d{6}\. It expires in 10 minutes\. If you didn’t ask for it, ignore this message\./)
    expectFooter(text)
    // The code is still found where the tests (and a person) look for it, and it appears once.
    const code = provider.lastCodeTo(phone)!
    expect(code).toMatch(/^\d{6}$/)
    expect(text.split(code)).toHaveLength(2)
  })

  it('and the same message to the same person is the same message every time (stable bytes)', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team()
    await assign(collabo, 'Same words', ['Mariama'])
    await assign(collabo, 'Same words', ['Ibrahim'])
    await dispatch()
    const [first, second] = textsOf(provider)
    expect(first).toBe(second)
  })
})

describe('what the link may and may not contain', () => {
  it('is exactly the configured website: no code, no PIN, no token, no path, no query', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team()
    const task = await assign(collabo, 'Secrets stay secret', ['Mariama'], { description: 'PRIVATE NOTES' })
    await dispatch()
    const started = await startVerification(collabo.as('Ibrahim'), '+23276555202')
    expect(started.status).toBe(200)

    for (const text of textsOf(provider)) {
      const link = text.match(/https?:\/\/\S+/g)!
      expect(link).toEqual([SITE])
      expect(new URL(link[0]!)).toMatchObject({ pathname: '/', search: '', hash: '', username: '', password: '' })
      for (const secret of [collabo.code, collabo.ownerSecret, 'PRIVATE NOTES', task.id, collabo.projectId, collabo.client.sessionCookie ?? 'no-cookie']) {
        expect(text).not.toContain(secret)
      }
      // The access code's shape (XXXX-XXXX-XXXX) never appears anywhere in a message.
      expect(text).not.toMatch(/\b[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}\b/)
    }
  })

  it('is whatever this deployment is configured with, not a built-in address', async () => {
    setSite('https://app.example.org/') // a trailing slash is forgiven
    const provider = installFakeProvider()
    const { collabo } = await team()
    await assign(collabo, 'Elsewhere', ['Mariama'])
    await dispatch()
    expectFooter(provider.textOf(0), 'https://app.example.org')
    expect(provider.textOf(0)).not.toContain('collabo.test')
  })
})

describe('a message that was already attempted is never rewritten', () => {
  it('a retry sends the same bytes under the same key, even if the configured address changes in between', async () => {
    const provider = installFakeProvider()
    provider.script.push(outcomes.retry('SERVICE_UNAVAILABLE', 503))
    const { collabo } = await team()
    await assign(collabo, 'Retry me', ['Mariama'])
    await dispatch()
    expect(provider.requests).toHaveLength(1)

    setSite('https://moved.example.org') // the website moves; the message already promised in flight does not
    await makeDue(collabo.projectId)
    await dispatch()

    expect(provider.requests).toHaveLength(2)
    expect(provider.requests[1]!.body).toBe(provider.requests[0]!.body)
    expect(provider.requests[1]!.idempotencyKey).toBe(provider.requests[0]!.idempotencyKey)
    expectFooter(provider.textOf(1), SITE)
    expect(provider.accepted).toBe(1)
    const [job] = await jobsOf(collabo)
    expect(job).toMatchObject({ status: 'submitted', attempts: 2 })
  })

  it('a message frozen by V3, without the footer, goes out exactly as it was frozen; new ones get the footer', async () => {
    const provider = installFakeProvider()
    const collabo = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
    await seedContact(database.db, collabo, 'Mariama')
    await assign(collabo, 'Brand new', ['Mariama']) // a message V3.1 composes itself
    // Ibrahim is assigned before he has a number, so no message is queued for him by the app...
    const old = await assign(collabo, 'Frozen before V3.1', ['Ibrahim'])
    const ibrahim = await seedContact(database.db, collabo, 'Ibrahim')

    // ...and here is the job V3 had already frozen and attempted for him (it may or may not have gone out).
    const id = randomUUID()
    const legacyBody = buildWhatsappText({ to: ibrahim, text: 'Collabo · Test Collabo\nYou’ve been assigned a task: “Frozen before V3.1”.' }).body
    expect(JSON.parse(legacyBody).text).not.toContain('Visit Collabo')
    await database.db.insert(notificationJobs).values({
      id,
      projectId: collabo.projectId,
      memberId: collabo.member('Ibrahim').id,
      taskId: old.id,
      event: 'assignment',
      dedupeKey: `legacy:${id}`,
      status: 'queued',
      attempts: 1,
      maybeSent: true,
      payloadCiphertext: sealPayload(legacyBody, id),
      payloadHash: 'legacy',
      payloadFrozenAt: new Date(),
      destinationMasked: '+232•••',
      expiresAt: new Date(Date.now() + 3_600_000),
      nextAttemptAt: new Date(Date.now() - 1_000),
    })
    await dispatch()

    expect(provider.requests).toHaveLength(2)
    // The old one: byte for byte what was frozen, under its original key. No footer was added.
    const resent = provider.requests.find((request) => request.idempotencyKey === providerKey(id))!
    expect(resent.body).toBe(legacyBody)
    expect(JSON.parse(resent.body).text).not.toContain('Visit Collabo')
    const [row] = await database.db.select().from(notificationJobs).where(eq(notificationJobs.id, id))
    expect(row).toMatchObject({ status: 'submitted', payloadHash: 'legacy' }) // nothing about the stored job was touched
    // The new one, in the same run, has the footer.
    const fresh = provider.requests.find((request) => request.idempotencyKey !== providerKey(id))!
    expectFooter((JSON.parse(fresh.body) as { text: string }).text)
  })

  it('a message that was already delivered is not sent again just because it had no link', async () => {
    const provider = installFakeProvider()
    const { collabo, phones } = await team()
    const task = await assign(collabo, 'Delivered long ago', ['Mariama'])
    await database.db.delete(notificationJobs).where(eq(notificationJobs.taskId, task.id))
    const id = randomUUID()
    const legacyBody = buildWhatsappText({ to: phones.Mariama!, text: 'Collabo · Test Collabo\nYou’ve been assigned a task: “Delivered long ago”.' }).body
    await database.db.insert(notificationJobs).values({
      id,
      projectId: collabo.projectId,
      memberId: collabo.member('Mariama').id,
      taskId: task.id,
      event: 'assignment',
      dedupeKey: `legacy:${id}`,
      status: 'submitted',
      attempts: 1,
      maybeSent: true,
      providerStatus: 'delivered',
      providerMessageId: '00000000-0000-4000-8000-0000000000aa',
      payloadCiphertext: sealPayload(legacyBody, id),
      payloadHash: 'legacy',
      payloadFrozenAt: new Date(),
      destinationMasked: '+232•••',
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    await dispatch()
    expect(provider.requests).toHaveLength(0)
    const [row] = await database.db.select().from(notificationJobs).where(eq(notificationJobs.id, id))
    expect(row).toMatchObject({ status: 'submitted', payloadHash: 'legacy', attempts: 1 })
  })

  it('the database itself refuses to change a frozen body', async () => {
    installFakeProvider()
    const { collabo } = await team()
    await assign(collabo, 'Frozen', ['Mariama'])
    await dispatch()
    const [job] = await jobsOf(collabo)
    await expect(database.db.update(notificationJobs).set({ payloadCiphertext: sealPayload('{"text":"changed"}', job!.id) }).where(eq(notificationJobs.id, job!.id))).rejects.toThrow()
  })
})

describe('without a usable website address nothing is sent, and nothing else is affected', () => {
  const taskWork = async (collabo: Collabo) => {
    const created = await assign(collabo, 'Still works', ['Mariama'])
    const edited = await collabo.client.patch<{ task: { version: number } }>(`/api/tasks/${created.id}`, { body: { expectedVersion: created.version, title: 'Still works (edited)' } })
    expect(edited.status).toBe(200)
    const finished = await collabo.as('Mariama').put(`/api/tasks/${created.id}/assignees/${collabo.member('Mariama').id}/status`, {
      body: { status: 'completed', expectedAssigneeVersion: created.assignees[0]!.version },
    })
    expect(finished.status).toBe(200)
    expect((await collabo.client.post('/api/members', { body: { name: 'Newcomer' } })).status).toBe(201)
  }

  it('missing: tasks, edits and completions work; messages wait, intact; the admin is told; setting it sends them', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team()
    setSite(undefined)

    await taskWork(collabo)
    await assign(collabo, 'Waiting for a link', ['Mariama']) // still open, so its message is still wanted
    expect(await dispatch()).toMatchObject({ claimed: 0, skipped: 'app_url_missing' })
    expect(provider.requests).toHaveLength(0)
    const waiting = (await jobsOf(collabo)).filter((job) => job.status === 'queued')
    expect(waiting.length).toBeGreaterThan(0)
    expect(waiting.every((job) => job.payloadCiphertext === null && job.attempts === 0)).toBe(true) // not frozen, not spent

    const overview = await getNotificationOverview(database.db)
    expect(overview.config.appUrl).toEqual({ status: 'missing', host: null })

    setSite(SITE)
    expect((await getNotificationOverview(database.db)).config.appUrl).toEqual({ status: 'ok', host: 'collabo.test' })
    await dispatch()
    expect(provider.requests.length).toBeGreaterThan(0)
    for (const text of textsOf(provider)) expectFooter(text)
  })

  it.each([
    ['with a path', 'https://collabo.test/app'],
    ['with a code in a query', 'https://collabo.test/?code=K7QM-2XPA-9WTH'],
    ['with a password', 'https://admin:hunter2@collabo.test'],
    ['that is not an address', 'collabo'],
  ])('unusable (%s): ignored, reported as invalid, and never put in a message', async (_name, value) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const provider = installFakeProvider()
    const { collabo } = await team()
    setSite(value)

    await taskWork(collabo)
    expect(await dispatch()).toMatchObject({ claimed: 0, skipped: 'app_url_invalid' })
    expect(provider.requests).toHaveLength(0)
    const overview = await getNotificationOverview(database.db)
    expect(overview.config.appUrl).toEqual({ status: 'invalid', host: null })
    expect(overview.config.ignoredSettings).toContain('APP_BASE_URL')
    // The bad value is never echoed back.
    expect(JSON.stringify(overview)).not.toContain('hunter2')
    expect(JSON.stringify(overview)).not.toContain('K7QM')
  })

  it('a local address is fine for rehearsal but is refused for live sending', async () => {
    const provider = installFakeProvider() // a live transport
    const { collabo } = await team()
    setSite('http://localhost:5173')
    await assign(collabo, 'Local', ['Mariama'])
    expect(await dispatch()).toMatchObject({ claimed: 0, skipped: 'app_url_insecure' })
    expect(provider.requests).toHaveLength(0)
    expect((await getNotificationOverview(database.db)).config.appUrl).toEqual({ status: 'insecure', host: null })
  })

  it('verification codes are unavailable too (not half-sent), and start nothing', async () => {
    const provider = installFakeProvider()
    const collabo = await createCollabo({ memberNames: ['Mariama'] })
    setSite(undefined)

    expect(await whatsappOf(collabo.as('Mariama'))).toMatchObject({ available: false, unavailableReason: 'misconfigured' })
    const started = await startVerification(collabo.as('Mariama'), '+23276555303')
    expect(started.status).toBe(503)
    expect(provider.requests).toHaveLength(0)
    expect(await jobsOf(collabo)).toHaveLength(0)

    setSite(SITE)
    expect((await whatsappOf(collabo.as('Mariama'))).available).toBe(true)
  })

  it('a provider that fails (or blows up) does not stop anyone from managing tasks', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const provider = installFakeProvider()
    provider.script.push(
      () => {
        throw new Error('the provider fell over')
      },
      outcomes.retry('SERVICE_UNAVAILABLE', 503),
    )
    const { collabo } = await team()
    await taskWork(collabo)
    await dispatch()
    await dispatch()
    // And the ordinary API is as healthy as ever.
    expect((await collabo.client.get('/api/tasks')).status).toBe(200)
    expect((await assign(collabo, 'After the failure', ['Ibrahim'])).title).toBe('After the failure')
  })
})
