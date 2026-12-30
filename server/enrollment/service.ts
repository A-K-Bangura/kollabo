import { and, eq, isNotNull, lt, sql } from 'drizzle-orm'
import type { z } from 'zod'
import type { enrollmentUpdateSchema } from '../../shared/schemas.js'
import type { EnrollmentDto, MemberDto, PublicEnrollmentDto, ViewerDto } from '../../shared/types.js'
import type { Actor } from '../actors.js'
import type { Database } from '../db/client.js'
import { enrollmentAttempts, memberCredentials, members, projectEnrollment, projects } from '../db/schema.js'
import { ApiError, pgErrorCode, UNIQUE_VIOLATION } from '../errors.js'
import { issueCredential, recordAccessEvent, type EventActor } from '../managed/credentials.js'
import { toMemberDto } from '../members/service.js'
import { consumeProof, type ProofClaims } from '../ownership/proof.js'
import { COLLABORATOR } from '../projects/service.js'
import { assertWithinLimit, consumeAttempt, ENROLL_POLICY, ENROLL_PROBE_POLICY, recordAttempt } from '../security/rate-limit.js'
import { hashesMatch, keyedHash } from '../security/tokens.js'
import { activeMemberCount, isMembershipLimitError, lockProject } from './capacity.js'
import { openCode, sealCode } from './seal.js'
import { macMatches, makeToken, newLinkKey, splitToken } from './token.js'

type EnrollmentRow = typeof projectEnrollment.$inferSelect
type ProjectRow = typeof projects.$inferSelect

/** How long a sign-up can be retried, and how long a Managed person's code can be shown again after it. */
export const RETRY_WINDOW_MS = 30 * 60 * 1000

export function enrollmentStatus(row: EnrollmentRow | null | undefined, active: number): EnrollmentDto['status'] {
  if (!row || row.state === 'disabled') return 'disabled'
  if (row.state === 'closed') return row.closedReason === 'full' ? 'full' : 'closed'
  if (row.membershipLimit !== null && active >= row.membershipLimit) return 'full'
  return 'open'
}

function remainingPlaces(row: EnrollmentRow | null | undefined, active: number): number | null {
  return row?.membershipLimit == null ? null : Math.max(0, row.membershipLimit - active)
}

export function toEnrollmentDto(
  projectId: string,
  row: EnrollmentRow | null | undefined,
  active: number,
  options: { includeToken: boolean },
): EnrollmentDto {
  return {
    configured: Boolean(row),
    state: row?.state ?? 'disabled',
    status: enrollmentStatus(row, active),
    closedReason: row?.closedReason ?? null,
    limit: row?.membershipLimit ?? null,
    active,
    remaining: remainingPlaces(row, active),
    token: options.includeToken && row?.linkKey ? makeToken(projectId, row.linkKey) : null,
    title: row?.title ?? null,
    description: row?.description ?? null,
    guidelines: row?.guidelines ?? null,
    version: row?.version ?? 0,
  }
}

/* ------------------------------------------------------------------------ */
/* Looking a link up                                                        */
/* ------------------------------------------------------------------------ */

interface LinkTarget {
  project: ProjectRow
  enrollment: EnrollmentRow
}

/** The Collabo a link belongs to, or null for anything that is not a current, genuine link. */
async function resolveLink(db: Database, token: string): Promise<LinkTarget | null> {
  const parts = splitToken(token)
  if (!parts) return null
  const [row] = await db
    .select({ project: projects, enrollment: projectEnrollment })
    .from(projectEnrollment)
    .innerJoin(projects, eq(projects.id, projectEnrollment.projectId))
    .where(eq(projectEnrollment.linkKey, parts.key))
  if (!row || !macMatches(row.project.id, parts.key, parts.mac)) return null
  return row
}

