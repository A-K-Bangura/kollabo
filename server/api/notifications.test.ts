import { eq, inArray, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ApiErrorBody } from '../../shared/errors.js'
import { notificationAttempts, notificationJobs, notificationPlatform } from '../db/schema.js'
import { dispatchDue, reconcileStatuses } from '../notifications/dispatch.js'
import { discardBackgroundWork, setBackgroundRunner } from '../notifications/outbox.js'
import { pausePlatform, resumePlatform } from '../notifications/platform.js'
import { createCollabo, createTask, type Collabo } from '../test/client.js'
import { seedContact } from '../test/contacts.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'
import { getProof, withProof } from '../test/owner.js'
import { installFakeProvider, outcomes } from '../test/provider.js'
import { overrideTransport } from '../ziph/transport.js'

let database: TestDatabase
beforeAll(async () => {
  database = await createTestDatabase()
  await database.db.execute(sql`insert into admin_users (id, name, email) values ('a-1', 'Root', 'root@example.test') on conflict do nothing`)
})
afterAll(() => database.close())

// Dispatching is global by design (a worker takes whatever is due), so each test starts with an empty queue
// and a healthy provider, or it would be sending the previous test's leftovers.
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

const jobsOf = (team: Pick<Collabo, 'projectId'>) =>
  database.db.select().from(notificationJobs).where(eq(notificationJobs.projectId, team.projectId)).orderBy(notificationJobs.createdAt, notificationJobs.id)
const attemptsOf = (jobId: string) => database.db.select().from(notificationAttempts).where(eq(notificationAttempts.jobId, jobId)).orderBy(notificationAttempts.id)
const dispatch = (max = 20) => dispatchDue(database.db, { maxJobs: max, deadlineMs: 10_000 })
const makeDue = (projectId: string) =>
  database.db.update(notificationJobs).set({ nextAttemptAt: sql`now() - interval '1 second'` }).where(eq(notificationJobs.projectId, projectId))

/** A Collabo whose Mariama and Ibrahim have a verified number; Alhaji (owner) has none unless asked. */
async function team(options: { owner?: boolean; ibrahim?: boolean } = {}) {
  const collabo = await createCollabo({ memberNames: ['Mariama', 'Ibrahim', 'Sia'] })
  const phones: Record<string, string> = {}
  phones.Mariama = await seedContact(database.db, collabo, 'Mariama')
  if (options.ibrahim !== false) phones.Ibrahim = await seedContact(database.db, collabo, 'Ibrahim')
  if (options.owner) phones.Alhaji = await seedContact(database.db, collabo, 'Alhaji')
  return { collabo, phones }
}

const assign = (collabo: Collabo, title: string, names: string[], extra: Record<string, unknown> = {}) =>
  createTask(collabo.client, { title, assigneeIds: names.map((name) => collabo.member(name).id), ...extra })

