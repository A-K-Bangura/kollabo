import { randomUUID } from 'node:crypto'
import { and, eq, isNull, ne, sql } from 'drizzle-orm'
import { CONSENT_TEXT, CONSENT_VERSION } from '../../shared/consent.js'
import type { VerificationPurpose } from '../../shared/constants.js'
import { maskPhone } from '../../shared/phone.js'
import type { StartVerificationResponse, WhatsappStatusDto } from '../../shared/types.js'
import type { Database } from '../db/client.js'
import {
  memberPhoneVerifications,
  memberWhatsappConsents,
  memberWhatsappContacts,
  members,
  notificationJobs,
  projects,
} from '../db/schema.js'
import { requireContactKey } from '../env.js'
import { ApiError, pgErrorCode, UNIQUE_VIOLATION } from '../errors.js'
import { dispatchDue } from '../notifications/dispatch.js'
import { appLink } from '../notifications/app-link.js'
import { composeWhatsappBody } from '../notifications/footer.js'
import { otpText } from '../notifications/messages.js'
import { cancelQueued, enqueueOtp } from '../notifications/outbox.js'
import { getPlatform, sendingBlockedReason } from '../notifications/platform.js'
import { getSettings, toSettingsDto } from '../notifications/settings.js'
import { decryptPhone, encryptPhone, phoneFingerprint } from '../security/contact-crypto.js'
import {
  assertWithinLimit,
  consumeAttempt,
  OTP_GLOBAL_POLICY,
  OTP_IP_POLICY,
  OTP_MEMBER_POLICY,
  OTP_PHONE_POLICY,
  OTP_PROJECT_POLICY,
  OTP_VERIFY_IP_POLICY,
  recordAttempt,
} from '../security/rate-limit.js'
import { generateOtp, hashesMatch, keyedHash } from '../security/tokens.js'
import { configuredChannelId, selectTransport, sendMode } from '../ziph/transport.js'

export const OTP_TTL_SECONDS = 10 * 60
export const OTP_MAX_ATTEMPTS = 5
export const OTP_MAX_RESENDS = 3
export const OTP_RESEND_SPACING_SECONDS = 60

const codeHash = (verificationId: string, purpose: VerificationPurpose, code: string) =>
  keyedHash('phone-otp', `${verificationId}:${purpose}:${code}`)

type Challenge = typeof memberPhoneVerifications.$inferSelect
type Contact = typeof memberWhatsappContacts.$inferSelect
export interface ContactActor {
  projectId: string
  memberId: string
  name: string
}

/* ------------------------------- availability ------------------------------ */

/**
 * Whether a code can really be delivered right now. A member can only be enrolled if it can: a
 * number is never marked verified without a real code having reached a real person.
 */
export async function availability(db: Database): Promise<Pick<WhatsappStatusDto, 'available' | 'unavailableReason'>> {
  try {
    requireContactKey()
  } catch {
    return { available: false, unavailableReason: 'misconfigured' }
  }
  const mode = sendMode()
  if (mode === 'off') return { available: false, unavailableReason: 'off' }
  if (mode === 'dry_run') return { available: false, unavailableReason: 'dry_run' }
  const choice = selectTransport()
  if (!choice.ok) return { available: false, unavailableReason: 'misconfigured' }
  // No way back to the website means no message can be sent, a verification code included.
  if (!appLink().ok) return { available: false, unavailableReason: 'misconfigured' }
  if (sendingBlockedReason(await getPlatform(db))) return { available: false, unavailableReason: 'paused' }
  return { available: true, unavailableReason: null }
}

async function requireAvailable(db: Database): Promise<void> {
  if (!(await availability(db)).available) throw new ApiError('NOTIFICATIONS_UNAVAILABLE')
}

/* --------------------------------- reading --------------------------------- */

