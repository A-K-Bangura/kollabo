import { createHash, randomUUID } from 'node:crypto'
import { and, asc, eq, isNull, or, sql } from 'drizzle-orm'
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core'
import type { Database } from '../db/client.js'
import {
  memberPhoneVerifications,
  memberWhatsappContacts,
  members,
  notificationAttempts,
  notificationJobs,
  projects,
  taskAssignees,
  tasks,
} from '../db/schema.js'
import { decryptPhone, openPayload, sealPayload } from '../security/contact-crypto.js'
import { PayloadError } from '../ziph/payload.js'
import { configuredChannelId, selectTransport } from '../ziph/transport.js'
import type { MessageTransport, SendOutcome } from '../ziph/types.js'
import { appLink } from './app-link.js'
import { addDays, localDate } from './dates.js'
import { composeWhatsappBody } from './footer.js'
import { messageText } from './messages.js'
import {
  getPlatform,
  recordProviderError,
  recordProviderProblem,
  recordProviderSuccess,
  sendingBlockedReason,
} from './platform.js'
import { getSettings, isCategoryEnabled } from './settings.js'

export type JobRow = typeof notificationJobs.$inferSelect

/** A claimed job is yours for this long. If you vanish, someone else may take it (and will reuse the same key and body). */
const LEASE_SECONDS = 90
/** Seconds to wait before attempt N+1: 30 s, 2 min, 10 min, 30 min, 2 h, 6 h. */
const BACKOFF_SECONDS = [30, 120, 600, 1800, 7200, 21600] as const
/** How long a provider hold keeps a job out of the queue's way before it looks again. */
const HOLD_SECONDS = 10 * 60
/** Reminders may go out late, but never more than this many days after their day. */
export const OVERDUE_WINDOW_DAYS = 3

export const providerKey = (jobId: string) => `collabo-notification-${jobId}`

export function backoffSeconds(attempt: number): number {
  const base = BACKOFF_SECONDS[Math.min(Math.max(attempt, 1) - 1, BACKOFF_SECONDS.length - 1)]!
  return Math.round(base * (1 + Math.random() * 0.2))
}

export interface DispatchSummary {
  claimed: number
  submitted: number
  retried: number
  failed: number
  cancelled: number
  uncertain: number
  deferred: number
  /** Set when nothing was attempted at all, and why. */
  skipped?: string
}

const emptySummary = (): DispatchSummary => ({
  claimed: 0,
  submitted: 0,
  retried: 0,
  failed: 0,
  cancelled: 0,
  uncertain: 0,
  deferred: 0,
})

/* ------------------------------- claiming ---------------------------------- */

/**
 * Takes the next due job for this worker alone. `FOR UPDATE SKIP LOCKED` means workers running at
 * the same moment never wait for or take the same row, and the lease means a worker that dies
 * mid-job only delays it: once the lease runs out the job is taken again. A job reclaimed from a
 * dead worker is marked `maybe_sent` if its body had already been frozen, because the worker may
 * have got as far as the provider.
 */
async function claimNext(db: Database, onlyJobId?: string): Promise<JobRow | null> {
  return db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({ id: notificationJobs.id })
      .from(notificationJobs)
      .where(
        and(
          onlyJobId ? eq(notificationJobs.id, onlyJobId) : undefined,
          or(
            and(eq(notificationJobs.status, 'queued'), sql`${notificationJobs.nextAttemptAt} <= now()`),
            and(eq(notificationJobs.status, 'leased'), sql`${notificationJobs.leaseExpiresAt} <= now()`),
          ),
        ),
      )
      .orderBy(asc(notificationJobs.nextAttemptAt))
      .limit(1)
      .for('update', { skipLocked: true })
    if (!candidate) return null

    const [job] = await tx
      .update(notificationJobs)
      .set({
        status: 'leased',
        leaseToken: randomUUID(),
        leaseExpiresAt: sql`now() + make_interval(secs => ${LEASE_SECONDS})`,
        attempts: sql`${notificationJobs.attempts} + 1`,
        maybeSent: sql`(case when ${notificationJobs.status} = 'leased' and ${notificationJobs.payloadFrozenAt} is not null then true else ${notificationJobs.maybeSent} end)`,
        updatedAt: sql`now()`,
      })
      .where(eq(notificationJobs.id, candidate.id))
      .returning()
    return job ?? null
  })
}

