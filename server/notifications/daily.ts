import { and, asc, eq, gt, gte, inArray, isNull, lte, ne, sql } from 'drizzle-orm'
import type { PgInsertValue } from 'drizzle-orm/pg-core'
import type { Database } from '../db/client.js'
import { clearExpiredSealedCredentials } from '../enrollment/service.js'
import {
  memberPhoneVerifications,
  memberWhatsappContacts,
  members,
  notificationJobs,
  notificationPlatform,
  ownerProofUses,
  ownerSetupGrants,
  projects,
  taskAssignees,
  tasks,
} from '../db/schema.js'
import { expireStaleTransfers } from '../ownership/service.js'
import { addDays, isValidTimeZone, localDate } from './dates.js'
import { dispatchDue, OVERDUE_WINDOW_DAYS, reconcileStatuses, type DispatchSummary, type ReconcileSummary } from './dispatch.js'
import { getPlatform } from './platform.js'
import { getSettings } from './settings.js'

export interface MaterializeSummary {
  projects: number
  upcoming: number
  overdue: number
}

export interface DailySummary extends MaterializeSummary {
  /** The calendar day (UTC) this run belongs to. */
  runDate: string
  complete: boolean
  cursor: string | null
  transfersExpired: number
  dispatch: DispatchSummary
  reconcile: ReconcileSummary
  purged: { challenges: number; payloads: number; grants: number; sealedCodes: number }
}

type Reminder = 'upcoming' | 'overdue'

/**
 * Queues the day-before and day-after reminders that are due for one Collabo, as of `now`.
 * "Today" is the date in the Collabo's own time zone; due dates are plain calendar dates, so the
 * comparison is between two dates, never two instants:
 *
 *   upcoming  a task due TOMORROW, to people who still have work to do on it.
 *   overdue   a task whose due date passed in the last OVERDUE_WINDOW_DAYS days, once.
 *
 * Nothing here is "sent": it only queues, under a dedupe key made of task + person + kind + the
 * task's schedule revision. Running it twice, concurrently, or after a missed day can neither
 * duplicate a reminder nor lose one (a reminder cancelled for a reason that has since gone away,
 * such as an opt-out that was reversed, is revived while its window is still open). Someone who was
 * assigned on or after the reminder's own day is not reminded: the assignment message told them.
 */