async function loadContact(db: Database, projectId: string, memberId: string): Promise<Contact | null> {
  const [row] = await db
    .select()
    .from(memberWhatsappContacts)
    .where(and(eq(memberWhatsappContacts.projectId, projectId), eq(memberWhatsappContacts.memberId, memberId)))
  return row ?? null
}

/** The member's open phone check, if it is still open (an expired one is closed on the way). */
async function loadPending(db: Database, projectId: string, memberId: string): Promise<Challenge | null> {
  const [row] = await db
    .select()
    .from(memberPhoneVerifications)
    .where(
      and(
        eq(memberPhoneVerifications.projectId, projectId),
        eq(memberPhoneVerifications.memberId, memberId),
        eq(memberPhoneVerifications.status, 'pending'),
      ),
    )
  if (!row) return null
  if (row.expiresAt.getTime() <= Date.now()) {
    await closeChallenge(db, row, 'expired')
    return null
  }
  return row
}

export async function statusFor(db: Database, projectId: string, memberId: string): Promise<WhatsappStatusDto> {
  const [contact, pending, settings, project, avail] = await Promise.all([
    loadContact(db, projectId, memberId),
    loadPending(db, projectId, memberId),
    getSettings(db, projectId),
    db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { notificationsPausedAt: true } }),
    availability(db),
  ])
  return {
    ...avail,
    state: !contact ? 'none' : contact.optedOutAt ? 'opted_out' : 'active',
    maskedPhone: contact?.phoneMasked ?? null,
    verifiedAt: contact?.verifiedAt.toISOString() ?? null,
    consentedAt: contact?.consentedAt.toISOString() ?? null,
    optedOutAt: contact?.optedOutAt?.toISOString() ?? null,
    pending: pending
      ? {
          purpose: pending.purpose,
          maskedTo: pending.phoneMasked,
          expiresAt: pending.expiresAt.toISOString(),
          resendsLeft: Math.max(0, OTP_MAX_RESENDS - pending.resends),
          canResendAt: new Date(pending.lastSentAt.getTime() + OTP_RESEND_SPACING_SECONDS * 1000).toISOString(),
        }
      : null,
    consent: { version: CONSENT_VERSION, text: CONSENT_TEXT },
    settings: toSettingsDto(settings),
    projectPaused: project?.notificationsPausedAt != null,
  }
}

/* --------------------------------- sending --------------------------------- */

async function closeChallenge(db: Database, challenge: Challenge, status: 'verified' | 'expired' | 'cancelled'): Promise<void> {
  await db
    .update(memberPhoneVerifications)
    .set({ status, resolvedAt: sql`now()` })
    .where(and(eq(memberPhoneVerifications.id, challenge.id), eq(memberPhoneVerifications.status, 'pending')))
  await dropCodeMessages(db, challenge.id)
}

/** A code that has served its purpose (or can no longer be used) is not kept: unsent messages are cancelled and sent ones lose their text. */
async function dropCodeMessages(db: Database, verificationId: string): Promise<void> {
  await db
    .update(notificationJobs)
    .set({ status: 'cancelled', cancellationReason: 'verification_closed', finishedAt: sql`now()`, updatedAt: sql`now()` })
    .where(
      and(
        eq(notificationJobs.verificationId, verificationId),
        eq(notificationJobs.status, 'queued'),
        eq(notificationJobs.maybeSent, false),
      ),
    )
  await db
    .update(notificationJobs)
    .set({ payloadCiphertext: null, updatedAt: sql`now()` })
    .where(
      and(
        eq(notificationJobs.verificationId, verificationId),
        sql`${notificationJobs.status} in ('submitted', 'failed', 'cancelled', 'uncertain')`,
      ),
    )
}