type Patch = PgUpdateSetSource<typeof notificationJobs>

/** Writes the result of an attempt, but only if this worker still holds the lease. A worker that lost its lease must not overwrite whoever took over. */
async function settle(db: Database, job: JobRow, patch: Patch): Promise<boolean> {
  const rows = await db
    .update(notificationJobs)
    .set({ ...patch, leaseToken: null, leaseExpiresAt: null, updatedAt: sql`now()` })
    .where(and(eq(notificationJobs.id, job.id), eq(notificationJobs.leaseToken, job.leaseToken!)))
    .returning({ id: notificationJobs.id })
  return rows.length === 1
}

async function recordAttempt(
  db: Database,
  job: JobRow,
  startedAt: Date,
  entry: {
    kind?: 'send' | 'status_check'
    httpStatus?: number | null
    outcome: string
    providerStatus?: JobRow['providerStatus']
    errorCode?: string | null
    requestId?: string | null
    retryAfterSeconds?: number | null
  },
): Promise<void> {
  await db.insert(notificationAttempts).values({
    jobId: job.id,
    kind: entry.kind ?? 'send',
    attemptNumber: job.attempts,
    httpStatus: entry.httpStatus ?? null,
    outcome: entry.outcome,
    providerStatus: entry.providerStatus ?? null,
    errorCode: entry.errorCode ?? null,
    requestId: entry.requestId ?? null,
    retryAfterSeconds: entry.retryAfterSeconds ?? null,
    startedAt,
  })
}

/* ------------------------------ eligibility -------------------------------- */

type Verdict =
  | { kind: 'send'; recipient?: { ciphertext: string; masked: string }; text?: string }
  | { kind: 'cancel'; reason: string }
  /** Not now, and not never: look again after `seconds` without counting it as an attempt. */
  | { kind: 'defer'; seconds: number; reason: string }

/**
 * Decides, from the CURRENT state of the database, whether this message should still go out. It
 * runs at the moment of sending, not only when the message was queued, so anything that changed
 * in between (an opt-out, an unassigned person, a moved deadline, a finished task, a paused or
 * suspended Collabo) is respected. The order matters only for which reason is recorded.
 */
