import { eq, sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiErrorBody } from '../../shared/errors.js'
import type {
  AdminAuditEntryDto,
  AdminJobDetailDto,
  AdminJobDto,
  AdminNotificationOverviewDto,
  Paged,
} from '../../shared/types.js'
import { memberWhatsappConsents, memberWhatsappContacts, notificationJobs, projects } from '../db/schema.js'
import { dispatchDue } from '../notifications/dispatch.js'
import { resumePlatform } from '../notifications/platform.js'
import { type AdminClient, signedInAdmin } from '../test/admin.js'
import { createCollabo, createTask, TestClient, type Collabo } from '../test/client.js'
import { contactRow, seedContact } from '../test/contacts.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'
import { installFakeProvider, outcomes } from '../test/provider.js'
import { resetEnvCache } from '../env.js'
import { overrideTransport } from '../ziph/transport.js'

let database: TestDatabase
let admin: AdminClient
beforeAll(async () => {
  database = await createTestDatabase()
  admin = await signedInAdmin(database.db, 'Ada Admin')
})
afterAll(() => database.close())
beforeEach(async () => {
  await database.db.update(notificationJobs).set({ status: 'cancelled', cancellationReason: 'test_cleanup', leaseToken: null, leaseExpiresAt: null }).where(sql`${notificationJobs.status} in ('queued', 'leased') and ${notificationJobs.maybeSent} = false`)
  await database.db.update(notificationJobs).set({ status: 'uncertain', leaseToken: null, leaseExpiresAt: null }).where(sql`${notificationJobs.status} in ('queued', 'leased')`)
  await resumePlatform(database.db)
  overrideTransport(null)
})

const overview = async () => (await admin.get<{ overview: AdminNotificationOverviewDto }>('/api/admin/notifications')).body.overview
const dispatch = () => dispatchDue(database.db, { maxJobs: 50, deadlineMs: 10_000 })

async function oneMessage(provider = installFakeProvider()) {
  const collabo = await createCollabo({ memberNames: ['Mariama'] })
  const phone = await seedContact(database.db, collabo, 'Mariama')
  await createTask(collabo.client, { title: 'Quarterly numbers', assigneeIds: [collabo.member('Mariama').id] })
  const [job] = await database.db.select().from(notificationJobs).where(eq(notificationJobs.projectId, collabo.projectId))
  return { provider, collabo, phone, job: job! }
}