/** Every direction a flood could come from is limited before a single code is paid for. */
async function limitCodeSends(db: Database, request: Request, actor: ContactActor, destination: string): Promise<void> {
  await consumeAttempt(db, OTP_MEMBER_POLICY, request, `${actor.projectId}:${actor.memberId}`)
  await consumeAttempt(db, OTP_PHONE_POLICY, request, phoneFingerprint(destination))
  await consumeAttempt(db, OTP_IP_POLICY, request)
  await consumeAttempt(db, OTP_PROJECT_POLICY, request, actor.projectId)
  await consumeAttempt(db, OTP_GLOBAL_POLICY, request, 'everyone')
}

const STEP: Record<VerificationPurpose, StartVerificationResponse['step']> = {
  enroll: 'verify_new',
  authorise_change: 'verify_current',
  reenable: 'verify_reenable',
  remove: 'verify_removal',
}

/** Sends the code through the outbox, right now, and reports honestly what became of it. */
async function deliverCode(
  db: Database,
  input: { actor: ContactActor; challengeId: string; sendNumber: number; destination: string; code: string },
): Promise<StartVerificationResponse['delivery']> {
  // Like every message, a code ends with the website address. `availability` has already refused to start a
  // check without one; this is the belt to that pair of braces.
  const link = appLink()
  if (!link.ok) throw new ApiError('NOTIFICATIONS_UNAVAILABLE')
  const { body } = composeWhatsappBody({
    to: input.destination,
    text: otpText(input.code, OTP_TTL_SECONDS / 60),
    channelId: configuredChannelId(),
    appUrl: link.url,
  })
  const jobId = await enqueueOtp(db, {
    projectId: input.actor.projectId,
    memberId: input.actor.memberId,
    verificationId: input.challengeId,
    sendNumber: input.sendNumber,
    body,
    destinationMasked: maskPhone(input.destination),
    expiresInSeconds: OTP_TTL_SECONDS,
  })
  await dispatchDue(db, { maxJobs: 1, deadlineMs: 6000, onlyJobId: jobId })
  const [job] = await db.select({ status: notificationJobs.status }).from(notificationJobs).where(eq(notificationJobs.id, jobId))
  if (job?.status === 'submitted') return 'sent'
  if (job?.status === 'queued') return 'queued'
  return 'failed'
}

async function issueChallenge(
  db: Database,
  request: Request,
  input: {
    actor: ContactActor
    purpose: VerificationPurpose
    /** Where the code goes. */
    destination: string
    /** For `authorise_change`: the number the member wants next. */
    next?: string
    /** False for a number that belongs to someone else here: the answer looks the same, nothing is sent. */
    deliverable: boolean
  },
): Promise<StartVerificationResponse> {
  await limitCodeSends(db, request, input.actor, input.destination)

  // Starting a new check replaces any open one.
  const open = await loadPending(db, input.actor.projectId, input.actor.memberId)
  if (open) await closeChallenge(db, open, 'cancelled')

  const id = randomUUID()
  const code = generateOtp()
  const [challenge] = await db
    .insert(memberPhoneVerifications)
    .values({
      id,
      projectId: input.actor.projectId,
      memberId: input.actor.memberId,
      purpose: input.purpose,
      phoneCiphertext: encryptPhone(input.destination),
      phoneHash: phoneFingerprint(input.destination),
      phoneMasked: maskPhone(input.destination),
      ...(input.next
        ? {
            nextPhoneCiphertext: encryptPhone(input.next),
            nextPhoneHash: phoneFingerprint(input.next),
            nextPhoneMasked: maskPhone(input.next),
          }
        : {}),
      codeHash: codeHash(id, input.purpose, code),
      maxAttempts: OTP_MAX_ATTEMPTS,
      deliverable: input.deliverable,
      expiresAt: sql`now() + make_interval(secs => ${OTP_TTL_SECONDS})`,
    })
    .returning()
  if (!challenge) throw new Error('Verification insert returned no row')

  let delivery: StartVerificationResponse['delivery'] = 'sent'
  if (input.deliverable) {
    delivery = await deliverCode(db, { actor: input.actor, challengeId: id, sendNumber: 0, destination: input.destination, code })
    if (delivery === 'failed') await closeChallenge(db, challenge, 'cancelled')
  }
  return {
    step: STEP[input.purpose],
    maskedTo: challenge.phoneMasked,
    expiresAt: challenge.expiresAt.toISOString(),
    resendsLeft: OTP_MAX_RESENDS,
    delivery,
  }
}