async function evaluate(db: Database, job: JobRow): Promise<Verdict> {
  if (job.expiresAt && job.expiresAt.getTime() <= Date.now()) return { kind: 'cancel', reason: 'expired' }

  const [project] = await db
    .select({
      name: projects.name,
      status: projects.status,
      timezone: projects.timezone,
      pausedAt: projects.notificationsPausedAt,
      ownerMemberId: projects.ownerMemberId,
    })
    .from(projects)
    .where(eq(projects.id, job.projectId))
  if (!project || project.status === 'deleted') return { kind: 'cancel', reason: 'project_deleted' }
  if (project.status === 'suspended') return { kind: 'defer', seconds: 30 * 60, reason: 'project_suspended' }
  if (project.pausedAt) return { kind: 'defer', seconds: 30 * 60, reason: 'project_paused' }

  // A verification code is not about a task or a consent: it is valid while its check is open.
  if (job.event === 'verification_otp') {
    const [check] = await db
      .select({ status: memberPhoneVerifications.status, expiresAt: memberPhoneVerifications.expiresAt })
      .from(memberPhoneVerifications)
      .where(eq(memberPhoneVerifications.id, job.verificationId ?? randomUUID()))
    if (!check || check.status !== 'pending' || check.expiresAt.getTime() <= Date.now()) {
      return { kind: 'cancel', reason: 'verification_closed' }
    }
    return { kind: 'send' }
  }

  const [member] = await db
    .select({ isActive: members.isActive })
    .from(members)
    .where(and(eq(members.id, job.memberId), eq(members.projectId, job.projectId)))
  if (!member?.isActive) return { kind: 'cancel', reason: 'member_inactive' }

  const [contact] = await db
    .select({
      ciphertext: memberWhatsappContacts.phoneCiphertext,
      masked: memberWhatsappContacts.phoneMasked,
      optedOutAt: memberWhatsappContacts.optedOutAt,
    })
    .from(memberWhatsappContacts)
    .where(and(eq(memberWhatsappContacts.projectId, job.projectId), eq(memberWhatsappContacts.memberId, job.memberId)))
  if (!contact || contact.optedOutAt) return { kind: 'cancel', reason: 'no_consent' }

  const settings = await getSettings(db, job.projectId)
  if (!isCategoryEnabled(settings, job.event as 'assignment' | 'upcoming' | 'overdue' | 'completion')) {
    return { kind: 'cancel', reason: 'category_disabled' }
  }

  if (!job.taskId) return { kind: 'cancel', reason: 'task_deleted' }
  const [task] = await db
    .select({
      title: tasks.title,
      status: tasks.status,
      mode: tasks.assignmentMode,
      dueDate: tasks.dueDate,
      scheduleRevision: tasks.scheduleRevision,
    })
    .from(tasks)
    .where(and(eq(tasks.id, job.taskId), eq(tasks.projectId, job.projectId)))
  if (!task) return { kind: 'cancel', reason: 'task_deleted' }

  if (job.event === 'completion') {
    if (task.status !== 'completed') return { kind: 'cancel', reason: 'task_reopened' }
    if (project.ownerMemberId !== job.memberId) return { kind: 'cancel', reason: 'not_owner' }
    return { kind: 'send', recipient: contact, text: messageText('completion', { projectName: project.name, taskTitle: task.title }) }
  }

  const [assignment] = await db
    .select({ status: taskAssignees.status })
    .from(taskAssignees)
    .where(
      and(
        eq(taskAssignees.taskId, job.taskId),
        eq(taskAssignees.memberId, job.memberId),
        eq(taskAssignees.projectId, job.projectId),
        isNull(taskAssignees.removedAt),
      ),
    )
  if (!assignment) return { kind: 'cancel', reason: 'unassigned' }
  if (task.status === 'completed') return { kind: 'cancel', reason: 'task_completed' }

  if (job.event === 'assignment') {
    return {
      kind: 'send',
      recipient: contact,
      text: messageText('assignment', { projectName: project.name, taskTitle: task.title, dueDate: task.dueDate }),
    }
  }

  // Reminders: only for the deadline this message was made for, and only on its own days.
  if (task.scheduleRevision !== job.scheduleRevision || !task.dueDate) return { kind: 'cancel', reason: 'task_rescheduled' }
  // ALL: a person who has finished their own part is not nagged. (ANY: the first completion already completed the task, above.)
  if (task.mode === 'all' && assignment.status === 'completed') return { kind: 'cancel', reason: 'part_completed' }

  const today = localDate(new Date(), project.timezone)
  const target = job.targetDate
  if (!target) return { kind: 'cancel', reason: 'task_rescheduled' }
  if (job.event === 'upcoming') {
    if (today < target) return { kind: 'defer', seconds: 60 * 60, reason: 'not_yet' }
    if (today > target) return { kind: 'cancel', reason: 'stale' }
  } else {
    if (today < target) return { kind: 'defer', seconds: 60 * 60, reason: 'not_yet' }
    if (today > addDays(target, OVERDUE_WINDOW_DAYS - 1)) return { kind: 'cancel', reason: 'stale' }
  }
  return {
    kind: 'send',
    recipient: contact,
    text: messageText(job.event, { projectName: project.name, taskTitle: task.title, dueDate: task.dueDate }),
  }
}

/* --------------------------------- sending --------------------------------- */

async function finishUnsent(db: Database, job: JobRow, reason: string, summary: DispatchSummary): Promise<void> {
  // If it may already have gone out, it can never be quietly dropped: it has to be reconciled.
  if (job.maybeSent) {
    await settle(db, job, { status: 'uncertain', cancellationReason: reason, finishedAt: sql`now()` })
    summary.uncertain += 1
  } else {
    await settle(db, job, { status: 'cancelled', cancellationReason: reason, finishedAt: sql`now()` })
    summary.cancelled += 1
  }
}

