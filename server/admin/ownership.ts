import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { adminOwnershipQueueQuerySchema } from '../../shared/schemas.js'
import type {
  AdminOwnershipDto,
  AdminOwnershipQueueItemDto,
  OwnershipHistoryDto,
  Paged,
} from '../../shared/types.js'
import type { Database } from '../db/client.js'
import {
  members,
  ownerSetupGrants,
  ownershipHistory,
  ownershipTransfers,
  projectOwnerCredentials,
  projects,
} from '../db/schema.js'
import { ApiError } from '../errors.js'
import { memberHasAccess } from '../managed/credentials.js'
import { removeCredential } from '../ownership/credentials.js'
import { recordOwnership } from '../ownership/history.js'
import { cancelPendingTransfer, getOwnership, lockActiveMember, lockProject } from '../ownership/service.js'
import { issueSetupGrant, type IssuedGrant } from '../ownership/setup.js'
import type { AuditActor } from './audit.js'

/** Treats a missing or deleted Collabo as something an administrator cannot change ownership of. */
async function lockEditableProject(db: Database, projectId: string) {
  const project = await lockProject(db, projectId)
  if (project.status === 'deleted') {
    throw new ApiError('PROJECT_STATE_INVALID', {
      message: 'This Collabo is deleted. Recover it before changing its ownership.',
    })
  }
  return project
}

const outerId = sql.raw('"projects"."id"')

/** Collabos waiting on an administrator: owner unconfirmed, or owner confirmed but not yet set up. */
export async function listOwnershipQueue(
  db: Database,
  query: z.output<typeof adminOwnershipQueueQuerySchema>,
): Promise<Paged<AdminOwnershipQueueItemDto>> {
  const states = query.state === 'all' ? (['unresolved', 'setup_required'] as const) : ([query.state] as const)
  const where = and(inArray(projects.ownershipState, [...states]), sql`${projects.status} <> 'deleted'`)

  const rows = await db
    .select({
      projectId: projects.id,
      projectName: projects.name,
      projectStatus: projects.status,
      ownershipState: projects.ownershipState,
      createdAt: projects.createdAt,
      ownerName: sql<string | null>`(select m.name from members m where m.id = ${projects.ownerMemberId})`,
      activeMembers: sql<number>`(select count(*)::int from members m where m.project_id = ${outerId} and m.is_active)`,
      earliestMember: sql<string | null>`(select m.name from members m where m.project_id = ${outerId} order by m.created_at asc, m.id asc limit 1)`,
      hasPendingSetup: sql<boolean>`exists (select 1 from owner_setup_grants g where g.project_id = ${outerId} and g.status = 'pending' and g.expires_at > now())`,
    })
    .from(projects)
    .where(where)
    .orderBy(asc(projects.ownershipState), desc(projects.createdAt), desc(projects.id))
    .limit(query.limit + 1)
    .offset((query.page - 1) * query.limit)
  const [total] = await db.select({ total: sql<number>`count(*)::int` }).from(projects).where(where)

  return {
    items: rows.slice(0, query.limit).map((row) => ({
      projectId: row.projectId,
      projectName: row.projectName,
      projectStatus: row.projectStatus,
      ownershipState: row.ownershipState,
      ownerName: row.ownerName,
      activeMembers: row.activeMembers,
      createdAt: row.createdAt.toISOString(),
      earliestMember: row.earliestMember,
      hasPendingSetup: row.hasPendingSetup,
    })),
    page: query.page,
    pageSize: query.limit,
    total: total?.total ?? 0,
    hasMore: rows.length > query.limit,
  }
}

function toHistoryDto(row: typeof ownershipHistory.$inferSelect): OwnershipHistoryDto {
  return {
    id: row.id,
    event: row.event,
    fromName: row.fromName,
    toName: row.toName,
    actorType: row.actorType as OwnershipHistoryDto['actorType'],
    actorName: row.actorName,
    reason: row.reason,
    createdAt: row.createdAt.toISOString(),
  }
}