/** True when this number is already some OTHER member's in this Collabo. */
async function takenByAnother(db: Database, actor: ContactActor, phone: string): Promise<boolean> {
  const [row] = await db
    .select({ id: memberWhatsappContacts.id })
    .from(memberWhatsappContacts)
    .where(
      and(
        eq(memberWhatsappContacts.projectId, actor.projectId),
        eq(memberWhatsappContacts.phoneHash, phoneFingerprint(phone)),
        ne(memberWhatsappContacts.memberId, actor.memberId),
      ),
    )
  return row !== undefined
}

/**
 * Asks for a code. What gets sent where decides who can change what:
 *
 *  - no number yet            a code to the NEW number (proves they control it).
 *  - same number, switched off  a code to that SAME number: turning messages back on needs the number's holder.
 *  - a different number        a code to the number ALREADY ON FILE first. Holding the project code and
 *                              picking someone's name is not enough to take over their contact: whoever
 *                              wants to change it has to be able to read the old number.
 *
 * A number that already belongs to someone else in the Collabo gets an identical-looking answer
 * and no message, so this cannot be used to find out who has what number.
 */
export async function startVerification(
  db: Database,
  request: Request,
  input: { actor: ContactActor; phone: string },
): Promise<StartVerificationResponse> {
  await requireAvailable(db)
  const contact = await loadContact(db, input.actor.projectId, input.actor.memberId)

  if (!contact) {
    return issueChallenge(db, request, {
      actor: input.actor,
      purpose: 'enroll',
      destination: input.phone,
      deliverable: !(await takenByAnother(db, input.actor, input.phone)),
    })
  }

  const current = decryptPhone(contact.phoneCiphertext)
  if (phoneFingerprint(input.phone) === contact.phoneHash) {
    if (!contact.optedOutAt) {
      throw new ApiError('PROJECT_STATE_INVALID', { message: 'This number is already set up for messages.' })
    }
    return issueChallenge(db, request, { actor: input.actor, purpose: 'reenable', destination: current, deliverable: true })
  }
  return issueChallenge(db, request, {
    actor: input.actor,
    purpose: 'authorise_change',
    destination: current,
    next: input.phone,
    deliverable: true,
  })
}

/** Asks for a code to the number on file, to confirm that the person asking for its removal can read it. */
export async function startRemoval(db: Database, request: Request, actor: ContactActor): Promise<StartVerificationResponse> {
  await requireAvailable(db)
  const contact = await loadContact(db, actor.projectId, actor.memberId)
  if (!contact) throw new ApiError('CONTACT_NOT_FOUND')
  return issueChallenge(db, request, {
    actor,
    purpose: 'remove',
    destination: decryptPhone(contact.phoneCiphertext),
    deliverable: true,
  })
}