async function applyOutcome(
  db: Database,
  job: JobRow,
  outcome: SendOutcome,
  startedAt: Date,
  summary: DispatchSummary,
): Promise<void> {
  const base = { startedAt, httpStatus: 'http' in outcome ? outcome.http : null, requestId: outcome.requestId }

  switch (outcome.kind) {
    case 'accepted': {
      await recordAttempt(db, job, startedAt, {
        ...base,
        outcome: 'accepted',
        providerStatus: outcome.providerStatus,
        errorCode: outcome.failureCode,
      })
      await settle(db, job, {
        status: 'submitted',
        providerStatus: outcome.providerStatus,
        providerMessageId: outcome.providerId,
        providerRequestId: outcome.requestId,
        providerFailureCode: outcome.failureCode,
        maybeSent: true,
        submittedAt: job.submittedAt ?? sql`now()`,
        lastErrorCode: null,
        lastStatusCheckAt: sql`now()`,
        nextAttemptAt: sql`now()`,
      })
      await recordProviderSuccess(db, outcome.requestId)
      summary.submitted += 1
      return
    }
    case 'rejected': {
      await recordAttempt(db, job, startedAt, { ...base, outcome: `rejected:${outcome.reason}`, errorCode: outcome.code })
      await settle(db, job, { status: 'failed', lastErrorCode: outcome.code, finishedAt: sql`now()` })
      await recordProviderError(db, outcome.code, outcome.requestId)
      summary.failed += 1
      return
    }
    case 'paused': {
      // Nothing can be sent until someone fixes the account. Put the job back WITHOUT spending an attempt.
      await recordAttempt(db, job, startedAt, { ...base, outcome: `paused:${outcome.health}`, errorCode: outcome.code })
      await recordProviderProblem(db, outcome.health, { code: outcome.code, requestId: outcome.requestId })
      await settle(db, job, {
        status: 'queued',
        attempts: Math.max(0, job.attempts - 1),
        nextAttemptAt: sql`now() + make_interval(secs => ${HOLD_SECONDS})`,
        lastErrorCode: outcome.code,
      })
      summary.deferred += 1
      return
    }
    case 'conflict': {
      // Same key, different content: a bug on our side. Stop touching this message and make it visible.
      await recordAttempt(db, job, startedAt, { ...base, outcome: 'conflict', errorCode: outcome.code })
      await recordProviderError(db, outcome.code, outcome.requestId)
      await settle(db, job, { status: 'uncertain', maybeSent: true, lastErrorCode: outcome.code, finishedAt: sql`now()` })
      summary.uncertain += 1
      return
    }
    case 'retry': {
      const maybeSent = job.maybeSent || outcome.uncertain
      await recordAttempt(db, job, startedAt, {
        ...base,
        outcome: outcome.uncertain ? 'retry:uncertain' : 'retry',
        errorCode: outcome.code,
        retryAfterSeconds: outcome.retryAfterSeconds,
      })
      await recordProviderError(db, outcome.code, outcome.requestId)
      if (job.attempts >= job.maxAttempts) {
        await settle(db, job, {
          status: maybeSent ? 'uncertain' : 'failed',
          maybeSent,
          lastErrorCode: outcome.code,
          finishedAt: sql`now()`,
        })
        if (maybeSent) summary.uncertain += 1
        else summary.failed += 1
        return
      }
      const wait = Math.max(outcome.retryAfterSeconds ?? 0, backoffSeconds(job.attempts))
      await settle(db, job, {
        status: 'queued',
        maybeSent,
        lastErrorCode: outcome.code,
        nextAttemptAt: sql`now() + make_interval(secs => ${wait})`,
      })
      summary.retried += 1
      return
    }
  }
}

/** The sha-256 of the frozen body: lets an operator confirm a retry used the same bytes, without ever seeing them. */
const hashBody = (body: string) => createHash('sha256').update(body).digest('hex')