export async function queueRemindersFor(
  db: Database,
  project: { id: string; timezone: string },
  now: Date,
): Promise<{ upcoming: number; overdue: number }> {
  const zone = isValidTimeZone(project.timezone) ? project.timezone : 'UTC'
  const today = localDate(now, zone)
  const settings = await getSettings(db, project.id)
  const wanted: Reminder[] = [
    ...(settings.upcomingEnabled ? (['upcoming'] as const) : []),
    ...(settings.overdueEnabled ? (['overdue'] as const) : []),
  ]
  if (wanted.length === 0) return { upcoming: 0, overdue: 0 }

  const dueTomorrow = addDays(today, 1)
  const oldestOverdueDue = addDays(today, -OVERDUE_WINDOW_DAYS)
  const yesterday = addDays(today, -1)
  const candidates = await db
    .select({
      taskId: tasks.id,
      mode: tasks.assignmentMode,
      dueDate: tasks.dueDate,
      scheduleRevision: tasks.scheduleRevision,
      memberId: taskAssignees.memberId,
      assigneeStatus: taskAssignees.status,
      assignedAt: taskAssignees.assignedAt,
    })
    .from(taskAssignees)
    .innerJoin(tasks, and(eq(tasks.id, taskAssignees.taskId), eq(tasks.projectId, taskAssignees.projectId)))
    .innerJoin(members, and(eq(members.id, taskAssignees.memberId), eq(members.projectId, taskAssignees.projectId)))
    .innerJoin(
      memberWhatsappContacts,
      and(
        eq(memberWhatsappContacts.memberId, taskAssignees.memberId),
        eq(memberWhatsappContacts.projectId, taskAssignees.projectId),
        isNull(memberWhatsappContacts.optedOutAt),
      ),
    )
    .where(
      and(
        eq(taskAssignees.projectId, project.id),
        isNull(taskAssignees.removedAt),
        eq(members.isActive, true),
        ne(tasks.status, 'completed'),
        sql`${tasks.dueDate} is not null`,
        gte(tasks.dueDate, oldestOverdueDue),
        lte(tasks.dueDate, dueTomorrow),
      ),
    )

  const rows: Array<PgInsertValue<typeof notificationJobs>> = []
  for (const row of candidates) {
    if (!row.dueDate) continue
    // ALL: only people whose own part is unfinished. (ANY: an unfinished task has no finished assignee.)
    if (row.mode === 'all' && row.assigneeStatus === 'completed') continue

    const kind: Reminder | null =
      row.dueDate === dueTomorrow ? 'upcoming' : row.dueDate <= yesterday && row.dueDate >= oldestOverdueDue ? 'overdue' : null
    if (!kind || !wanted.includes(kind)) continue

    // The day this reminder is FOR: the day before the deadline, or the first day after it.
    const target = kind === 'upcoming' ? addDays(row.dueDate, -1) : addDays(row.dueDate, 1)
    if (localDate(row.assignedAt, zone) >= target) continue

    const lastDay = kind === 'upcoming' ? target : addDays(target, OVERDUE_WINDOW_DAYS - 1)
    rows.push({
      projectId: project.id,
      memberId: row.memberId,
      taskId: row.taskId,
      event: kind,
      scheduleRevision: row.scheduleRevision,
      targetDate: target,
      dedupeKey: `${kind === 'upcoming' ? 'u' : 'o'}:${row.taskId}:${row.memberId}:${row.scheduleRevision}`,
      settingsVersion: settings.configVersion,
      // Good until the end of the last local day it may still go out.
      expiresAt: sql`(${addDays(lastDay, 1)}::date)::timestamp at time zone ${zone}`,
    })
  }
  if (rows.length === 0) return { upcoming: 0, overdue: 0 }

  const queued = await db
    .insert(notificationJobs)
    .values(rows)
    .onConflictDoUpdate({
      target: notificationJobs.dedupeKey,
      // Revive only what was cancelled before ever leaving, and only while its window is open.
      set: {
        status: 'queued',
        cancellationReason: null,
        finishedAt: null,
        nextAttemptAt: sql`now()`,
        attempts: 0,
        updatedAt: sql`now()`,
      },
      setWhere: and(
        eq(notificationJobs.status, 'cancelled'),
        eq(notificationJobs.maybeSent, false),
        gt(notificationJobs.expiresAt, sql`now()`),
      ),
    })
    .returning({ event: notificationJobs.event, createdAt: notificationJobs.createdAt, updatedAt: notificationJobs.updatedAt })
  return {
    upcoming: queued.filter((job) => job.event === 'upcoming').length,
    overdue: queued.filter((job) => job.event === 'overdue').length,
  }
}

/** Collabos that can possibly need a reminder: live, not paused, and with someone who has consented. */
async function reminderProjects(db: Database, after: string | null, limit: number) {
  return db
    .select({ id: projects.id, timezone: projects.timezone })
    .from(projects)
    .where(
      and(
        eq(projects.status, 'active'),
        isNull(projects.notificationsPausedAt),
        after ? gt(projects.id, after) : undefined,
        sql`exists (select 1 from member_whatsapp_contacts c where c.project_id = ${projects.id} and c.opted_out_at is null)`,
      ),
    )
    .orderBy(asc(projects.id))
    .limit(limit)
}

/**
 * Privacy housekeeping. Phone checks keep an encrypted number, so they are removed a week after
 * they closed; the text of finished messages (which names a task) is erased after a month; expired
 * proofs and setup secrets are tidied away.
 */