/** A fresh code for the open check (never the old one: asking again invalidates it). */
export async function resendCode(db: Database, request: Request, actor: ContactActor): Promise<StartVerificationResponse> {
  await requireAvailable(db)
  const challenge = await loadPending(db, actor.projectId, actor.memberId)
  if (!challenge) throw new ApiError('CODE_REQUIRED')
  if (challenge.resends >= OTP_MAX_RESENDS) throw new ApiError('RATE_LIMITED')
  const wait = OTP_RESEND_SPACING_SECONDS * 1000 - (Date.now() - challenge.lastSentAt.getTime())
  if (wait > 0) {
    throw new ApiError('RATE_LIMITED', { headers: { 'retry-after': String(Math.ceil(wait / 1000)) } })
  }

  const destination = decryptPhone(challenge.phoneCiphertext)
  await limitCodeSends(db, request, actor, destination)

  const code = generateOtp()
  const sendNumber = challenge.resends + 1
  await db
    .update(memberPhoneVerifications)
    .set({
      codeHash: codeHash(challenge.id, challenge.purpose, code),
      resends: sendNumber,
      lastSentAt: sql`now()`,
      expiresAt: sql`now() + make_interval(secs => ${OTP_TTL_SECONDS})`,
    })
    .where(and(eq(memberPhoneVerifications.id, challenge.id), eq(memberPhoneVerifications.status, 'pending')))
  // The earlier code can no longer be used, so its message (if still waiting) is withdrawn.
  await dropCodeMessages(db, challenge.id)

  let delivery: StartVerificationResponse['delivery'] = 'sent'
  if (challenge.deliverable) {
    delivery = await deliverCode(db, { actor, challengeId: challenge.id, sendNumber, destination, code })
  }
  return {
    step: STEP[challenge.purpose],
    maskedTo: challenge.phoneMasked,
    expiresAt: new Date(Date.now() + OTP_TTL_SECONDS * 1000).toISOString(),
    resendsLeft: Math.max(0, OTP_MAX_RESENDS - sendNumber),
    delivery,
  }
}

/* -------------------------------- verifying -------------------------------- */

export type VerifyResult =
  | { done: true }
  | { done: false; next: StartVerificationResponse }

/**
 * Checks the code someone typed. A wrong guess is counted in its own, already-committed statement
 * BEFORE the code is compared, so it stays counted however the request ends, and the check dies
 * after OTP_MAX_ATTEMPTS. Every refusal looks the same (an invalid or expired code, a number that
 * belongs to someone else), so nothing here tells an outsider anything.
 */