/** What anyone holding the link may see. Wrong, rotated, switched-off and suspended links are indistinguishable. */
export async function getPublicEnrollment(db: Database, request: Request, token: string): Promise<PublicEnrollmentDto> {
  await assertWithinLimit(db, ENROLL_PROBE_POLICY, request)
  const target = await resolveLink(db, token)
  if (!target) {
    await recordAttempt(db, ENROLL_PROBE_POLICY, request)
    return { status: 'unavailable' }
  }
  if (target.project.status !== 'active') return { status: 'unavailable' }

  const active = await activeMemberCount(db, target.project.id)
  const status = enrollmentStatus(target.enrollment, active)
  if (status === 'disabled') return { status: 'unavailable' }
  return {
    status,
    name: target.enrollment.title ?? target.project.name,
    description: target.enrollment.description,
    // The rules are only worth showing to someone who can still agree to them.
    guidelines: status === 'open' ? target.enrollment.guidelines : null,
    remaining: remainingPlaces(target.enrollment, active),
    mode: target.project.mode,
  }
}

/* ------------------------------------------------------------------------ */
/* Joining                                                                  */
/* ------------------------------------------------------------------------ */

export interface EnrollInput {
  attemptId: string
  attemptSecret: string
  displayName: string
  acceptGuidelines?: boolean | undefined
}

export interface EnrollResult {
  project: ProjectRow
  member: MemberDto
  viewer: ViewerDto
  /** Managed: the personal code, when it can still be shown. */
  code: string | null
  /** Managed: this was a retry and the code is no longer available. The person is in, but has no session from this call. */
  credentialUnavailable: boolean
  /** Whether this response may sign the browser in. */
  signedIn: boolean
  /** False when this was a retry of a sign-up that had already gone through. */
  created: boolean
  /** Managed: the epoch for the session cookie. */
  credentialVersion: number | null
}

const attemptProof = (attemptId: string, attemptSecret: string) => keyedHash('enroll-attempt', `${attemptId}:${attemptSecret}`)

function viewerFor(project: ProjectRow, memberId: string): ViewerDto {
  if (project.mode === 'collaborative') return COLLABORATOR
  const owner = project.ownerMemberId === memberId
  return { memberId, role: owner ? 'owner' : 'participant', canManage: owner }
}

/**
 * A person joining through the public link. Everything that decides the outcome happens inside ONE transaction that
 * holds the Collabo's row lock: the link is checked again (it may have been rotated a moment ago), then the sign-up
 * is looked up by its attempt id (a retry returns the member it already made and takes no place), then a place is
 * counted and taken. Two requests for the last place therefore cannot both succeed, and the one that takes it closes
 * the link behind itself.
 */