describe('queueing an assignment message', () => {
  it('queues exactly one message per consenting new assignee, in the same transaction as the task', async () => {
    installFakeProvider()
    const { collabo } = await team()
    // Mariama and Ibrahim have consented; Sia has no number at all.
    const task = await assign(collabo, 'Prepare slides', ['Mariama', 'Ibrahim', 'Sia'])

    const jobs = await jobsOf(collabo)
    expect(jobs.map((job) => [job.event, job.status, job.memberId]).sort()).toEqual(
      [
        ['assignment', 'queued', collabo.member('Mariama').id],
        ['assignment', 'queued', collabo.member('Ibrahim').id],
      ].sort(),
    )
    expect(jobs.every((job) => job.taskId === task.id && job.maybeSent === false && job.payloadCiphertext === null)).toBe(true)
  })

  it('does not tell people who are not consenting, and does not catch up when they consent later', async () => {
    installFakeProvider()
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'First task', ['Ibrahim'])
    expect(await jobsOf(collabo)).toHaveLength(0)

    await seedContact(database.db, collabo, 'Ibrahim')
    expect(await jobsOf(collabo)).toHaveLength(0) // consenting later does not retro-notify
    await assign(collabo, 'Second task', ['Ibrahim'])
    expect(await jobsOf(collabo)).toHaveLength(1)
  })

  it('does not message someone who opted out', async () => {
    installFakeProvider()
    const collabo = await createCollabo({ memberNames: ['Mariama'] })
    await seedContact(database.db, collabo, 'Mariama', { optedOut: true })
    await assign(collabo, 'Anything', ['Mariama'])
    expect(await jobsOf(collabo)).toHaveLength(0)
  })

  it('tells only the people newly added, not those already on the task, and not for unrelated edits', async () => {
    installFakeProvider()
    const { collabo } = await team()
    const task = await assign(collabo, 'Slides', ['Mariama'])
    expect(await jobsOf(collabo)).toHaveLength(1)

    const edit = await collabo.client.patch<{ task: { version: number } }>(`/api/tasks/${task.id}`, {
      body: { expectedVersion: task.version, title: 'Slides (final)', description: 'More detail', priority: 'high' },
    })
    expect(edit.status).toBe(200)
    expect(await jobsOf(collabo)).toHaveLength(1)

    await collabo.client.patch(`/api/tasks/${task.id}`, {
      body: { expectedVersion: edit.body.task.version, assigneeIds: [collabo.member('Mariama').id, collabo.member('Ibrahim').id] },
    })
    const jobs = await jobsOf(collabo)
    expect(jobs.map((job) => job.memberId).sort()).toEqual([collabo.member('Mariama').id, collabo.member('Ibrahim').id].sort())
  })

  it('withdraws the message when the person is unassigned before it is sent, and a re-assignment is a new message', async () => {
    installFakeProvider()
    const { collabo } = await team()
    const task = await assign(collabo, 'Slides', ['Mariama', 'Ibrahim'])
    const remove = await collabo.client.patch<{ task: { version: number } }>(`/api/tasks/${task.id}`, {
      body: { expectedVersion: task.version, assigneeIds: [collabo.member('Ibrahim').id] },
    })
    let jobs = await jobsOf(collabo)
    expect(jobs.find((job) => job.memberId === collabo.member('Mariama').id)).toMatchObject({ status: 'cancelled', cancellationReason: 'unassigned' })
    expect(jobs.find((job) => job.memberId === collabo.member('Ibrahim').id)?.status).toBe('queued')

    await collabo.client.patch(`/api/tasks/${task.id}`, {
      body: { expectedVersion: remove.body.task.version, assigneeIds: [collabo.member('Ibrahim').id, collabo.member('Mariama').id] },
    })
    jobs = await jobsOf(collabo)
    expect(jobs.filter((job) => job.memberId === collabo.member('Mariama').id).map((job) => job.status).sort()).toEqual(['cancelled', 'queued'])
  })

  it('succeeds even when the provider is down, because only a local row is written', async () => {
    const provider = installFakeProvider()
    provider.script.push(outcomes.retry('PROVIDER_UNAVAILABLE'), outcomes.retry('PROVIDER_UNAVAILABLE'))
    const { collabo } = await team()
    const created = await collabo.client.post<{ task: { id: string } }>('/api/tasks', {
      body: { title: 'While Ziph is down', assigneeIds: [collabo.member('Mariama').id] },
    })
    expect(created.status).toBe(201)
    expect(provider.requests).toHaveLength(0) // nothing was even attempted on the request path
  })

  it('removes queued messages for a task that is deleted', async () => {
    installFakeProvider()
    const { collabo } = await team()
    const task = await assign(collabo, 'Doomed', ['Mariama'])
    expect((await collabo.client.delete(`/api/tasks/${task.id}`)).status).toBe(204)
    expect(await jobsOf(collabo)).toMatchObject([{ status: 'cancelled', cancellationReason: 'task_deleted' }])
  })

  it('removes queued messages for a member who is removed', async () => {
    installFakeProvider()
    const { collabo } = await team()
    await assign(collabo, 'Slides', ['Mariama', 'Ibrahim'])
    await collabo.client.post(`/api/members/${collabo.member('Ibrahim').id}/deactivate`, { body: { reassignToMemberId: collabo.member('Mariama').id } })
    const jobs = await jobsOf(collabo)
    expect(jobs.find((job) => job.memberId === collabo.member('Ibrahim').id)?.status).toBe('cancelled')
  })
})

