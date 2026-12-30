import { and, eq, isNull } from 'drizzle-orm'
import { MEMBER_HEADER, type OwnershipState, type ProjectMode } from '../shared/constants.js'
import type { ViewerDto } from '../shared/types.js'
import { uuidSchema } from '../shared/schemas.js'
import type { Access } from './access.js'
import type { ProofClaims } from './ownership/proof.js'
import type { Actor } from './actors.js'
import { memberCredentials, members, projects } from './db/schema.js'
import { ApiError } from './errors.js'
import type { Handler, RequestContext } from './http.js'
import {
  buildClearedSessionCookie,
  buildSessionCookie,
  readSessionCookie,
  verifyWallet,
  withoutCollabo,
  type Wallet,
  type WalletEntry,
} from './security/session.js'
import type { Database } from './db/client.js'

export interface ProjectSession {
  /** Always derived from the verified session, never from client input. */
  projectId: string
  projectName: string
  projectCreatedAt: Date
  sessionVersion: number
  ownerMemberId: string | null
  ownershipState: OwnershipState
  /** Rises whenever owner credentials change hands or are reset; ends every outstanding owner proof. */
  ownerCredentialVersion: number
  mode: ProjectMode
  /**
   * Managed Collabos: the member this session is signed in as, verified against their personal access code on EVERY
   * request. Null for Collaborative ones, where nothing about "who" is verified.
   */
  member: { id: string; name: string } | null
  /** `owner` / `participant` are only ever decided for a Managed session; a Collaborative one is a `collaborator`. */
  role: ViewerDto['role']
}

/** What the screens may offer this caller. The server enforces the same rules on every route regardless. */
export function viewerOf(session: Pick<ProjectSession, 'member' | 'role'>): ViewerDto {
  return {
    memberId: session.member?.id ?? null,
    role: session.role,
    canManage: session.role !== 'participant',
  }
}

/**
 * A Managed entry is only as good as the personal access code behind it: the code must still exist and not be
 * revoked, its epoch must be the one this entry was issued under (a reset or removal bumps it), and the member must
 * still be active. Returns the member, or null if the entry no longer counts.
 */
export async function verifyManagedEntry(
  db: Database,
  projectId: string,
  entry: Pick<WalletEntry, 'memberId' | 'credentialVersion'>,
): Promise<{ id: string; name: string } | null> {
  if (!entry.memberId || entry.credentialVersion === undefined) return null
  const [row] = await db
    .select({ id: members.id, name: members.name })
    .from(memberCredentials)
    .innerJoin(members, and(eq(members.id, memberCredentials.memberId), eq(members.projectId, memberCredentials.projectId)))
    .where(
      and(
        eq(memberCredentials.projectId, projectId),
        eq(memberCredentials.memberId, entry.memberId),
        eq(memberCredentials.version, entry.credentialVersion),
        isNull(memberCredentials.revokedAt),
        eq(members.isActive, true),
      ),
    )
  return row ?? null
}

/** What a project's current state means for a wallet entry that was issued earlier. */
export type EntryState = 'ok' | 'suspended' | 'ended'

/**
 * `ended`: the code was regenerated or rotated since this entry was issued, the Collabo was
 * deleted, no longer exists, or the entry has expired. Only a new code revives it.
 * `suspended`: an administrator has paused it; it comes back by itself.
 */
export function entryState(
  entry: WalletEntry,
  project: { sessionVersion: number; status: 'active' | 'suspended' | 'deleted'; mode?: ProjectMode } | undefined,
  nowMs = Date.now(),
): EntryState {
  if (!project || project.status === 'deleted') return 'ended'
  if (project.sessionVersion !== entry.version || entry.expiresAt <= nowMs) return 'ended'
  // A Managed Collabo has no shared code: an entry that is not tied to a member cannot be real.
  if (project.mode === 'managed' && (!entry.memberId || entry.credentialVersion === undefined)) return 'ended'
  return project.status === 'suspended' ? 'suspended' : 'ok'
}

/** A 401 that also tells the browser what to forget: only the Collabo whose access ended, never its others. */
export function sessionEnded(request: Request, wallet: Wallet | null, projectId?: string): ApiError {
  const remaining = wallet && projectId ? withoutCollabo(wallet, projectId) : null
  const set = remaining ? buildSessionCookie(remaining, request) : buildClearedSessionCookie(request)
  return new ApiError('SESSION_INVALID', { headers: { 'set-cookie': set } })
}

