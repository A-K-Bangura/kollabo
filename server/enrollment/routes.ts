import type { Route } from '../router-types.js'
import {
  confirmEnrollHandler,
  enrollHandler,
  getOwnerEnrollmentHandler,
  getPublicEnrollmentHandler,
  updateOwnerEnrollmentHandler,
} from './handlers.js'

/**
 * Public enrollment. The first three need no session at all (that is the point: a stranger holding the link);
 * the last two are the owner's, behind a session, the owner check and (for changes) a fresh owner proof.
 */
export const enrollmentRoutes: Route[] = [
  { method: 'GET', path: '/api/enroll/:token', handler: getPublicEnrollmentHandler },
  { method: 'POST', path: '/api/enroll/:token', handler: enrollHandler },
  { method: 'POST', path: '/api/enroll/:token/confirm', handler: confirmEnrollHandler },
  { method: 'GET', path: '/api/project/enrollment', handler: getOwnerEnrollmentHandler },
  { method: 'PUT', path: '/api/project/enrollment', handler: updateOwnerEnrollmentHandler },
]
