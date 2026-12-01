import { eq, and } from 'drizzle-orm'
import { CONSENT_TEXT, CONSENT_VERSION } from '../../shared/consent.js'
import { maskPhone } from '../../shared/phone.js'
import type { StartVerificationResponse, WhatsappStatusDto } from '../../shared/types.js'
import type { Database } from '../db/client.js'
import { memberWhatsappContacts } from '../db/schema.js'
import { encryptPhone, phoneFingerprint } from '../security/contact-crypto.js'
import type { ApiResult, Collabo, TestClient } from './client.js'
import type { FakeProvider } from './provider.js'

let counter = 0
/** A number nobody has used in this test run (numbers are rate-limited per number, so each test needs its own). */
export function freshPhone(): string {
  counter += 1
  return `+2327${String(1000000 + counter * 7919).slice(0, 7)}`
}

export const startVerification = (client: TestClient, phone: string) =>
  client.post<{ verification: StartVerificationResponse }>('/api/me/whatsapp/start-verification', { body: { phone } })

export const verifyCode = (client: TestClient, code: string, consent?: boolean) =>
  client.post<{ verification?: StartVerificationResponse; whatsapp: WhatsappStatusDto }>('/api/me/whatsapp/verify', {
    body: { code, ...(consent === undefined ? {} : { consent }) },
  })

export const whatsappOf = async (client: TestClient): Promise<WhatsappStatusDto> => {
  const result: ApiResult<{ whatsapp: WhatsappStatusDto }> = await client.get('/api/me/whatsapp')
  return result.body.whatsapp
}

/** The whole honest path: ask for a code, read it off "the phone", enter it, tick the box. */
export async function enroll(client: TestClient, provider: FakeProvider, phone = freshPhone()): Promise<string> {
  const started = await startVerification(client, phone)
  if (started.status !== 200) throw new Error(`start failed: ${JSON.stringify(started.body)}`)
  const code = provider.lastCodeTo(phone)
  if (!code) throw new Error('no code was sent')
  const done = await verifyCode(client, code, true)
  if (done.status !== 200) throw new Error(`verify failed: ${JSON.stringify(done.body)}`)
  return phone
}

/**
 * Puts a verified, consented number straight into the database (skipping the code flow and its
 * rate limits) for tests that are about what happens AFTER enrolment.
 */
export async function seedContact(
  db: Database,
  team: Pick<Collabo, 'projectId' | 'member'>,
  memberName: string,
  options: { phone?: string; optedOut?: boolean } = {},
): Promise<string> {
  const phone = options.phone ?? freshPhone()
  await db.insert(memberWhatsappContacts).values({
    projectId: team.projectId,
    memberId: team.member(memberName).id,
    phoneCiphertext: encryptPhone(phone),
    phoneHash: phoneFingerprint(phone),
    phoneMasked: maskPhone(phone),
    verifiedAt: new Date(),
    consentVersion: CONSENT_VERSION,
    consentText: CONSENT_TEXT,
    consentedAt: new Date(),
    optedOutAt: options.optedOut ? new Date() : null,
  })
  return phone
}

export async function contactRow(db: Database, team: Pick<Collabo, 'projectId' | 'member'>, memberName: string) {
  const [row] = await db
    .select()
    .from(memberWhatsappContacts)
    .where(
      and(
        eq(memberWhatsappContacts.projectId, team.projectId),
        eq(memberWhatsappContacts.memberId, team.member(memberName).id),
      ),
    )
  return row ?? null
}