export async function enroll(db: Database, request: Request, token: string, input: EnrollInput): Promise<EnrollResult> {
  await consumeAttempt(db, ENROLL_POLICY, request)
  const found = await resolveLink(db, token)
  if (!found) {
    await recordAttempt(db, ENROLL_PROBE_POLICY, request)
    throw new ApiError('ENROLLMENT_UNAVAILABLE')
  }
  const key = found.enrollment.linkKey!
  const projectId = found.project.id
  const nameKey = input.displayName.toLowerCase()
  const proof = attemptProof(input.attemptId, input.attemptSecret)

  type Outcome = { kind: 'done'; result: EnrollResult } | { kind: 'full' }
  let outcome: Outcome
  try {
    outcome = await db.transaction(async (tx): Promise<Outcome> => {
      const project = await lockProject(tx, projectId)
      const [enrollment] = await tx.select().from(projectEnrollment).where(eq(projectEnrollment.projectId, projectId))

      // A retry of a sign-up that already went through: hand back the same member, take no place.
      const [attempt] = await tx
        .select()
        .from(enrollmentAttempts)
        .where(and(eq(enrollmentAttempts.projectId, projectId), eq(enrollmentAttempts.attemptId, input.attemptId)))
      if (attempt) {
        const [member] = await tx.select().from(members).where(and(eq(members.id, attempt.memberId), eq(members.projectId, projectId)))
        const fresh = Date.now() - attempt.createdAt.getTime() < RETRY_WINDOW_MS
        if (!hashesMatch(attempt.secretHash, proof) || attempt.nameKey !== nameKey || !member || !member.isActive || !fresh || project.status !== 'active') {
          throw new ApiError('ENROLLMENT_ATTEMPT_MISMATCH')
        }
        let code: string | null = null
        let signedIn = true
        let credentialVersion: number | null = null
        if (project.mode === 'managed') {
          const [credential] = await tx
            .select({ version: memberCredentials.version, rotatedAt: memberCredentials.rotatedAt, revokedAt: memberCredentials.revokedAt })
            .from(memberCredentials)
            .where(and(eq(memberCredentials.projectId, projectId), eq(memberCredentials.memberId, member.id)))
          // If the code was reset or revoked since, this sign-up can no longer sign anyone in.
          signedIn = Boolean(credential && !credential.rotatedAt && !credential.revokedAt)
          credentialVersion = signedIn ? credential!.version : null
          if (signedIn && attempt.sealedCredential && attempt.sealedExpiresAt && attempt.sealedExpiresAt.getTime() > Date.now()) {
            code = openCode(attempt.sealedCredential, input.attemptId, input.attemptSecret)
          }
        }
        return {
          kind: 'done',
          result: {
            project,
            member: toMemberDto(member, project.ownerMemberId),
            viewer: viewerFor(project, member.id),
            code,
            credentialUnavailable: project.mode === 'managed' && code === null,
            signedIn,
            created: false,
            credentialVersion,
          },
        }
      }

      // A new sign-up. The link must still be this one, and the Collabo must still be taking people.
      if (project.status !== 'active' || !enrollment || enrollment.linkKey !== key || enrollment.state === 'disabled') {
        throw new ApiError('ENROLLMENT_UNAVAILABLE')
      }
      const active = await activeMemberCount(tx, projectId)
      if (enrollment.state === 'closed') {
        throw new ApiError(enrollment.closedReason === 'full' ? 'ENROLLMENT_FULL' : 'ENROLLMENT_CLOSED')
      }
      if (enrollment.membershipLimit !== null && active >= enrollment.membershipLimit) {
        await closeBecauseFull(tx, project, enrollment, active)
        return { kind: 'full' }
      }
      if (enrollment.guidelines && input.acceptGuidelines !== true) throw new ApiError('GUIDELINES_REQUIRED')

      const [clash] = await tx
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.projectId, projectId), sql`lower(${members.name}) = ${nameKey}`))
      if (clash) {
        throw new ApiError('MEMBER_EXISTS', { message: 'Someone here already uses that name. Add a surname or an initial.' })
      }

      const [created] = await tx.insert(members).values({ projectId, name: input.displayName }).returning()
      if (!created) throw new Error('Member insert returned no row')

      let sealed: string | null = null
      let credentialVersion: number | null = null
      if (project.mode === 'managed') {
        const code = await issueCredential(tx, { projectId, memberId: created.id, actor: { type: 'system' }, kind: 'credential_issued' })
        sealed = sealCode(code, input.attemptId, input.attemptSecret)
        const [credential] = await tx
          .select({ version: memberCredentials.version })
          .from(memberCredentials)
          .where(and(eq(memberCredentials.projectId, projectId), eq(memberCredentials.memberId, created.id)))
        credentialVersion = credential?.version ?? 1
        await tx.insert(enrollmentAttempts).values({
          projectId,
          attemptId: input.attemptId,
          memberId: created.id,
          secretHash: proof,
          nameKey,
          sealedCredential: sealed,
          sealedExpiresAt: new Date(Date.now() + RETRY_WINDOW_MS),
        })
        await afterJoin(tx, project, enrollment, active + 1, created.id)
        return {
          kind: 'done',
          result: {
            project,
            member: toMemberDto(created, project.ownerMemberId),
            viewer: viewerFor(project, created.id),
            code,
            credentialUnavailable: false,
            signedIn: true,
            created: true,
            credentialVersion,
          },
        }
      }

      await tx.insert(enrollmentAttempts).values({
        projectId,
        attemptId: input.attemptId,
        memberId: created.id,
        secretHash: proof,
        nameKey,
      })
      await afterJoin(tx, project, enrollment, active + 1, created.id)
      return {
        kind: 'done',
        result: {
          project,
          member: toMemberDto(created, project.ownerMemberId),
          viewer: viewerFor(project, created.id),
          code: null,
          credentialUnavailable: false,
          signedIn: true,
          created: true,
          credentialVersion: null,
        },
      }
    })
  } catch (error) {
    // The trigger is the backstop for the same rule: the answer is the same.
    if (isMembershipLimitError(error)) throw new ApiError('ENROLLMENT_FULL')
    if (pgErrorCode(error) === UNIQUE_VIOLATION) {
      throw new ApiError('MEMBER_EXISTS', { message: 'Someone here already uses that name. Add a surname or an initial.' })
    }
    throw error
  }

  if (outcome.kind === 'full') throw new ApiError('ENROLLMENT_FULL')
  return outcome.result
}

