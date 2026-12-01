import { assertStrictOrigin, type Handler, type RequestContext } from '../http.js'
import { requireAdmin, type AdminSession } from './session.js'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export function isUnsafe(request: Request): boolean {
  return !SAFE_METHODS.has(request.method)
}

/** CSRF protection for everything administrators can change: the strict check (see assertStrictOrigin). */
export function assertAdminRequest(request: Request): void {
  assertStrictOrigin(request)
}

export type AdminHandler = (ctx: RequestContext, admin: AdminSession) => Promise<Response>

interface AdminHandlerOptions {
  /** For the few endpoints that finish account setup (see requireAdmin). */
  allowIncompleteSetup?: boolean
  /**
   * Run state-changing requests inside one transaction (the default). Handlers that must
   * count a failure (a wrong password) even though they then reject the request opt out,
   * because a rolled-back transaction would roll the failure count back with it.
   */
  transactional?: boolean
}

/**
 * Wraps an admin endpoint. In order: CSRF check, then the administrator check (no valid
 * session, deactivated, password not yet changed, or no two-factor means a refusal before
 * any handler code runs), then the handler. State-changing requests run inside one
 * database transaction, so a change and its audit-log row are committed together or not at all.
 */
export function adminHandler(handler: AdminHandler, options: AdminHandlerOptions = {}): Handler {
  return async (ctx) => {
    assertAdminRequest(ctx.request)
    const admin = await requireAdmin(ctx, options)
    if (!isUnsafe(ctx.request) || options.transactional === false) return handler(ctx, admin)
    return ctx.db.transaction((tx) => handler({ ...ctx, db: tx }, admin))
  }
}
