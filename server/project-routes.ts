import type { AccessHandler } from './access.js'
import type { OwnerAction } from '../shared/constants.js'
import type { PolicyRoute } from './managed/policy.js'
import type { Method } from './router-types.js'
import {
  addMembersHandler,
  deactivateMemberHandler,
  listMembersHandler,
  reactivateMemberHandler,
  removeMemberHandler,
  renameMemberHandler,
  resetCredentialHandler,
} from './members/handlers.js'
import {
  createResourceHandler,
  deleteResourceHandler,
  listResourcesHandler,
  updateResourceHandler,
} from './resources/handlers.js'
import {
  clearNoteHandler,
  createTaskHandler,
  deleteTaskHandler,
  editNoteHandler,
  getTaskHandler,
  listTasksHandler,
  noteRevisionsHandler,
  reopenTaskHandler,
  setAssigneeStatusHandler,
  taskActivityHandler,
  updateTaskHandler,
} from './tasks/handlers.js'

export interface AccessRoute extends PolicyRoute {
  method: Method
  /** Relative to the project: `/tasks/:id`. */
  path: string
  handler: AccessHandler
  proof?: OwnerAction
}

/**
 * Everything inside one project: members, tasks and resources. Registered twice by the router:
 * at `/api/...` for project members (their session picks the project) and at
 * `/api/admin/projects/:projectId/...` for platform admins (the route picks it).
 */
export const projectRoutes: AccessRoute[] = [
  { method: 'GET', path: '/members', handler: listMembersHandler, policy: 'read' },
  { method: 'POST', path: '/members', handler: addMembersHandler, policy: 'manage', proof: 'members.add' },
  { method: 'PATCH', path: '/members/:id', handler: renameMemberHandler, policy: 'manage' },
  { method: 'DELETE', path: '/members/:id', handler: removeMemberHandler, policy: 'manage' },
  { method: 'POST', path: '/members/:id/deactivate', handler: deactivateMemberHandler, policy: 'manage' },
  { method: 'POST', path: '/members/:id/reactivate', handler: reactivateMemberHandler, policy: 'manage', proof: 'members.add' },
  { method: 'POST', path: '/members/:id/credential/reset', handler: resetCredentialHandler, policy: 'manage', proof: 'credential.reset' },

  { method: 'GET', path: '/tasks', handler: listTasksHandler, policy: 'read' },
  { method: 'POST', path: '/tasks', handler: createTaskHandler, policy: 'manage' },
  { method: 'GET', path: '/tasks/:id', handler: getTaskHandler, policy: 'read' },
  { method: 'PATCH', path: '/tasks/:id', handler: updateTaskHandler, policy: 'manage' },
  { method: 'DELETE', path: '/tasks/:id', handler: deleteTaskHandler, policy: 'manage' },
  { method: 'GET', path: '/tasks/:id/activity', handler: taskActivityHandler, policy: 'read' },
  { method: 'PUT', path: '/tasks/:id/assignees/:memberId/status', handler: setAssigneeStatusHandler, policy: 'self' },
  { method: 'POST', path: '/tasks/:id/reopen', handler: reopenTaskHandler, policy: 'manage' },
  { method: 'PUT', path: '/tasks/:id/note', handler: editNoteHandler, policy: 'self' },
  { method: 'DELETE', path: '/tasks/:id/note', handler: clearNoteHandler, policy: 'self' },
  { method: 'GET', path: '/tasks/:id/note/revisions', handler: noteRevisionsHandler, policy: 'read' },

  { method: 'GET', path: '/resources', handler: listResourcesHandler, policy: 'read' },
  { method: 'POST', path: '/resources', handler: createResourceHandler, policy: 'manage' },
  { method: 'PATCH', path: '/resources/:id', handler: updateResourceHandler, policy: 'manage' },
  { method: 'DELETE', path: '/resources/:id', handler: deleteResourceHandler, policy: 'manage' },
]
