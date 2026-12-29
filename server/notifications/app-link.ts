import { getEnv } from '../env.js'
import { sendMode } from '../ziph/transport.js'

export type AppLinkProblem = 'missing' | 'invalid' | 'insecure'
export type AppLink = { ok: true; url: string } | { ok: false; reason: AppLinkProblem }

/**
 * The website address that goes at the end of every message, or why there is none. A message without a
 * working way back is never sent (it waits in the queue), and nothing else is affected: tasks, teams and
 * everything outside messaging carry on as usual.
 *
 *   missing   APP_BASE_URL is not set.
 *   invalid   it is set but unusable (a path, a query, a typo...); the setting is ignored.
 *   insecure  live sending needs an https address, not http://localhost.
 */
export function appLink(): AppLink {
  const env = getEnv()
  if (!env.APP_BASE_URL) {
    return { ok: false, reason: env.ignoredSettings.includes('APP_BASE_URL') ? 'invalid' : 'missing' }
  }
  if (sendMode() === 'live' && !env.APP_BASE_URL.startsWith('https://')) return { ok: false, reason: 'insecure' }
  return { ok: true, url: env.APP_BASE_URL }
}
