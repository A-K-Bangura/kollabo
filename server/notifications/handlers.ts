import { notificationSettingsPatchSchema } from '../../shared/schemas.js'
import { withProject } from '../auth.js'
import { json, readJson } from '../http.js'
import { requireOwnerProof } from '../ownership/guard.js'
import { getSettings, toSettingsDto } from './settings.js'
import { ownerUpdateSettings } from './settings-service.js'
import { eq } from 'drizzle-orm'
import { projects } from '../db/schema.js'

/** GET /api/project/notification-settings: what this Collabo allows to be sent. Every member may read it. */
export const getNotificationSettingsHandler = withProject(async (ctx, session) => {
  const [settings, project] = await Promise.all([
    getSettings(ctx.db, session.projectId),
    ctx.db.query.projects.findFirst({ where: eq(projects.id, session.projectId), columns: { notificationsPausedAt: true } }),
  ])
  return json({ settings: toSettingsDto(settings), paused: project?.notificationsPausedAt != null })
})

/** PATCH /api/project/notification-settings: the owner switches categories on or off (needs a fresh proof for `settings.update`). */
export const patchNotificationSettingsHandler = withProject(async (ctx, session) => {
  const { actor, claims } = await requireOwnerProof(ctx, session, 'settings.update')
  const patch = await readJson(ctx.request, notificationSettingsPatchSchema)
  const settings = await ownerUpdateSettings(ctx.db, { projectId: session.projectId, actor, claims, patch })
  return json({ settings })
})
