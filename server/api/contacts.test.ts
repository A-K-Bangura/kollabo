import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CONSENT_TEXT, CONSENT_VERSION } from '../../shared/consent.js'
import type { ApiErrorBody } from '../../shared/errors.js'
import {
  memberPhoneVerifications,
  memberWhatsappConsents,
  memberWhatsappContacts,
  notificationAttempts,
  notificationJobs,
} from '../db/schema.js'
import { overrideTransport } from '../ziph/transport.js'
import { createCollabo } from '../test/client.js'
import { contactRow, enroll, freshPhone, seedContact, startVerification, verifyCode, whatsappOf } from '../test/contacts.js'
import { createTestDatabase, type TestDatabase } from '../test/database.js'
import { installFakeProvider, outcomes } from '../test/provider.js'

let database: TestDatabase
beforeAll(async () => {
  database = await createTestDatabase()
})
afterAll(() => database.close())

const challengesOf = (team: { projectId: string }) =>
  database.db.select().from(memberPhoneVerifications).where(eq(memberPhoneVerifications.projectId, team.projectId))

/** Every durable place a number or a code could be: none of them may hold either in the clear. */
async function everythingStored(): Promise<string> {
  return JSON.stringify([
    await database.db.select().from(memberWhatsappContacts),
    await database.db.select().from(memberPhoneVerifications),
    await database.db.select().from(memberWhatsappConsents),
    await database.db.select().from(notificationJobs),
    await database.db.select().from(notificationAttempts),
  ])
}

describe('when messages are not switched on', () => {
  it('refuses to start, says why, and never claims a number is verified', async () => {
    // No provider installed and sending is "off" (the default): no code can reach anyone.
    overrideTransport(null)
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const status = await whatsappOf(team.as('Mariama'))
    expect(status).toMatchObject({ available: false, unavailableReason: 'off', state: 'none', maskedPhone: null })

    const result = await startVerification(team.as('Mariama'), freshPhone())
    expect(result.status).toBe(503)
    expect((result.body as unknown as ApiErrorBody).error.code).toBe('NOTIFICATIONS_UNAVAILABLE')
    expect(await challengesOf(team)).toHaveLength(0)
    expect(await database.db.select().from(notificationJobs).where(eq(notificationJobs.projectId, team.projectId))).toHaveLength(0)
  })

  it('also refuses while an administrator has paused the platform, or the provider holds sending', async () => {
    const provider = installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama'] })
    expect((await whatsappOf(team.as('Mariama'))).available).toBe(true)

    const { pausePlatform, resumePlatform } = await import('../notifications/platform.js')
    await database.db.execute(sql`insert into admin_users (id, name, email) values ('a-1', 'Root', 'root@example.test') on conflict do nothing`)
    await pausePlatform(database.db, 'a-1', 'Maintenance')
    expect(await whatsappOf(team.as('Mariama'))).toMatchObject({ available: false, unavailableReason: 'paused' })
    expect((await startVerification(team.as('Mariama'), freshPhone())).status).toBe(503)
    await resumePlatform(database.db)
    expect(provider.requests).toHaveLength(0)
  })
})

