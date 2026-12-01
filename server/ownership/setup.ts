import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import type { SetupGrantPurpose } from '../../shared/constants.js'
import type { Database } from '../db/client.js'
import { ownerSetupGrants, projects } from '../db/schema.js'
import { ApiError } from '../errors.js'
import {
  assertWithinLimit,
  OWNER_SECRET_IP_POLICY,
  recordAttempt,
} from '../security/rate-limit.js'
import { hashSecret } from '../security/secret-hash.js'
import { generateOneTimeSecret, hashesMatch, hashOneTimeSecret } from '../security/tokens.js'
import { replaceCredential } from './credentials.js'
import type { MemberActor } from './guard.js'
import { recordOwnership } from './history.js'
import { SETUP_GRANT_MAX_ATTEMPTS, SETUP_GRANT_TTL_DAYS } from './policy.js'
import { consumeProof, type ProofClaims } from './proof.js'
import { cancelPendingTransfer, lockProject } from './service.js'

const PURPOSE = 'owner-setup'

export interface IssuedGrant {
  secret: string
  expiresAt: Date
}

/**
 * An administrator authorises a member to set the owner secret (a legacy Collabo's first setup, a
 * reset after a forgotten secret, or after the administrator named a new owner). Any earlier
 * unused grant is revoked first, so at most one is ever usable. The secret is returned once, for
 * the administrator to hand over privately; only a keyed hash is stored. The caller audits this.
 */
export async function issueSetupGrant(
  db: Database,
  input: {
    projectId: string
    member: { id: string; name: string }
    purpose: SetupGrantPurpose
    adminId: string
    adminName: string
    reason: string
  },
): Promise<IssuedGrant> {
  await db
    .update(ownerSetupGrants)
    .set({ status: 'revoked' })
    .where(and(eq(ownerSetupGrants.projectId, input.projectId), eq(ownerSetupGrants.status, 'pending')))

  const id = randomUUID()
  const secret = generateOneTimeSecret()
  const secretHash = hashOneTimeSecret(PURPOSE, secret, id)
  if (!secretHash) throw new Error('A generated secret failed its own check')

  const [row] = await db
    .insert(ownerSetupGrants)
    .values({
      id,
      projectId: input.projectId,
      memberId: input.member.id,
      purpose: input.purpose,
      secretHash,
      maxAttempts: SETUP_GRANT_MAX_ATTEMPTS,
      issuedByAdminId: input.adminId,
      reason: input.reason,
      expiresAt: sql`now() + make_interval(days => ${SETUP_GRANT_TTL_DAYS})`,
    })
    .returning({ expiresAt: ownerSetupGrants.expiresAt })
  if (!row) throw new Error('Grant insert returned no row')

  await recordOwnership(db, {
    projectId: input.projectId,
    event: 'setup_granted',
    to: { memberId: input.member.id, name: input.member.name },
    actor: { type: 'admin', adminId: input.adminId, name: input.adminName },
    reason: input.reason,
  })
  return { secret, expiresAt: row.expiresAt }
}

/**
 * The owner finishes setup with the single-use secret an administrator gave them, choosing their
 * owner secret. Only the member the administrator named can do this, and only while the Collabo is
 * waiting for it: the project code alone never claims anything. Wrong secrets are counted in their
 * own committed statement first, and the grant dies after SETUP_GRANT_MAX_ATTEMPTS.
 */