describe('sending: frozen body, stable key, honest status', () => {
  it('sends a short, safe message and records "accepted" without claiming it was delivered', async () => {
    const provider = installFakeProvider()
    const { collabo, phones } = await team()
    await assign(collabo, 'Prepare slides', ['Mariama'], { description: 'SECRET DESCRIPTION', dueDate: '2026-12-10' })

    const summary = await dispatch()
    expect(summary).toMatchObject({ claimed: 1, submitted: 1 })
    expect(provider.requests).toHaveLength(1)
    expect(provider.toOf(0)).toBe(phones.Mariama)
    const text = provider.textOf(0)
    expect(text).toContain('Prepare slides')
    expect(text).toContain('Test Collabo')
    expect(text).toContain('Thu 10 Dec')
    for (const forbidden of ['SECRET DESCRIPTION', collabo.code, collabo.ownerSecret]) expect(text).not.toContain(forbidden)
    // The only link in a message is the website itself: no deep link, no code, no token.
    expect(text.match(/https?:\/\/\S+/g)).toEqual(['https://collabo.test'])
    expect(Buffer.byteLength(text)).toBeLessThan(4096)

    const [job] = await jobsOf(collabo)
    expect(job).toMatchObject({ status: 'submitted', providerStatus: 'accepted', maybeSent: true, attempts: 1, lastErrorCode: null })
    expect(job?.providerMessageId).toBeTruthy()
    expect(job?.leaseToken).toBeNull()
    const attempts = await attemptsOf(job!.id)
    expect(attempts).toMatchObject([{ kind: 'send', outcome: 'accepted', providerStatus: 'accepted', httpStatus: 201 }])
  })

  it('uses one stable idempotency key per message and the very same body on every retry', async () => {
    const provider = installFakeProvider()
    // The provider accepts the message, but the answer is lost on the way back.
    provider.script.push({ afterAccepting: outcomes.uncertain() })
    const { collabo } = await team({ ibrahim: false })
    const task = await assign(collabo, 'Original title', ['Mariama'])

    await dispatch()
    const [afterFirst] = await jobsOf(collabo)
    expect(afterFirst).toMatchObject({ status: 'queued', maybeSent: true, lastErrorCode: 'SEND_OUTCOME_UNKNOWN', attempts: 1 })
    expect(afterFirst?.nextAttemptAt.getTime()).toBeGreaterThan(Date.now())

    // The task is edited in the meantime. The message that may already be out must not change.
    await collabo.client.patch(`/api/tasks/${task.id}`, { body: { expectedVersion: task.version, title: 'A different title' } })
    await makeDue(collabo.projectId)
    await dispatch()

    expect(provider.requests).toHaveLength(2)
    expect(provider.requests[1]!.idempotencyKey).toBe(provider.requests[0]!.idempotencyKey)
    expect(provider.requests[1]!.body).toBe(provider.requests[0]!.body)
    expect(provider.textOf(1)).toContain('Original title')
    expect(provider.accepted).toBe(1)
    // The provider answered the retry with the EXISTING result (200), which is reconciled, not treated as a new send.
    expect(provider.requests[1]!.outcome).toMatchObject({ kind: 'accepted', http: 200 })
    const [done] = await jobsOf(collabo)
    expect(done).toMatchObject({ status: 'submitted', attempts: 2 })
    expect((await attemptsOf(done!.id)).map((attempt) => attempt.outcome)).toEqual(['retry:uncertain', 'accepted'])
  })

  it('never lets the stored body be edited once it is frozen, but lets it be erased when the message is finished', async () => {
    installFakeProvider()
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Frozen', ['Mariama'])
    await dispatch()
    const [job] = await jobsOf(collabo)
    expect(job?.payloadCiphertext).toBeTruthy()
    expect(job?.payloadHash).toMatch(/^[0-9a-f]{64}$/)

    await expect(database.db.update(notificationJobs).set({ payloadCiphertext: 'tampered' }).where(eq(notificationJobs.id, job!.id))).rejects.toThrow()
    await expect(database.db.update(notificationJobs).set({ payloadFrozenAt: new Date() }).where(eq(notificationJobs.id, job!.id))).rejects.toThrow()
    await database.db.update(notificationJobs).set({ payloadCiphertext: null }).where(eq(notificationJobs.id, job!.id)) // finished: may be erased
    expect((await jobsOf(collabo))[0]?.payloadCiphertext).toBeNull()
  })

  it('refuses to erase a body that might still be sent', async () => {
    const provider = installFakeProvider()
    provider.script.push(outcomes.retry())
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Still queued', ['Mariama'])
    await dispatch()
    const [job] = await jobsOf(collabo)
    expect(job?.status).toBe('queued')
    await expect(database.db.update(notificationJobs).set({ payloadCiphertext: null }).where(eq(notificationJobs.id, job!.id))).rejects.toThrow()
  })

  it('keeps numbers, text and keys out of everything it stores for operators', async () => {
    const provider = installFakeProvider()
    const { collabo, phones } = await team({ ibrahim: false })
    await assign(collabo, 'Confidential launch plan', ['Mariama'])
    await dispatch()
    const dump = JSON.stringify([await jobsOf(collabo), await attemptsOf((await jobsOf(collabo))[0]!.id)])
    for (const secret of [phones.Mariama!, phones.Mariama!.slice(1), 'Confidential launch plan', provider.requests[0]!.idempotencyKey]) {
      expect(dump).not.toContain(secret)
    }
    expect((await jobsOf(collabo))[0]?.destinationMasked).toMatch(/^\+232•+\d{3}$/)
  })
})

