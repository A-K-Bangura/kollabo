import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { waitUntil } from '@vercel/functions'
import type { NotificationEvent } from '../../shared/constants.js'
import { openDatabase, type Database } from '../db/client.js'
import { memberWhatsappContacts, notificationJobs, projects } from '../db/schema.js'
import { sealPayload } from '../security/contact-crypto.js'
import { sendMode } from '../ziph/transport.js'
import { dispatchDue } from './dispatch.js'
import { getSettings, isCategoryEnabled } from './settings.js'

/** How long an assignment message stays worth sending if it cannot go out right away. */
export const ASSIGNMENT_VALID_HOURS = 24

export type CancellableEvent = Exclude<NotificationEvent, 'verification_otp'>
const TASK_EVENTS: CancellableEvent[] = ['assignment', 'upcoming', 'overdue', 'completion']

/* ---------------------------------- queueing ------------------------------- */

interface Recipient {
  memberId: string
}

/** Members (of this Collabo) who have a verified number and have not switched messages off. */
export async function consentedMembers(db: Database, projectId: string, memberIds: readonly string[]): Promise<Set<string>> {
  if (memberIds.length === 0) return new Set()
  const rows = await db
    .select({ memberId: memberWhatsappContacts.memberId })
    .from(memberWhatsappContacts)
    .where(
      and(
        eq(memberWhatsappContacts.projectId, projectId),
        inArray(memberWhatsappContacts.memberId, [...memberIds]),
        isNull(memberWhatsappContacts.optedOutAt),
      ),
    )
  return new Set(rows.map((row) => row.memberId))
}

/** Whether this Collabo is allowed to queue messages at all right now (live, and not paused by an administrator). */
async function projectAcceptsMessages(db: Database, projectId: string): Promise<boolean> {
  const [row] = await db
    .select({ status: projects.status, pausedAt: projects.notificationsPausedAt })
    .from(projects)
    .where(eq(projects.id, projectId))
  return row?.status === 'active' && row.pausedAt === null
}

export interface AssignmentTarget extends Recipient {
  /** The `task_assignees` row for this assignment: re-adding someone later is a new row, so a new message. */
  assigneeRowId: string
}

/**
 * Queues "you were assigned" for each person who has consented. Runs inside the transaction that
 * made the assignment, so the assignment and its message commit together or not at all, and a
 * provider outage cannot affect the task write. The unique `dedupe_key` makes it impossible to
 * queue the same assignment twice. Returns how many were queued (so the caller can poke the dispatcher
 * once the transaction has committed).
 */
export async function enqueueAssignments(
  db: Database,
  input: { projectId: string; taskId: string; targets: readonly AssignmentTarget[] },
): Promise<number> {
  if (input.targets.length === 0) return 0
  if (!(await projectAcceptsMessages(db, input.projectId))) return 0
  const settings = await getSettings(db, input.projectId)
  if (!isCategoryEnabled(settings, 'assignment')) return 0

  const consented = await consentedMembers(db, input.projectId, input.targets.map((target) => target.memberId))
  const wanted = input.targets.filter((target) => consented.has(target.memberId))
  if (wanted.length === 0) return 0

  const rows = await db
    .insert(notificationJobs)
    .values(
      wanted.map((target) => ({
        projectId: input.projectId,
        memberId: target.memberId,
        taskId: input.taskId,
        event: 'assignment' as const,
        dedupeKey: `a:${input.taskId}:${target.assigneeRowId}`,
        settingsVersion: settings.configVersion,
        expiresAt: sql`now() + make_interval(hours => ${ASSIGNMENT_VALID_HOURS})`,
      })),
    )
    .onConflictDoNothing({ target: notificationJobs.dedupeKey })
    .returning({ id: notificationJobs.id })
  return rows.length
}

/**
 * Queues "this task is done" for the Collabo's owner, if the owner has consented and the owner
 * switched that category on. One per completion cycle (the task's schedule revision), so reopening
 * and finishing again is a genuine second event but a retry of the same one is not.
 */
export async function enqueueCompletion(
  db: Database,
  input: { projectId: string; taskId: string; scheduleRevision: number },
): Promise<number> {
  if (!(await projectAcceptsMessages(db, input.projectId))) return 0
  const settings = await getSettings(db, input.projectId)
  if (!isCategoryEnabled(settings, 'completion')) return 0

  const [project] = await db.select({ owner: projects.ownerMemberId }).from(projects).where(eq(projects.id, input.projectId))
  if (!project?.owner) return 0
  const consented = await consentedMembers(db, input.projectId, [project.owner])
  if (!consented.has(project.owner)) return 0

  const rows = await db
    .insert(notificationJobs)
    .values({
      projectId: input.projectId,
      memberId: project.owner,
      taskId: input.taskId,
      event: 'completion',
      scheduleRevision: input.scheduleRevision,
      dedupeKey: `c:${input.taskId}:${project.owner}:${input.scheduleRevision}`,
      settingsVersion: settings.configVersion,
      expiresAt: sql`now() + make_interval(hours => ${ASSIGNMENT_VALID_HOURS})`,
    })
    .onConflictDoNothing({ target: notificationJobs.dedupeKey })
    .returning({ id: notificationJobs.id })
  return rows.length
}