export async function verifyCode(
  db: Database,
  request: Request,
  input: { actor: ContactActor; code: string; consent: boolean },
): Promise<VerifyResult> {
  await assertWithinLimit(db, OTP_VERIFY_IP_POLICY, request)

  const open = await loadPending(db, input.actor.projectId, input.actor.memberId)
  if (!open) throw new ApiError('CODE_REQUIRED')
  // Agreement is checked before the code is spent: forgetting the tick box must not cost a guess.
  const needsConsent = open.purpose === 'enroll' || open.purpose === 'reenable'
  if (needsConsent && !input.consent) throw new ApiError('CONSENT_REQUIRED')

  const [counted] = await db
    .update(memberPhoneVerifications)
    .set({ attempts: sql`${memberPhoneVerifications.attempts} + 1` })
    .where(
      and(
        eq(memberPhoneVerifications.id, open.id),
        eq(memberPhoneVerifications.status, 'pending'),
        sql`${memberPhoneVerifications.expiresAt} > now()`,
        sql`${memberPhoneVerifications.attempts} < ${memberPhoneVerifications.maxAttempts}`,
      ),
    )
    .returning()
  if (!counted) {
    await recordAttempt(db, OTP_VERIFY_IP_POLICY, request)
    await closeChallenge(db, open, 'cancelled')
    throw new ApiError('CODE_INVALID')
  }

  const matches =
    counted.deliverable && hashesMatch(codeHash(counted.id, counted.purpose, input.code), counted.codeHash)
  if (!matches) {
    await recordAttempt(db, OTP_VERIFY_IP_POLICY, request)
    if (counted.attempts >= counted.maxAttempts) await closeChallenge(db, counted, 'cancelled')
    throw new ApiError('CODE_INVALID')
  }

  if (counted.purpose === 'authorise_change') {
    // The number on file has proved itself. Now the new number has to prove itself too.
    await closeChallenge(db, counted, 'verified')
    const next = decryptNextPhone(counted)
    const next_ = await issueChallenge(db, request, {
      actor: input.actor,
      purpose: 'enroll',
      destination: next,
      deliverable: !(await takenByAnother(db, input.actor, next)),
    })
    return { done: false, next: next_ }
  }

  await db.transaction(async (tx) => {
    const [closed] = await tx
      .update(memberPhoneVerifications)
      .set({ status: 'verified', resolvedAt: sql`now()` })
      .where(and(eq(memberPhoneVerifications.id, counted.id), eq(memberPhoneVerifications.status, 'pending')))
      .returning({ id: memberPhoneVerifications.id })
    if (!closed) throw new ApiError('CODE_INVALID')

    if (counted.purpose === 'remove') {
      const [removed] = await tx
        .delete(memberWhatsappContacts)
        .where(and(eq(memberWhatsappContacts.projectId, counted.projectId), eq(memberWhatsappContacts.memberId, counted.memberId)))
        .returning({ masked: memberWhatsappContacts.phoneMasked })
      await tx.insert(memberWhatsappConsents).values({
        projectId: counted.projectId,
        memberId: counted.memberId,
        event: 'removed',
        phoneMasked: removed?.masked ?? counted.phoneMasked,
      })
      await cancelQueued(tx, { projectId: counted.projectId, memberIds: [counted.memberId] }, 'contact_removed')
      return
    }

    const existing = await loadContact(tx, counted.projectId, counted.memberId)
    const replacing = existing !== null && existing.phoneHash !== counted.phoneHash
    try {
      await tx
        .insert(memberWhatsappContacts)
        .values({
          projectId: counted.projectId,
          memberId: counted.memberId,
          phoneCiphertext: counted.phoneCiphertext,
          phoneHash: counted.phoneHash,
          phoneMasked: counted.phoneMasked,
          verifiedAt: sql`now()`,
          consentVersion: CONSENT_VERSION,
          consentText: CONSENT_TEXT,
          consentedAt: sql`now()`,
        })
        .onConflictDoUpdate({
          target: [memberWhatsappContacts.projectId, memberWhatsappContacts.memberId],
          set: {
            phoneCiphertext: counted.phoneCiphertext,
            phoneHash: counted.phoneHash,
            phoneMasked: counted.phoneMasked,
            verifiedAt: sql`now()`,
            consentVersion: CONSENT_VERSION,
            consentText: CONSENT_TEXT,
            consentedAt: sql`now()`,
            optedOutAt: null,
            updatedAt: sql`now()`,
          },
        })
    } catch (error) {
      // Someone else in this Collabo verified this very number first: refuse like any other wrong code.
      if (pgErrorCode(error) === UNIQUE_VIOLATION) throw new ApiError('CODE_INVALID')
      throw error
    }
    await tx.insert(memberWhatsappConsents).values({
      projectId: counted.projectId,
      memberId: counted.memberId,
      event: counted.purpose === 'reenable' ? 'opted_in_again' : replacing ? 'number_changed' : 'verified_consented',
      consentVersion: CONSENT_VERSION,
      phoneMasked: counted.phoneMasked,
    })
    if (replacing) {
      // Anything queued for the old number is withdrawn; nothing is ever re-addressed to a new one.
      await cancelQueued(tx, { projectId: counted.projectId, memberIds: [counted.memberId] }, 'number_changed')
    }
  })
  await dropCodeMessages(db, counted.id)
  return { done: true }
}

function decryptNextPhone(challenge: Challenge): string {
  if (!challenge.nextPhoneCiphertext) throw new Error('Change check without a next number')
  return decryptPhone(challenge.nextPhoneCiphertext)
}

/* --------------------------------- opting out ------------------------------ */

/**
 * Stops messages immediately and withdraws everything still waiting. It needs no code: switching
 * messages OFF can never hurt the person it is done to. The number stays on file, so switching
 * back ON still needs a code to that same number (see startVerification).
 */
