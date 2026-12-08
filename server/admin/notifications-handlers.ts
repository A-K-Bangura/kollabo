import { eq } from 'drizzle-orm'
import {
  adminJobsQuerySchema,
  adminTimezoneSchema,
  adminNotificationSettingsPatchSchema,
  optionalReasonBodySchema,
  requiredReasonBodySchema,
  uuidSchema,
} from '../../shared/schemas.js'
import { projects } from '../db/schema.js'
import { ApiError } from '../errors.js'
import { json, noContent, parseId, parseQuery, readJson, type RequestContext } from '../http.js'
import { adminClearContact, listContacts } from '../contacts/service.js'
import { runDaily } from '../notifications/daily.js'
import { cancelQueued } from '../notifications/outbox.js'
import { dispatchDue, reconcileStatuses } from '../notifications/dispatch.js'
import { pausePlatform, resumePlatform } from '../notifications/platform.js'
import { sendMode, testConnection } from '../ziph/transport.js'
import { getEnv } from '../env.js'
import { adminUpdateSettings, setProjectPaused } from '../notifications/settings-service.js'
import { writeAudit } from './audit.js'
import { adminHandler } from './guard.js'
import { auditActor, projectIdParam } from './handlers.js'
import {
  cancelJob,
  getJob,
  getNotificationOverview,
  listJobs,
  retryJob,
} from './notifications.js'
import type { AdminSession } from './session.js'

const audit = (
  ctx: RequestContext,
  admin: AdminSession,
  entry: { action: string; targetType: string; targetId?: string | null; projectId?: string | null; reason?: string | null; summary?: Record<string, unknown> | null },
) => writeAudit(ctx.db, auditActor(admin), entry)

/* -------------------------------- platform --------------------------------- */

export const notificationOverviewHandler = adminHandler(async ({ db }) => json({ overview: await getNotificationOverview(db) }))

export const listJobsHandler = adminHandler(async ({ db, request }) =>
  json(await listJobs(db, parseQuery(request, adminJobsQuerySchema))),
)

export const getJobHandler = adminHandler(async (ctx) => json({ job: await getJob(ctx.db, parseId(ctx.params.id)) }))

/** The kill switch for ALL outbound WhatsApp. */
export const pausePlatformHandler = adminHandler(async (ctx, admin) => {
  const { reason } = await readJson(ctx.request, requiredReasonBodySchema)
  await pausePlatform(ctx.db, admin.adminId, reason)
  await audit(ctx, admin, { action: 'notifications.pause', targetType: 'platform', reason })
  return json({ overview: await getNotificationOverview(ctx.db) })
})

/** "I have fixed it, carry on": lifts the pause AND the hold a provider problem put on sending. */
export const resumePlatformHandler = adminHandler(async (ctx, admin) => {
  const { reason } = await readJson(ctx.request, optionalReasonBodySchema)
  const before = await getNotificationOverview(ctx.db)
  await resumePlatform(ctx.db)
  await audit(ctx, admin, {
    action: 'notifications.resume',
    targetType: 'platform',
    reason,
    summary: { from: { paused: before.platform.paused, providerHealth: before.platform.providerHealth } },
  })
  return json({ overview: await getNotificationOverview(ctx.db) })
})

export const retryJobHandler = adminHandler(async (ctx, admin) => {
  const jobId = parseId(ctx.params.id)
  const { reason } = await readJson(ctx.request, requiredReasonBodySchema)
  const before = await getJob(ctx.db, jobId)
  await retryJob(ctx.db, jobId)
  await audit(ctx, admin, {
    action: 'notifications.retry_job',
    targetType: 'notification_job',
    targetId: jobId,
    projectId: before.projectId,
    reason,
    summary: { event: before.event, from: before.status, attempts: before.attempts },
  })
  return json({ job: await getJob(ctx.db, jobId) })
})

export const cancelJobHandler = adminHandler(async (ctx, admin) => {
  const jobId = parseId(ctx.params.id)
  const { reason } = await readJson(ctx.request, requiredReasonBodySchema)
  const before = await getJob(ctx.db, jobId)
  await cancelJob(ctx.db, jobId)
  await audit(ctx, admin, {
    action: 'notifications.cancel_job',
    targetType: 'notification_job',
    targetId: jobId,
    projectId: before.projectId,
    reason,
    summary: { event: before.event, from: before.status },
  })
  return json({ job: await getJob(ctx.db, jobId) })
})

/** Runs the daily job now. Not transactional: it talks to the provider, and must not hold one open transaction while it does. */
export const runDailyHandler = adminHandler(
  async (ctx, admin) => {
    const { reason } = await readJson(ctx.request, requiredReasonBodySchema)
    const summary = await runDaily(ctx.db, { deadlineMs: 45_000 })
    await audit(ctx, admin, { action: 'notifications.run_daily', targetType: 'platform', reason, summary: { queued: summary.upcoming + summary.overdue, sent: summary.dispatch.submitted } })
    return json({ daily: summary })
  },
  { transactional: false },
)

