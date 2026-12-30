import { adminEnrollmentSchema } from '../../shared/schemas.js'
import { getEnrollment, updateEnrollment } from '../enrollment/service.js'
import { json, readJson } from '../http.js'
import { adminHandler } from './guard.js'
import { auditActor, projectIdParam } from './handlers.js'
import { writeAudit } from './audit.js'

/** GET /api/admin/projects/:projectId/enrollment: the numbers and state (never the link itself). */
export const adminGetEnrollmentHandler = adminHandler(async (ctx) =>
  json({ enrollment: await getEnrollment(ctx.db, projectIdParam(ctx), { includeToken: false }) }),
)

/**
 * POST /api/admin/projects/:projectId/enrollment: switch public sign-up off (close it, remove the link, or replace the
 * link so the old one stops working). Always with a reason, always audited. An administrator can only stop sign-up,
 * never open it: opening a Collabo to strangers is the owner's decision.
 */
export const adminUpdateEnrollmentHandler = adminHandler(async (ctx, admin) => {
  const projectId = projectIdParam(ctx)
  const { action, reason } = await readJson(ctx.request, adminEnrollmentSchema)
  const current = await getEnrollment(ctx.db, projectId, { includeToken: false })
  const enrollment = await updateEnrollment(ctx.db, {
    projectId,
    actor: { type: 'admin', adminId: admin.adminId, name: admin.name, email: admin.email },
    update: { expectedVersion: current.version, action },
    allowed: ['close', 'disable', 'rotate'],
    includeToken: false,
  })
  await writeAudit(ctx.db, auditActor(admin), {
    action: `project.enrollment.${action}`,
    targetType: 'project',
    targetId: projectId,
    projectId,
    reason,
    summary: { from: current.status, to: enrollment.status },
  })
  return json({ enrollment })
})