export async function optOut(db: Database, actor: ContactActor): Promise<void> {
  await db.transaction(async (tx) => {
    const contact = await loadContact(tx, actor.projectId, actor.memberId)
    if (!contact) throw new ApiError('CONTACT_NOT_FOUND')
    if (contact.optedOutAt) return
    await tx
      .update(memberWhatsappContacts)
      .set({ optedOutAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(memberWhatsappContacts.id, contact.id))
    await tx.insert(memberWhatsappConsents).values({
      projectId: actor.projectId,
      memberId: actor.memberId,
      event: 'opted_out',
      consentVersion: contact.consentVersion,
      phoneMasked: contact.phoneMasked,
    })
    await cancelQueued(tx, { projectId: actor.projectId, memberIds: [actor.memberId] }, 'no_consent')
  })
}

/* ---------------------------------- admin ---------------------------------- */

/**
 * The number on file cannot be reached any more, so the person cannot prove they hold it: an
 * administrator clears it (always with a reason, and audited by the caller). Nothing new is
 * attached: the member simply starts again with no number, like anyone new.
 */
export async function adminClearContact(
  db: Database,
  input: { projectId: string; memberId: string; adminId: string; reason: string },
): Promise<{ maskedPhone: string }> {
  return db.transaction(async (tx) => {
    const [member] = await tx
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.id, input.memberId), eq(members.projectId, input.projectId)))
    if (!member) throw new ApiError('MEMBER_NOT_FOUND')
    const [removed] = await tx
      .delete(memberWhatsappContacts)
      .where(and(eq(memberWhatsappContacts.projectId, input.projectId), eq(memberWhatsappContacts.memberId, input.memberId)))
      .returning({ masked: memberWhatsappContacts.phoneMasked })
    if (!removed) throw new ApiError('CONTACT_NOT_FOUND')
    await tx
      .update(memberPhoneVerifications)
      .set({ status: 'cancelled', resolvedAt: sql`now()` })
      .where(
        and(
          eq(memberPhoneVerifications.projectId, input.projectId),
          eq(memberPhoneVerifications.memberId, input.memberId),
          eq(memberPhoneVerifications.status, 'pending'),
        ),
      )
    await tx.insert(memberWhatsappConsents).values({
      projectId: input.projectId,
      memberId: input.memberId,
      event: 'admin_cleared',
      phoneMasked: removed.masked,
      actorType: 'admin',
      actorAdminId: input.adminId,
      reason: input.reason,
    })
    await cancelQueued(tx, { projectId: input.projectId, memberIds: [input.memberId] }, 'contact_removed')
    return { maskedPhone: removed.masked }
  })
}

/** Everyone in a Collabo who has a number, masked, for support. Never a full number. */
export async function listContacts(db: Database, projectId: string) {
  const rows = await db
    .select({
      memberId: memberWhatsappContacts.memberId,
      memberName: members.name,
      isActive: members.isActive,
      maskedPhone: memberWhatsappContacts.phoneMasked,
      verifiedAt: memberWhatsappContacts.verifiedAt,
      optedOutAt: memberWhatsappContacts.optedOutAt,
      consentVersion: memberWhatsappContacts.consentVersion,
    })
    .from(memberWhatsappContacts)
    .innerJoin(members, and(eq(members.id, memberWhatsappContacts.memberId), eq(members.projectId, memberWhatsappContacts.projectId)))
    .where(eq(memberWhatsappContacts.projectId, projectId))
    .orderBy(members.name)
  return rows.map((row) => ({
    ...row,
    verifiedAt: row.verifiedAt.toISOString(),
    optedOutAt: row.optedOutAt?.toISOString() ?? null,
  }))
}

/** For the owner's setting and the admin's: whether anyone in this Collabo would currently receive messages. */
export async function countActiveContacts(db: Database, projectId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(memberWhatsappContacts)
    .where(and(eq(memberWhatsappContacts.projectId, projectId), isNull(memberWhatsappContacts.optedOutAt)))
  return row?.n ?? 0
}
