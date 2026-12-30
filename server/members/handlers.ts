import { and, eq } from 'drizzle-orm'
import {
  createMemberSchema,
  credentialResetSchema,
  deactivateMemberSchema,
  renameMemberSchema,
} from '../../shared/schemas.js'
import type { ProjectMode } from '../../shared/constants.js'
import { scopeOf, type Access, type AccessHandler } from '../access.js'
import type { Database } from '../db/client.js'
import { enrollmentAttempts, memberCredentials, members, projects } from '../db/schema.js'
import { ApiError } from '../errors.js'
import { issueCredential } from '../managed/credentials.js'
import { consumeProof } from '../ownership/proof.js'
import { json, noContent, parseId, readJson } from '../http.js'
import { buildSessionCookie, readWallet, withCollabo, withoutExpired } from '../security/session.js'
import {
  addMembers,
  deactivateMember,
  listMembers,
  reactivateMember,
  renameMember,
} from './service.js'

/** How the Collabo is run. A member's session already knows; an administrator's does not, so ask. */
async function modeOf(db: Database, access: Access): Promise<ProjectMode> {
  if (access.mode) return access.mode
  const project = await db.query.projects.findFirst({ where: eq(projects.id, access.projectId), columns: { mode: true } })
  if (!project) throw new ApiError('PROJECT_NOT_FOUND')
  return project.mode
}

/** Serve both project members (/api/members/...) and admins (/api/admin/projects/:projectId/members/...). */

export const listMembersHandler: AccessHandler = async (ctx, access) => {
  // Who has a working personal code is the organiser's business (and an administrator's), not other participants'.
  const withAccess = (access.viewer === 'admin' || access.role === 'owner') && (await modeOf(ctx.db, access)) === 'managed'
  return json({ members: await listMembers(ctx.db, access.projectId, { withAccess }) })
}

/**
 * Adds one person (`name`, typed by hand: a duplicate is an error) or several at once
 * (`names`, pasted from a list: duplicates are skipped and reported). No cap on team size.
 * Adding yourself before choosing who you are is allowed, so no acting member is needed.
 */
export const addMembersHandler: AccessHandler = async (ctx, access) => {
  const input = await readJson(ctx.request, createMemberSchema)
  const single = input.name !== undefined && input.names === undefined
  // In a Managed Collabo everyone added is given a personal access code (shown once, to whoever added them).
  const managed = (await modeOf(ctx.db, access)) === 'managed'
  const result = await addMembers(ctx.db, access.projectId, input.names ?? [input.name!], {
    strict: single,
    issueCredentialsAs: managed ? await access.actor() : undefined,
    proof: access.proof,
  })
  await access.audit?.({
    action: 'member.add',
    targetType: 'project',
    targetId: access.projectId,
    summary: { added: result.members.length, skipped: result.skipped.length },
  })
  return json(
    {
      member: result.members[0] ?? null,
      members: result.members,
      skipped: result.skipped,
      ...(result.credentials ? { credentials: result.credentials } : {}),
    },
    { status: 201 },
  )
}

export const renameMemberHandler: AccessHandler = async (ctx, access) => {
  const memberId = parseId(ctx.params.id)
  const { name } = await readJson(ctx.request, renameMemberSchema)
  const member = await renameMember(ctx.db, access.projectId, memberId, name)
  await access.audit?.({
    action: 'member.rename',
    targetType: 'member',
    targetId: member.id,
    summary: { name: member.name },
  })
  return json({ member })
}

export const reactivateMemberHandler: AccessHandler = async (ctx, access) => {
  const managed = (await modeOf(ctx.db, access)) === 'managed'
  const { member, credential } = await reactivateMember(ctx.db, access.projectId, parseId(ctx.params.id), {
    issueCredentialAs: managed ? await access.actor() : undefined,
    proof: access.proof,
  })
  await access.audit?.({
    action: 'member.reactivate',
    targetType: 'member',
    targetId: member.id,
    summary: { name: member.name },
  })
  return json({ member, ...(credential ? { credential } : {}) })
}

