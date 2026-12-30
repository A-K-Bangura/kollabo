import { createHmac } from 'node:crypto'
import { eq, lt, sql } from 'drizzle-orm'
import type { Database } from '../db/client.js'
import { rateLimits } from '../db/schema.js'
import { getEnv } from '../env.js'
import { ApiError } from '../errors.js'

export interface RateLimitPolicy {
  name: string
  maxAttempts: number
  windowSeconds: number
}

/** Failed access-code guesses per client. A correct code never counts. */
export const ACCESS_CODE_POLICY: RateLimitPolicy = {
  name: 'access-code',
  maxAttempts: 10,
  windowSeconds: 15 * 60,
}

/** New Collabos per client, to stop someone filling the database. */
export const CREATE_PROJECT_POLICY: RateLimitPolicy = {
  name: 'create-project',
  maxAttempts: 10,
  windowSeconds: 60 * 60,
}

/**
 * Public sign-ups per client. Every attempt counts, retries included. It is generous on purpose: a whole cohort on one
 * mobile carrier can share a single address, and capacity (not this) is what bounds how many people can join.
 */
export const ENROLL_POLICY: RateLimitPolicy = { name: 'enroll', maxAttempts: 40, windowSeconds: 15 * 60 }

/** Sign-up links that match nothing, per client: someone probing for links. Only failures count. */
export const ENROLL_PROBE_POLICY: RateLimitPolicy = { name: 'enroll-probe', maxAttempts: 30, windowSeconds: 15 * 60 }

/** Wrong admin passwords per client. Only failures count. */
export const ADMIN_SIGN_IN_POLICY: RateLimitPolicy = {
  name: 'admin-sign-in',
  maxAttempts: 10,
  windowSeconds: 15 * 60,
}

/** Wrong admin passwords per account (by email), however many clients are guessing. */
export const ADMIN_SIGN_IN_ACCOUNT_POLICY: RateLimitPolicy = {
  name: 'admin-sign-in-account',
  maxAttempts: 8,
  windowSeconds: 15 * 60,
}

/** Wrong authenticator or backup codes per client. */
export const ADMIN_MFA_POLICY: RateLimitPolicy = {
  name: 'admin-mfa',
  maxAttempts: 10,
  windowSeconds: 15 * 60,
}

/**
 * Wrong owner secrets, setup secrets or transfer secrets per client. Each Collabo also has its own
 * lockout (see ownership/credentials.ts); this stops one machine spreading guesses across many.
 */
export const OWNER_SECRET_IP_POLICY: RateLimitPolicy = {
  name: 'owner-secret',
  maxAttempts: 20,
  windowSeconds: 15 * 60,
}

/*
 * Every code sent to a phone costs money and can annoy a stranger, so sending is limited from every
 * direction at once: per person, per number (across ALL Collabos, so one number cannot be flooded
 * from many), per client, per Collabo, and for the whole service per day. Each send counts,
 * including resends; checking a code someone received is limited separately.
 */
export const OTP_MEMBER_POLICY: RateLimitPolicy = { name: 'otp-member', maxAttempts: 5, windowSeconds: 60 * 60 }
export const OTP_PHONE_POLICY: RateLimitPolicy = { name: 'otp-phone', maxAttempts: 4, windowSeconds: 60 * 60 }
export const OTP_IP_POLICY: RateLimitPolicy = { name: 'otp-ip', maxAttempts: 10, windowSeconds: 60 * 60 }
export const OTP_PROJECT_POLICY: RateLimitPolicy = { name: 'otp-project', maxAttempts: 30, windowSeconds: 60 * 60 }
export const OTP_GLOBAL_POLICY: RateLimitPolicy = { name: 'otp-global', maxAttempts: 500, windowSeconds: 24 * 60 * 60 }
/** Wrong codes per client. (Each check also has its own attempt limit.) */
export const OTP_VERIFY_IP_POLICY: RateLimitPolicy = { name: 'otp-verify', maxAttempts: 30, windowSeconds: 15 * 60 }

/** Starting ownership transfers, issuing owner proofs: a few a minute is plenty for a person. */
export const OWNER_ACTION_POLICY: RateLimitPolicy = {
  name: 'owner-action',
  maxAttempts: 30,
  windowSeconds: 10 * 60,
}

/**
 * Counters live in Postgres because serverless instances share no memory. They are keyed
 * by the client IP, or by a `subject` (such as an email address) when a policy needs to
 * throttle an account rather than a client. Only a keyed hash is ever stored.
 */
function bucketKey(policy: RateLimitPolicy, request: Request, subject?: string): string {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
  const ip = request.headers.get('x-real-ip') ?? forwarded ?? 'unknown'
  const who = subject === undefined ? `ip:${ip}` : `subject:${subject.trim().toLowerCase()}`
  const digest = createHmac('sha256', getEnv().SESSION_SECRET).update(`rate:${who}`).digest('hex')
  return `${policy.name}:${digest.slice(0, 32)}`
}

function limited(retryAfterSeconds: number): ApiError {
  return new ApiError('RATE_LIMITED', {
    headers: { 'retry-after': String(Math.max(1, Math.ceil(retryAfterSeconds))) },
  })
}

/** Throws RATE_LIMITED when this client has already used up the policy's attempts. */
export async function assertWithinLimit(
  db: Database,
  policy: RateLimitPolicy,
  request: Request,
  subject?: string,
): Promise<void> {
  const [row] = await db
    .select({ attempts: rateLimits.attempts, windowStart: rateLimits.windowStart })
    .from(rateLimits)
    .where(eq(rateLimits.key, bucketKey(policy, request, subject)))
  if (!row || row.attempts < policy.maxAttempts) return

  const resetsAt = row.windowStart.getTime() + policy.windowSeconds * 1000
  if (resetsAt > Date.now()) throw limited((resetsAt - Date.now()) / 1000)
}

/** Counts one attempt in a fixed window (atomic upsert) and returns the new total. */
export async function recordAttempt(
  db: Database,
  policy: RateLimitPolicy,
  request: Request,
  subject?: string,
): Promise<number> {
  const expired = sql`${rateLimits.windowStart} <= now() - make_interval(secs => ${policy.windowSeconds})`
  const key = bucketKey(policy, request, subject)

  const [row] = await db
    .insert(rateLimits)
    .values({ key, attempts: 1 })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: {
        attempts: sql`case when ${expired} then 1 else ${rateLimits.attempts} + 1 end`,
        windowStart: sql`case when ${expired} then now() else ${rateLimits.windowStart} end`,
      },
    })
    .returning({ attempts: rateLimits.attempts })

  // Housekeeping: stale buckets are meaningless after a day.
  await db.delete(rateLimits).where(lt(rateLimits.windowStart, sql`now() - interval '1 day'`))

  return row?.attempts ?? 1
}

/** Counts an attempt up front and rejects once the policy is exceeded. */
export async function consumeAttempt(
  db: Database,
  policy: RateLimitPolicy,
  request: Request,
  subject?: string,
): Promise<void> {
  const attempts = await recordAttempt(db, policy, request, subject)
  if (attempts > policy.maxAttempts) throw limited(policy.windowSeconds)
}
