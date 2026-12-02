import { createHash, timingSafeEqual } from 'node:crypto'
import { getEnv } from '../env.js'
import { ApiError } from '../errors.js'
import { json, type Handler } from '../http.js'
import type { Route } from '../router-types.js'
import { runDaily } from './daily.js'
import { dispatchDue, reconcileStatuses } from './dispatch.js'

/**
 * Scheduled jobs are not for browsers. They need the shared cron secret in an
 * `Authorization: Bearer` header (Vercel Cron sends exactly that when CRON_SECRET is set). Both the
 * secret and the guess are hashed to the same length before the constant-time comparison, and
 * every failure, including "no secret configured", is the same plain 401.
 */
export function assertCronAuthorized(request: Request): void {
  const secret = getEnv().CRON_SECRET
  const header = request.headers.get('authorization') ?? ''
  const provided = header.startsWith('Bearer ') ? header.slice(7) : ''
  if (!secret || !provided) throw new ApiError('INTERNAL_AUTH_REQUIRED')
  const left = createHash('sha256').update(provided).digest()
  const right = createHash('sha256').update(secret).digest()
  if (!timingSafeEqual(left, right)) throw new ApiError('INTERNAL_AUTH_REQUIRED')
}

/** Leaves headroom inside the function's 60-second limit (see vercel.json). */
const BUDGET_MS = 45_000

const dailyHandler: Handler = async ({ request, db }) => {
  assertCronAuthorized(request)
  return json({ daily: await runDaily(db, { deadlineMs: BUDGET_MS }) })
}

/** The recovery fallback: send what is due and check on what was accepted, without queueing anything new. */
const dispatchHandler: Handler = async ({ request, db }) => {
  assertCronAuthorized(request)
  const dispatch = await dispatchDue(db, { maxJobs: 200, deadlineMs: BUDGET_MS * 0.7 })
  const reconcile = await reconcileStatuses(db, { maxJobs: 100, deadlineMs: BUDGET_MS * 0.25 })
  return json({ dispatch, reconcile })
}

/** Vercel Cron issues GET; POST is accepted too so an operator can trigger it by hand. */
export const internalRoutes: Route[] = (['GET', 'POST'] as const).flatMap((method) => [
  { method, path: '/api/internal/notifications/daily', handler: dailyHandler },
  { method, path: '/api/internal/notifications/dispatch', handler: dispatchHandler },
])
