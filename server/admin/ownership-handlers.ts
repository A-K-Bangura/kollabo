import {
  adminAssignOwnerSchema,
  adminOwnershipQueueQuerySchema,
  requiredReasonBodySchema,
} from '../../shared/schemas.js'
import type { AdminSetupGrantResponse } from '../../shared/types.js'
import { json, noContent, parseQuery, readJson } from '../http.js'
import { writeAudit } from './audit.js'
import { adminHandler } from './guard.js'
import { auditActor, projectIdParam } from './handlers.js'
import {
  adminAssignOwner,
  adminCancelTransfer,
  adminIssueSetupGrant,
  adminResetOwnerSecret,
  getAdminOwnership,
  listOwnershipQueue,
  type OwnershipChange,
} from './ownership.js'
import type { AdminSession } from './session.js'
import type { RequestContext } from '../http.js'

export const ownershipQueueHandler = adminHandler(async ({ db, request }) =>
  json(await listOwnershipQueue(db, parseQuery(request, adminOwnershipQueueQuerySchema))),
)

export const projectOwnershipHandler = adminHandler(async (ctx) =>
  json({ ownership: await getAdminOwnership(ctx.db, projectIdParam(ctx)) }),
)

/** Records what changed without ever including a secret (the audit log scrubs such keys as well). */
async function auditChange(
  ctx: RequestContext,
  admin: AdminSession,
  projectId: string,
  action: string,
  reason: string,
  change: Pick<OwnershipChange, 'before' | 'after'>,
) {
  await writeAudit(ctx.db, auditActor(admin), {
    action,
    targetType: 'project',
    targetId: projectId,
    projectId,
    reason,
    summary: { from: change.before, to: change.after },
  })
}

async function grantResponse(
  ctx: RequestContext,
  projectId: string,
  change: OwnershipChange,
): Promise<AdminSetupGrantResponse> {
  return {
    ownership: await getAdminOwnership(ctx.db, projectId),
    setupSecret: change.grant.secret,
    expiresAt: change.grant.expiresAt.toISOString(),
  }
}

export const assignOwnerHandler = adminHandler(async (ctx, admin) => {
  const projectId = projectIdParam(ctx)
  const input = await readJson(ctx.request, adminAssignOwnerSchema)
  const change = await adminAssignOwner(ctx.db, auditActor(admin), { projectId, ...input })
  await auditChange(ctx, admin, projectId, 'ownership.assign', input.reason, change)
  return json(await grantResponse(ctx, projectId, change))
})

export const setupGrantHandler = adminHandler(async (ctx, admin) => {
  const projectId = projectIdParam(ctx)
  const { reason } = await readJson(ctx.request, requiredReasonBodySchema)
  const change = await adminIssueSetupGrant(ctx.db, auditActor(admin), { projectId, reason })
  await auditChange(ctx, admin, projectId, 'ownership.setup_grant', reason, change)
  return json(await grantResponse(ctx, projectId, change))
})

export const resetOwnerSecretHandler = adminHandler(async (ctx, admin) => {
  const projectId = projectIdParam(ctx)
  const { reason } = await readJson(ctx.request, requiredReasonBodySchema)
  const change = await adminResetOwnerSecret(ctx.db, auditActor(admin), { projectId, reason })
  await auditChange(ctx, admin, projectId, 'ownership.reset_secret', reason, change)
  return json(await grantResponse(ctx, projectId, change))
})

export const cancelTransferAdminHandler = adminHandler(async (ctx, admin) => {
  const projectId = projectIdParam(ctx)
  const { reason } = await readJson(ctx.request, requiredReasonBodySchema)
  await adminCancelTransfer(ctx.db, auditActor(admin), { projectId, reason })
  await writeAudit(ctx.db, auditActor(admin), {
    action: 'ownership.cancel_transfer',
    targetType: 'project',
    targetId: projectId,
    projectId,
    reason,
  })
  return noContent()
})