export async function completeOwnerSetup(
  db: Database,
  request: Request,
  input: { projectId: string; actor: MemberActor; setupSecret: string; ownerSecret: string },
): Promise<void> {
  await assertWithinLimit(db, OWNER_SECRET_IP_POLICY, request)

  const [counted] = await db
    .update(ownerSetupGrants)
    .set({ attempts: sql`${ownerSetupGrants.attempts} + 1` })
    .where(
      and(
        eq(ownerSetupGrants.projectId, input.projectId),
        eq(ownerSetupGrants.memberId, input.actor.memberId),
        eq(ownerSetupGrants.status, 'pending'),
        sql`${ownerSetupGrants.expiresAt} > now()`,
        sql`${ownerSetupGrants.attempts} < ${ownerSetupGrants.maxAttempts}`,
      ),
    )
    .returning()
  if (!counted) {
    await recordAttempt(db, OWNER_SECRET_IP_POLICY, request)
    throw new ApiError('SETUP_SECRET_INVALID')
  }

  const offered = hashOneTimeSecret(PURPOSE, input.setupSecret, counted.id)
  if (!offered || !hashesMatch(offered, counted.secretHash)) {
    await recordAttempt(db, OWNER_SECRET_IP_POLICY, request)
    if (counted.attempts >= counted.maxAttempts) {
      await db
        .update(ownerSetupGrants)
        .set({ status: 'revoked' })
        .where(and(eq(ownerSetupGrants.id, counted.id), eq(ownerSetupGrants.status, 'pending')))
    }
    throw new ApiError('SETUP_SECRET_INVALID')
  }

  const credentialHash = await hashSecret(input.ownerSecret)

  await db.transaction(async (tx) => {
    const project = await lockProject(tx, input.projectId)
    const [used] = await tx
      .update(ownerSetupGrants)
      .set({ status: 'used', usedAt: sql`now()` })
      .where(
        and(
          eq(ownerSetupGrants.id, counted.id),
          eq(ownerSetupGrants.status, 'pending'),
          sql`${ownerSetupGrants.expiresAt} > now()`,
        ),
      )
      .returning({ id: ownerSetupGrants.id })
    if (
      !used ||
      project.status !== 'active' ||
      project.ownershipState !== 'setup_required' ||
      project.ownerMemberId !== input.actor.memberId
    ) {
      throw new ApiError('SETUP_SECRET_INVALID')
    }

    const version = project.ownerCredentialVersion + 1
    await tx
      .update(projects)
      .set({ ownershipState: 'established', ownerCredentialVersion: version, updatedAt: sql`now()` })
      .where(eq(projects.id, input.projectId))
    await replaceCredential(tx, {
      projectId: input.projectId,
      memberId: input.actor.memberId,
      credentialHash,
      version,
    })
    await recordOwnership(tx, {
      projectId: input.projectId,
      event: 'credential_set',
      to: { memberId: input.actor.memberId, name: input.actor.name },
      actor: { type: 'member', memberId: input.actor.memberId, name: input.actor.name },
      reason: counted.purpose === 'pin_reset' ? 'Set after an administrator reset' : 'First setup, authorised by an administrator',
    })
  })
}

/**
 * The owner chooses a new secret. Raising the credential version ends every proof issued under
 * the old one, and a transfer that was waiting is withdrawn (it was offered on the old secret's
 * authority, so the owner offers it again if they still want it).
 */
export async function changeOwnerSecret(
  db: Database,
  input: { projectId: string; actor: MemberActor; claims: ProofClaims; newOwnerSecret: string },
): Promise<void> {
  const credentialHash = await hashSecret(input.newOwnerSecret)

  await db.transaction(async (tx) => {
    const project = await lockProject(tx, input.projectId)
    if (
      project.ownershipState !== 'established' ||
      project.ownerMemberId !== input.actor.memberId ||
      project.ownerCredentialVersion !== input.claims.version
    ) {
      throw new ApiError('OWNER_PROOF_REQUIRED')
    }
    await consumeProof(tx, input.claims)

    const version = project.ownerCredentialVersion + 1
    await tx
      .update(projects)
      .set({ ownerCredentialVersion: version, updatedAt: sql`now()` })
      .where(eq(projects.id, input.projectId))
    await replaceCredential(tx, {
      projectId: input.projectId,
      memberId: input.actor.memberId,
      credentialHash,
      version,
    })
    await cancelPendingTransfer(tx, input.projectId, {
      reason: 'The owner changed their secret',
      actor: { type: 'member', memberId: input.actor.memberId, name: input.actor.name },
    })
    await recordOwnership(tx, {
      projectId: input.projectId,
      event: 'secret_changed',
      to: { memberId: input.actor.memberId, name: input.actor.name },
      actor: { type: 'member', memberId: input.actor.memberId, name: input.actor.name },
    })
  })
}
