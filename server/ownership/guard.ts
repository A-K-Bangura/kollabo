import type { OwnerAction } from '../../shared/constants.js'
import { requireActor, type ProjectSession } from '../auth.js'
import type { Actor } from '../actors.js'
import { ApiError } from '../errors.js'
import { assertStrictOrigin, type RequestContext } from '../http.js'
import { OWNER_PROOF_HEADER, readProof, type ProofClaims } from './proof.js'

export type MemberActor = Extract<Actor, { type: 'member' }>

/** Who may use owner-only actions at all, before any secret is asked for. */
export function assertOwnershipUsable(session: Pick<ProjectSession, 'ownershipState'>): void {
  if (session.ownershipState === 'unresolved') throw new ApiError('OWNERSHIP_UNRESOLVED')
  if (session.ownershipState === 'setup_required') throw new ApiError('OWNER_SETUP_REQUIRED')
}

/** The acting member, who must be this Collabo's current owner. Choosing the owner's name is not enough on its own. */
export async function requireOwnerActor(ctx: RequestContext, session: ProjectSession): Promise<MemberActor> {
  assertStrictOrigin(ctx.request)
  assertOwnershipUsable(session)
  const actor = await requireActor(ctx, session)
  if (actor.type !== 'member' || actor.memberId !== session.ownerMemberId) throw new ApiError('OWNER_REQUIRED')
  return actor
}

/**
 * The gate in front of every owner-only action. All of these must hold, and each failure is its
 * own answer so the screen knows what to ask for:
 *   - the strict CSRF check passes (V3 writes never rely on SameSite alone);
 *   - the Collabo has a usable owner (not waiting for an administrator);
 *   - the acting member IS the current owner (any other name: OWNER_REQUIRED);
 *   - the request carries a proof that is genuine, unexpired, for this Collabo, this owner, THIS
 *     action, and the current credential version (otherwise: OWNER_PROOF_REQUIRED).
 * The proof is only checked here; it is used up inside the action's own transaction (consumeProof).
 */
export async function requireOwnerProof(
  ctx: RequestContext,
  session: ProjectSession,
  action: OwnerAction,
): Promise<{ actor: MemberActor; claims: ProofClaims }> {
  const actor = await requireOwnerActor(ctx, session)
  const token = ctx.request.headers.get(OWNER_PROOF_HEADER)
  const claims = token ? readProof(token) : null
  if (
    !claims ||
    claims.projectId !== session.projectId ||
    claims.memberId !== actor.memberId ||
    claims.action !== action ||
    claims.version !== session.ownerCredentialVersion
  ) {
    throw new ApiError('OWNER_PROOF_REQUIRED')
  }
  return { actor, claims }
}