async function afterJoin(tx: Database, project: ProjectRow, enrollment: EnrollmentRow, activeNow: number, memberId: string): Promise<void> {
  await recordAccessEvent(tx, { projectId: project.id, kind: 'member_enrolled', actor: { type: 'system' }, subjectMemberId: memberId, detail: { places: activeNow } })
  // The last place closes the link behind it. Opening it again is the owner's decision.
  if (enrollment.membershipLimit !== null && activeNow >= enrollment.membershipLimit) {
    await closeBecauseFull(tx, project, enrollment, activeNow)
  }
}

async function closeBecauseFull(tx: Database, project: ProjectRow, enrollment: EnrollmentRow, active: number): Promise<void> {
  if (enrollment.state === 'closed') return
  await tx
    .update(projectEnrollment)
    .set({ state: 'closed', closedReason: 'full', version: sql`${projectEnrollment.version} + 1`, updatedAt: sql`now()` })
    .where(eq(projectEnrollment.projectId, project.id))
  await recordAccessEvent(tx, { projectId: project.id, kind: 'enrollment_full', actor: { type: 'system' }, detail: { places: active } })
}

/**
 * The person has seen (and saved) their code: the short-lived sealed copy is erased at once. Anything that does not
 * match is quietly ignored, so this reveals nothing about which sign-ups exist.
 */
export async function confirmEnrollment(db: Database, token: string, input: { attemptId: string; attemptSecret: string }): Promise<void> {
  const found = await resolveLink(db, token)
  if (!found) return
  await db
    .update(enrollmentAttempts)
    .set({ sealedCredential: null, sealedExpiresAt: null })
    .where(
      and(
        eq(enrollmentAttempts.projectId, found.project.id),
        eq(enrollmentAttempts.attemptId, input.attemptId),
        eq(enrollmentAttempts.secretHash, attemptProof(input.attemptId, input.attemptSecret)),
      ),
    )
}

/** Retention: sealed copies are useless after their few minutes, so they are removed. Run by the daily job. */
export async function clearExpiredSealedCredentials(db: Database): Promise<number> {
  const cleared = await db
    .update(enrollmentAttempts)
    .set({ sealedCredential: null, sealedExpiresAt: null })
    .where(and(isNotNull(enrollmentAttempts.sealedCredential), lt(enrollmentAttempts.sealedExpiresAt, sql`now()`)))
    .returning({ id: enrollmentAttempts.id })
  return cleared.length
}

/* ------------------------------------------------------------------------ */
/* The owner's (and an administrator's) controls                            */
/* ------------------------------------------------------------------------ */

export async function getEnrollment(db: Database, projectId: string, options: { includeToken: boolean }): Promise<EnrollmentDto> {
  const [row] = await db.select().from(projectEnrollment).where(eq(projectEnrollment.projectId, projectId))
  return toEnrollmentDto(projectId, row, await activeMemberCount(db, projectId), options)
}

export type EnrollmentAction = 'open' | 'close' | 'disable' | 'rotate'

/**
 * Changes enrollment. All inside one transaction under the Collabo's lock (so it is counted against joins that are
 * happening right now), against the version the caller read (a stale one is a 409), with the owner's proof used up
 * in the same transaction. A limit below the number of people already in is refused; a link cannot be opened while
 * the Collabo is full; and an open link whose limit is met closes at once.
 */
