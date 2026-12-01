import { and, eq, isNull, or, sql } from 'drizzle-orm'
import type { Database } from '../db/client.js'
import { projectOwnerCredentials } from '../db/schema.js'
import { ApiError } from '../errors.js'
import {
  assertWithinLimit,
  OWNER_SECRET_IP_POLICY,
  recordAttempt,
} from '../security/rate-limit.js'
import { verifyAgainstNothing, verifySecret } from '../security/secret-hash.js'
import { recordOwnership } from './history.js'
import {
  LOCKOUT_FORGET_AFTER_HOURS,
  LOCKOUT_LADDER_SECONDS,
  SECRET_ATTEMPTS_PER_ROUND,
} from './policy.js'

const c = projectOwnerCredentials

/**
 * Counts one attempt against the owner secret, and takes the lockout decision in the SAME
 * statement. That matters: if the count were read, then compared, then written, a flood of
 * parallel guesses could all read "still allowed" before the first write landed. As one UPDATE
 * (Postgres serialises updates of a row), exactly SECRET_ATTEMPTS_PER_ROUND guesses get through
 * per round however many arrive at once; the one that uses up the round also starts the lockout.
 *
 * The counter is "spent" up front, before the secret is even checked, and given back only by a
 * correct answer, so an attacker gains nothing by being slow or by crashing the request.
 *
 * Returns the credential row it counted against, or throws OWNER_LOCKED.
 */
async function spendAttempt(db: Database, projectId: string) {
  const quiet = sql`${c.updatedAt} < now() - make_interval(hours => ${LOCKOUT_FORGET_AFTER_HOURS})`
  const level = sql`(case when ${quiet} then 0 else ${c.lockLevel} end)`
  const used = sql`((case when ${quiet} then 0 else ${c.failedAttempts} end) + 1)`
  const roundOver = sql`${used} >= ${SECRET_ATTEMPTS_PER_ROUND}`
  const ladder = sql.raw(`array[${LOCKOUT_LADDER_SECONDS.join(',')}]`)
  const steps = LOCKOUT_LADDER_SECONDS.length

  const [row] = await db
    .update(c)
    .set({
      failedAttempts: sql`(case when ${roundOver} then 0 else ${used} end)`,
      lockLevel: sql`(case when ${roundOver} then least(${level} + 1, ${steps}) else ${level} end)`,
      lockedUntil: sql`(case when ${roundOver} then now() + make_interval(secs => (${ladder})[least(${level} + 1, ${steps})]) else null end)`,
      updatedAt: sql`now()`,
    })
    .where(and(eq(c.projectId, projectId), or(isNull(c.lockedUntil), sql`${c.lockedUntil} <= now()`)))
    .returning({
      memberId: c.memberId,
      credentialHash: c.credentialHash,
      setAtVersion: c.setAtVersion,
      lockedUntil: c.lockedUntil,
    })

  if (row) return { ...row, startedLockout: row.lockedUntil !== null && row.lockedUntil.getTime() > Date.now() }

  const [current] = await db
    .select({ lockedUntil: c.lockedUntil })
    .from(c)
    .where(eq(c.projectId, projectId))
  if (!current) return null // no credential at all
  const seconds = current.lockedUntil ? Math.max(1, Math.ceil((current.lockedUntil.getTime() - Date.now()) / 1000)) : 60
  throw new ApiError('OWNER_LOCKED', { headers: { 'retry-after': String(seconds) } })
}

export interface OwnerForCheck {
  projectId: string
  ownerMemberId: string
  ownerCredentialVersion: number
}

/**
 * Checks an owner's PIN or passphrase. Throws OWNER_LOCKED while locked out and a deliberately
 * generic OWNER_SECRET_INVALID for anything wrong. Must run OUTSIDE any transaction that could
 * roll back: failed attempts have to stay counted when the request is then refused.
 *
 * Also throttled per client, so one machine cannot spread guesses across many Collabos.
 */
export async function verifyOwnerSecret(
  db: Database,
  request: Request,
  owner: OwnerForCheck,
  secret: string,
): Promise<void> {
  await assertWithinLimit(db, OWNER_SECRET_IP_POLICY, request)

  const spent = await spendAttempt(db, owner.projectId)
  const usable =
    spent !== null &&
    spent.memberId === owner.ownerMemberId &&
    spent.setAtVersion === owner.ownerCredentialVersion

  const correct = usable ? await verifySecret(secret, spent.credentialHash) : await verifyAgainstNothing(secret)

  if (!correct) {
    await recordAttempt(db, OWNER_SECRET_IP_POLICY, request)
    if (spent?.startedLockout) {
      await recordOwnership(db, {
        projectId: owner.projectId,
        event: 'owner_locked',
        to: null,
        actor: { type: 'system' },
        reason: 'Too many wrong owner-secret attempts; owner actions locked temporarily.',
      })
    }
    throw new ApiError('OWNER_SECRET_INVALID')
  }

  // A correct secret starts the ladder over (and lifts a lock this very round may have started).
  await db
    .update(c)
    .set({ failedAttempts: 0, lockLevel: 0, lockedUntil: null, updatedAt: sql`now()` })
    .where(eq(c.projectId, owner.projectId))
}

/**
 * Stores a new owner secret for a member, replacing any earlier one. Always called inside the
 * transaction of whatever made it legitimate (project creation, an accepted transfer, an
 * administrator's setup grant, the owner changing their own secret), together with the bump of
 * the project's credential version that ends every proof issued under the old secret.
 */
export async function replaceCredential(
  db: Database,
  input: { projectId: string; memberId: string; credentialHash: string; version: number },
): Promise<void> {
  await db
    .insert(c)
    .values({
      projectId: input.projectId,
      memberId: input.memberId,
      credentialHash: input.credentialHash,
      setAtVersion: input.version,
    })
    .onConflictDoUpdate({
      target: c.projectId,
      set: {
        memberId: input.memberId,
        credentialHash: input.credentialHash,
        setAtVersion: input.version,
        failedAttempts: 0,
        lockLevel: 0,
        lockedUntil: null,
        updatedAt: sql`now()`,
      },
    })
}

/** Removes the owner's secret (an administrator's reset, or the owner being reassigned). */
export async function removeCredential(db: Database, projectId: string): Promise<void> {
  await db.delete(c).where(eq(c.projectId, projectId))
}