describe('what each provider answer does', () => {
  async function one(script?: Parameters<ReturnType<typeof installFakeProvider>['script']['push']>[0]) {
    const provider = installFakeProvider()
    if (script) provider.script.push(script)
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Slides', ['Mariama'])
    await dispatch()
    return { provider, collabo, job: (await jobsOf(collabo))[0]! }
  }

  it('202 processing: submitted, and checked again later', async () => {
    const { job } = await one({ kind: 'accepted', http: 202, providerId: 'p-1', providerStatus: 'processing', failureCode: null, recipientMasked: null, requestId: 'r' })
    expect(job).toMatchObject({ status: 'submitted', providerStatus: 'processing', providerMessageId: 'p-1' })
  })

  it('422 provider rejected: failed for good, never retried', async () => {
    const { job, provider } = await one(outcomes.rejected())
    expect(job).toMatchObject({ status: 'failed', lastErrorCode: 'PROVIDER_REJECTED', maybeSent: false })
    await makeDue(job.projectId)
    await dispatch()
    expect(provider.requests).toHaveLength(1)
  })

  it.each([
    ['plan_expired', 402],
    ['channel_disconnected', 409],
    ['quota_exhausted', 429],
    ['auth_failed', 401],
  ] as const)('%s: holds ALL sending, keeps the message, spends no attempt, and waits for a person', async (health, http) => {
    const { job, provider, collabo } = await one(outcomes.paused(health, http))
    expect(job).toMatchObject({ status: 'queued', attempts: 0, maybeSent: false })
    const [platform] = await database.db.select().from(notificationPlatform)
    expect(platform).toMatchObject({ providerHealth: health })
    expect(platform?.lastErrorCode).toBeTruthy()

    await makeDue(collabo.projectId)
    const held = await dispatch()
    expect(held.skipped).toBe(`provider_${health}`)
    expect(provider.requests).toHaveLength(1)

    await resumePlatform(database.db)
    await dispatch()
    expect(provider.requests).toHaveLength(2)
    expect((await jobsOf(collabo))[0]?.status).toBe('submitted')
  })

  it('503: retried later with the same key, and fails for good (not "uncertain") once attempts run out', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Slides', ['Mariama'])
    for (let index = 0; index < 7; index += 1) provider.script.push(outcomes.retry())
    for (let round = 0; round < 6; round += 1) {
      await makeDue(collabo.projectId)
      await dispatch()
    }
    const [job] = await jobsOf(collabo)
    expect(job).toMatchObject({ status: 'failed', attempts: 6, maybeSent: false, lastErrorCode: 'SERVICE_UNAVAILABLE' })
    expect(new Set(provider.requests.map((request) => request.idempotencyKey)).size).toBe(1)
    expect((await attemptsOf(job!.id)).map((attempt) => attempt.attemptNumber)).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('an unresolved outcome (502) that never resolves becomes "uncertain", not failed and not forgotten', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Slides', ['Mariama'])
    for (let index = 0; index < 8; index += 1) provider.script.push(outcomes.uncertain())
    for (let round = 0; round < 6; round += 1) {
      await makeDue(collabo.projectId)
      await dispatch()
    }
    expect((await jobsOf(collabo))[0]).toMatchObject({ status: 'uncertain', maybeSent: true, lastErrorCode: 'SEND_OUTCOME_UNKNOWN' })
    expect(new Set(provider.requests.map((request) => request.idempotencyKey)).size).toBe(1)
    expect(new Set(provider.requests.map((request) => request.body)).size).toBe(1)
  })

  it('idempotency conflict: stops, marks it uncertain, and alerts (never retries with a changed body)', async () => {
    const { job, provider } = await one({ kind: 'conflict', http: 409, code: 'IDEMPOTENCY_CONFLICT', requestId: 'r' })
    expect(job).toMatchObject({ status: 'uncertain', lastErrorCode: 'IDEMPOTENCY_CONFLICT', maybeSent: true })
    await makeDue(job.projectId)
    await dispatch()
    expect(provider.requests).toHaveLength(1)
    const [platform] = await database.db.select().from(notificationPlatform)
    expect(platform?.lastErrorCode).toBe('IDEMPOTENCY_CONFLICT')
  })

  it('honours a Retry-After from the provider', async () => {
    const provider = installFakeProvider()
    provider.script.push({ kind: 'retry', http: 429, code: 'RATE_LIMITED', uncertain: false, retryAfterSeconds: 900, requestId: 'r' })
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Slides', ['Mariama'])
    await dispatch()
    const [job] = await jobsOf(collabo)
    expect(job!.nextAttemptAt.getTime() - Date.now()).toBeGreaterThan(890_000)
  })
})

