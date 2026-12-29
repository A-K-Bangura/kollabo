import { and, desc, eq, sql } from 'drizzle-orm'
import type { z } from 'zod'
import { JOB_STATUSES, PROVIDER_STATUSES, type JobStatus, type ProviderStatus } from '../../shared/constants.js'
import type { adminJobsQuerySchema } from '../../shared/schemas.js'
import type {
  AdminJobDetailDto,
  AdminJobDto,
  AdminNotificationOverviewDto,
  Paged,
} from '../../shared/types.js'
import type { Database } from '../db/client.js'
import {
  members,
  notificationAttempts,
  notificationJobs,
  projects,
  tasks,
} from '../db/schema.js'
import { getEnv } from '../env.js'
import { ApiError } from '../errors.js'
import { appLink } from '../notifications/app-link.js'
import { getPlatform } from '../notifications/platform.js'
import { sendMode } from '../ziph/transport.js'

/** What is set up, never the values. */
function configSummary(): AdminNotificationOverviewDto['config'] {
  const env = getEnv()
  const link = appLink()
  return {
    sendMode: sendMode(),
    appUrl: link.ok ? { status: 'ok', host: new URL(link.url).host } : { status: link.reason, host: null },
    apiKeyConfigured: Boolean(env.ZIPH_API_KEY),
    channelConfigured: Boolean(env.ZIPH_WHATSAPP_CHANNEL_ID),
    contactKeyConfigured: Boolean(env.CONTACT_ENCRYPTION_KEY),
    cronSecretConfigured: Boolean(env.CRON_SECRET),
    provider: new URL(env.ZIPH_BASE_URL).host,
    ignoredSettings: env.ignoredSettings,
  }
}

export async function getNotificationOverview(db: Database): Promise<AdminNotificationOverviewDto> {
  const platform = await getPlatform(db)

  const local = await db
    .select({ status: notificationJobs.status, n: sql<number>`count(*)::int` })
    .from(notificationJobs)
    .groupBy(notificationJobs.status)
  const remote = await db
    .select({ status: notificationJobs.providerStatus, n: sql<number>`count(*)::int` })
    .from(notificationJobs)
    .where(sql`${notificationJobs.providerStatus} is not null`)
    .groupBy(notificationJobs.providerStatus)
  const [oldest] = await db
    .select({ at: sql<Date | null>`min(${notificationJobs.createdAt})` })
    .from(notificationJobs)
    .where(eq(notificationJobs.status, 'queued'))

  const queue = Object.fromEntries(JOB_STATUSES.map((status) => [status, 0])) as Record<JobStatus, number>
  for (const row of local) queue[row.status] = row.n
  const provider = Object.fromEntries(PROVIDER_STATUSES.map((status) => [status, 0])) as Record<ProviderStatus, number>
  for (const row of remote) if (row.status) provider[row.status] = row.n

  return {
    config: configSummary(),
    platform: {
      paused: platform.pausedAt !== null,
      pausedAt: platform.pausedAt?.toISOString() ?? null,
      pausedReason: platform.pausedReason,
      providerHealth: platform.providerHealth,
      providerHealthSince: platform.providerHealthSince?.toISOString() ?? null,
      lastErrorCode: platform.lastErrorCode,
      lastRequestId: platform.lastRequestId,
      lastSuccessAt: platform.lastSuccessAt?.toISOString() ?? null,
    },
    queue: { ...queue, oldestQueuedAt: oldest?.at ? new Date(oldest.at).toISOString() : null },
    provider,
    lastDailyRun: platform.lastDailyRunAt
      ? { at: platform.lastDailyRunAt.toISOString(), summary: (platform.lastDailyRunSummary as Record<string, unknown> | null) ?? null }
      : null,
  }
}

const jobColumns = {
  id: notificationJobs.id,
  projectId: notificationJobs.projectId,
  projectName: projects.name,
  memberName: members.name,
  event: notificationJobs.event,
  status: notificationJobs.status,
  providerStatus: notificationJobs.providerStatus,
  attempts: notificationJobs.attempts,
  maxAttempts: notificationJobs.maxAttempts,
  maybeSent: notificationJobs.maybeSent,
  destinationMasked: notificationJobs.destinationMasked,
  taskTitle: tasks.title,
  lastErrorCode: notificationJobs.lastErrorCode,
  providerFailureCode: notificationJobs.providerFailureCode,
  cancellationReason: notificationJobs.cancellationReason,
  targetDate: notificationJobs.targetDate,
  nextAttemptAt: notificationJobs.nextAttemptAt,
  createdAt: notificationJobs.createdAt,
  submittedAt: notificationJobs.submittedAt,
  finishedAt: notificationJobs.finishedAt,
  providerMessageId: notificationJobs.providerMessageId,
}

type JobRow = Awaited<ReturnType<typeof jobQuery>>[number]

function toJobDto(row: JobRow): AdminJobDto {
  return {
    id: row.id,
    projectId: row.projectId,
    projectName: row.projectName,
    memberName: row.memberName,
    event: row.event,
    status: row.status,
    providerStatus: row.providerStatus,
    attempts: row.attempts,
    maxAttempts: row.maxAttempts,
    maybeSent: row.maybeSent,
    destinationMasked: row.destinationMasked,
    taskTitle: row.taskTitle,
    lastErrorCode: row.lastErrorCode,
    providerFailureCode: row.providerFailureCode,
    cancellationReason: row.cancellationReason,
    targetDate: row.targetDate,
    nextAttemptAt: row.nextAttemptAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    submittedAt: row.submittedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
  }
}