/** Everything an administrator needs to resolve one Collabo's ownership. Never contains a secret or its hash. */
export async function getAdminOwnership(db: Database, projectId: string): Promise<AdminOwnershipDto> {
  const ownership = await getOwnership(db, projectId)
  const [owner] = ownership.ownerMemberId
    ? await db.select({ name: members.name }).from(members).where(eq(members.id, ownership.ownerMemberId))
    : []
  const [credential] = await db
    .select({ projectId: projectOwnerCredentials.projectId })
    .from(projectOwnerCredentials)
    .where(eq(projectOwnerCredentials.projectId, projectId))
  const [grant] = await db
    .select()
    .from(ownerSetupGrants)
    .where(
      and(
        eq(ownerSetupGrants.projectId, projectId),
        eq(ownerSetupGrants.status, 'pending'),
        sql`${ownerSetupGrants.expiresAt} > now()`,
      ),
    )
  const candidates = await db
    .select({ memberId: members.id, name: members.name, isActive: members.isActive, createdAt: members.createdAt })
    .from(members)
    .where(eq(members.projectId, projectId))
    .orderBy(asc(members.createdAt), asc(members.id))
  const history = await db
    .select()
    .from(ownershipHistory)
    .where(eq(ownershipHistory.projectId, projectId))
    .orderBy(desc(ownershipHistory.id))
    .limit(100)
  const counts = await db
    .select({ status: ownershipTransfers.status, n: sql<number>`count(*)::int` })
    .from(ownershipTransfers)
    .where(eq(ownershipTransfers.projectId, projectId))
    .groupBy(ownershipTransfers.status)

  return {
    ...ownership,
    ownerName: owner?.name ?? null,
    credentialSet: credential !== undefined,
    pendingSetup: grant
      ? { purpose: grant.purpose, expiresAt: grant.expiresAt.toISOString(), attemptsLeft: grant.maxAttempts - grant.attempts }
      : null,
    candidates: candidates.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })),
    history: history.map(toHistoryDto),
    transferStatusCounts: Object.fromEntries(counts.map((row) => [row.status, row.n])),
  }
}

export interface OwnershipChange {
  before: { ownerName: string | null; state: string }
  after: { ownerName: string | null; state: string }
  grant: IssuedGrant
}

async function nameOf(db: Database, memberId: string | null): Promise<string | null> {
  if (!memberId) return null
  const [row] = await db.select({ name: members.name }).from(members).where(eq(members.id, memberId))
  return row?.name ?? null
}

/**
 * An administrator names who owns the Collabo: the way out of the resolution queue, and the
 * override when an owner is gone or unreachable. The new owner starts without a secret (the
 * Collabo goes to `setup_required`) and receives a single-use setup secret through the
 * administrator, so naming someone never hands them the Collabo by itself. Any waiting transfer
 * is cancelled and every proof issued before this moment stops working.
 */
export async function adminAssignOwner(
  db: Database,
  admin: AuditActor,
  input: { projectId: string; memberId: string; reason: string },
): Promise<OwnershipChange> {
  const project = await lockEditableProject(db, input.projectId)
  const member = await lockActiveMember(db, input.projectId, input.memberId)
  if (!member) throw new ApiError('MEMBER_NOT_FOUND')
  // A Managed owner signs in with a personal access code, so the new owner must have one (issue it first).
  if (project.mode === 'managed' && !(await memberHasAccess(db, input.projectId, member.id))) {
    throw new ApiError('CREDENTIAL_REQUIRED')
  }

  const before = { ownerName: await nameOf(db, project.ownerMemberId), state: project.ownershipState }
  const actor = { type: 'admin' as const, adminId: admin.adminId, name: admin.name }

  await cancelPendingTransfer(db, input.projectId, {
    reason: 'Ownership reassigned by an administrator',
    adminId: admin.adminId,
    actor,
  })
  await removeCredential(db, input.projectId)
  await db
    .update(projects)
    .set({
      ownerMemberId: member.id,
      ownershipState: 'setup_required',
      ownerCredentialVersion: project.ownerCredentialVersion + 1,
      updatedAt: sql`now()`,
    })
    .where(eq(projects.id, input.projectId))

  await recordOwnership(db, {
    projectId: input.projectId,
    event: 'admin_assigned',
    from: project.ownerMemberId ? { memberId: project.ownerMemberId, name: before.ownerName ?? '' } : null,
    to: { memberId: member.id, name: member.name },
    actor,
    reason: input.reason,
  })
  const grant = await issueSetupGrant(db, {
    projectId: input.projectId,
    member,
    purpose: 'admin_assignment',
    adminId: admin.adminId,
    adminName: admin.name,
    reason: input.reason,
  })
  return { before, after: { ownerName: member.name, state: 'setup_required' }, grant }
}

