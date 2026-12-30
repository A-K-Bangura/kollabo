import type {
  AdminAccountDto,
  AdminConnectionCheckDto,
  AdminContactDto,
  AdminJobDetailDto,
  AdminJobDto,
  AdminNotificationOverviewDto,
  AdminOwnershipDto,
  AdminOwnershipQueueItemDto,
  AdminSetupGrantResponse,
  NotificationSettingsDto,
  AdminAuditEntryDto,
  AdminOverviewDto,
  AdminProfileDto,
  AdminProjectSummaryDto,
  EnrollmentDto,
  Paged,
} from '@shared/types'
import { request } from './api'

export interface ProjectQuery {
  search?: string
  status?: string
  sort?: string
  page?: number
  limit?: number
}

export interface AuditQuery {
  projectId?: string
  adminId?: string
  action?: string
  page?: number
  limit?: number
}

const projectPath = (id: string) => `/api/admin/projects/${id}`

/** Everything specific to platform administration. Project contents go through the shared project API instead. */
export const adminApi = {
  me: () => request<{ admin: AdminProfileDto }>('GET', '/api/admin/me').then((r) => r.admin),

  /* Sign-in. These are the only calls that work before you are signed in. */
  signIn: (email: string, password: string) =>
    request<{ twoFactorRequired: boolean }>('POST', '/api/auth/sign-in/email', {
      body: { email, password },
    }),
  verifyCode: (code: string) =>
    request<{ enrolled: boolean }>('POST', '/api/auth/two-factor/verify-totp', { body: { code } }),
  verifyBackupCode: (code: string) =>
    request<{ enrolled: boolean }>('POST', '/api/auth/two-factor/verify-backup-code', { body: { code } }),
  signOut: () => request<void>('POST', '/api/auth/sign-out', { body: {} }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: true }>('POST', '/api/auth/change-password', { body: { currentPassword, newPassword } }),
  startTwoFactor: (password: string) =>
    request<{ totpURI: string; backupCodes: string[] }>('POST', '/api/auth/two-factor/enable', {
      body: { password },
    }),
  regenerateBackupCodes: (password: string) =>
    request<{ backupCodes: string[] }>('POST', '/api/auth/two-factor/generate-backup-codes', {
      body: { password },
    }),

  /* Overview and directory */
  overview: () =>
    request<{ overview: AdminOverviewDto }>('GET', '/api/admin/overview').then((r) => r.overview),
  listProjects: (query: ProjectQuery) =>
    request<Paged<AdminProjectSummaryDto>>('GET', '/api/admin/projects', {
      query: { ...query },
    }),
  /* Public sign-up: look, and switch it off (never on). */
  enrollment: (id: string) =>
    request<{ enrollment: EnrollmentDto }>('GET', `${projectPath(id)}/enrollment`).then((r) => r.enrollment),
  updateEnrollment: (id: string, action: 'close' | 'disable' | 'rotate', reason: string) =>
    request<{ enrollment: EnrollmentDto }>('POST', `${projectPath(id)}/enrollment`, { body: { action, reason } }).then((r) => r.enrollment),
  getProject: (id: string) =>
    request<{ project: AdminProjectSummaryDto }>('GET', projectPath(id)).then((r) => r.project),

  /* Project lifecycle. Each returns the updated project. */
  renameProject: (id: string, name: string, reason?: string) =>
    request<{ project: AdminProjectSummaryDto }>('PATCH', projectPath(id), {
      body: { name, ...(reason ? { reason } : {}) },
    }).then((r) => r.project),
  suspendProject: (id: string, reason: string) =>
    request<{ project: AdminProjectSummaryDto }>('POST', `${projectPath(id)}/suspend`, {
      body: { reason },
    }).then((r) => r.project),
  reactivateProject: (id: string, reason?: string) =>
    request<{ project: AdminProjectSummaryDto }>('POST', `${projectPath(id)}/reactivate`, {
      body: reason ? { reason } : {},
    }).then((r) => r.project),
  deleteProject: (id: string, reason: string) =>
    request<{ project: AdminProjectSummaryDto }>('POST', `${projectPath(id)}/delete`, {
      body: { reason },
    }).then((r) => r.project),
  restoreProject: (id: string, reason?: string) =>
    request<{ project: AdminProjectSummaryDto }>('POST', `${projectPath(id)}/restore`, {
      body: reason ? { reason } : {},
    }).then((r) => r.project),
  /** The new access code is in this response only. */
  rotateCode: (id: string, reason: string) =>
    request<{ project: AdminProjectSummaryDto; accessCode: string }>('POST', `${projectPath(id)}/rotate-code`, {
      body: { reason },
    }),

  /* Audit log */
  auditLog: (query: AuditQuery) =>
    request<Paged<AdminAuditEntryDto>>('GET', '/api/admin/audit', { query: { ...query } }),

  /* Administrators */
  listAdmins: () =>
    request<{ admins: AdminAccountDto[] }>('GET', '/api/admin/admins').then((r) => r.admins),
  createAdmin: (name: string, email: string) =>
    request<{ admin: AdminAccountDto; temporaryPassword: string }>('POST', '/api/admin/admins', {
      body: { name, email },
    }),
  deactivateAdmin: (id: string, reason?: string) =>
    request<{ admin: AdminAccountDto }>('POST', `/api/admin/admins/${id}/deactivate`, {
      body: reason ? { reason } : {},
    }).then((r) => r.admin),
  reactivateAdmin: (id: string, reason?: string) =>
    request<{ admin: AdminAccountDto }>('POST', `/api/admin/admins/${id}/reactivate`, {
      body: reason ? { reason } : {},
    }).then((r) => r.admin),

  /* Ownership: the resolution queue, and one Collabo's owner. Every change needs a reason and is audited. */
  ownershipQueue: (query: { state?: string; page?: number; limit?: number } = {}) =>
    request<Paged<AdminOwnershipQueueItemDto>>('GET', '/api/admin/ownership/queue', { query: { ...query } }),
  ownership: (projectId: string) =>
    request<{ ownership: AdminOwnershipDto }>('GET', `${projectPath(projectId)}/ownership`).then((r) => r.ownership),
  /** The setup code is in this response only. */
  assignOwner: (projectId: string, memberId: string, reason: string) =>
    request<AdminSetupGrantResponse>('POST', `${projectPath(projectId)}/ownership/assign`, { body: { memberId, reason } }),
  issueSetupCode: (projectId: string, reason: string) =>
    request<AdminSetupGrantResponse>('POST', `${projectPath(projectId)}/ownership/setup-grant`, { body: { reason } }),
  resetOwnerSecret: (projectId: string, reason: string) =>
    request<AdminSetupGrantResponse>('POST', `${projectPath(projectId)}/ownership/reset-secret`, { body: { reason } }),
  cancelOwnershipTransfer: (projectId: string, reason: string) =>
    request<void>('POST', `${projectPath(projectId)}/ownership/cancel-transfer`, { body: { reason } }),

  /* Messaging */
  notifications: () =>
    request<{ overview: AdminNotificationOverviewDto }>('GET', '/api/admin/notifications').then((r) => r.overview),
  jobs: (query: { status?: string; event?: string; projectId?: string; page?: number; limit?: number } = {}) =>
    request<Paged<AdminJobDto>>('GET', '/api/admin/notifications/jobs', { query: { ...query } }),
  job: (id: string) =>
    request<{ job: AdminJobDetailDto }>('GET', `/api/admin/notifications/jobs/${id}`).then((r) => r.job),
  retryJob: (id: string, reason: string) =>
    request<{ job: AdminJobDetailDto }>('POST', `/api/admin/notifications/jobs/${id}/retry`, { body: { reason } }),
  cancelJob: (id: string, reason: string) =>
    request<{ job: AdminJobDetailDto }>('POST', `/api/admin/notifications/jobs/${id}/cancel`, { body: { reason } }),
  pauseMessaging: (reason: string) =>
    request<{ overview: AdminNotificationOverviewDto }>('POST', '/api/admin/notifications/pause', { body: { reason } }),
  resumeMessaging: (reason?: string) =>
    request<{ overview: AdminNotificationOverviewDto }>('POST', '/api/admin/notifications/resume', { body: reason ? { reason } : {} }),
  testConnection: () =>
    request<{ check: AdminConnectionCheckDto }>('POST', '/api/admin/notifications/test-connection', { body: {} }).then((r) => r.check),
  runDaily: (reason: string) =>
    request<{ daily: Record<string, unknown> }>('POST', '/api/admin/notifications/run-daily', { body: { reason } }),
  dispatchNow: (reason: string) =>
    request<Record<string, unknown>>('POST', '/api/admin/notifications/dispatch', { body: { reason } }),
  projectContacts: (projectId: string) =>
    request<{ contacts: AdminContactDto[]; timezone: string; paused: boolean }>('GET', `${projectPath(projectId)}/contacts`),
  setTimezone: (projectId: string, timezone: string, reason: string) =>
    request<{ timezone: string }>('PUT', `${projectPath(projectId)}/timezone`, { body: { timezone, reason } }),
  clearContact: (projectId: string, memberId: string, reason: string) =>
    request<void>('POST', `${projectPath(projectId)}/members/${memberId}/whatsapp/clear`, { body: { reason } }),
  updateProjectNotifications: (projectId: string, patch: Partial<Record<'assignment' | 'upcoming' | 'overdue' | 'completion', boolean>>, reason: string) =>
    request<{ settings: NotificationSettingsDto }>('PATCH', `${projectPath(projectId)}/notification-settings`, { body: { ...patch, reason } }).then((r) => r.settings),
  pauseProjectMessaging: (projectId: string, reason: string) =>
    request<void>('POST', `${projectPath(projectId)}/notifications/pause`, { body: { reason } }),
  resumeProjectMessaging: (projectId: string) =>
    request<void>('POST', `${projectPath(projectId)}/notifications/resume`, { body: {} }),
}