describe('seeing what is happening', () => {
  it('shows the configuration (never a secret), the provider’s state, and every count of the queue', async () => {
    const { provider } = await oneMessage()
    await dispatch()
    expect(provider.requests).toHaveLength(1)

    const view = await overview()
    expect(view.config).toMatchObject({
      sendMode: 'live',
      cronSecretConfigured: true,
      contactKeyConfigured: true,
      apiKeyConfigured: false, // the fake transport stands in for it
      provider: 'api.ziph.dev',
    })
    expect(view.platform).toMatchObject({ paused: false, providerHealth: 'ok' })
    expect(view.platform.lastSuccessAt).not.toBeNull()
    expect(view.queue).toMatchObject({ queued: 0, submitted: 1 })
    expect(view.provider).toMatchObject({ accepted: 1, delivered: 0, read: 0 })
    expect(JSON.stringify(view)).not.toMatch(process.env.CRON_SECRET!)
    expect(JSON.stringify(view)).not.toContain(process.env.CONTACT_ENCRYPTION_KEY!)
  })

  it('lists recent messages with masked numbers and no message text, and details each attempt', async () => {
    const { phone, collabo } = await oneMessage()
    await dispatch()
    const list = await admin.get<Paged<AdminJobDto>>(`/api/admin/notifications/jobs?projectId=${collabo.projectId}`)
    expect(list.status).toBe(200)
    expect(list.body.items).toMatchObject([
      { event: 'assignment', status: 'submitted', providerStatus: 'accepted', memberName: 'Mariama', taskTitle: 'Quarterly numbers' },
    ])
    expect(list.body.items[0]?.destinationMasked).toMatch(/^\+232•+\d{3}$/)
    expect(JSON.stringify(list.body)).not.toContain(phone)

    const detail = await admin.get<{ job: AdminJobDetailDto }>(`/api/admin/notifications/jobs/${list.body.items[0]!.id}`)
    expect(detail.body.job.attemptLog).toMatchObject([{ kind: 'send', outcome: 'accepted', providerStatus: 'accepted', httpStatus: 201 }])
    expect(JSON.stringify(detail.body)).not.toContain(phone)
    expect(JSON.stringify(detail.body)).not.toContain('Quarterly numbers\n')

    const filtered = await admin.get<Paged<AdminJobDto>>('/api/admin/notifications/jobs?status=failed')
    expect(filtered.body.items.every((job) => job.status === 'failed')).toBe(true)
  })

  it('surfaces a provider problem (code and request id, no secrets) and holds sending until someone resumes', async () => {
    const { provider } = await oneMessage()
    provider.script.push(outcomes.paused('plan_expired', 402))
    await dispatch()

    const held = await overview()
    expect(held.platform).toMatchObject({ providerHealth: 'plan_expired', lastErrorCode: 'PLAN_EXPIRED', lastRequestId: 'req-paused' })
    expect(held.queue.queued).toBe(1)
    expect(await dispatch()).toMatchObject({ skipped: 'provider_plan_expired' })

    const resumed = await admin.post<{ overview: AdminNotificationOverviewDto }>('/api/admin/notifications/resume', { body: { reason: 'Plan renewed' } })
    expect(resumed.body.overview.platform.providerHealth).toBe('ok')
    await database.db.update(notificationJobs).set({ nextAttemptAt: sql`now() - interval '1 second'` })
    expect((await dispatch()).submitted).toBe(1)

    const audit = await admin.get<Paged<AdminAuditEntryDto>>('/api/admin/audit?action=notifications.resume')
    expect(audit.body.items[0]).toMatchObject({ reason: 'Plan renewed', summary: { from: { providerHealth: 'plan_expired' } }, adminName: 'Ada Admin' })
  })
})

describe('the kill switch and per-Collabo pause', () => {
  it('stops every message at once and says who did it and why', async () => {
    const { provider } = await oneMessage()
    const pause = await admin.post<{ overview: AdminNotificationOverviewDto }>('/api/admin/notifications/pause', { body: { reason: 'Investigating complaints' } })
    expect(pause.body.overview.platform).toMatchObject({ paused: true, pausedReason: 'Investigating complaints' })
    expect(await dispatch()).toMatchObject({ skipped: 'platform_paused' })
    expect(provider.requests).toHaveLength(0)

    await admin.post('/api/admin/notifications/resume', { body: {} })
    expect((await dispatch()).submitted).toBe(1)
    const audit = await admin.get<Paged<AdminAuditEntryDto>>('/api/admin/audit?action=notifications.pause')
    expect(audit.body.items[0]).toMatchObject({ action: 'notifications.pause', reason: 'Investigating complaints' })
  })

  it('requires a reason to pause', async () => {
    const result = await admin.post<ApiErrorBody>('/api/admin/notifications/pause', { body: {} })
    expect(result.status).toBe(400)
  })

  it('pausing one Collabo withdraws its waiting messages and keeps others untouched; resuming allows new ones', async () => {
    const a = await oneMessage()
    const b = await oneMessage(a.provider)
    const pause = await admin.post(`/api/admin/projects/${a.collabo.projectId}/notifications/pause`, { body: { reason: 'Team asked us to' } })
    expect(pause.status).toBe(204)
    await dispatch()
    const sent = await database.db.select().from(notificationJobs)
    expect(sent.find((job) => job.projectId === a.collabo.projectId)).toMatchObject({ status: 'queued', lastErrorCode: 'project_paused' })
    expect(sent.find((job) => job.projectId === b.collabo.projectId)?.status).toBe('submitted')

    // Nothing new is queued while it is paused, and everything returns when it is resumed.
    await createTask(a.collabo.client, { title: 'More', assigneeIds: [a.collabo.member('Mariama').id] })
    expect(await database.db.select().from(notificationJobs).where(eq(notificationJobs.projectId, a.collabo.projectId))).toHaveLength(1)
    await admin.post(`/api/admin/projects/${a.collabo.projectId}/notifications/resume`, { body: {} })
    await database.db.update(notificationJobs).set({ nextAttemptAt: sql`now() - interval '1 second'` })
    expect((await dispatch()).submitted).toBe(1)
    const audit = await admin.get<Paged<AdminAuditEntryDto>>(`/api/admin/projects/${a.collabo.projectId}/audit?limit=20`)
    expect(audit.body.items.map((entry) => entry.action)).toEqual(expect.arrayContaining(['notifications.project_pause', 'notifications.project_resume']))
  })

  it('a suspended Collabo sends nothing until it is reactivated', async () => {
    const { provider, collabo } = await oneMessage()
    await admin.post(`/api/admin/projects/${collabo.projectId}/suspend`, { body: { reason: 'Terms of service' } })
    await dispatch()
    expect(provider.requests).toHaveLength(0)
    await admin.post(`/api/admin/projects/${collabo.projectId}/reactivate`, { body: {} })
    await database.db.update(notificationJobs).set({ nextAttemptAt: sql`now() - interval '1 second'` })
    expect((await dispatch()).submitted).toBe(1)
  })
})