/** Issues (or re-issues) the single-use setup secret for an owner who has none yet. */
export async function adminIssueSetupGrant(
  db: Database,
  admin: AuditActor,
  input: { projectId: string; reason: string },
): Promise<OwnershipChange> {
  const project = await lockEditableProject(db, input.projectId)
  if (project.ownershipState === 'unresolved') {
    throw new ApiError('OWNERSHIP_UNRESOLVED', { message: 'Choose the owner first.' })
  }
  if (project.ownershipState === 'established' || !project.ownerMemberId) {
    throw new ApiError('PROJECT_STATE_INVALID', {
      message: 'This Collabo’s owner is already set up. Reset their secret instead if they have lost it.',
    })
  }
  const member = await lockActiveMember(db, input.projectId, project.ownerMemberId)
  if (!member) throw new ApiError('MEMBER_NOT_FOUND')

  const grant = await issueSetupGrant(db, {
    projectId: input.projectId,
    member,
    purpose: 'initial_setup',
    adminId: admin.adminId,
    adminName: admin.name,
    reason: input.reason,
  })
  const snapshot = { ownerName: member.name, state: project.ownershipState }
  return { before: snapshot, after: snapshot, grant }
}

/**
 * The owner has lost their secret. Nobody can recover it (only a hash exists), so an
 * administrator resets it: the old credential is destroyed, the credential version moves on
 * (ending every outstanding proof), a waiting transfer is cancelled, and a single-use setup
 * secret is issued for the same owner to choose a new one.
 */
export async function adminResetOwnerSecret(
  db: Database,
  admin: AuditActor,
  input: { projectId: string; reason: string },
): Promise<OwnershipChange> {
  const project = await lockEditableProject(db, input.projectId)
  if (project.ownershipState !== 'established' || !project.ownerMemberId) {
    throw new ApiError('PROJECT_STATE_INVALID', { message: 'There is no owner secret to reset.' })
  }
  const member = await lockActiveMember(db, input.projectId, project.ownerMemberId)
  if (!member) throw new ApiError('MEMBER_NOT_FOUND')
  const actor = { type: 'admin' as const, adminId: admin.adminId, name: admin.name }

  await cancelPendingTransfer(db, input.projectId, {
    reason: 'Owner secret reset by an administrator',
    adminId: admin.adminId,
    actor,
  })
  await removeCredential(db, input.projectId)
  await db
    .update(projects)
    .set({
      ownershipState: 'setup_required',
      ownerCredentialVersion: project.ownerCredentialVersion + 1,
      updatedAt: sql`now()`,
    })
    .where(eq(projects.id, input.projectId))
  await recordOwnership(db, {
    projectId: input.projectId,
    event: 'credential_reset',
    to: { memberId: member.id, name: member.name },
    actor,
    reason: input.reason,
  })
  const grant = await issueSetupGrant(db, {
    projectId: input.projectId,
    member,
    purpose: 'pin_reset',
    adminId: admin.adminId,
    adminName: admin.name,
    reason: input.reason,
  })
  return {
    before: { ownerName: member.name, state: 'established' },
    after: { ownerName: member.name, state: 'setup_required' },
    grant,
  }
}

/** Ends a waiting transfer (for example when the recipient left or the owner cannot be reached). */
export async function adminCancelTransfer(
  db: Database,
  admin: AuditActor,
  input: { projectId: string; reason: string },
): Promise<void> {
  await lockEditableProject(db, input.projectId)
  const cancelled = await cancelPendingTransfer(db, input.projectId, {
    reason: input.reason,
    adminId: admin.adminId,
    actor: { type: 'admin', adminId: admin.adminId, name: admin.name },
  })
  if (!cancelled) throw new ApiError('TRANSFER_NOT_FOUND')
}
