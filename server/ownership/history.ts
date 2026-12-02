import type { OwnershipEvent } from '../../shared/constants.js'
import type { Database } from '../db/client.js'
import { ownershipHistory } from '../db/schema.js'

/** Who caused an ownership event. A member is an (unverified) selected name backed by a fresh owner proof. */
export type OwnershipActor =
  | { type: 'member'; memberId: string; name: string }
  | { type: 'admin'; adminId: string; name: string }
  | { type: 'system' }

export interface OwnershipEntry {
  projectId: string
  event: OwnershipEvent
  from?: { memberId: string; name: string } | null
  to?: { memberId: string; name: string } | null
  actor: OwnershipActor
  reason?: string | null
  transferId?: string | null
}

/**
 * Appends one row to the immutable ownership log (the database refuses UPDATE and DELETE).
 * Always called inside the transaction of the change it describes, so the two commit together.
 * Never receives a secret: only member ids, display-name snapshots and a reason.
 */
export async function recordOwnership(db: Database, entry: OwnershipEntry): Promise<void> {
  await db.insert(ownershipHistory).values({
    projectId: entry.projectId,
    event: entry.event,
    fromMemberId: entry.from?.memberId ?? null,
    fromName: entry.from?.name ?? null,
    toMemberId: entry.to?.memberId ?? null,
    toName: entry.to?.name ?? null,
    actorType: entry.actor.type,
    actorMemberId: entry.actor.type === 'member' ? entry.actor.memberId : null,
    actorAdminId: entry.actor.type === 'admin' ? entry.actor.adminId : null,
    actorName: entry.actor.type === 'system' ? null : entry.actor.name,
    reason: entry.reason ?? null,
    transferId: entry.transferId ?? null,
  })
}