function jobQuery(db: Database) {
  return db
    .select(jobColumns)
    .from(notificationJobs)
    .innerJoin(projects, eq(projects.id, notificationJobs.projectId))
    .innerJoin(members, and(eq(members.id, notificationJobs.memberId), eq(members.projectId, notificationJobs.projectId)))
    .leftJoin(tasks, eq(tasks.id, notificationJobs.taskId))
}

/** Recent messages, newest first. Numbers are masked and message text is never included. */
export async function listJobs(db: Database, query: z.output<typeof adminJobsQuerySchema>): Promise<Paged<AdminJobDto>> {
  const where = and(
    query.status !== 'all' ? eq(notificationJobs.status, query.status) : undefined,
    query.event !== 'all' ? eq(notificationJobs.event, query.event) : undefined,
    query.projectId ? eq(notificationJobs.projectId, query.projectId) : undefined,
  )
  const rows = await jobQuery(db)
    .where(where)
    .orderBy(desc(notificationJobs.createdAt), desc(notificationJobs.id))
    .limit(query.limit + 1)
    .offset((query.page - 1) * query.limit)
  const [total] = await db.select({ total: sql<number>`count(*)::int` }).from(notificationJobs).where(where)
  return {
    items: rows.slice(0, query.limit).map(toJobDto),
    page: query.page,
    pageSize: query.limit,
    total: total?.total ?? 0,
    hasMore: rows.length > query.limit,
  }
}

export async function getJob(db: Database, jobId: string): Promise<AdminJobDetailDto> {
  const [row] = await jobQuery(db).where(eq(notificationJobs.id, jobId))
  if (!row) throw new ApiError('NOT_FOUND')
  const log = await db
    .select()
    .from(notificationAttempts)
    .where(eq(notificationAttempts.jobId, jobId))
    .orderBy(notificationAttempts.id)
  return {
    ...toJobDto(row),
    providerMessageId: row.providerMessageId,
    attemptLog: log.map((entry) => ({
      kind: entry.kind as 'send' | 'status_check',
      attemptNumber: entry.attemptNumber,
      httpStatus: entry.httpStatus,
      outcome: entry.outcome,
      providerStatus: entry.providerStatus,
      errorCode: entry.errorCode,
      requestId: entry.requestId,
      retryAfterSeconds: entry.retryAfterSeconds,
      at: entry.finishedAt.toISOString(),
    })),
  }
}

/**
 * A safe retry: the SAME message, with the SAME provider key and the SAME frozen body, gets three
 * more attempts. The dispatcher still re-checks consent and eligibility first, so retrying cannot
 * send to someone who has since opted out. Only unresolved or definitively failed messages can be
 * retried, and only while their body is still kept: a purged body cannot be rebuilt without
 * risking a different message under the old key.
 */
export async function retryJob(db: Database, jobId: string): Promise<{ status: string }> {
  const [job] = await db.select().from(notificationJobs).where(eq(notificationJobs.id, jobId))
  if (!job) throw new ApiError('NOT_FOUND')
  if (job.status !== 'uncertain' && job.status !== 'failed') {
    throw new ApiError('PROJECT_STATE_INVALID', { message: 'Only a failed or unresolved message can be retried.' })
  }
  if (job.payloadFrozenAt && !job.payloadCiphertext) {
    throw new ApiError('PROJECT_STATE_INVALID', {
      message: 'This message’s text is no longer kept, so it cannot be sent again safely.',
    })
  }
  const [row] = await db
    .update(notificationJobs)
    .set({
      status: 'queued',
      maxAttempts: job.attempts + 3,
      nextAttemptAt: sql`now()`,
      cancellationReason: null,
      finishedAt: null,
      updatedAt: sql`now()`,
      // Give an old message a fresh window (the dispatcher still checks the person and the task).
      expiresAt: sql`greatest(coalesce(${notificationJobs.expiresAt}, now()), now() + interval '6 hours')`,
    })
    .where(and(eq(notificationJobs.id, jobId), eq(notificationJobs.status, job.status)))
    .returning({ status: notificationJobs.status })
  if (!row) throw new ApiError('PROJECT_STATE_INVALID')
  return row
}

/** Withdraws a message that has not been sent. One that may have gone out cannot be withdrawn, only reconciled. */
export async function cancelJob(db: Database, jobId: string): Promise<void> {
  const [row] = await db
    .update(notificationJobs)
    .set({ status: 'cancelled', cancellationReason: 'cancelled_by_administrator', finishedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(eq(notificationJobs.id, jobId), eq(notificationJobs.status, 'queued'), eq(notificationJobs.maybeSent, false)))
    .returning({ id: notificationJobs.id })
  if (!row) {
    throw new ApiError('PROJECT_STATE_INVALID', {
      message: 'Only a message that is still waiting, and has never been near the provider, can be cancelled.',
    })
  }
}