describe('enrolling a number', () => {
  it('needs a real code to the number AND a ticked consent box, then records both', async () => {
    const provider = installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const mariama = team.as('Mariama')
    const phone = freshPhone()

    const started = await startVerification(mariama, phone)
    expect(started.status).toBe(200)
    expect(started.body.verification).toMatchObject({ step: 'verify_new', delivery: 'sent', resendsLeft: 3 })
    expect(started.body.verification.maskedTo).toMatch(/^\+232•+\d{3}$/)

    // Exactly one message, to exactly that number, carrying only a code (no task, no project code, no secret).
    expect(provider.requests).toHaveLength(1)
    expect(provider.toOf(0)).toBe(phone)
    expect(provider.textOf(0)).toMatch(/^Your Collabo verification code is \d{6}\. It expires in 10 minutes\./)
    expect(provider.requests[0]!.idempotencyKey).toMatch(/^collabo-notification-[0-9a-f-]{36}$/)
    const code = provider.lastCodeTo(phone)!
    expect(await whatsappOf(mariama)).toMatchObject({ state: 'none', pending: { purpose: 'enroll' } })

    // Forgetting the box does not spend a guess.
    const noConsent = await verifyCode(mariama, code)
    expect(noConsent.status).toBe(422)
    expect((noConsent.body as unknown as ApiErrorBody).error.code).toBe('CONSENT_REQUIRED')
    expect((await challengesOf(team))[0]?.attempts).toBe(0)
    expect((await verifyCode(mariama, code, false)).status).toBe(422)

    const done = await verifyCode(mariama, code, true)
    expect(done.status).toBe(200)
    expect(done.body.whatsapp).toMatchObject({ state: 'active', pending: null })
    expect(done.body.whatsapp.maskedPhone).toBe(started.body.verification.maskedTo)

    const row = await contactRow(database.db, team, 'Mariama')
    expect(row).toMatchObject({ consentVersion: CONSENT_VERSION, consentText: CONSENT_TEXT, optedOutAt: null })
    expect(row?.verifiedAt).toBeInstanceOf(Date)
    expect(row?.consentedAt).toBeInstanceOf(Date)
    const log = await database.db.select().from(memberWhatsappConsents).where(eq(memberWhatsappConsents.projectId, team.projectId))
    expect(log).toMatchObject([{ event: 'verified_consented', consentVersion: CONSENT_VERSION }])
  })

  it('never stores the number, a code or a message in the clear, and never returns the number', async () => {
    const provider = installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const phone = await enroll(team.as('Mariama'), provider)
    const code = provider.requests.map((_, index) => /\d{6}/.exec(provider.textOf(index))?.[0]).find(Boolean)!

    const stored = await everythingStored()
    expect(stored).not.toContain(phone)
    expect(stored).not.toContain(phone.slice(1))
    expect(stored).not.toContain(code)
    expect(stored).not.toContain('verification code')

    const row = await contactRow(database.db, team, 'Mariama')
    expect(row?.phoneCiphertext).toMatch(/^v1\.[0-9a-f]{8}\./)
    expect(row?.phoneHash).toMatch(/^[0-9a-f]{64}$/)

    // Nothing the API hands to anyone, member or not, carries it.
    const reads = await Promise.all(
      ['/api/members', '/api/project', '/api/owner', '/api/me/whatsapp', '/api/project/notification-settings', '/api/tasks'].map(
        async (path) => JSON.stringify((await team.client.get(path)).body) + JSON.stringify((await team.as('Mariama').get(path)).body),
      ),
    )
    for (const body of reads) {
      expect(body).not.toContain(phone)
      expect(body).not.toContain(phone.slice(1))
    }
  })

  it('refuses a wrong code, an expired one and a used one, all with the same answer', async () => {
    const provider = installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const mariama = team.as('Mariama')
    const phone = freshPhone()
    await startVerification(mariama, phone)
    const code = provider.lastCodeTo(phone)!
    const wrong = code === '000000' ? '111111' : '000000'

    const bad = await verifyCode(mariama, wrong, true)
    expect(bad.status).toBe(401)
    expect((bad.body as unknown as ApiErrorBody).error.code).toBe('CODE_INVALID')
    expect((await whatsappOf(mariama)).state).toBe('none')

    await database.db.update(memberPhoneVerifications).set({ expiresAt: sql`now() - interval '1 second'` }).where(eq(memberPhoneVerifications.projectId, team.projectId))
    // An expired check is simply gone: there is nothing to enter a code for.
    expect((await verifyCode(mariama, code, true)).status).toBe(409)
    expect((await whatsappOf(mariama)).pending).toBeNull()

    await startVerification(mariama, phone)
    const second = provider.lastCodeTo(phone)!
    expect((await verifyCode(mariama, second, true)).status).toBe(200)
    expect((await verifyCode(mariama, second, true)).status).toBe(409) // used
  })

  it('kills the check after five wrong guesses, even if the right code follows', async () => {
    const provider = installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const mariama = team.as('Mariama')
    const phone = freshPhone()
    await startVerification(mariama, phone)
    const code = provider.lastCodeTo(phone)!
    const wrong = code === '123456' ? '654321' : '123456'
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await verifyCode(mariama, wrong, true)).status).toBe(401)
    }
    expect((await verifyCode(mariama, code, true)).status).toBe(409)
    expect((await whatsappOf(mariama)).state).toBe('none')
    expect(await contactRow(database.db, team, 'Mariama')).toBeNull()
  })

  it('never says a number is verified when the provider is down or refuses it', async () => {
    const provider = installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })

    provider.script.push(outcomes.rejected())
    const refused = await startVerification(team.as('Mariama'), freshPhone())
    expect(refused.status).toBe(200)
    expect(refused.body.verification.delivery).toBe('failed')
    expect((await whatsappOf(team.as('Mariama'))).pending).toBeNull()

    provider.script.push(outcomes.retry())
    const down = await startVerification(team.as('Ibrahim'), freshPhone())
    expect(down.body.verification.delivery).toBe('queued')
    expect(await contactRow(database.db, team, 'Ibrahim')).toBeNull()
    expect((await whatsappOf(team.as('Ibrahim'))).state).toBe('none')
  })

  it('refuses something that is not an international number', async () => {
    installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama'] })
    for (const phone of ['076123456', 'hello', '+0123456789', '+23', '+1111111111']) {
      const result = await startVerification(team.as('Mariama'), phone)
      expect(result.status).toBe(400)
    }
  })

  it('does not assume the number is Sierra Leonean', async () => {
    const provider = installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const phone = '+447700900123'
    expect((await startVerification(team.as('Mariama'), '+44 7700 900123')).status).toBe(200)
    expect(provider.toOf(0)).toBe(phone)
  })
})

