import { eq, sql } from 'drizzle-orm'
import type { ProviderHealth } from '../../shared/constants.js'
import type { Database } from '../db/client.js'
import { notificationPlatform } from '../db/schema.js'

export type PlatformRow = typeof notificationPlatform.$inferSelect

/** The single platform row (created by the migration; recreated here if someone removed it). */
export async function getPlatform(db: Database): Promise<PlatformRow> {
  await db.insert(notificationPlatform).values({ id: 1 }).onConflictDoNothing()
  const [row] = await db.select().from(notificationPlatform).where(eq(notificationPlatform.id, 1))
  if (!row) throw new Error('notification_platform row is missing')
  return row
}

/** Why NOTHING may be sent right now, or null. The administrators' kill switch and the provider's own state. */
export function sendingBlockedReason(platform: PlatformRow): string | null {
  if (platform.pausedAt) return 'platform_paused'
  if (platform.providerHealth !== 'ok') return `provider_${platform.providerHealth}`
  return null
}

/**
 * The provider said something that stops all sending (a rejected key, an expired plan, a
 * disconnected channel, no allowance left). Sending holds until an administrator fixes the cause and resumes.
 */
export async function recordProviderProblem(
  db: Database,
  health: Exclude<ProviderHealth, 'ok'>,
  details: { code: string; requestId: string | null },
): Promise<void> {
  await getPlatform(db)
  await db
    .update(notificationPlatform)
    .set({
      providerHealth: health,
      providerHealthSince: sql`case when ${notificationPlatform.providerHealth} = ${health} then ${notificationPlatform.providerHealthSince} else now() end`,
      lastErrorCode: details.code,
      lastRequestId: details.requestId,
      updatedAt: sql`now()`,
    })
    .where(eq(notificationPlatform.id, 1))
}

export async function recordProviderSuccess(db: Database, requestId: string | null): Promise<void> {
  await getPlatform(db)
  await db
    .update(notificationPlatform)
    .set({ lastSuccessAt: sql`now()`, lastRequestId: requestId, updatedAt: sql`now()` })
    .where(eq(notificationPlatform.id, 1))
}

/** Remembers the last error without pausing anything (a retryable failure). */
export async function recordProviderError(db: Database, code: string, requestId: string | null): Promise<void> {
  await getPlatform(db)
  await db
    .update(notificationPlatform)
    .set({ lastErrorCode: code, lastRequestId: requestId, updatedAt: sql`now()` })
    .where(eq(notificationPlatform.id, 1))
}

export async function pausePlatform(db: Database, adminId: string, reason: string): Promise<void> {
  await getPlatform(db)
  await db
    .update(notificationPlatform)
    .set({ pausedAt: sql`now()`, pausedReason: reason, pausedByAdminId: adminId, updatedAt: sql`now()` })
    .where(eq(notificationPlatform.id, 1))
}

/** Lifts the administrators' pause AND the provider hold: the one deliberate "I fixed it, go on". */
export async function resumePlatform(db: Database): Promise<void> {
  await getPlatform(db)
  await db
    .update(notificationPlatform)
    .set({
      pausedAt: null,
      pausedReason: null,
      pausedByAdminId: null,
      providerHealth: 'ok',
      providerHealthSince: null,
      updatedAt: sql`now()`,
    })
    .where(eq(notificationPlatform.id, 1))
}
