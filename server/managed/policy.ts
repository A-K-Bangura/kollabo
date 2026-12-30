import { eq } from 'drizzle-orm'
import type { OwnerAction } from '../../shared/constants.js'
import type { ProjectSession } from '../auth.js'
import { projectEnrollment } from '../db/schema.js'
import { ApiError } from '../errors.js'
import { assertStrictOrigin, type RequestContext } from '../http.js'
import { requireOwnerProof } from '../ownership/guard.js'
import type { ProofClaims } from '../ownership/proof.js'

/**
 * What a project route is, for the people inside the Collabo. Every route says so explicitly (a test walks the whole
 * table), so a new route cannot quietly skip the question.
 *
 *   read    anyone in the Collabo may.
 *   self    anyone may, but only on their OWN assignment or note: the handler checks the person against the actor,
 *           and in a Managed Collabo the actor is the verified session, so "pretending to be someone" cannot work.
 *   manage  create, change or delete tasks, resources and members. In a Managed Collabo: the organiser only.
 *           In a Collaborative one this changes nothing: everyone could, and everyone still can.
 *
 * Administrators are not people inside the Collabo: they reach these handlers through their own routes and their own
 * checks (see admin/handlers.ts), and the policy never applies to them.
 */
export type RoutePolicy = 'read' | 'self' | 'manage'

export interface PolicyRoute {
  policy: RoutePolicy
  /** An owner proof the action needs (see `proofRequired` for when). */
  proof?: OwnerAction
}

/**
 * Does this request need a fresh owner proof? Managed Collabos: always, for the actions that hand out or take back
 * access. A Collaborative Collabo's members are not authenticated, so the proof is the only thing that stands between
 * "anyone who picks the owner's name" and the owner's powers: it is required once the owner has set up enrollment
 * controls (the point of which is that strangers must not be able to add themselves), and not before, so a Collabo
 * that never touched them behaves exactly as it always did.
 */
async function proofRequired(ctx: RequestContext, session: ProjectSession, action: OwnerAction): Promise<boolean> {
  if (action === 'credential.reset') return true
  if (action !== 'members.add') return true
  if (session.mode === 'managed') return true
  const [row] = await ctx.db
    .select({ id: projectEnrollment.projectId })
    .from(projectEnrollment)
    .where(eq(projectEnrollment.projectId, session.projectId))
  return Boolean(row)
}

/**
 * Applies a route's policy to a member's request, before any handler code runs. Returns the owner proof's claims when
 * one was required, for the handler to use up inside its own transaction.
 */
export async function enforceRoutePolicy(
  ctx: RequestContext,
  session: ProjectSession,
  route: PolicyRoute,
): Promise<ProofClaims | undefined> {
  // A Managed session identifies a person, so writes get the strict check (an Origin that names this site is required)
  // on top of SameSite=Strict. (Reads are exempt; assertStrictOrigin ignores them.)
  if (session.mode === 'managed') assertStrictOrigin(ctx.request)

  if (route.policy === 'manage' && session.role === 'participant') throw new ApiError('MANAGER_REQUIRED')

  if (route.proof && (await proofRequired(ctx, session, route.proof))) {
    return (await requireOwnerProof(ctx, session, route.proof)).claims
  }
  return undefined
}