describe('safe retry and cancellation', () => {
  it('re-sends an unresolved message with the SAME key and body, and only after checking consent again', async () => {
    const provider = installFakeProvider()
    provider.script.push({ afterAccepting: outcomes.uncertain() })
    const { collabo, job } = await oneMessage(provider)
    for (let round = 0; round < 6; round += 1) {
      provider.script.push({ afterAccepting: outcomes.uncertain() })
      await database.db.update(notificationJobs).set({ nextAttemptAt: sql`now() - interval '1 second'` })
      await dispatch()
    }
    const [stuck] = await database.db.select().from(notificationJobs).where(eq(notificationJobs.id, job.id))
    expect(stuck).toMatchObject({ status: 'uncertain', maybeSent: true })
    const sentBefore = provider.requests.length

    const retried = await admin.post<{ job: AdminJobDetailDto }>(`/api/admin/notifications/jobs/${job.id}/retry`, { body: { reason: 'Provider confirmed the outage is over' } })
    expect(retried.status).toBe(200)
    expect(retried.body.job.status).toBe('queued')
    provider.script.length = 0
    await dispatch()
    expect(provider.requests).toHaveLength(sentBefore + 1)
    expect(provider.requests.at(-1)!.idempotencyKey).toBe(provider.requests[0]!.idempotencyKey)
    expect(provider.requests.at(-1)!.body).toBe(provider.requests[0]!.body)
    expect(provider.accepted).toBe(1)

    const audit = await admin.get<Paged<AdminAuditEntryDto>>(`/api/admin/projects/${collabo.projectId}/audit`)
    expect(audit.body.items[0]).toMatchObject({ action: 'notifications.retry_job', reason: 'Provider confirmed the outage is over' })
  })

  it('does not retry its way past someone who has since opted out', async () => {
    const provider = installFakeProvider()
    const { collabo, job } = await oneMessage(provider)
    await database.db.update(notificationJobs).set({ status: 'uncertain', maybeSent: true, payloadCiphertext: null, payloadFrozenAt: null }).where(eq(notificationJobs.id, job.id))
    await database.db.execute(sql`update member_whatsapp_contacts set opted_out_at = now() where project_id = ${collabo.projectId}`)
    await admin.post(`/api/admin/notifications/jobs/${job.id}/retry`, { body: { reason: 'Trying anyway' } })
    await dispatch()
    expect(provider.requests).toHaveLength(0)
    expect((await database.db.select().from(notificationJobs).where(eq(notificationJobs.id, job.id)))[0]).toMatchObject({ status: 'uncertain', cancellationReason: 'no_consent' })
  })

  it('only retries what is failed or unresolved, and only while its text is kept', async () => {
    const { job, provider } = await oneMessage()
    await dispatch()
    expect(provider.requests).toHaveLength(1)
    const sentJob = await admin.post<ApiErrorBody>(`/api/admin/notifications/jobs/${job.id}/retry`, { body: { reason: 'Already fine' } })
    expect(sentJob.status).toBe(409)

    await database.db.update(notificationJobs).set({ status: 'uncertain', payloadCiphertext: null }).where(eq(notificationJobs.id, job.id))
    const purged = await admin.post<ApiErrorBody>(`/api/admin/notifications/jobs/${job.id}/retry`, { body: { reason: 'Old message' } })
    expect(purged.status).toBe(409)
    expect(purged.body.error.message).toMatch(/no longer kept/)
  })

  it('cancels only what has never been near the provider', async () => {
    const { job, provider } = await oneMessage()
    const cancelled = await admin.post<{ job: AdminJobDto }>(`/api/admin/notifications/jobs/${job.id}/cancel`, { body: { reason: 'Sent to the wrong team' } })
    expect(cancelled.body.job).toMatchObject({ status: 'cancelled', cancellationReason: 'cancelled_by_administrator' })
    await dispatch()
    expect(provider.requests).toHaveLength(0)

    await database.db.update(notificationJobs).set({ status: 'queued', cancellationReason: null, maybeSent: true }).where(eq(notificationJobs.id, job.id))
    expect((await admin.post(`/api/admin/notifications/jobs/${job.id}/cancel`, { body: { reason: 'Too late' } })).status).toBe(409)
  })
})