describe('checking again right before sending', () => {
  it.each([
    ['the person opts out', async (c: Collabo) => database.db.execute(sql`update member_whatsapp_contacts set opted_out_at = now() where project_id = ${c.projectId}`), 'no_consent'],
    ['their number is removed', async (c: Collabo) => database.db.execute(sql`delete from member_whatsapp_contacts where project_id = ${c.projectId}`), 'no_consent'],
    ['they are unassigned', async (c: Collabo) => database.db.execute(sql`update task_assignees set removed_at = now() where project_id = ${c.projectId}`), 'unassigned'],
    ['the task is completed', async (c: Collabo) => database.db.execute(sql`update tasks set status = 'completed', completed_at = now(), completed_by_member_id = created_by_member_id where project_id = ${c.projectId}`), 'task_completed'],
    ['the category is switched off', async (c: Collabo) => database.db.execute(sql`update project_notification_settings set assignment_enabled = false where project_id = ${c.projectId}`), 'category_disabled'],
    ['the member is removed', async (c: Collabo) => database.db.execute(sql`update members set is_active = false where project_id = ${c.projectId} and name = 'Mariama'`), 'member_inactive'],
    ['the task is deleted', async (c: Collabo) => database.db.execute(sql`delete from tasks where project_id = ${c.projectId}`), 'task_deleted'],
    ['the Collabo is deleted', async (c: Collabo) => database.db.execute(sql`update projects set status = 'deleted' where id = ${c.projectId}`), 'project_deleted'],
  ])('drops the message if %s after it was queued (by any route, not only the ones that cancel)', async (_name, change, reason) => {
    const provider = installFakeProvider()
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Slides', ['Mariama'])
    await change(collabo)
    await dispatch()
    expect(provider.requests).toHaveLength(0)
    expect((await jobsOf(collabo))[0]).toMatchObject({ status: 'cancelled', cancellationReason: reason })
  })

  it('waits (without giving up or spending an attempt) while the Collabo is suspended or paused, and sends when it is back', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Slides', ['Mariama'])

    await database.db.execute(sql`update projects set status = 'suspended' where id = ${collabo.projectId}`)
    await dispatch()
    expect((await jobsOf(collabo))[0]).toMatchObject({ status: 'queued', attempts: 0, lastErrorCode: 'project_suspended' })
    expect(provider.requests).toHaveLength(0)

    await database.db.execute(sql`update projects set status = 'active', notifications_paused_at = now() where id = ${collabo.projectId}`)
    await makeDue(collabo.projectId)
    await dispatch()
    expect((await jobsOf(collabo))[0]).toMatchObject({ status: 'queued', lastErrorCode: 'project_paused' })

    await database.db.execute(sql`update projects set notifications_paused_at = null where id = ${collabo.projectId}`)
    await makeDue(collabo.projectId)
    await dispatch()
    expect((await jobsOf(collabo))[0]?.status).toBe('submitted')
  })

  it('does not queue anything for a paused or suspended Collabo in the first place', async () => {
    installFakeProvider()
    const { collabo } = await team()
    await database.db.execute(sql`update projects set notifications_paused_at = now() where id = ${collabo.projectId}`)
    await assign(collabo, 'Slides', ['Mariama'])
    expect(await jobsOf(collabo)).toHaveLength(0)
  })

  it('leaves a message that MAY have been sent for reconciliation instead of cancelling it when it becomes ineligible', async () => {
    const provider = installFakeProvider()
    provider.script.push(outcomes.uncertain())
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Slides', ['Mariama'])
    await dispatch()
    expect((await jobsOf(collabo))[0]).toMatchObject({ status: 'queued', maybeSent: true })

    // She opts out. The queued retry is NOT silently cancelled (it might be out already) and is NOT sent.
    await collabo.as('Mariama').post('/api/me/whatsapp/opt-out', { headers: { origin: 'https://collabo.test' } })
    expect((await jobsOf(collabo))[0]?.status).toBe('queued')
    await makeDue(collabo.projectId)
    await dispatch()
    expect(provider.requests).toHaveLength(1)
    expect((await jobsOf(collabo))[0]).toMatchObject({ status: 'uncertain', cancellationReason: 'no_consent', maybeSent: true })
  })

  it('drops a message that has waited too long to still be useful', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Slides', ['Mariama'])
    await database.db.update(notificationJobs).set({ expiresAt: sql`now() - interval '1 second'` }).where(eq(notificationJobs.projectId, collabo.projectId))
    await dispatch()
    expect(provider.requests).toHaveLength(0)
    expect((await jobsOf(collabo))[0]).toMatchObject({ status: 'cancelled', cancellationReason: 'expired' })
  })
})

