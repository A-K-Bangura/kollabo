import {
  acceptTransferSchema,
  changeOwnerSecretSchema,
  completeSetupSchema,
  ownerVerifySchema,
  startTransferSchema,
} from '../../shared/schemas.js'
import type { OwnerProofResponse, OwnershipDto, StartTransferResponse } from '../../shared/types.js'
import { requireActor, withProject } from '../auth.js'
import { ApiError } from '../errors.js'
import { assertStrictOrigin, json, noContent, parseId, readJson } from '../http.js'
import { consumeAttempt, OWNER_ACTION_POLICY } from '../security/rate-limit.js'
import { verifyOwnerSecret } from './credentials.js'
import { assertOwnershipUsable, requireOwnerActor, requireOwnerProof, type MemberActor } from './guard.js'
import { recordOwnership } from './history.js'
import { issueProof } from './proof.js'
import { getOwnership } from './service.js'
import { changeOwnerSecret, completeOwnerSetup } from './setup.js'
import { acceptTransfer, cancelTransfer, startTransfer } from './transfers.js'

async function memberActor(
  ctx: Parameters<typeof requireActor>[0],
  session: Parameters<typeof requireActor>[1],
): Promise<MemberActor> {
  const actor = await requireActor(ctx, session)
  if (actor.type !== 'member') throw new ApiError('MEMBER_REQUIRED')
  return actor
}

/** GET /api/owner: who owns the Collabo and whether a hand-over is waiting. Every member may read it. */
export const getOwnershipHandler = withProject(async (ctx, session) => {
  const ownership: OwnershipDto = await getOwnership(ctx.db, session.projectId)
  return json({ ownership })
})

/**
 * POST /api/owner/verify: the owner presents their PIN or passphrase and gets a proof for ONE
 * action. The proof lasts a few minutes, works once, and names the action, the Collabo, the
 * owner and the secret's version, so it cannot be reused for anything else or after the secret
 * changes hands.
 */
export const verifyOwnerHandler = withProject(async (ctx, session) => {
  const actor = await requireOwnerActor(ctx, session)
  const { action, secret } = await readJson(ctx.request, ownerVerifySchema)
  await consumeAttempt(ctx.db, OWNER_ACTION_POLICY, ctx.request)

  await verifyOwnerSecret(
    ctx.db,
    ctx.request,
    {
      projectId: session.projectId,
      ownerMemberId: actor.memberId,
      ownerCredentialVersion: session.ownerCredentialVersion,
    },
    secret,
  )

  const { token, claims } = issueProof({
    projectId: session.projectId,
    memberId: actor.memberId,
    version: session.ownerCredentialVersion,
    action,
  })
  await recordOwnership(ctx.db, {
    projectId: session.projectId,
    event: 'proof_issued',
    to: { memberId: actor.memberId, name: actor.name },
    actor: { type: 'member', memberId: actor.memberId, name: actor.name },
    reason: action,
  })
  const body: OwnerProofResponse = { proof: token, action, expiresAt: new Date(claims.expiresAt).toISOString() }
  return json(body)
})

/** POST /api/owner/setup: the owner finishes setup with the single-use secret an administrator gave them. */
export const completeSetupHandler = withProject(async (ctx, session) => {
  assertStrictOrigin(ctx.request)
  if (session.ownershipState === 'unresolved') throw new ApiError('OWNERSHIP_UNRESOLVED')
  if (session.ownershipState === 'established') {
    throw new ApiError('PROJECT_STATE_INVALID', { message: 'This Collabo’s owner is already set up.' })
  }
  const actor = await memberActor(ctx, session)
  if (actor.memberId !== session.ownerMemberId) throw new ApiError('OWNER_REQUIRED')

  const input = await readJson(ctx.request, completeSetupSchema)
  await completeOwnerSetup(ctx.db, ctx.request, {
    projectId: session.projectId,
    actor,
    setupSecret: input.setupSecret,
    ownerSecret: input.ownerSecret,
  })
  return json({ ownership: await getOwnership(ctx.db, session.projectId) })
})

/** PUT /api/owner/secret: the owner chooses a new PIN or passphrase (needs a fresh proof for `pin.change`). */
export const changeSecretHandler = withProject(async (ctx, session) => {
  const { actor, claims } = await requireOwnerProof(ctx, session, 'pin.change')
  const { newOwnerSecret } = await readJson(ctx.request, changeOwnerSecretSchema)
  await changeOwnerSecret(ctx.db, { projectId: session.projectId, actor, claims, newOwnerSecret })
  return noContent()
})

/** POST /api/owner/transfers: offer the Collabo to another active member (needs a fresh proof for `transfer.start`). */
export const startTransferHandler = withProject(async (ctx, session) => {
  const { actor, claims } = await requireOwnerProof(ctx, session, 'transfer.start')
  const { recipientMemberId } = await readJson(ctx.request, startTransferSchema)
  const result = await startTransfer(ctx.db, {
    projectId: session.projectId,
    actor,
    claims,
    recipientMemberId,
  })
  const body: StartTransferResponse = result
  return json(body, { status: 201 })
})

/** DELETE /api/owner/transfers/:id: withdraw the offer (needs a fresh proof for `transfer.cancel`). */
export const cancelTransferHandler = withProject(async (ctx, session) => {
  const { actor, claims } = await requireOwnerProof(ctx, session, 'transfer.cancel')
  await cancelTransfer(ctx.db, {
    projectId: session.projectId,
    actor,
    claims,
    transferId: parseId(ctx.params.id),
  })
  return noContent()
})

/**
 * POST /api/owner/transfers/:id/accept: the recipient accepts with the secret they were given and
 * chooses their own owner secret. No owner proof (they are not the owner yet): the acceptance
 * secret is the proof, and it is attempt-limited.
 */
export const acceptTransferHandler = withProject(async (ctx, session) => {
  assertStrictOrigin(ctx.request)
  assertOwnershipUsable(session)
  const actor = await memberActor(ctx, session)
  const input = await readJson(ctx.request, acceptTransferSchema)
  await acceptTransfer(ctx.db, ctx.request, {
    projectId: session.projectId,
    actor,
    transferId: parseId(ctx.params.id),
    transferSecret: input.transferSecret,
    newOwnerSecret: input.newOwnerSecret,
  })
  return json({ ownership: await getOwnership(ctx.db, session.projectId) })
})