describe('contacts and settings, from the administrators’ side', () => {
  it('lists numbers masked, clears one when its holder cannot be reached, and audits it', async () => {
    const { collabo, phone } = await oneMessage()
    const list = await admin.get<{ contacts: Array<{ memberName: string; maskedPhone: string }> }>(`/api/admin/projects/${collabo.projectId}/contacts`)
    expect(list.body.contacts).toMatchObject([{ memberName: 'Mariama' }])
    expect(JSON.stringify(list.body)).not.toContain(phone)

    const noReason = await admin.post<ApiErrorBody>(`/api/admin/projects/${collabo.projectId}/members/${collabo.member('Mariama').id}/whatsapp/clear`, { body: {} })
    expect(noReason.status).toBe(400)
    const cleared = await admin.post(`/api/admin/projects/${collabo.projectId}/members/${collabo.member('Mariama').id}/whatsapp/clear`, { body: { reason: 'Lost her old phone' } })
    expect(cleared.status).toBe(204)
    expect(await contactRow(database.db, collabo, 'Mariama')).toBeNull()
    expect((await database.db.select().from(notificationJobs).where(eq(notificationJobs.projectId, collabo.projectId)))[0]).toMatchObject({ status: 'cancelled', cancellationReason: 'contact_removed' })
    expect((await database.db.select().from(memberWhatsappConsents).where(eq(memberWhatsappConsents.projectId, collabo.projectId)))[0]).toMatchObject({ event: 'admin_cleared', reason: 'Lost her old phone', actorType: 'admin' })
    const audit = await admin.get<Paged<AdminAuditEntryDto>>(`/api/admin/projects/${collabo.projectId}/audit`)
    expect(audit.body.items[0]).toMatchObject({ action: 'contact.clear', summary: { phone: expect.stringMatching(/^\+232•+\d{3}$/) } })
    expect(JSON.stringify(audit.body)).not.toContain(phone)
  })

  it('changes a Collabo’s categories on its behalf, with a reason, before and after', async () => {
    const { collabo } = await oneMessage()
    const patch = await admin.patch<{ settings: { assignment: boolean; version: number } }>(`/api/admin/projects/${collabo.projectId}/notification-settings`, {
      body: { assignment: false, reason: 'Team asked for fewer messages' },
    })
    expect(patch.body.settings).toMatchObject({ assignment: false, version: 2 })
    expect((await database.db.select().from(notificationJobs).where(eq(notificationJobs.projectId, collabo.projectId)))[0]).toMatchObject({ status: 'cancelled', cancellationReason: 'category_disabled' })
    const audit = await admin.get<Paged<AdminAuditEntryDto>>(`/api/admin/projects/${collabo.projectId}/audit`)
    expect(audit.body.items[0]).toMatchObject({ action: 'notifications.settings', summary: { from: { assignment: true }, to: { assignment: false } } })
    expect((await admin.patch(`/api/admin/projects/${collabo.projectId}/notification-settings`, { body: { assignment: true } })).status).toBe(400)
  })

  it('runs the daily job on request, as a recorded action', async () => {
    installFakeProvider()
    const run = await admin.post<{ daily: { complete: boolean } }>('/api/admin/notifications/run-daily', { body: { reason: 'Catching up after an outage' } })
    expect(run.status).toBe(200)
    expect(run.body.daily.complete).toBe(true)
    const audit = await admin.get<Paged<AdminAuditEntryDto>>('/api/admin/audit?action=notifications.run_daily')
    expect(audit.body.items[0]).toMatchObject({ reason: 'Catching up after an outage' })
    expect((await overview()).lastDailyRun?.summary).toMatchObject({ complete: true })
  })
})