/**
 * POST /api/members/:id/credential/reset (Managed only): a new personal access code for someone who lost theirs. The old
 * code stops working and every session signed in with it ends. The organiser presents a fresh owner proof; an
 * administrator must give a reason. The new code is in this response and nowhere else: hand it over privately.
 */
export const resetCredentialHandler: AccessHandler = async (ctx, access) => {
  const memberId = parseId(ctx.params.id)
  const { reason } = await readJson(ctx.request, credentialResetSchema)
  if ((await modeOf(ctx.db, access)) !== 'managed') throw new ApiError('MANAGED_REQUIRED')
  if (access.viewer === 'admin' && !reason) throw new ApiError('REASON_REQUIRED')
  const scope = await scopeOf(access)

  const { code, name, version } = await ctx.db.transaction(async (tx) => {
    if (access.proof) await consumeProof(tx, access.proof)
    const [member] = await tx
      .select({ id: members.id, name: members.name, isActive: members.isActive })
      .from(members)
      .where(and(eq(members.id, memberId), eq(members.projectId, scope.projectId)))
    if (!member || !member.isActive) throw new ApiError('MEMBER_NOT_FOUND')
    // A copy of the old code kept for an interrupted sign-up must not outlive it.
    await tx
      .update(enrollmentAttempts)
      .set({ sealedCredential: null, sealedExpiresAt: null })
      .where(and(eq(enrollmentAttempts.projectId, scope.projectId), eq(enrollmentAttempts.memberId, memberId)))
    const issued = await issueCredential(tx, { projectId: scope.projectId, memberId, actor: scope.actor, kind: 'credential_reset' })
    const [credential] = await tx
      .select({ version: memberCredentials.version })
      .from(memberCredentials)
      .where(and(eq(memberCredentials.projectId, scope.projectId), eq(memberCredentials.memberId, memberId)))
    return { code: issued, name: member.name, version: credential?.version ?? 1 }
  })

  await access.audit?.({
    action: 'member.credential_reset',
    targetType: 'member',
    targetId: memberId,
    reason: reason ?? null,
    summary: { name },
  })

  // Someone resetting their OWN code has just ended their own session. Give this browser the new one, so they are not
  // signed out of the screen that is showing them their new code.
  const cookies: string[] = []
  if (scope.actor.type === 'member' && scope.actor.memberId === memberId) {
    const project = await ctx.db.query.projects.findFirst({ where: eq(projects.id, scope.projectId), columns: { sessionVersion: true } })
    if (project) {
      const wallet = withCollabo(withoutExpired(readWallet(ctx.request)), scope.projectId, project.sessionVersion, undefined, { memberId, credentialVersion: version })
      cookies.push(buildSessionCookie(wallet, ctx.request))
    }
  }
  return json({ credential: { memberId, name, code } }, { cookies })
}

/** V1's `DELETE /api/members/:id`: refuses (409) if the person still has unfinished tasks. */
export const removeMemberHandler: AccessHandler = async (ctx, access) => {
  const memberId = parseId(ctx.params.id)
  await deactivateMember(ctx.db, await scopeOf(access), memberId, {})
  await access.audit?.({ action: 'member.deactivate', targetType: 'member', targetId: memberId })
  return noContent()
}

/** `POST /api/members/:id/deactivate` with a decision about their unfinished tasks. */
export const deactivateMemberHandler: AccessHandler = async (ctx, access) => {
  const memberId = parseId(ctx.params.id)
  const input = await readJson(ctx.request, deactivateMemberSchema)
  await deactivateMember(ctx.db, await scopeOf(access), memberId, input)
  await access.audit?.({
    action: 'member.deactivate',
    targetType: 'member',
    targetId: memberId,
    summary: { reassignedTo: input.reassignToMemberId ?? null },
  })
  return noContent()
}