describe('the sending switch', () => {
  it('sends nothing, and keeps everything queued, while live sending is off (the default)', async () => {
    const { collabo } = await team({ ibrahim: false })
    installFakeProvider() // so consent exists; then switch to the real, default configuration
    await assign(collabo, 'Slides', ['Mariama'])
    overrideTransport(null)
    const result = await dispatch()
    expect(result).toMatchObject({ claimed: 0, skipped: 'live_sending_off' })
    expect((await jobsOf(collabo))[0]?.status).toBe('queued')
  })

  it('the administrators’ platform pause stops everything until resumed', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Slides', ['Mariama'])
    await pausePlatform(database.db, 'a-1', 'Maintenance window')
    expect((await dispatch()).skipped).toBe('platform_paused')
    expect(provider.requests).toHaveLength(0)
    await resumePlatform(database.db)
    expect((await dispatch()).submitted).toBe(1)
  })
})

describe('many workers at once', () => {
  it('never sends one message twice, however many dispatchers run together', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team()
    for (let index = 0; index < 4; index += 1) await assign(collabo, `Task ${index}`, ['Mariama', 'Ibrahim'])
    expect(await jobsOf(collabo)).toHaveLength(8)

    await Promise.all([dispatch(), dispatch(), dispatch(), dispatch()])
    expect(provider.requests).toHaveLength(8)
    expect(new Set(provider.requests.map((request) => request.idempotencyKey)).size).toBe(8)
    expect((await jobsOf(collabo)).every((job) => job.status === 'submitted' && job.attempts === 1)).toBe(true)
  })

  it('takes over a job whose worker vanished, reusing the same key and body, and treats it as possibly sent', async () => {
    const provider = installFakeProvider()
    provider.script.push(outcomes.uncertain())
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Slides', ['Mariama'])
    await dispatch() // frozen, attempt 1 (uncertain)
    const [frozen] = await jobsOf(collabo)

    // A worker claimed it and died: leased, with an old lease.
    await database.db
      .update(notificationJobs)
      .set({ status: 'leased', leaseToken: '11111111-1111-4111-8111-111111111111', leaseExpiresAt: sql`now() - interval '1 second'`, maybeSent: false })
      .where(eq(notificationJobs.id, frozen!.id))
    await dispatch()
    expect(provider.requests).toHaveLength(2)
    expect(provider.requests[1]!.idempotencyKey).toBe(provider.requests[0]!.idempotencyKey)
    expect(provider.requests[1]!.body).toBe(provider.requests[0]!.body)
    expect((await jobsOf(collabo))[0]).toMatchObject({ status: 'submitted', maybeSent: true })
  })

  it('leaves a job alone while someone else holds an unexpired lease on it', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Slides', ['Mariama'])
    await database.db
      .update(notificationJobs)
      .set({ status: 'leased', leaseToken: '22222222-2222-4222-8222-222222222222', leaseExpiresAt: sql`now() + interval '60 seconds'` })
      .where(eq(notificationJobs.projectId, collabo.projectId))
    expect((await dispatch()).claimed).toBe(0)
    expect(provider.requests).toHaveLength(0)
  })

  it('does not let a worker that lost its lease overwrite the one that took over', async () => {
    installFakeProvider()
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Slides', ['Mariama'])
    await dispatch()
    const [done] = await jobsOf(collabo)
    // A late straggler tries to write back its (stale) result with a lease it no longer holds.
    const stale = await database.db
      .update(notificationJobs)
      .set({ status: 'failed' })
      .where(sql`${notificationJobs.id} = ${done!.id} and ${notificationJobs.leaseToken} = '33333333-3333-4333-8333-333333333333'`)
      .returning()
    expect(stale).toHaveLength(0)
    expect((await jobsOf(collabo))[0]?.status).toBe('submitted')
  })
})

