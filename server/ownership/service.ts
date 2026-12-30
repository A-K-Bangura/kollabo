import { and, asc, eq, sql } from 'drizzle-orm'
import type { OwnershipState } from '../../shared/constants.js'
import type { OwnershipDto, OwnershipTransferDto } from '../../shared/types.js'
import type { Database } from '../db/client.js'
import { members, ownershipTransfers, projects } from '../db/schema.js'
import { ApiError } from '../errors.js'
import { recordOwnership } from './history.js'

export type TransferRow = typeof ownershipTransfers.$inferSelect

export function toTransferDto(row: TransferRow): OwnershipTransferDto {
  return {
    id: row.id,
    initiatorMemberId: row.initiatorMemberId,
    initiatorName: row.initiatorName,
    recipientMemberId: row.recipientMemberId,
    recipientName: row.recipientName,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
  }
}

export interface LockedProject {
  id: string
  ownerMemberId: string | null
  ownershipState: OwnershipState
  ownerCredentialVersion: number
  status: 'active' | 'suspended' | 'deleted'
  mode: 'collaborative' | 'managed'
}

/**
 * Locks the Collabo's row until the transaction ends. Everything that changes who owns it (a
 * transfer being accepted, an administrator's reassignment, a new secret) starts here, so those
 * changes take turns and each sees the latest committed state.
 */
export async function lockProject(db: Database, projectId: string): Promise<LockedProject> {
  const [row] = await db
    .select({
      id: projects.id,
      ownerMemberId: projects.ownerMemberId,
      ownershipState: projects.ownershipState,
      ownerCredentialVersion: projects.ownerCredentialVersion,
      status: projects.status,
      mode: projects.mode,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for('update')
  if (!row) throw new ApiError('PROJECT_NOT_FOUND')
  return row
}

/** An active member of this Collabo, locked until the transaction ends (it cannot be removed meanwhile). */
export async function lockActiveMember(db: Database, projectId: string, memberId: string) {
  const [row] = await db
    .select({ id: members.id, name: members.name, isActive: members.isActive })
    .from(members)
    .where(and(eq(members.id, memberId), eq(members.projectId, projectId)))
    .for('update')
  return row && row.isActive ? row : null
}

/**
 * Marks transfers whose day is up as expired (and says so in the history). Called wherever
 * transfers are read or changed, and by the daily job, so an expired transfer never lingers as
 * "pending" and a new one can always be started once the old one has run out.
 */
export async function expireStaleTransfers(db: Database, projectId?: string): Promise<number> {
  const expired = await db
    .update(ownershipTransfers)
    .set({ status: 'expired', resolvedAt: sql`now()` })
    .where(
      and(
        eq(ownershipTransfers.status, 'pending'),
        sql`${ownershipTransfers.expiresAt} <= now()`,
        projectId ? eq(ownershipTransfers.projectId, projectId) : undefined,
      ),
    )
    .returning()
  for (const row of expired) {
    await recordOwnership(db, {
      projectId: row.projectId,
      event: 'transfer_expired',
      from: { memberId: row.initiatorMemberId, name: row.initiatorName },
      to: { memberId: row.recipientMemberId, name: row.recipientName },
      actor: { type: 'system' },
      transferId: row.id,
    })
  }
  return expired.length
}

/** Who owns the Collabo and whether a hand-over is waiting: safe for every member to see. */
export async function getOwnership(db: Database, projectId: string): Promise<OwnershipDto> {
  await expireStaleTransfers(db, projectId)
  const project = await db.query.projects.findFirst({
    where: eq(projects.id, projectId),
    columns: { ownerMemberId: true, ownershipState: true },
  })
  if (!project) throw new ApiError('PROJECT_NOT_FOUND')
  const [pending] = await db
    .select()
    .from(ownershipTransfers)
    .where(and(eq(ownershipTransfers.projectId, projectId), eq(ownershipTransfers.status, 'pending')))
    .orderBy(asc(ownershipTransfers.createdAt))
    .limit(1)
  return {
    ownerMemberId: project.ownerMemberId,
    state: project.ownershipState,
    transfer: pending ? toTransferDto(pending) : null,
  }
}

/** Ends the pending transfer (if there is one) because something made it meaningless. Returns whether one was ended. */
export async function cancelPendingTransfer(
  db: Database,
  projectId: string,
  why: { reason: string; adminId?: string; actor: Parameters<typeof recordOwnership>[1]['actor'] },
): Promise<boolean> {
  const [row] = await db
    .update(ownershipTransfers)
    .set({ status: 'cancelled', resolvedAt: sql`now()`, resolvedByAdminId: why.adminId ?? null })
    .where(and(eq(ownershipTransfers.projectId, projectId), eq(ownershipTransfers.status, 'pending')))
    .returning()
  if (!row) return false
  await recordOwnership(db, {
    projectId,
    event: 'transfer_cancelled',
    from: { memberId: row.initiatorMemberId, name: row.initiatorName },
    to: { memberId: row.recipientMemberId, name: row.recipientName },
    actor: why.actor,
    reason: why.reason,
    transferId: row.id,
  })
  return true
}
