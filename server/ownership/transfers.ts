import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import type { OwnershipTransferDto } from '../../shared/types.js'
import type { Database } from '../db/client.js'
import { ownershipTransfers, projects } from '../db/schema.js'
import { ApiError } from '../errors.js'
import { memberHasAccess } from '../managed/credentials.js'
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
import { TRANSFER_MAX_ATTEMPTS, TRANSFER_TTL_HOURS } from './policy.js'
import { consumeProof, type ProofClaims } from './proof.js'
import { expireStaleTransfers, lockActiveMember, lockProject, toTransferDto } from './service.js'

const PURPOSE = 'ownership-transfer'

/** Both sides of a hand-over must still be true when it commits: the owner, and their secret's version. */
function assertOwnerStillCurrent(
  project: { ownerMemberId: string | null; ownershipState: string; ownerCredentialVersion: number },
  actor: MemberActor,
  claims: ProofClaims,
): void {
  if (
    project.ownershipState !== 'established' ||
    project.ownerMemberId !== actor.memberId ||
    project.ownerCredentialVersion !== claims.version
  ) {
    throw new ApiError('OWNER_PROOF_REQUIRED')
  }
}

/**
 * The owner offers the Collabo to someone else. Nothing changes hands yet: the owner stays owner
 * until the recipient accepts. The acceptance secret is generated here, shown once to the owner
 * (for private delivery to the recipient), and only a keyed hash is kept.
 */
export async function startTransfer(
  db: Database,
  input: { projectId: string; actor: MemberActor; claims: ProofClaims; recipientMemberId: string },
): Promise<{ transfer: OwnershipTransferDto; acceptanceSecret: string }> {
  return db.transaction(async (tx) => {
    const project = await lockProject(tx, input.projectId)
    assertOwnerStillCurrent(project, input.actor, input.claims)
    await consumeProof(tx, input.claims)
    await expireStaleTransfers(tx, input.projectId)

    if (input.recipientMemberId === input.actor.memberId) {
      throw new ApiError('VALIDATION_ERROR', { message: 'Choose someone other than yourself.' })
    }
    const recipient = await lockActiveMember(tx, input.projectId, input.recipientMemberId)
    if (!recipient) throw new ApiError('MEMBER_NOT_FOUND')
    // In a Managed Collabo the recipient has to be someone who can actually sign in to accept: acceptance is checked
    // against the verified session, so a member with no personal access code could never take it.
    if (project.mode === 'managed' && !(await memberHasAccess(tx, input.projectId, recipient.id))) {
      throw new ApiError('CREDENTIAL_REQUIRED')
    }

    const existing = await tx.query.ownershipTransfers.findFirst({
      where: and(eq(ownershipTransfers.projectId, input.projectId), eq(ownershipTransfers.status, 'pending')),
      columns: { id: true },
    })
    if (existing) throw new ApiError('TRANSFER_EXISTS')

    const id = randomUUID()
    const acceptanceSecret = generateOneTimeSecret()
    const secretHash = hashOneTimeSecret(PURPOSE, acceptanceSecret, id)
    if (!secretHash) throw new Error('A generated secret failed its own check')

    const [row] = await tx
      .insert(ownershipTransfers)
      .values({
        id,
        projectId: input.projectId,
        initiatorMemberId: input.actor.memberId,
        recipientMemberId: recipient.id,
        initiatorName: input.actor.name,
        recipientName: recipient.name,
        secretHash,
        maxAttempts: TRANSFER_MAX_ATTEMPTS,
        initiatingOwnerVersion: project.ownerCredentialVersion,
        expiresAt: sql`now() + make_interval(hours => ${TRANSFER_TTL_HOURS})`,
      })
      .returning()
    if (!row) throw new Error('Transfer insert returned no row')

    await recordOwnership(tx, {
      projectId: input.projectId,
      event: 'transfer_started',
      from: { memberId: input.actor.memberId, name: input.actor.name },
      to: { memberId: recipient.id, name: recipient.name },
      actor: { type: 'member', memberId: input.actor.memberId, name: input.actor.name },
      transferId: id,
    })
    return { transfer: toTransferDto(row), acceptanceSecret }
  })
}

/** The owner withdraws the offer before it is accepted. */
export async function cancelTransfer(
  db: Database,
  input: { projectId: string; actor: MemberActor; claims: ProofClaims; transferId: string },
): Promise<void> {
  await db.transaction(async (tx) => {
    const project = await lockProject(tx, input.projectId)
    assertOwnerStillCurrent(project, input.actor, input.claims)
    await consumeProof(tx, input.claims)

    const [row] = await tx
      .update(ownershipTransfers)
      .set({ status: 'cancelled', resolvedAt: sql`now()` })
      .where(
        and(
          eq(ownershipTransfers.id, input.transferId),
          eq(ownershipTransfers.projectId, input.projectId),
          eq(ownershipTransfers.status, 'pending'),
        ),
      )
      .returning()
    if (!row) throw new ApiError('TRANSFER_NOT_FOUND')

    await recordOwnership(tx, {
      projectId: input.projectId,
      event: 'transfer_cancelled',
      from: { memberId: row.initiatorMemberId, name: row.initiatorName },
      to: { memberId: row.recipientMemberId, name: row.recipientName },
      actor: { type: 'member', memberId: input.actor.memberId, name: input.actor.name },
      reason: 'Withdrawn by the owner',
      transferId: row.id,
    })
  })
}