describe('the time zone reminders are dated in', () => {
  it('is shown, can be changed with a reason, is validated, withdraws reminders dated under the old zone, and is audited', async () => {
    const { collabo } = await oneMessage()
    const path = `/api/admin/projects/${collabo.projectId}/timezone`
    const shown = await admin.get<{ timezone: string; paused: boolean }>(`/api/admin/projects/${collabo.projectId}/contacts`)
    expect(shown.body).toMatchObject({ timezone: 'Africa/Freetown', paused: false })

    expect((await admin.put<ApiErrorBody>(path, { body: { timezone: 'Mars/Olympus', reason: 'Typo test' } })).status).toBe(400)
    expect((await admin.put<ApiErrorBody>(path, { body: { timezone: 'Europe/London' } })).status).toBe(400) // reason is mandatory

    await database.db.insert(notificationJobs).values({
      projectId: collabo.projectId, memberId: collabo.member('Mariama').id, event: 'upcoming', targetDate: '2027-03-10',
      scheduleRevision: 1, dedupeKey: `u:test:${collabo.projectId}`, expiresAt: sql`now() + interval '1 day'`,
    })
    const changed = await admin.put<{ timezone: string }>(path, { body: { timezone: 'Europe/London', reason: 'They are based in London' } })
    expect(changed.body.timezone).toBe('Europe/London')
    expect((await database.db.select().from(projects).where(eq(projects.id, collabo.projectId)))[0]?.timezone).toBe('Europe/London')
    const reminder = (await database.db.select().from(notificationJobs).where(eq(notificationJobs.projectId, collabo.projectId))).find((job) => job.event === 'upcoming')
    expect(reminder).toMatchObject({ status: 'cancelled', cancellationReason: 'timezone_changed' })

    const audit = await admin.get<Paged<AdminAuditEntryDto>>(`/api/admin/projects/${collabo.projectId}/audit`)
    expect(audit.body.items[0]).toMatchObject({ action: 'project.timezone', reason: 'They are based in London', summary: { from: 'Africa/Freetown', to: 'Europe/London' } })
    expect((await new TestClient().put(path, { body: { timezone: 'UTC', reason: 'No session' } })).status).toBe(401)
  })
})

