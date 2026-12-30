import { and, eq, sql } from 'drizzle-orm'
import type { Database } from '../db/client.js'
import { members, projectEnrollment, projects } from '../db/schema.js'
import { ApiError, pgErrorCode } from '../errors.js'

/** How many people currently hold a place: active members, the organiser included. Removed members do not. */
export async function activeMemberCount(db: Database, projectId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(members)
    .where(and(eq(members.projectId, projectId), eq(members.isActive, true)))
  return row?.n ?? 0
}

/**
 * Takes the Collabo's row lock for the rest of the transaction. Everything that can take or give a place (joining,
 * adding by hand, bringing someone back, changing the limit) does this first, so they are counted one after another.
 * (A trigger on `members` is the backstop if some code path ever forgets.)
 */
export async function lockProject(db: Database, projectId: string): Promise<typeof projects.$inferSelect> {
  const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).for('update')
  if (!project) throw new ApiError('PROJECT_NOT_FOUND')
  return project
}

/** True for the exception the `members_membership_limit` trigger raises. */
export function isMembershipLimitError(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    const candidate = current as { message?: unknown; cause?: unknown }
    if (pgErrorCode(current) === '23514' && typeof candidate.message === 'string' && candidate.message.includes('COLLABO_MEMBERSHIP_LIMIT')) {
      return true
    }
    current = candidate.cause
  }
  return false
}

/** Runs something that may add or revive a member and turns the database's "full" into the API's answer. */
export async function orFull<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (isMembershipLimitError(error)) throw new ApiError('PROJECT_FULL')
    throw error
  }
}

/**
 * Is there room for `wanted` more people? Run inside a transaction that holds the Collabo's lock. No limit, no
 * enrollment settings, no problem: a Collabo that never set one behaves exactly as it always did.
 */
export async function requirePlace(tx: Database, projectId: string, wanted: number): Promise<void> {
  if (wanted <= 0) return
  const [row] = await tx
    .select({ limit: projectEnrollment.membershipLimit })
    .from(projectEnrollment)
    .where(eq(projectEnrollment.projectId, projectId))
  if (!row || row.limit === null) return
  const active = await activeMemberCount(tx, projectId)
  if (active + wanted > row.limit) throw new ApiError('PROJECT_FULL', { details: { remaining: Math.max(0, row.limit - active) } })
}