async function processJob(db: Database, transport: MessageTransport, job: JobRow, summary: DispatchSummary): Promise<void> {
  summary.claimed += 1
  const startedAt = new Date()

  const verdict = await evaluate(db, job)
  if (verdict.kind === 'cancel') return finishUnsent(db, job, verdict.reason, summary)
  if (verdict.kind === 'defer') {
    await settle(db, job, {
      status: 'queued',
      attempts: Math.max(0, job.attempts - 1),
      nextAttemptAt: sql`now() + make_interval(secs => ${verdict.seconds})`,
      lastErrorCode: verdict.reason,
    })
    summary.deferred += 1
    return
  }

  // The body is frozen before the first attempt and reused, byte for byte, by every retry.
  let body: string
  if (job.payloadCiphertext) {
    body = openPayload(job.payloadCiphertext, job.id)
  } else {
    if (!verdict.recipient || !verdict.text) return finishUnsent(db, job, 'no_recipient', summary)
    // The website address goes on before the body is frozen. (dispatchDue already holds everything while it
    // is missing; this only guards a job that was claimed just before the setting changed.)
    const link = appLink()
    if (!link.ok) {
      await settle(db, job, {
        status: 'queued',
        attempts: Math.max(0, job.attempts - 1),
        nextAttemptAt: sql`now() + make_interval(secs => ${60 * 60})`,
        lastErrorCode: `APP_URL_${link.reason.toUpperCase()}`,
      })
      summary.deferred += 1
      return
    }
    try {
      body = composeWhatsappBody({
        to: decryptPhone(verdict.recipient.ciphertext),
        text: verdict.text,
        channelId: configuredChannelId(),
        appUrl: link.url,
      }).body
    } catch (error) {
      if (!(error instanceof PayloadError)) throw error
      await recordAttempt(db, job, startedAt, { outcome: 'invalid_payload', errorCode: 'INVALID_PAYLOAD' })
      await settle(db, job, { status: 'failed', lastErrorCode: 'INVALID_PAYLOAD', finishedAt: sql`now()` })
      summary.failed += 1
      return
    }
    const frozen = await db
      .update(notificationJobs)
      .set({
        payloadCiphertext: sealPayload(body, job.id),
        payloadHash: hashBody(body),
        payloadFrozenAt: sql`now()`,
        destinationMasked: verdict.recipient.masked,
        updatedAt: sql`now()`,
      })
      .where(
        and(
          eq(notificationJobs.id, job.id),
          eq(notificationJobs.leaseToken, job.leaseToken!),
          isNull(notificationJobs.payloadCiphertext),
        ),
      )
      .returning({ id: notificationJobs.id })
    if (frozen.length === 0) return // lost the lease before freezing: whoever has it now will do it
  }

  const outcome = await transport.send({ idempotencyKey: providerKey(job.id), body })
  await applyOutcome(db, job, outcome, startedAt, summary)
}

/**
 * Sends what is due, within a budget of jobs and time. Safe to run from anywhere at any time and
 * as many times at once as you like: each job is claimed by exactly one worker, and every send
 * re-checks eligibility first. It never sends when sending is switched off, when an administrator
 * has paused it, or while the provider has said something that stops everything (until resumed).
 */
export async function dispatchDue(
  db: Database,
  options: { maxJobs: number; deadlineMs: number; onlyJobId?: string },
): Promise<DispatchSummary> {
  const summary = emptySummary()
  const choice = selectTransport()
  if (!choice.ok) return { ...summary, skipped: `live_sending_${choice.reason}` }
  // Every message ends with the website address. Without a usable one nothing is sent: it all waits, intact.
  const link = appLink()
  if (!link.ok) return { ...summary, skipped: `app_url_${link.reason}` }
  const blocked = sendingBlockedReason(await getPlatform(db))
  if (blocked) return { ...summary, skipped: blocked }

  const deadline = Date.now() + options.deadlineMs
  while (summary.claimed < options.maxJobs && Date.now() < deadline) {
    const job = await claimNext(db, options.onlyJobId)
    if (!job) break
    try {
      await processJob(db, choice.transport, job, summary)
    } catch (error) {
      // An unexpected failure must not wedge the queue: the lease will lapse and the job is retried.
      console.error('[notify] dispatch error', { name: error instanceof Error ? error.name : typeof error })
      summary.deferred += 1
    }
    if (options.onlyJobId) break
    // If the provider just told us to stop, stop.
    if (sendingBlockedReason(await getPlatform(db))) {
      summary.skipped = 'provider_hold_started'
      break
    }
  }
  return summary
}

