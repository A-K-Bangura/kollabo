import { eq, sql } from 'drizzle-orm'
import type { NotificationCategory } from '../../shared/constants.js'
import type { NotificationSettingsDto } from '../../shared/types.js'
import type { Database } from '../db/client.js'
import { projectNotificationSettings } from '../db/schema.js'

export type SettingsRow = typeof projectNotificationSettings.$inferSelect

/** A Collabo's settings, created with the defaults if it has none yet (a Collabo made by older code, say). */
export async function getSettings(db: Database, projectId: string): Promise<SettingsRow> {
  await db.insert(projectNotificationSettings).values({ projectId }).onConflictDoNothing()
  const [row] = await db
    .select()
    .from(projectNotificationSettings)
    .where(eq(projectNotificationSettings.projectId, projectId))
  if (!row) throw new Error('notification settings row is missing')
  return row
}

export function isCategoryEnabled(settings: SettingsRow, category: NotificationCategory): boolean {
  switch (category) {
    case 'assignment':
      return settings.assignmentEnabled
    case 'upcoming':
      return settings.upcomingEnabled
    case 'overdue':
      return settings.overdueEnabled
    case 'completion':
      return settings.completionEnabled
  }
}

export function toSettingsDto(row: SettingsRow): NotificationSettingsDto {
  return {
    assignment: row.assignmentEnabled,
    upcoming: row.upcomingEnabled,
    overdue: row.overdueEnabled,
    completion: row.completionEnabled,
    version: row.configVersion,
    updatedAt: row.updatedAt.toISOString(),
  }
}

export type SettingsPatch = Partial<Record<NotificationCategory, boolean>>

/**
 * Applies a change, bumps the version, and returns which categories were just switched OFF so the
 * caller can cancel what was queued for them. A no-op patch changes nothing (not even the version).
 */
export async function applySettingsPatch(
  db: Database,
  projectId: string,
  patch: SettingsPatch,
  by: { memberId?: string; adminId?: string },
): Promise<{ row: SettingsRow; switchedOff: NotificationCategory[] }> {
  const current = await getSettings(db, projectId)
  const columns = {
    assignment: 'assignmentEnabled',
    upcoming: 'upcomingEnabled',
    overdue: 'overdueEnabled',
    completion: 'completionEnabled',
  } as const

  const set: Partial<typeof projectNotificationSettings.$inferInsert> = {}
  const switchedOff: NotificationCategory[] = []
  for (const category of Object.keys(columns) as NotificationCategory[]) {
    const wanted = patch[category]
    if (wanted === undefined || wanted === isCategoryEnabled(current, category)) continue
    set[columns[category]] = wanted
    if (!wanted) switchedOff.push(category)
  }
  if (Object.keys(set).length === 0) return { row: current, switchedOff }

  const [row] = await db
    .update(projectNotificationSettings)
    .set({
      ...set,
      configVersion: sql`${projectNotificationSettings.configVersion} + 1`,
      updatedByMemberId: by.memberId ?? null,
      updatedByAdminId: by.adminId ?? null,
      updatedAt: sql`now()`,
    })
    .where(eq(projectNotificationSettings.projectId, projectId))
    .returning()
  if (!row) throw new Error('settings update returned no row')
  return { row, switchedOff }
}