describe('testing the connection', () => {
  const originalFetch = globalThis.fetch
  const keep = { ...process.env }
  afterEach(() => {
    globalThis.fetch = originalFetch
    for (const key of Object.keys(process.env)) if (!(key in keep)) delete process.env[key]
    Object.assign(process.env, keep)
    resetEnvCache()
    vi.restoreAllMocks()
  })
  const configure = (values: Record<string, string>) => {
    Object.assign(process.env, values)
    resetEnvCache()
  }
  const test = () => admin.post<{ check: { ok: boolean; code: string | null; http: number | null; provider: string; sendMode: string } }>('/api/admin/notifications/test-connection', { body: {} })

  it('says a key is missing, without calling anyone', async () => {
    const fetchSpy = vi.fn()
    globalThis.fetch = fetchSpy as never
    delete process.env.ZIPH_API_KEY
    resetEnvCache()
    const result = await test()
    expect(result.body.check).toMatchObject({ ok: false, code: 'NO_API_KEY' })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('proves a working key even while sending is switched off, and sends no message', async () => {
    configure({ ZIPH_API_KEY: 'a-perfectly-good-key', ZIPH_SEND_ENABLED: 'false' })
    const calls: Array<{ url: string; method: string }> = []
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET' })
      return new Response(JSON.stringify({ data: { messages: [], next_cursor: null }, meta: { request_id: 'r1' } }), { status: 200 })
    }) as never
    const result = await test()
    expect(result.body.check).toMatchObject({ ok: true, code: null, provider: 'api.ziph.dev', sendMode: 'off' })
    expect(calls).toEqual([{ url: 'https://api.ziph.dev/v1/messages?limit=1', method: 'GET' }]) // one read, never a POST
  })

  it('names a rejected key, an expired plan and an unreachable address as different problems', async () => {
    configure({ ZIPH_API_KEY: 'a-perfectly-good-key' })
    const answer = (status: number, code: string) =>
      (globalThis.fetch = (async () => new Response(JSON.stringify({ data: null, error: { code, message: 'x' }, meta: {} }), { status })) as never)
    answer(401, 'AUTH_REQUIRED')
    expect((await test()).body.check).toMatchObject({ ok: false, code: 'AUTH_REQUIRED', http: 401 })
    answer(402, 'PLAN_EXPIRED')
    expect((await test()).body.check).toMatchObject({ ok: false, code: 'PLAN_EXPIRED', http: 402 })
    globalThis.fetch = (async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    }) as never
    expect((await test()).body.check).toMatchObject({ ok: false, code: 'NETWORK_DNS', http: null })
  })

  it('never returns the key or the full address, and is audited', async () => {
    configure({ ZIPH_API_KEY: 'a-very-secret-key-value', ZIPH_BASE_URL: 'https://staging-ziph.example.com/some/path' })
    globalThis.fetch = (async () => new Response('{}', { status: 500 })) as never
    const result = await test()
    const text = JSON.stringify(result.body)
    expect(text).not.toContain('a-very-secret-key-value')
    expect(text).not.toContain('/some/path')
    expect(result.body.check.provider).toBe('staging-ziph.example.com')
    const audit = await admin.get<Paged<AdminAuditEntryDto>>('/api/admin/audit?action=notifications.test_connection')
    expect(audit.body.items[0]).toMatchObject({ adminName: 'Ada Admin', summary: { ok: false } })
    expect(JSON.stringify(audit.body)).not.toContain('a-very-secret-key-value')
  })

  it('is not available to project members or signed-out clients', async () => {
    const collabo = await createCollabo()
    for (const client of [collabo.client, new TestClient()]) {
      expect((await client.post('/api/admin/notifications/test-connection', { body: {} })).status).toBe(401)
    }
  })
})

describe('who can reach the controls', () => {
  it('keeps every messaging control out of reach of project members and signed-out clients', async () => {
    const collabo: Collabo = await createCollabo()
    const paths: Array<[string, string]> = [
      ['GET', '/api/admin/notifications'],
      ['GET', '/api/admin/notifications/jobs'],
      ['POST', '/api/admin/notifications/pause'],
      ['POST', '/api/admin/notifications/resume'],
      ['POST', '/api/admin/notifications/run-daily'],
      ['GET', `/api/admin/projects/${collabo.projectId}/contacts`],
      ['PATCH', `/api/admin/projects/${collabo.projectId}/notification-settings`],
      ['POST', `/api/admin/projects/${collabo.projectId}/notifications/pause`],
    ]
    for (const [method, path] of paths) {
      for (const client of [collabo.client, new TestClient()]) {
        const result = await client.send<ApiErrorBody>(method as 'GET', path, { body: method === 'GET' ? undefined : { reason: 'trying' } })
        expect(result.status, `${method} ${path}`).toBe(401)
      }
    }
    // An unrelated Collabo's contact stays where it is.
    expect(await database.db.select().from(memberWhatsappContacts).where(eq(memberWhatsappContacts.projectId, collabo.projectId))).toHaveLength(0)
    expect((await database.db.select().from(projects).where(eq(projects.id, collabo.projectId)))[0]?.notificationsPausedAt).toBeNull()
  })
})