/* ------------------------------ status checks ------------------------------ */

export interface ReconcileSummary {
  checked: number
  delivered: number
  failed: number
  stillPending: number
  lost: number
}

/**
 * Asks the provider what happened to messages it accepted (it documents no outbound status
 * webhooks, so this is the only way to learn). `accepted` is not `delivered`: a message stays
 * checked until it is delivered, read or failed, or three days have passed.
 */
export async function reconcileStatuses(
  db: Database,
  options: { maxJobs: number; deadlineMs: number },
): Promise<ReconcileSummary> {
  const summary: ReconcileSummary = { checked: 0, delivered: 0, failed: 0, stillPending: 0, lost: 0 }
  const choice = selectTransport()
  if (!choice.ok) return summary

  const due = await db
    .select()
    .from(notificationJobs)
    .where(
      and(
        eq(notificationJobs.status, 'submitted'),
        sql`${notificationJobs.providerMessageId} is not null`,
        sql`${notificationJobs.providerStatus} in ('processing', 'accepted', 'unknown')`,
        sql`(${notificationJobs.lastStatusCheckAt} is null or ${notificationJobs.lastStatusCheckAt} < now() - interval '10 minutes')`,
        sql`${notificationJobs.submittedAt} > now() - interval '3 days'`,
      ),
    )
    .orderBy(sql`${notificationJobs.lastStatusCheckAt} asc nulls first`)
    .limit(options.maxJobs)

  const deadline = Date.now() + options.deadlineMs
  for (const job of due) {
    if (Date.now() >= deadline) break
    const startedAt = new Date()
    const outcome = await choice.transport.getStatus(job.providerMessageId!)
    summary.checked += 1

    if (outcome.kind === 'status') {
      await recordAttempt(db, job, startedAt, {
        kind: 'status_check',
        outcome: 'status',
        providerStatus: outcome.providerStatus,
        errorCode: outcome.failureCode,
        requestId: outcome.requestId,
      })
      await db
        .update(notificationJobs)
        .set({
          providerStatus: outcome.providerStatus,
          providerFailureCode: outcome.failureCode,
          providerRequestId: outcome.requestId,
          lastStatusCheckAt: sql`now()`,
          // Only a final state ends the message; a check that finds it still pending never touches this.
          ...(['delivered', 'read', 'failed'].includes(outcome.providerStatus) ? { finishedAt: sql`now()` } : {}),
          updatedAt: sql`now()`,
        })
        .where(and(eq(notificationJobs.id, job.id), eq(notificationJobs.status, 'submitted')))
      if (outcome.providerStatus === 'delivered' || outcome.providerStatus === 'read') summary.delivered += 1
      else if (outcome.providerStatus === 'failed') summary.failed += 1
      else summary.stillPending += 1
    } else if (outcome.kind === 'not_found') {
      // The provider does not know a message it said it accepted: that needs a person.
      await recordAttempt(db, job, startedAt, { kind: 'status_check', outcome: 'not_found', requestId: outcome.requestId })
      await db
        .update(notificationJobs)
        .set({ status: 'uncertain', lastErrorCode: 'PROVIDER_MESSAGE_NOT_FOUND', lastStatusCheckAt: sql`now()`, finishedAt: sql`now()`, updatedAt: sql`now()` })
        .where(and(eq(notificationJobs.id, job.id), eq(notificationJobs.status, 'submitted')))
      summary.lost += 1
    } else if (outcome.kind === 'paused') {
      await recordAttempt(db, job, startedAt, { kind: 'status_check', outcome: `paused:${outcome.health}`, errorCode: outcome.code, requestId: outcome.requestId })
      await recordProviderProblem(db, outcome.health, { code: outcome.code, requestId: outcome.requestId })
      break
    } else {
      await recordAttempt(db, job, startedAt, { kind: 'status_check', outcome: 'retry', errorCode: outcome.code, requestId: outcome.requestId })
      await db
        .update(notificationJobs)
        .set({ lastStatusCheckAt: sql`now()` })
        .where(eq(notificationJobs.id, job.id))
    }
  }
  return summary
}