describe('what the provider says happened afterwards', () => {
  it('learns delivery from a status check, and "accepted" alone never counts as delivered', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Slides', ['Mariama'])
    await dispatch()
    const [sent] = await jobsOf(collabo)
    expect(sent?.providerStatus).toBe('accepted')

    // Nothing is checked before its time...
    expect((await reconcileStatuses(database.db, { maxJobs: 10, deadlineMs: 5000 })).checked).toBe(0)
    await database.db.update(notificationJobs).set({ lastStatusCheckAt: sql`now() - interval '1 hour'` }).where(eq(notificationJobs.id, sent!.id))
    // ...and still-accepted stays accepted.
    expect(await reconcileStatuses(database.db, { maxJobs: 10, deadlineMs: 5000 })).toMatchObject({ checked: 1, stillPending: 1, delivered: 0 })
    expect((await jobsOf(collabo))[0]?.providerStatus).toBe('accepted')

    provider.setStatus(sent!.providerMessageId!, 'delivered')
    await database.db.update(notificationJobs).set({ lastStatusCheckAt: sql`now() - interval '1 hour'` }).where(eq(notificationJobs.id, sent!.id))
    expect(await reconcileStatuses(database.db, { maxJobs: 10, deadlineMs: 5000 })).toMatchObject({ checked: 1, delivered: 1 })
    const [delivered] = await jobsOf(collabo)
    expect(delivered).toMatchObject({ status: 'submitted', providerStatus: 'delivered' })
    expect(delivered?.finishedAt).toBeInstanceOf(Date)
    expect((await attemptsOf(delivered!.id)).map((attempt) => attempt.kind)).toEqual(['send', 'status_check', 'status_check'])

    // Finished messages are not checked again.
    await database.db.update(notificationJobs).set({ lastStatusCheckAt: sql`now() - interval '1 day'` }).where(eq(notificationJobs.id, sent!.id))
    expect((await reconcileStatuses(database.db, { maxJobs: 10, deadlineMs: 5000 })).checked).toBe(0)
  })

  it('records a provider-side failure after acceptance without rewriting history', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team({ ibrahim: false })
    await assign(collabo, 'Slides', ['Mariama'])
    await dispatch()
    const [sent] = await jobsOf(collabo)
    provider.statusScript.push({ kind: 'status', providerStatus: 'failed', failureCode: 'RECIPIENT_NOT_ON_WHATSAPP', events: [], requestId: 'r' })
    await database.db.update(notificationJobs).set({ lastStatusCheckAt: sql`now() - interval '1 hour'` }).where(eq(notificationJobs.id, sent!.id))
    await reconcileStatuses(database.db, { maxJobs: 10, deadlineMs: 5000 })
    expect((await jobsOf(collabo))[0]).toMatchObject({ status: 'submitted', providerStatus: 'failed', providerFailureCode: 'RECIPIENT_NOT_ON_WHATSAPP' })
  })

  it('flags a message the provider does not recognise, and pauses on a credentials problem', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team()
    await assign(collabo, 'Slides', ['Mariama', 'Ibrahim'])
    await dispatch()
    const age = () => database.db.update(notificationJobs).set({ lastStatusCheckAt: sql`now() - interval '1 hour'` }).where(eq(notificationJobs.projectId, collabo.projectId))
    await age()
    provider.statusScript.push({ kind: 'not_found', requestId: 'r' })
    await reconcileStatuses(database.db, { maxJobs: 1, deadlineMs: 5000 })
    expect((await jobsOf(collabo)).filter((job) => job.status === 'uncertain')).toHaveLength(1)

    provider.statusScript.push({ kind: 'paused', http: 401, code: 'AUTH_REQUIRED', health: 'auth_failed', requestId: 'r' })
    await reconcileStatuses(database.db, { maxJobs: 5, deadlineMs: 5000 })
    expect((await database.db.select().from(notificationPlatform))[0]?.providerHealth).toBe('auth_failed')
  })
})

