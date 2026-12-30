import { memberAccess, withProject } from './auth.js'
import { openDatabase } from './db/client.js'
import { ApiError } from './errors.js'
import { assertSameOrigin, errorResponse, matchPath } from './http.js'
import { contactRoutes } from './contacts/routes.js'
import { internalRoutes } from './notifications/internal.js'
import {
  getNotificationSettingsHandler,
  patchNotificationSettingsHandler,
} from './notifications/handlers.js'
import { enrollmentRoutes } from './enrollment/routes.js'
import { enforceRoutePolicy } from './managed/policy.js'
import { ownerRoutes } from './ownership/routes.js'
import { projectRoutes } from './project-routes.js'
import { sessionRoutes } from './projects/routes.js'
import type { Method, Route } from './router-types.js'

/**
 * The project-member API: session routes plus everything inside a project, bound to the
 * project and member of the caller's session.
 */
export const MEMBER_ROUTES: Route[] = [
  ...sessionRoutes,
  ...enrollmentRoutes,
  ...ownerRoutes,
  ...contactRoutes,
  ...internalRoutes,
  { method: 'GET', path: '/api/project/notification-settings', handler: getNotificationSettingsHandler },
  { method: 'PATCH', path: '/api/project/notification-settings', handler: patchNotificationSettingsHandler },
  ...projectRoutes.map(
    (route): Route => ({
      method: route.method,
      path: `/api${route.path}`,
      // The route's policy (read / self / manage) and any owner proof it needs are settled here, before the handler
      // runs, so no handler has to remember to ask.
      handler: withProject(async (ctx, session) =>
        route.handler(ctx, memberAccess(ctx, session, await enforceRoutePolicy(ctx, session, route))),
      ),
    }),
  ),
]

/**
 * Admin and sign-in routes are loaded on demand: they pull in the authentication
 * library, which ordinary project traffic should never have to load.
 */
async function routesFor(pathname: string): Promise<readonly Route[]> {
  if (pathname.startsWith('/api/admin/') || pathname.startsWith('/api/auth/')) {
    return (await import('./admin/routes.js')).adminRoutes
  }
  return MEMBER_ROUTES
}

type Match = { route: Route; params: Record<string, string> }

function findRoute(routes: readonly Route[], method: string, pathname: string): Match {
  const allowed = new Set<Method>()
  for (const route of routes) {
    const params = matchPath(route.path, pathname)
    if (!params) continue
    if (route.method === method) return { route, params }
    allowed.add(route.method)
  }
  if (allowed.size > 0) {
    throw new ApiError('METHOD_NOT_ALLOWED', { headers: { allow: [...allowed].join(', ') } })
  }
  throw new ApiError('NOT_FOUND')
}

/**
 * vercel.json rewrites every /api/... URL to the single function as `/api?__route=<path>`.
 * This puts the real path back, so the rest of the code (route matching, cookies, origin
 * checks) always sees the URL the browser asked for. A request that still carries its
 * original path (local development tools, tests) is left exactly as it is.
 */
export const ROUTE_PARAM = '__route'

export async function restoreOriginalPath(request: Request): Promise<Request> {
  const url = new URL(request.url)
  const routed = url.searchParams.get(ROUTE_PARAM)
  if (routed === null) return request

  url.searchParams.delete(ROUTE_PARAM)
  url.pathname = `/api/${routed.replace(/^\/+/, '')}`
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
  return new Request(url, {
    method: request.method,
    headers: request.headers,
    ...(hasBody ? { body: await request.arrayBuffer() } : {}),
  })
}

/**
 * The one Vercel Function behind every /api route. It matches the path, opens a
 * per-request database connection, closes it afterwards, and converts every
 * failure into the standard error body.
 */
export async function handleApi(incoming: Request): Promise<Response> {
  let request = incoming
  try {
    request = await restoreOriginalPath(incoming)
    assertSameOrigin(request)
    const { pathname } = new URL(request.url)
    const { route, params } = findRoute(await routesFor(pathname), request.method, pathname)

    const { db, close } = await openDatabase()
    try {
      return await route.handler({ request, db, params })
    } finally {
      await close().catch(() => undefined)
    }
  } catch (error) {
    return errorResponse(error, request)
  }
}