export async function purgeExpired(db: Database): Promise<DailySummary['purged']> {
  const challenges = await db
    .delete(memberPhoneVerifications)
    .where(
      sql`(${memberPhoneVerifications.status} <> 'pending' and ${memberPhoneVerifications.resolvedAt} < now() - interval '7 days')
          or (${memberPhoneVerifications.status} = 'pending' and ${memberPhoneVerifications.expiresAt} < now() - interval '1 day')`,
    )
    .returning({ id: memberPhoneVerifications.id })
  const payloads = await db
    .update(notificationJobs)
    .set({ payloadCiphertext: null, updatedAt: sql`now()` })
    .where(
      and(
        sql`${notificationJobs.payloadCiphertext} is not null`,
        inArray(notificationJobs.status, ['submitted', 'failed', 'cancelled', 'uncertain']),
        sql`(
          (${notificationJobs.event} = 'verification_otp' and ${notificationJobs.createdAt} < now() - interval '1 day')
          or coalesce(${notificationJobs.finishedAt}, ${notificationJobs.updatedAt}) < now() - interval '30 days'
        )`,
      ),
    )
    .returning({ id: notificationJobs.id })
  const grants = await db
    .update(ownerSetupGrants)
    .set({ status: 'expired' })
    .where(and(eq(ownerSetupGrants.status, 'pending'), sql`${ownerSetupGrants.expiresAt} <= now()`))
    .returning({ id: ownerSetupGrants.id })
  await db.delete(ownerProofUses).where(sql`${ownerProofUses.expiresAt} < now() - interval '1 hour'`)
  // Managed sign-ups keep a sealed copy of a personal code for a few minutes only; anything left is erased.
  const sealedCodes = await clearExpiredSealedCredentials(db)
  return { challenges: challenges.length, payloads: payloads.length, grants: grants.length, sealedCodes }
}

interface DailyOptions {
  now?: Date
  /** Most Collabos to look at in one run (a hard cap that does not depend on the clock). The rest wait for the next run. */
  maxProjects?: number
  /** Wall-clock budget for the whole run. Whatever does not fit is picked up by the next run. */
  deadlineMs: number
  projectBatch?: number
}

/**
 * The once-a-day job: queue reminders for every Collabo, expire stale transfers, send what is due,
 * check on messages the provider accepted, and tidy up. It works in bounded steps against a
 * deadline and remembers where it stopped (a cursor over Collabo ids, kept for the same UTC day),
 * so a run that ran out of time is finished by the next one. Safe to run twice at once or to
 * retry: everything it queues is deduplicated, everything it sends is claimed by exactly one worker.
 */
export async function runDaily(db: Database, options: DailyOptions): Promise<DailySummary> {
  const now = options.now ?? new Date()
  const deadline = Date.now() + options.deadlineMs
  // Queueing may use the first 60% of the budget; the rest is kept for sending what was queued.
  const queueUntil = Date.now() + options.deadlineMs * 0.6
  const runDate = now.toISOString().slice(0, 10)
  const batch = options.projectBatch ?? 100
  const maxProjects = options.maxProjects ?? 1000

  const platform = await getPlatform(db)
  const previous = platform.lastDailyRunSummary as Partial<DailySummary> | null
  // Pick up where an unfinished run of the SAME day stopped.
  let cursor = previous && previous.runDate === runDate && previous.complete === false ? (previous.cursor ?? null) : null

  const transfersExpired = await expireStaleTransfers(db)

  const queued: MaterializeSummary = { projects: 0, upcoming: 0, overdue: 0 }
  let complete = true
  for (;;) {
    if (Date.now() >= queueUntil || queued.projects >= maxProjects) {
      complete = false
      break
    }
    const page = await reminderProjects(db, cursor, Math.min(batch, maxProjects - queued.projects))
    if (page.length === 0) {
      cursor = null
      break
    }
    for (const project of page) {
      const result = await queueRemindersFor(db, project, now)
      queued.projects += 1
      queued.upcoming += result.upcoming
      queued.overdue += result.overdue
      cursor = project.id
    }
  }

  const remaining = () => Math.max(1000, deadline - Date.now())
  const dispatch = await dispatchDue(db, { maxJobs: 200, deadlineMs: remaining() })
  const reconcile = await reconcileStatuses(db, { maxJobs: 100, deadlineMs: remaining() })
  const purged = await purgeExpired(db)

  const summary: DailySummary = {
    runDate,
    complete,
    cursor: complete ? null : cursor,
    ...queued,
    transfersExpired,
    dispatch,
    reconcile,
    purged,
  }
  await db
    .update(notificationPlatform)
    .set({ lastDailyRunAt: sql`now()`, lastDailyRunSummary: summary, updatedAt: sql`now()` })
    .where(eq(notificationPlatform.id, 1))
  return summary
}