export const dispatchNowHandler = adminHandler(
  async (ctx, admin) => {
    const { reason } = await readJson(ctx.request, requiredReasonBodySchema)
    const dispatch = await dispatchDue(ctx.db, { maxJobs: 100, deadlineMs: 30_000 })
    const reconcile = await reconcileStatuses(ctx.db, { maxJobs: 50, deadlineMs: 10_000 })
    await audit(ctx, admin, { action: 'notifications.dispatch_now', targetType: 'platform', reason, summary: { sent: dispatch.submitted } })
    return json({ dispatch, reconcile })
  },
  { transactional: false },
)

/* --------------------------------- per project ------------------------------ */

export const projectContactsHandler = adminHandler(async (ctx) => {
  const projectId = projectIdParam(ctx)
  const project = await ctx.db.query.projects.findFirst({
    where: eq(projects.id, projectId),
    columns: { timezone: true, notificationsPausedAt: true },
  })
  if (!project) throw new ApiError('PROJECT_NOT_FOUND')
  return json({
    contacts: await listContacts(ctx.db, projectId),
    timezone: project.timezone,
    paused: project.notificationsPausedAt !== null,
  })
})

/**
 * Sets the time zone a Collabo's reminder dates are worked out in. Reminders still waiting were dated
 * under the old zone, so they are withdrawn; the next daily run queues the right ones again.
 */
export const setTimezoneHandler = adminHandler(async (ctx, admin) => {
  const projectId = projectIdParam(ctx)
  const { timezone, reason } = await readJson(ctx.request, adminTimezoneSchema)
  const project = await ctx.db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { timezone: true, status: true } })
  if (!project) throw new ApiError('PROJECT_NOT_FOUND')
  if (project.status === 'deleted') throw new ApiError('PROJECT_STATE_INVALID')
  if (project.timezone !== timezone) {
    await ctx.db.update(projects).set({ timezone }).where(eq(projects.id, projectId))
    await cancelQueued(ctx.db, { projectId, events: ['upcoming', 'overdue'] }, 'timezone_changed')
  }
  await audit(ctx, admin, {
    action: 'project.timezone',
    targetType: 'project',
    targetId: projectId,
    projectId,
    reason,
    summary: { from: project.timezone, to: timezone },
  })
  return json({ timezone })
})

export const clearContactHandler = adminHandler(async (ctx, admin) => {
  const projectId = projectIdParam(ctx)
  const memberId = uuidSchema.safeParse(ctx.params.memberId)
  if (!memberId.success) throw new ApiError('MEMBER_NOT_FOUND')
  const { reason } = await readJson(ctx.request, requiredReasonBodySchema)
  const { maskedPhone } = await adminClearContact(ctx.db, { projectId, memberId: memberId.data, adminId: admin.adminId, reason })
  await audit(ctx, admin, {
    action: 'contact.clear',
    targetType: 'member',
    targetId: memberId.data,
    projectId,
    reason,
    summary: { phone: maskedPhone },
  })
  return noContent()
})

export const adminSettingsHandler = adminHandler(async (ctx, admin) => {
  const projectId = projectIdParam(ctx)
  const { reason, ...patch } = await readJson(ctx.request, adminNotificationSettingsPatchSchema)
  const { before, after } = await adminUpdateSettings(ctx.db, { projectId, adminId: admin.adminId, patch })
  await audit(ctx, admin, {
    action: 'notifications.settings',
    targetType: 'project',
    targetId: projectId,
    projectId,
    reason,
    summary: { from: before, to: after },
  })
  return json({ settings: after })
})

function projectPause(paused: boolean) {
  return adminHandler(async (ctx, admin) => {
    const projectId = projectIdParam(ctx)
    const { reason } = await readJson(ctx.request, paused ? requiredReasonBodySchema : optionalReasonBodySchema)
    const exists = await ctx.db.query.projects.findFirst({ where: eq(projects.id, projectId), columns: { id: true } })
    if (!exists) throw new ApiError('PROJECT_NOT_FOUND')
    const changed = await setProjectPaused(ctx.db, projectId, paused)
    if (changed) {
      await audit(ctx, admin, {
        action: paused ? 'notifications.project_pause' : 'notifications.project_resume',
        targetType: 'project',
        targetId: projectId,
        projectId,
        reason,
      })
    }
    return noContent()
  })
}
export const pauseProjectHandler = projectPause(true)
export const resumeProjectHandler = projectPause(false)

/**
 * "Is the connection to the provider working?" Asks Ziph for a page of one message (the documented list
 * call) with the CONFIGURED address and key, even while sending is switched off, so credentials can be
 * proved before any message is risked. It sends nothing and changes no state.
 */
export const testConnectionHandler = adminHandler(
  async (ctx, admin) => {
    const { reason } = await readJson(ctx.request, optionalReasonBodySchema)
    const result = await testConnection()
    await audit(ctx, admin, {
      action: 'notifications.test_connection',
      targetType: 'platform',
      reason,
      summary: { ok: result.ok, result: result.ok ? 'ok' : result.code },
    })
    return json({
      check: {
        ok: result.ok,
        code: result.ok ? null : result.code,
        http: result.ok ? null : result.http,
        requestId: result.requestId,
        provider: new URL(getEnv().ZIPH_BASE_URL).host,
        sendMode: sendMode(),
      },
    })
  },
  { transactional: false },
)
