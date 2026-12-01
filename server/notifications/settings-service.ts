import { eq } from 'drizzle-orm'
import type { NotificationCategory } from '../../shared/constants.js'
import type { NotificationSettingsDto } from '../../shared/types.js'
import type { Database } from '../db/client.js'
import { projects } from '../db/schema.js'
import { ApiError } from '../errors.js'
import type { MemberActor } from '../ownership/guard.js'
import { consumeProof, type ProofClaims } from '../ownership/proof.js'
import { lockProject } from '../ownership/service.js'
import { cancelQueued } from './outbox.js'
import { applySettingsPatch, getSettings, toSettingsDto, type SettingsPatch } from './settings.js'

/** Switching a category off withdraws what was queued for it (nothing already sent can be recalled). */
async function withdrawCategories(db: Database, projectId: string, categories: readonly NotificationCategory[]): Promise<void> {
  if (categories.length === 0) return
  await cancelQueued(db, { projectId, events: categories }, 'category_disabled')
}

/** The owner changes what the Collabo allows. A fresh proof for `settings.update` is spent in the same transaction. */
export async function ownerUpdateSettings(
  db: Database,
  input: { projectId: string; actor: MemberActor; claims: ProofClaims; patch: SettingsPatch },
): Promise<NotificationSettingsDto> {
  return db.transaction(async (tx) => {
    const project = await lockProject(tx, input.projectId)
    if (
      project.ownershipState !== 'established' ||
      project.ownerMemberId !== input.actor.memberId ||
      project.ownerCredentialVersion !== input.claims.version
    ) {
      throw new ApiError('OWNER_PROOF_REQUIRED')
    }
    await consumeProof(tx, input.claims)
    const { row, switchedOff } = await applySettingsPatch(tx, input.projectId, input.patch, { memberId: input.actor.memberId })
    await withdrawCategories(tx, input.projectId, switchedOff)
    return toSettingsDto(row)
  })
}

/** An administrator changes them on the Collabo's behalf (audited by the caller, with before and after). */
export async function adminUpdateSettings(
  db: Database,
  input: { projectId: string; adminId: string; patch: SettingsPatch },
): Promise<{ before: NotificationSettingsDto; after: NotificationSettingsDto }> {
  const before = toSettingsDto(await getSettings(db, input.projectId))
  const { row, switchedOff } = await applySettingsPatch(db, input.projectId, input.patch, { adminId: input.adminId })
  await withdrawCategories(db, input.projectId, switchedOff)
  return { before, after: toSettingsDto(row) }
}

/**
 * Pauses or resumes ALL messages for one Collabo. Pausing sends nothing and queues nothing new, and what was
 * already waiting is held (not dropped): it goes out after a resume if it is still wanted and has not expired.
 */
export async function setProjectPaused(db: Database, projectId: string, paused: boolean): Promise<boolean> {
  const [project] = await db
    .select({ pausedAt: projects.notificationsPausedAt })
    .from(projects)
    .where(eq(projects.id, projectId))
  if (!project) throw new ApiError('PROJECT_NOT_FOUND')
  if ((project.pausedAt !== null) === paused) return false
  await db
    .update(projects)
    .set({ notificationsPausedAt: paused ? new Date() : null })
    .where(eq(projects.id, projectId))
  return true
}
