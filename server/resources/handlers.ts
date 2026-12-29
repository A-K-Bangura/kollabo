import { z } from 'zod'
import { resourceHost } from '../../shared/resource-url.js'
import { createResourceSchema, reasonSchema, updateResourceSchema } from '../../shared/schemas.js'
import { scopeOf, type AccessHandler } from '../access.js'
import { json, noContent, parseId, parseQuery, readJson } from '../http.js'
import { requireReason } from '../tasks/internal.js'
import { createResource, deleteResource, listResources, updateResource } from './service.js'

/**
 * These handlers serve both project members (/api/resources/...) and platform admins
 * (/api/admin/projects/:projectId/resources/...). They only ever act on `access.projectId`, which comes
 * from the verified session or the admin route, never from the request body.
 *
 * Audit summaries (admins only) carry the title and the website's name, never the address itself: a link
 * can carry a secret (a group invitation, a "anyone with the link" share token).
 */

export const listResourcesHandler: AccessHandler = async (ctx, access) =>
  json({ resources: await listResources(ctx.db, { projectId: access.projectId, viewer: access.viewer }) })

export const createResourceHandler: AccessHandler = async (ctx, access) => {
  const input = await readJson(ctx.request, createResourceSchema)
  const resource = await createResource(ctx.db, await scopeOf(access), input)
  await access.audit?.({
    action: 'resource.create',
    targetType: 'resource',
    targetId: resource.id,
    summary: { title: resource.title, host: resourceHost(resource.url) },
  })
  return json({ resource }, { status: 201 })
}

export const updateResourceHandler: AccessHandler = async (ctx, access) => {
  const id = parseId(ctx.params.id)
  const input = await readJson(ctx.request, updateResourceSchema)
  const { resource, changed } = await updateResource(ctx.db, await scopeOf(access), id, input)
  if (changed.length > 0) {
    await access.audit?.({
      action: 'resource.update',
      targetType: 'resource',
      targetId: resource.id,
      reason: input.reason ?? null,
      summary: { title: resource.title, host: resourceHost(resource.url), changed },
    })
  }
  return json({ resource })
}

const deleteQuerySchema = z.object({ reason: reasonSchema.optional() })

export const deleteResourceHandler: AccessHandler = async (ctx, access) => {
  const id = parseId(ctx.params.id)
  const { reason } = parseQuery(ctx.request, deleteQuerySchema)
  const scope = await scopeOf(access)
  // Like deleting a task: an administrator must say why, a member just confirms.
  requireReason(scope.actor, reason)
  const deleted = await deleteResource(ctx.db, scope, id)
  await access.audit?.({
    action: 'resource.delete',
    targetType: 'resource',
    targetId: deleted.id,
    reason: reason ?? null,
    summary: { title: deleted.title, host: deleted.host },
  })
  return noContent()
}