describe('nobody can take over, or discover, another person’s number', () => {
  it('sends the code for a CHANGE to the number already on file, never to the new one', async () => {
    const provider = installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const mariama = team.as('Mariama')
    const original = await enroll(mariama, provider)
    const sentBefore = provider.requests.length

    // Someone else, holding only the project code, picks Mariama's name and offers a number of their own.
    const attacker = team.as('Mariama')
    const attackerPhone = freshPhone()
    const started = await startVerification(attacker, attackerPhone)
    expect(started.body.verification.step).toBe('verify_current')
    expect(provider.requests).toHaveLength(sentBefore + 1)
    expect(provider.toOf(sentBefore)).toBe(original)
    expect(provider.requests.some((_, index) => provider.toOf(index) === attackerPhone)).toBe(false)

    // They cannot proceed: they do not have the code that went to Mariama's phone.
    expect((await verifyCode(attacker, '000000')).status).toBe(401)
    expect((await contactRow(database.db, team, 'Mariama'))?.phoneHash).toBeDefined()
    expect(provider.requests.some((_, index) => provider.toOf(index) === attackerPhone)).toBe(false)
  })

  it('lets the real holder change number in two steps: prove the old one, then prove the new one', async () => {
    const provider = installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const mariama = team.as('Mariama')
    const original = await enroll(mariama, provider)
    const next = freshPhone()

    await startVerification(mariama, next)
    const codeToOld = provider.lastCodeTo(original)!
    const step = await verifyCode(mariama, codeToOld) // no tick box yet: this step only proves the old number
    expect(step.status).toBe(200)
    expect(step.body.verification).toMatchObject({ step: 'verify_new', delivery: 'sent' })
    expect((await contactRow(database.db, team, 'Mariama'))?.phoneMasked).not.toContain(next.slice(-3).repeat(2))
    expect(provider.lastCodeTo(next)).toMatch(/^\d{6}$/)

    const done = await verifyCode(mariama, provider.lastCodeTo(next)!, true)
    expect(done.status).toBe(200)
    const log = await database.db.select().from(memberWhatsappConsents).where(eq(memberWhatsappConsents.projectId, team.projectId))
    expect(log.map((entry) => entry.event)).toEqual(['verified_consented', 'number_changed'])
    // The old number is gone entirely (nothing keeps it).
    expect(await everythingStored()).not.toContain(original)
  })

  it('does not let "remove, then enrol my own" bypass that: removal also needs a code to the number on file', async () => {
    const provider = installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const mariama = team.as('Mariama')
    const original = await enroll(mariama, provider)

    const started = await mariama.post<{ verification: { step: string } }>('/api/me/whatsapp/start-removal')
    expect(started.body.verification.step).toBe('verify_removal')
    expect(provider.toOf(provider.requests.length - 1)).toBe(original)
    expect(await contactRow(database.db, team, 'Mariama')).not.toBeNull()
    expect((await verifyCode(team.as('Mariama'), '000000')).status).toBe(401)

    expect((await verifyCode(mariama, provider.lastCodeTo(original)!)).status).toBe(200)
    expect(await contactRow(database.db, team, 'Mariama')).toBeNull()
    const log = await database.db.select().from(memberWhatsappConsents).where(eq(memberWhatsappConsents.projectId, team.projectId))
    expect(log.map((entry) => entry.event)).toEqual(['verified_consented', 'removed'])
  })

  it('lets anyone switch messages OFF at once, but switching them back ON needs a code to the same number', async () => {
    const provider = installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const mariama = team.as('Mariama')
    const phone = await enroll(mariama, provider)

    const off = await team.as('Mariama').post<{ whatsapp: { state: string } }>('/api/me/whatsapp/opt-out')
    expect(off.body.whatsapp.state).toBe('opted_out')
    expect((await team.as('Mariama').post('/api/me/whatsapp/opt-out')).status).toBe(200) // idempotent

    // Back on: the code goes to the number on file, and the consent is recorded again.
    const sentBefore = provider.requests.length
    const again = await startVerification(mariama, phone)
    expect(again.body.verification.step).toBe('verify_reenable')
    expect(provider.toOf(sentBefore)).toBe(phone)
    expect((await verifyCode(mariama, provider.lastCodeTo(phone)!)).status).toBe(422) // needs the tick box
    expect((await verifyCode(mariama, provider.lastCodeTo(phone)!, true)).status).toBe(200)
    expect((await whatsappOf(mariama)).state).toBe('active')
    const log = await database.db.select().from(memberWhatsappConsents).where(eq(memberWhatsappConsents.projectId, team.projectId))
    expect(log.map((entry) => entry.event)).toEqual(['verified_consented', 'opted_out', 'opted_in_again'])
  })

  it('answers the same whether or not the number belongs to someone else here, and sends nothing in that case', async () => {
    const provider = installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama', 'Ibrahim'] })
    const taken = await seedContact(database.db, team, 'Mariama')
    const free = freshPhone()

    const sentBefore = provider.requests.length
    const forTaken = await startVerification(team.as('Ibrahim'), taken)
    const forFree = await startVerification(team.as('Ibrahim'), free)
    expect(forTaken.status).toBe(200)
    expect({ ...forTaken.body.verification, maskedTo: '', expiresAt: '' }).toEqual({ ...forFree.body.verification, maskedTo: '', expiresAt: '' })
    // Only the free number was actually messaged, and nothing was sent to the taken one.
    expect(provider.requests).toHaveLength(sentBefore + 1)
    expect(provider.requests.some((_, index) => provider.toOf(index) === taken)).toBe(false)

    // Entering any code for the taken number fails like any other wrong code, and Mariama is untouched.
    await startVerification(team.as('Ibrahim'), taken)
    for (const guess of ['000000', '123456']) expect((await verifyCode(team.as('Ibrahim'), guess, true)).status).toBe(401)
    expect(await contactRow(database.db, team, 'Ibrahim')).toBeNull()
    expect(await contactRow(database.db, team, 'Mariama')).not.toBeNull()
  })

  it('allows the same number in a different Collabo (a person can be in several)', async () => {
    const provider = installFakeProvider()
    const a = await createCollabo({ name: 'A', memberNames: ['Amir'] })
    const b = await createCollabo({ name: 'B', memberNames: ['Bo'] })
    const phone = await enroll(a.as('Amir'), provider)
    await enroll(b.as('Bo'), provider, phone)
    expect((await whatsappOf(b.as('Bo'))).state).toBe('active')
  })

  it('keeps one Collabo’s contacts out of reach of another', async () => {
    const provider = installFakeProvider()
    const a = await createCollabo({ name: 'A', memberNames: ['Amir'] })
    const b = await createCollabo({ name: 'B', memberNames: ['Bo'] })
    await enroll(a.as('Amir'), provider)
    expect((await whatsappOf(b.as('Bo'))).state).toBe('none')
    // B cannot even name A's member: the id is not a member of B.
    const stranger = b.client.clone()
    stranger.memberId = a.member('Amir').id
    expect((await stranger.get('/api/me/whatsapp')).status).toBe(400)
  })
})