describe('whole-task completion messages', () => {
  it('are off by default, on when the owner switches them on, and sent once to the owner', async () => {
    const provider = installFakeProvider()
    const { collabo } = await team({ owner: true })
    const finish = async (title: string) => {
      const task = await assign(collabo, title, ['Mariama'], { assignmentMode: 'any' })
      await collabo.as('Mariama').put(`/api/tasks/${task.id}/assignees/${collabo.member('Mariama').id}/status`, {
        body: { status: 'completed', expectedAssigneeVersion: task.assignees[0]!.version },
      })
      return task
    }

    await finish('Before enabling')
    expect((await jobsOf(collabo)).filter((job) => job.event === 'completion')).toHaveLength(0)

    const patch = await collabo.client.patch<{ settings: { completion: boolean; version: number } }>('/api/project/notification-settings', {
      body: { completion: true },
      ...withProof(await getProof(collabo, 'settings.update')),
    })
    expect(patch.status).toBe(200)
    expect(patch.body.settings).toMatchObject({ completion: true, version: 2 })

    await finish('After enabling')
    const completion = (await jobsOf(collabo)).filter((job) => job.event === 'completion')
    expect(completion).toHaveLength(1)
    expect(completion[0]?.memberId).toBe(collabo.creator.id)

    await dispatch()
    const toOwner = provider.requests.map((_, index) => provider.textOf(index)).filter((text) => text.includes('has been completed'))
    expect(toOwner).toHaveLength(1)
    expect(toOwner[0]).toContain('After enabling')
  })

  it('send nothing to an owner who has not consented', async () => {
    installFakeProvider()
    const { collabo } = await team()
    await database.db.execute(sql`update project_notification_settings set completion_enabled = true where project_id = ${collabo.projectId}`)
    const task = await assign(collabo, 'Done soon', ['Mariama'], { assignmentMode: 'any' })
    await collabo.as('Mariama').put(`/api/tasks/${task.id}/assignees/${collabo.member('Mariama').id}/status`, {
      body: { status: 'completed', expectedAssigneeVersion: task.assignees[0]!.version },
    })
    expect((await jobsOf(collabo)).filter((job) => job.event === 'completion')).toHaveLength(0)
  })
})

describe('who may change what a Collabo sends', () => {
  it('lets the owner (with a fresh proof) and nobody else, and withdraws what a switched-off category had queued', async () => {
    installFakeProvider()
    const { collabo } = await team()
    await assign(collabo, 'Slides', ['Mariama'])
    expect((await jobsOf(collabo))[0]?.status).toBe('queued')

    const noProof = await collabo.client.patch<ApiErrorBody>('/api/project/notification-settings', { body: { assignment: false } })
    expect(noProof.body.error.code).toBe('OWNER_PROOF_REQUIRED')
    const member = await collabo.as('Mariama').patch<ApiErrorBody>('/api/project/notification-settings', {
      body: { assignment: false },
      ...withProof(await getProof(collabo, 'settings.update')),
    })
    expect(member.body.error.code).toBe('OWNER_REQUIRED')

    const done = await collabo.client.patch<{ settings: { assignment: boolean } }>('/api/project/notification-settings', {
      body: { assignment: false },
      ...withProof(await getProof(collabo, 'settings.update')),
    })
    expect(done.status).toBe(200)
    expect(done.body.settings.assignment).toBe(false)
    expect((await jobsOf(collabo))[0]).toMatchObject({ status: 'cancelled', cancellationReason: 'category_disabled' })

    // Everyone can read the settings.
    const seen = await collabo.as('Sia').get<{ settings: { assignment: boolean } }>('/api/project/notification-settings')
    expect(seen.body.settings.assignment).toBe(false)
  })

  it('does not touch another Collabo’s settings', async () => {
    installFakeProvider()
    const a = await createCollabo({ name: 'A' })
    const b = await createCollabo({ name: 'B' })
    await a.client.patch('/api/project/notification-settings', { body: { upcoming: false }, ...withProof(await getProof(a, 'settings.update')) })
    expect((await b.client.get<{ settings: { upcoming: boolean } }>('/api/project/notification-settings')).body.settings.upcoming).toBe(true)
  })
})

describe('sending right after a change commits', () => {
  it('hands the work to a background runner on its own connection, and sends from there', async () => {
    const provider = installFakeProvider()
    const work: Array<() => Promise<void>> = []
    setBackgroundRunner((job) => work.push(job))
    try {
      const { collabo } = await team({ ibrahim: false })
      await assign(collabo, 'Slides', ['Mariama'])
      expect(provider.requests).toHaveLength(0) // not on the request path
      expect(work).toHaveLength(1)
      await work[0]!()
      expect(provider.requests).toHaveLength(1)
    } finally {
      setBackgroundRunner(discardBackgroundWork)
    }
  })

  it('schedules nothing when sending is switched off, or when nothing was queued', async () => {
    const work: Array<() => Promise<void>> = []
    setBackgroundRunner((job) => work.push(job))
    try {
      const { collabo } = await team({ ibrahim: false })
      overrideTransport(null) // default: off
      await assign(collabo, 'Slides', ['Mariama'])
      expect(work).toHaveLength(0)

      // Sending is on, but nobody in this Collabo has a number: nothing is queued, so nothing is scheduled.
      installFakeProvider()
      const nobody = await createCollabo({ memberNames: ['Sia'] })
      await assign(nobody, 'Nobody to tell', ['Sia'])
      expect(work).toHaveLength(0)
    } finally {
      setBackgroundRunner(discardBackgroundWork)
    }
  })
})