export async function updateEnrollment(
  db: Database,
  input: {
    projectId: string
    actor: Actor
    claims?: ProofClaims | undefined
    update: z.output<typeof enrollmentUpdateSchema>
    /** Administrators may only switch things off. */
    allowed?: readonly EnrollmentAction[]
    includeToken: boolean
  },
): Promise<EnrollmentDto> {
  const { update } = input
  if (update.action && input.allowed && !input.allowed.includes(update.action)) throw new ApiError('MANAGER_REQUIRED')
  const actor: EventActor = input.actor

  return db.transaction(async (tx) => {
    // The Collabo's lock first, the proof second (see members/service.ts: the other order can deadlock).
    const project = await lockProject(tx, input.projectId)
    if (input.claims) await consumeProof(tx, input.claims)
    if (project.status === 'deleted') throw new ApiError('PROJECT_STATE_INVALID')
    const [row] = await tx.select().from(projectEnrollment).where(eq(projectEnrollment.projectId, input.projectId))
    if ((row?.version ?? 0) !== update.expectedVersion) throw new ApiError('ENROLLMENT_CONFLICT')
    const active = await activeMemberCount(tx, input.projectId)

    const next = {
      state: row?.state ?? ('disabled' as EnrollmentRow['state']),
      closedReason: row?.closedReason ?? null,
      linkKey: row?.linkKey ?? null,
      membershipLimit: row?.membershipLimit ?? null,
      title: row?.title ?? null,
      description: row?.description ?? null,
      guidelines: row?.guidelines ?? null,
    }
    const events: Array<{ kind: Parameters<typeof recordAccessEvent>[1]['kind']; detail?: Record<string, unknown> }> = []

    if (update.limit !== undefined) {
      if (update.limit !== null && update.limit < active) throw new ApiError('LIMIT_BELOW_MEMBERS', { details: { active } })
      if (update.limit !== next.membershipLimit) {
        next.membershipLimit = update.limit
        events.push({ kind: 'limit_changed', detail: { limit: update.limit } })
      }
    }
    if (update.title !== undefined) next.title = update.title
    if (update.description !== undefined) next.description = update.description
    if (update.guidelines !== undefined) next.guidelines = update.guidelines

    switch (update.action) {
      case 'open': {
        if (next.membershipLimit !== null && active >= next.membershipLimit) {
          throw new ApiError('ENROLLMENT_FULL', { message: 'Every place is taken. Raise the limit (or remove someone) before opening sign-up.' })
        }
        const wasOff = next.state === 'disabled'
        next.state = 'open'
        next.closedReason = null
        next.linkKey ??= newLinkKey()
        events.push({ kind: wasOff ? 'enrollment_enabled' : 'enrollment_opened' })
        break
      }
      case 'close':
        if (next.state === 'disabled') throw new ApiError('ENROLLMENT_UNAVAILABLE', { message: 'Sign-up is switched off. Open it first.' })
        if (next.state !== 'closed') {
          events.push({ kind: 'enrollment_closed' })
          next.closedReason = 'owner'
        }
        next.state = 'closed'
        break
      case 'disable':
        if (next.state !== 'disabled') events.push({ kind: 'enrollment_disabled' })
        next.state = 'disabled'
        next.closedReason = null
        next.linkKey = null
        break
      case 'rotate':
        if (!next.linkKey) throw new ApiError('ENROLLMENT_UNAVAILABLE', { message: 'There is no link to replace. Open sign-up first.' })
        next.linkKey = newLinkKey()
        events.push({ kind: 'link_rotated' })
        break
      case undefined:
        break
    }

    // A limit that is already met closes an open link now, rather than at the next visitor.
    if (next.state === 'open' && next.membershipLimit !== null && active >= next.membershipLimit) {
      next.state = 'closed'
      next.closedReason = 'full'
      events.push({ kind: 'enrollment_full', detail: { places: active } })
    }

    if (row) {
      await tx
        .update(projectEnrollment)
        .set({ ...next, version: sql`${projectEnrollment.version} + 1`, updatedAt: sql`now()` })
        .where(eq(projectEnrollment.projectId, input.projectId))
    } else {
      await tx.insert(projectEnrollment).values({ projectId: input.projectId, ...next })
    }
    for (const event of events) {
      await recordAccessEvent(tx, { projectId: input.projectId, kind: event.kind, actor, ...(event.detail ? { detail: event.detail } : {}) })
    }

    const [after] = await tx.select().from(projectEnrollment).where(eq(projectEnrollment.projectId, input.projectId))
    return toEnrollmentDto(input.projectId, after, active, { includeToken: input.includeToken })
  })
}