/**
 * The recipient accepts. Possession of the acceptance secret is what counts (choosing the
 * recipient's name proves nothing), and they set their own owner secret in the same step.
 *
 * Wrong secrets are counted in their own, already-committed statement BEFORE anything is
 * checked, so a failed guess stays counted; after TRANSFER_MAX_ATTEMPTS the transfer is
 * cancelled and the owner must start a new one. The change itself is one transaction that
 * re-checks everything under a lock on the Collabo, so two simultaneous acceptances (or an
 * acceptance racing a cancellation, a reassignment or the recipient's removal) can only ever
 * produce one outcome.
 */
export async function acceptTransfer(
  db: Database,
  request: Request,
  input: {
    projectId: string
    actor: MemberActor
    transferId: string
    transferSecret: string
    newOwnerSecret: string
  },
): Promise<void> {
  await assertWithinLimit(db, OWNER_SECRET_IP_POLICY, request)
  await expireStaleTransfers(db, input.projectId)

  const [counted] = await db
    .update(ownershipTransfers)
    .set({ attempts: sql`${ownershipTransfers.attempts} + 1` })
    .where(
      and(
        eq(ownershipTransfers.id, input.transferId),
        eq(ownershipTransfers.projectId, input.projectId),
        eq(ownershipTransfers.status, 'pending'),
        eq(ownershipTransfers.recipientMemberId, input.actor.memberId),
        sql`${ownershipTransfers.expiresAt} > now()`,
        sql`${ownershipTransfers.attempts} < ${ownershipTransfers.maxAttempts}`,
      ),
    )
    .returning()
  if (!counted) {
    await recordAttempt(db, OWNER_SECRET_IP_POLICY, request)
    throw new ApiError('TRANSFER_INVALID')
  }

  const offered = hashOneTimeSecret(PURPOSE, input.transferSecret, counted.id)
  if (!offered || !hashesMatch(offered, counted.secretHash)) {
    await recordAttempt(db, OWNER_SECRET_IP_POLICY, request)
    if (counted.attempts >= counted.maxAttempts) {
      const [ended] = await db
        .update(ownershipTransfers)
        .set({ status: 'cancelled', resolvedAt: sql`now()` })
        .where(and(eq(ownershipTransfers.id, counted.id), eq(ownershipTransfers.status, 'pending')))
        .returning({ id: ownershipTransfers.id })
      if (ended) {
        await recordOwnership(db, {
          projectId: input.projectId,
          event: 'transfer_cancelled',
          from: { memberId: counted.initiatorMemberId, name: counted.initiatorName },
          to: { memberId: counted.recipientMemberId, name: counted.recipientName },
          actor: { type: 'system' },
          reason: 'Too many wrong acceptance attempts',
          transferId: counted.id,
        })
      }
    }
    throw new ApiError('TRANSFER_INVALID')
  }

  // Correct secret. Hash the recipient's new owner secret now (slow, and not worth doing for a wrong guess).
  const credentialHash = await hashSecret(input.newOwnerSecret)

  await db.transaction(async (tx) => {
    const project = await lockProject(tx, input.projectId)
    // The recipient is locked like deactivateMember locks the people it removes, so one of the
    // two always finishes first and the other sees the result.
    const recipient = await lockActiveMember(tx, input.projectId, input.actor.memberId)

    const [accepted] = await tx
      .update(ownershipTransfers)
      .set({ status: 'accepted', resolvedAt: sql`now()` })
      .where(
        and(
          eq(ownershipTransfers.id, counted.id),
          eq(ownershipTransfers.status, 'pending'),
          sql`${ownershipTransfers.expiresAt} > now()`,
        ),
      )
      .returning()

    if (
      !accepted ||
      !recipient ||
      project.status !== 'active' ||
      project.ownershipState !== 'established' ||
      project.ownerMemberId !== accepted.initiatorMemberId ||
      project.ownerCredentialVersion !== accepted.initiatingOwnerVersion
    ) {
      // Anything that changed under us (cancelled, expired, owner reassigned or reset) ends here.
      throw new ApiError('TRANSFER_INVALID')
    }

    const version = project.ownerCredentialVersion + 1
    await tx
      .update(projects)
      .set({
        ownerMemberId: recipient.id,
        ownershipState: 'established',
        ownerCredentialVersion: version,
        updatedAt: sql`now()`,
      })
      .where(eq(projects.id, input.projectId))
    await replaceCredential(tx, { projectId: input.projectId, memberId: recipient.id, credentialHash, version })

    await recordOwnership(tx, {
      projectId: input.projectId,
      event: 'transfer_accepted',
      from: { memberId: accepted.initiatorMemberId, name: accepted.initiatorName },
      to: { memberId: recipient.id, name: recipient.name },
      actor: { type: 'member', memberId: recipient.id, name: recipient.name },
      transferId: accepted.id,
    })
    await recordOwnership(tx, {
      projectId: input.projectId,
      event: 'credential_set',
      to: { memberId: recipient.id, name: recipient.name },
      actor: { type: 'member', memberId: recipient.id, name: recipient.name },
      reason: 'Set by the new owner when accepting the transfer',
      transferId: accepted.id,
    })
  })
}

