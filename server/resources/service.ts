import { and, desc, eq, inArray } from 'drizzle-orm'
import type { z } from 'zod'
import type { ActorType } from '../../shared/constants.js'
import { resourceHost } from '../../shared/resource-url.js'
import type { createResourceSchema, updateResourceSchema } from '../../shared/schemas.js'
import type { ResourceDto } from '../../shared/types.js'
import { actorRef, toActorDto, type ReadScope, type Scope } from '../actors.js'
import type { Database } from '../db/client.js'
import { adminUsers, members, projectResources } from '../db/schema.js'
import { ApiError } from '../errors.js'

type ResourceRow = typeof projectResources.$inferSelect

/**
 * Every query here names the project, and the project always comes from the verified session or the admin
 * route (see access.ts), never from the request. A resource id from another Collabo is simply "not found".
 */

async function toDtos(db: Database, projectId: string, viewer: ActorType, rows: readonly ResourceRow[]): Promise<ResourceDto[]> {
  if (rows.length === 0) return []

  const memberIds = new Set<string>()
  const adminIds = new Set<string>()
  for (const row of rows) {
    for (const id of [row.createdByMemberId, row.updatedByMemberId]) if (id) memberIds.add(id)
    for (const id of [row.createdByAdminId, row.updatedByAdminId]) if (id) adminIds.add(id)
  }

  const memberRows =
    memberIds.size > 0
      ? await db
          .select({ id: members.id, name: members.name })
          .from(members)
          .where(and(eq(members.projectId, projectId), inArray(members.id, [...memberIds])))
      : []
  // Members never learn which administrator acted: they see "Collabo admin". Only an administrator is told who.
  const adminRows =
    viewer === 'admin' && adminIds.size > 0
      ? await db.select({ id: adminUsers.id, name: adminUsers.name }).from(adminUsers).where(inArray(adminUsers.id, [...adminIds]))
      : []
  const names = {
    members: new Map(memberRows.map((row) => [row.id, row.name])),
    admins: viewer === 'admin' ? new Map(adminRows.map((row) => [row.id, row.name])) : undefined,
  }

  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    url: row.url,
    description: row.description,
    createdBy: toActorDto({ memberId: row.createdByMemberId, adminId: row.createdByAdminId }, names)!,
    createdAt: row.createdAt.toISOString(),
    updatedBy: toActorDto({ memberId: row.updatedByMemberId, adminId: row.updatedByAdminId }, names)!,
    updatedAt: row.updatedAt.toISOString(),
    version: row.version,
  }))
}

/** Newest first. */
export async function listResources(db: Database, scope: ReadScope): Promise<ResourceDto[]> {
  const rows = await db
    .select()
    .from(projectResources)
    .where(eq(projectResources.projectId, scope.projectId))
    .orderBy(desc(projectResources.createdAt), desc(projectResources.id))
  return toDtos(db, scope.projectId, scope.viewer, rows)
}

export async function createResource(
  db: Database,
  scope: Scope,
  input: z.output<typeof createResourceSchema>,
): Promise<ResourceDto> {
  const ref = actorRef(scope.actor)
  const [row] = await db
    .insert(projectResources)
    .values({
      projectId: scope.projectId,
      title: input.title,
      url: input.url,
      description: input.description ?? null,
      createdByMemberId: ref.memberId,
      createdByAdminId: ref.adminId,
      updatedByMemberId: ref.memberId,
      updatedByAdminId: ref.adminId,
    })
    .returning()
  if (!row) throw new Error('Resource insert returned no row')
  return (await toDtos(db, scope.projectId, scope.actor.type, [row]))[0]!
}

export interface UpdatedResource {
  resource: ResourceDto
  /** Which fields actually changed (names only, never their text). Empty when the save changed nothing. */
  changed: string[]
}

/**
 * Edits a resource. A stale `expectedVersion` answers 409 and writes nothing. The write itself is one
 * guarded statement (`... where version = expected`), so two people saving at the same moment cannot both win.
 * A save that changes nothing leaves no trace: no new version, no new "last edited by".
 */
export async function updateResource(
  db: Database,
  scope: Scope,
  id: string,
  input: z.output<typeof updateResourceSchema>,
): Promise<UpdatedResource> {
  const [current] = await db
    .select()
    .from(projectResources)
    .where(and(eq(projectResources.id, id), eq(projectResources.projectId, scope.projectId)))
  if (!current) throw new ApiError('RESOURCE_NOT_FOUND')
  if (current.version !== input.expectedVersion) throw new ApiError('RESOURCE_CONFLICT')

  const set: Partial<Pick<ResourceRow, 'title' | 'url' | 'description'>> = {}
  if (input.title !== undefined && input.title !== current.title) set.title = input.title
  if (input.url !== undefined && input.url !== current.url) set.url = input.url
  if (input.description !== undefined && input.description !== current.description) set.description = input.description
  const changed = Object.keys(set)
  if (changed.length === 0) {
    return { resource: (await toDtos(db, scope.projectId, scope.actor.type, [current]))[0]!, changed }
  }

  const ref = actorRef(scope.actor)
  const [row] = await db
    .update(projectResources)
    .set({
      ...set,
      updatedByMemberId: ref.memberId,
      updatedByAdminId: ref.adminId,
      updatedAt: new Date(),
      version: current.version + 1,
    })
    .where(
      and(
        eq(projectResources.id, id),
        eq(projectResources.projectId, scope.projectId),
        eq(projectResources.version, current.version),
      ),
    )
    .returning()
  // Someone else saved (or removed it) between our read and our write.
  if (!row) {
    const [still] = await db
      .select({ id: projectResources.id })
      .from(projectResources)
      .where(and(eq(projectResources.id, id), eq(projectResources.projectId, scope.projectId)))
    throw new ApiError(still ? 'RESOURCE_CONFLICT' : 'RESOURCE_NOT_FOUND')
  }
  return { resource: (await toDtos(db, scope.projectId, scope.actor.type, [row]))[0]!, changed }
}

/** Removes the link (never the thing it points to). Returns what was removed, for the audit log. */
export async function deleteResource(
  db: Database,
  scope: Scope,
  id: string,
): Promise<{ id: string; title: string; host: string }> {
  const [deleted] = await db
    .delete(projectResources)
    .where(and(eq(projectResources.id, id), eq(projectResources.projectId, scope.projectId)))
    .returning({ id: projectResources.id, title: projectResources.title, url: projectResources.url })
  if (!deleted) throw new ApiError('RESOURCE_NOT_FOUND')
  return { id: deleted.id, title: deleted.title, host: resourceHost(deleted.url) }
}