/**
 * Queues a verification code with its body already frozen (the code cannot be reconstructed from
 * the hash we keep, so it is sealed into the message at creation and erased once it is used or expires).
 */
export async function enqueueOtp(
  db: Database,
  input: {
    projectId: string
    memberId: string
    verificationId: string
    sendNumber: number
    body: string
    destinationMasked: string
    expiresInSeconds: number
  },
): Promise<string> {
  const id = crypto.randomUUID()
  await db.insert(notificationJobs).values({
    id,
    projectId: input.projectId,
    memberId: input.memberId,
    verificationId: input.verificationId,
    event: 'verification_otp',
    dedupeKey: `otp:${input.verificationId}:${input.sendNumber}`,
    maxAttempts: 3,
    expiresAt: sql`now() + make_interval(secs => ${input.expiresInSeconds})`,
    payloadCiphertext: sealPayload(input.body, id),
    payloadHash: null,
    payloadFrozenAt: sql`now()`,
    destinationMasked: input.destinationMasked,
  })
  return id
}

/* ---------------------------------- cancelling ----------------------------- */

export interface CancelFilter {
  projectId: string
  taskId?: string
  memberIds?: readonly string[]
  events?: readonly NotificationEvent[]
  /** Only jobs made under an older task schedule (a due date change or a reopening supersedes them). */
  scheduleRevisionBelow?: number
}

/**
 * Cancels messages that have not been sent and no longer make sense. It only touches jobs that
 * are still `queued` and have never been near the wire: a job that is mid-send, or might already
 * have been sent, is left to the dispatcher, which re-checks eligibility immediately before every
 * call and reconciles anything uncertain instead of pretending it never happened.
 */
export async function cancelQueued(db: Database, filter: CancelFilter, reason: string): Promise<number> {
  const rows = await db
    .update(notificationJobs)
    .set({ status: 'cancelled', cancellationReason: reason, finishedAt: sql`now()`, updatedAt: sql`now()` })
    .where(
      and(
        eq(notificationJobs.projectId, filter.projectId),
        eq(notificationJobs.status, 'queued'),
        eq(notificationJobs.maybeSent, false),
        filter.taskId ? eq(notificationJobs.taskId, filter.taskId) : undefined,
        filter.memberIds ? inArray(notificationJobs.memberId, [...filter.memberIds]) : undefined,
        filter.events ? inArray(notificationJobs.event, [...filter.events]) : undefined,
        filter.scheduleRevisionBelow !== undefined
          ? sql`${notificationJobs.scheduleRevision} < ${filter.scheduleRevisionBelow}`
          : undefined,
      ),
    )
    .returning({ id: notificationJobs.id })
  return rows.length
}

export const cancelTaskJobs = (db: Database, projectId: string, taskId: string, reason: string, events: readonly CancellableEvent[] = TASK_EVENTS) =>
  cancelQueued(db, { projectId, taskId, events }, reason)

/* ---------------------------- prompt, bounded dispatch --------------------- */

let runner: ((work: () => Promise<void>) => void) | null = null

/** A runner that drops the work. Tests use it so no background send can fire during an unrelated test. */
export const discardBackgroundWork = (): void => undefined

/** Test seam: capture background work so a test can run it deterministically (`null` restores the real behaviour). */
export function setBackgroundRunner(next: ((work: () => Promise<void>) => void) | null): void {
  runner = next
}

/**
 * Tries to send what was just queued, after the request's own work has committed, without making
 * the person wait for it. On Vercel it continues after the response (`waitUntil`) on its OWN
 * database connection, because the request's connection is closed when the response is made. It
 * can only ever do bounded work; anything it cannot finish is picked up by the daily job. Errors
 * are swallowed on purpose: a messaging problem must never surface as a failed task write.
 */
export function dispatchSoon(): void {
  const work = async () => {
    let handle: Awaited<ReturnType<typeof openDatabase>> | undefined
    try {
      // The request that queued this may still be committing (an administrator's whole request is one
      // transaction): give it a moment, so what was just queued is visible to this other connection.
      if (!runner) await new Promise((resolve) => setTimeout(resolve, 300))
      handle = await openDatabase()
      await dispatchDue(handle.db, { maxJobs: 10, deadlineMs: 8000 })
    } catch (error) {
      console.error('[notify] background dispatch failed', { name: error instanceof Error ? error.name : typeof error })
    } finally {
      await handle?.close().catch(() => undefined)
    }
  }
  if (runner) runner(work)
  else waitUntil(work())
}

/**
 * Called after a change has been written: if it left anything waiting to be sent, and sending is
 * switched on at all, try to send it without delaying the response. It can never fail the change
 * that called it.
 */
export async function dispatchIfQueued(db: Database, projectId: string): Promise<void> {
  try {
    if (sendMode() === 'off') return
    const [waiting] = await db
      .select({ id: notificationJobs.id })
      .from(notificationJobs)
      .where(
        and(
          eq(notificationJobs.projectId, projectId),
          eq(notificationJobs.status, 'queued'),
          sql`${notificationJobs.nextAttemptAt} <= now()`,
        ),
      )
      .limit(1)
    if (waiting) dispatchSoon()
  } catch (error) {
    console.error('[notify] could not schedule dispatch', { name: error instanceof Error ? error.name : typeof error })
  }
}