/**
 * Resolves the project this request is allowed to touch. The signed cookie lists the
 * Collabos this browser has entered and names the one in use; that one must still be valid:
 * if its code was regenerated (its session version moved on) the entry is dead, and it alone
 * is forgotten. A suspended project refuses everything (423) until an administrator
 * reactivates it, and a deleted one no longer exists as far as project sessions are
 * concerned. Which project the request is about is only ever taken from this verified
 * cookie, never from anything the client sends.
 */
export async function requireProject(ctx: RequestContext): Promise<ProjectSession> {
  const token = readSessionCookie(ctx.request)
  if (!token) throw new ApiError('UNAUTHENTICATED')

  const wallet = verifyWallet(token)
  if (!wallet) throw sessionEnded(ctx.request, null)
  const entry = wallet.entries.find((candidate) => candidate.projectId === wallet.active)
  if (!entry) throw new ApiError('UNAUTHENTICATED')

  const project = await ctx.db.query.projects.findFirst({
    where: eq(projects.id, entry.projectId),
    columns: {
      id: true,
      name: true,
      createdAt: true,
      sessionVersion: true,
      status: true,
      ownerMemberId: true,
      ownershipState: true,
      ownerCredentialVersion: true,
      mode: true,
    },
  })
  const state = entryState(entry, project)
  if (state === 'ended' || !project) throw sessionEnded(ctx.request, wallet, entry.projectId)
  if (state === 'suspended') throw new ApiError('PROJECT_SUSPENDED')

  let member: ProjectSession['member'] = null
  if (project.mode === 'managed') {
    member = await verifyManagedEntry(ctx.db, project.id, entry)
    if (!member) throw sessionEnded(ctx.request, wallet, entry.projectId)
  }

  return {
    projectId: project.id,
    projectName: project.name,
    projectCreatedAt: project.createdAt,
    sessionVersion: project.sessionVersion,
    ownerMemberId: project.ownerMemberId,
    ownershipState: project.ownershipState,
    ownerCredentialVersion: project.ownerCredentialVersion,
    mode: project.mode,
    member,
    role: member ? (member.id === project.ownerMemberId ? 'owner' : 'participant') : 'collaborator',
  }
}

/** Wraps a handler so it only runs for a valid session, passing the project scope in. */
export function withProject(
  handler: (ctx: RequestContext, session: ProjectSession) => Promise<Response>,
): Handler {
  return async (ctx) => handler(ctx, await requireProject(ctx))
}

/**
 * The member a change is attributed to. This is identity for attribution, not
 * authentication: it only has to be an active member of the session's project.
 */
export async function requireActor(ctx: RequestContext, session: ProjectSession): Promise<Actor> {
  // Managed: who is acting was verified from the personal access code, so no header can say otherwise. A header that
  // names someone else is not ignored, it is refused: it can only mean an attempt to act as another person.
  if (session.member) {
    const named = ctx.request.headers.get(MEMBER_HEADER)
    if (named && named.toLowerCase() !== session.member.id) throw new ApiError('MEMBER_MISMATCH')
    return { type: 'member', memberId: session.member.id, name: session.member.name }
  }

  const parsed = uuidSchema.safeParse(ctx.request.headers.get(MEMBER_HEADER))
  if (!parsed.success) throw new ApiError('MEMBER_REQUIRED')

  const member = await ctx.db.query.members.findFirst({
    where: and(
      eq(members.id, parsed.data),
      eq(members.projectId, session.projectId),
      eq(members.isActive, true),
    ),
    columns: { id: true, name: true },
  })
  if (!member) throw new ApiError('MEMBER_REQUIRED')
  return { type: 'member', memberId: member.id, name: member.name }
}

/** The access a project member's session grants: their project, and (for writes) the member they selected. */
export function memberAccess(ctx: RequestContext, session: ProjectSession, proof?: ProofClaims): Access {
  let resolved: Promise<Actor> | undefined
  return {
    projectId: session.projectId,
    viewer: 'member',
    mode: session.mode,
    role: session.role,
    actor: () => (resolved ??= requireActor(ctx, session)),
    ...(proof ? { proof } : {}),
  }
}