describe('what keeps code messages from becoming a cost or a nuisance', () => {
  it('allows only so many codes per number, however many people ask', async () => {
    const provider = installFakeProvider()
    const phone = freshPhone()
    const statuses: number[] = []
    for (let index = 0; index < 6; index += 1) {
      const team = await createCollabo({ name: `Flood ${index}`, memberNames: ['Mariama'] })
      statuses.push((await startVerification(team.as('Mariama'), phone)).status)
    }
    expect(statuses.filter((status) => status === 200)).toHaveLength(4)
    expect(statuses.filter((status) => status === 429)).toHaveLength(2)
    expect(provider.requests.filter((_, index) => provider.toOf(index) === phone)).toHaveLength(4)
  })

  it('allows only so many codes per person', async () => {
    const provider = installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const mariama = team.as('Mariama')
    const results: number[] = []
    for (let index = 0; index < 7; index += 1) results.push((await startVerification(mariama, freshPhone())).status)
    expect(results.slice(0, 5).every((status) => status === 200)).toBe(true)
    expect(results.slice(5).every((status) => status === 429)).toBe(true)
    expect(provider.requests).toHaveLength(5)
  })

  it('caps resends, spaces them out, and invalidates the previous code each time', async () => {
    const provider = installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama'] })
    const mariama = team.as('Mariama')
    const phone = freshPhone()
    await startVerification(mariama, phone)
    const first = provider.lastCodeTo(phone)!

    const tooSoon = await mariama.post<ApiErrorBody>('/api/me/whatsapp/resend')
    expect(tooSoon.status).toBe(429)
    expect(Number(tooSoon.headers.get('retry-after'))).toBeGreaterThan(0)

    const ageIt = () =>
      database.db.update(memberPhoneVerifications).set({ lastSentAt: sql`now() - interval '2 minutes'` }).where(eq(memberPhoneVerifications.projectId, team.projectId))
    for (let resend = 1; resend <= 3; resend += 1) {
      await ageIt()
      const sent = await mariama.post<{ verification: { resendsLeft: number } }>('/api/me/whatsapp/resend')
      expect(sent.status).toBe(200)
      expect(sent.body.verification.resendsLeft).toBe(3 - resend)
    }
    await ageIt()
    expect((await mariama.post('/api/me/whatsapp/resend')).status).toBe(429)

    const latest = provider.lastCodeTo(phone)!
    expect(latest).not.toBe(first)
    expect((await verifyCode(mariama, first, true)).status).toBe(401) // the first code died with the resend
    expect((await verifyCode(mariama, latest, true)).status).toBe(200)
  })
})

describe('opting out and clearing', () => {
  it('stops everything still waiting for that person at once', async () => {
    installFakeProvider()
    const team = await createCollabo({ memberNames: ['Mariama'] })
    await seedContact(database.db, team, 'Mariama')
    const { createTask } = await import('../test/client.js')
    await createTask(team.client, { title: 'Prepare slides', assigneeIds: [team.member('Mariama').id] })
    const queued = await database.db.select().from(notificationJobs).where(eq(notificationJobs.projectId, team.projectId))
    expect(queued).toMatchObject([{ status: 'queued', event: 'assignment' }])

    await team.as('Mariama').post('/api/me/whatsapp/opt-out')
    const after = await database.db.select().from(notificationJobs).where(eq(notificationJobs.projectId, team.projectId))
    expect(after).toMatchObject([{ status: 'cancelled', cancellationReason: 'no_consent' }])
  })
})
