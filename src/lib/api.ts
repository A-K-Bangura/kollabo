import { MEMBER_HEADER, OWNER_PROOF_HEADER, type OwnerAction } from '@shared/constants'
import { API_ERROR_MESSAGES, type ApiErrorBody, type ApiErrorCode } from '@shared/errors'
import type {
  CreateProjectInput,
  CreateResourceInput,
  CreateTaskInput,
  EditNoteInput,
  ReopenTaskInput,
  SetAssigneeStatusInput,
  UpdateResourceInput,
  UpdateTaskInput,
} from '@shared/schemas'
import type {
  ActivityDto,
  CollabosResponse,
  CreateProjectResponse,
  MemberDto,
  NoteRevisionDto,
  NotificationSettingsDto,
  OwnerProofResponse,
  OwnershipDto,
  ProjectDto,
  ResourceDto,
  StartTransferResponse,
  StartVerificationResponse,
  TaskDto,
  WhatsappStatusDto,
} from '@shared/types'

export class ApiClientError extends Error {
  readonly status: number
  readonly code: ApiErrorCode | 'NETWORK'
  readonly details: Record<string, unknown> | undefined

  constructor(
    status: number,
    code: ApiErrorCode | 'NETWORK',
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'ApiClientError'
    this.status = status
    this.code = code
    this.details = details
  }
}

/** The session is gone (expired, or the access code was regenerated). */
export function isSessionError(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    (error.code === 'SESSION_INVALID' || error.code === 'UNAUTHENTICATED')
  )
}

/** A platform administrator has suspended this Collabo. */
export function isSuspendedError(error: unknown): boolean {
  return error instanceof ApiClientError && error.code === 'PROJECT_SUSPENDED'
}

/** An administrator's own sign-in is missing, expired or not yet complete. */
export function isAdminSessionError(error: unknown): boolean {
  return error instanceof ApiClientError && error.code === 'ADMIN_REQUIRED'
}

/** Someone else changed what you were editing since you last refreshed. */
export function isConflict(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    (error.code === 'TASK_CONFLICT' ||
      error.code === 'ASSIGNEE_CONFLICT' ||
      error.code === 'NOTE_CONFLICT')
  )
}

function isApiErrorBody(value: unknown): value is ApiErrorBody {
  if (typeof value !== 'object' || value === null || !('error' in value)) return false
  const { error } = value as { error: unknown }
  return (
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { code?: unknown }).code === 'string' &&
    typeof (error as { message?: unknown }).message === 'string'
  )
}

export interface RequestOptions {
  body?: unknown
  /** The member the change is attributed to. */
  actorId?: string | undefined
  query?: Record<string, string | number | undefined>
  /** Extra headers (an owner proof). */
  headers?: Record<string, string>
}

export async function request<T>(
  method: string,
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  if (options.actorId) headers[MEMBER_HEADER] = options.actorId
  Object.assign(headers, options.headers)

  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(options.query ?? {})) {
    if (value !== undefined && value !== '') search.set(key, String(value))
  }
  const url = search.size > 0 ? `${path}?${search}` : path

  let response: Response
  try {
    response = await fetch(url, {
      method,
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      credentials: 'same-origin',
      cache: 'no-store',
    })
  } catch {
    throw new ApiClientError(
      0,
      'NETWORK',
      "Can't reach Collabo. Check your connection and try again.",
    )
  }

  if (response.status === 204) return undefined as T

  const data: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    if (isApiErrorBody(data)) {
      const { code, message, details } = data.error
      throw new ApiClientError(response.status, code, message, details)
    }
    throw new ApiClientError(response.status, 'SERVER_ERROR', API_ERROR_MESSAGES.SERVER_ERROR)
  }
  return data as T
}

export interface AddMembersResult {
  member: MemberDto | null
  members: MemberDto[]
  /** Names that were not added because someone with that name is already in the Collabo. */
  skipped: string[]
}

export interface DeactivateInput {
  /** undefined: refuse if they have unfinished work. A member id: that member takes it over. null: just remove them. */
  reassignToMemberId?: string | null
}

/**
 * Everything inside one Collabo: members and tasks. The same calls serve a project member
 * (`/api/...`, attributed to the member they chose) and a platform administrator
 * (`/api/admin/projects/:id/...`, attributed to their own signed-in identity), so the
 * screens built on top do not care which of the two is looking.
 */
export function createProjectApi(base: string, actorId?: string) {
  const act = { actorId }
  return {
    listMembers: () =>
      request<{ members: MemberDto[] }>('GET', `${base}/members`).then((r) => r.members),

    addMembers: (names: string[]) =>
      request<AddMembersResult>('POST', `${base}/members`, {
        body: names.length === 1 ? { name: names[0] } : { names },
        ...act,
      }),

    renameMember: (id: string, name: string) =>
      request<{ member: MemberDto }>('PATCH', `${base}/members/${id}`, { body: { name }, ...act }).then(
        (r) => r.member,
      ),

    deactivateMember: (id: string, input: DeactivateInput) =>
      request<void>('POST', `${base}/members/${id}/deactivate`, { body: input, ...act }),

    reactivateMember: (id: string) =>
      request<{ member: MemberDto }>('POST', `${base}/members/${id}/reactivate`, {
        body: {},
        ...act,
      }).then((r) => r.member),

    listResources: () =>
      request<{ resources: ResourceDto[] }>('GET', `${base}/resources`).then((r) => r.resources),

    createResource: (input: CreateResourceInput) =>
      request<{ resource: ResourceDto }>('POST', `${base}/resources`, { body: input, ...act }).then(
        (r) => r.resource,
      ),

    updateResource: (id: string, input: UpdateResourceInput) =>
      request<{ resource: ResourceDto }>('PATCH', `${base}/resources/${id}`, { body: input, ...act }).then(
        (r) => r.resource,
      ),

    deleteResource: (id: string, reason?: string) =>
      request<void>('DELETE', `${base}/resources/${id}`, { query: { reason }, ...act }),

    listTasks: () => request<{ tasks: TaskDto[] }>('GET', `${base}/tasks`).then((r) => r.tasks),

    getTask: (id: string) =>
      request<{ task: TaskDto }>('GET', `${base}/tasks/${id}`).then((r) => r.task),

    createTask: (input: CreateTaskInput) =>
      request<{ task: TaskDto }>('POST', `${base}/tasks`, { body: input, ...act }).then((r) => r.task),

    updateTask: (id: string, input: UpdateTaskInput) =>
      request<{ task: TaskDto }>('PATCH', `${base}/tasks/${id}`, { body: input, ...act }).then(
        (r) => r.task,
      ),

    deleteTask: (id: string, reason?: string) =>
      request<void>('DELETE', `${base}/tasks/${id}`, { query: { reason }, ...act }),

    listActivity: (id: string) =>
      request<{ activity: ActivityDto[] }>('GET', `${base}/tasks/${id}/activity`).then(
        (r) => r.activity,
      ),

    setAssigneeStatus: (id: string, memberId: string, input: SetAssigneeStatusInput) =>
      request<{ task: TaskDto }>('PUT', `${base}/tasks/${id}/assignees/${memberId}/status`, {
        body: input,
        ...act,
      }).then((r) => r.task),

    reopenTask: (id: string, input: ReopenTaskInput) =>
      request<{ task: TaskDto }>('POST', `${base}/tasks/${id}/reopen`, { body: input, ...act }).then(
        (r) => r.task,
      ),

    editNote: (id: string, input: EditNoteInput) =>
      request<{ task: TaskDto }>('PUT', `${base}/tasks/${id}/note`, { body: input, ...act }).then(
        (r) => r.task,
      ),

    clearNote: (id: string, input: { expectedNoteVersion: number; reason?: string | undefined }) =>
      request<{ task: TaskDto }>('DELETE', `${base}/tasks/${id}/note`, { query: input, ...act }).then(
        (r) => r.task,
      ),

    listNoteRevisions: (id: string) =>
      request<{ revisions: NoteRevisionDto[] }>('GET', `${base}/tasks/${id}/note/revisions`).then(
        (r) => r.revisions,
      ),
  }
}

export type ProjectApi = ReturnType<typeof createProjectApi>

/** Calls that belong to the person entering or leaving a Collabo, not to something inside it. */
export const api = {
  createProject: (input: CreateProjectInput) =>
    request<CreateProjectResponse>('POST', '/api/projects', { body: input }),

  enterCode: (code: string) =>
    request<{ project: ProjectDto }>('POST', '/api/session', { body: { code } }).then(
      (result) => result.project,
    ),

  /** Leave the Collabo this browser is in. Others it has joined stay available. */
  leaveCollabo: () => request<void>('DELETE', '/api/session'),

  /** Every Collabo this browser has joined (names only; never a code). */
  listCollabos: () => request<CollabosResponse>('GET', '/api/session'),

  /** Open another Collabo this browser has already joined, without its code. */
  switchCollabo: (projectId: string) =>
    request<{ project: ProjectDto }>('POST', '/api/session/switch', { body: { projectId } }).then(
      (result) => result.project,
    ),

  /** Forget one Collabo on this browser (its code still works to rejoin). */
  forgetCollabo: (projectId: string) => request<void>('DELETE', `/api/session/${projectId}`),

  getProject: () => request<{ project: ProjectDto }>('GET', '/api/project').then((r) => r.project),

  regenerateCode: () =>
    request<{ accessCode: string }>('POST', '/api/project/regenerate-code').then(
      (result) => result.accessCode,
    ),
}

/** Owner-only actions. Each sensitive one needs a proof from `verify`, for that one action, used once. */
export const ownerApi = {
  get: () => request<{ ownership: OwnershipDto }>('GET', '/api/owner').then((r) => r.ownership),

  /** Present the PIN or passphrase; get back a short-lived proof for ONE action. */
  verify: (actorId: string, action: OwnerAction, secret: string) =>
    request<OwnerProofResponse>('POST', '/api/owner/verify', { body: { action, secret }, actorId }),

  completeSetup: (actorId: string, setupSecret: string, ownerSecret: string) =>
    request<{ ownership: OwnershipDto }>('POST', '/api/owner/setup', { body: { setupSecret, ownerSecret }, actorId }).then((r) => r.ownership),

  changeSecret: (actorId: string, proof: string, newOwnerSecret: string) =>
    request<void>('PUT', '/api/owner/secret', { body: { newOwnerSecret }, actorId, headers: { [OWNER_PROOF_HEADER]: proof } }),

  startTransfer: (actorId: string, proof: string, recipientMemberId: string) =>
    request<StartTransferResponse>('POST', '/api/owner/transfers', {
      body: { recipientMemberId },
      actorId,
      headers: { [OWNER_PROOF_HEADER]: proof },
    }),

  cancelTransfer: (actorId: string, proof: string, transferId: string) =>
    request<void>('DELETE', `/api/owner/transfers/${transferId}`, { actorId, headers: { [OWNER_PROOF_HEADER]: proof } }),

  acceptTransfer: (actorId: string, transferId: string, transferSecret: string, newOwnerSecret: string) =>
    request<{ ownership: OwnershipDto }>('POST', `/api/owner/transfers/${transferId}/accept`, {
      body: { transferSecret, newOwnerSecret },
      actorId,
    }).then((r) => r.ownership),
}

/** A member's own WhatsApp number. The number is never returned, only a masked form. */
export const whatsappApi = {
  get: (actorId: string) =>
    request<{ whatsapp: WhatsappStatusDto }>('GET', '/api/me/whatsapp', { actorId }).then((r) => r.whatsapp),
  start: (actorId: string, phone: string) =>
    request<{ verification: StartVerificationResponse }>('POST', '/api/me/whatsapp/start-verification', { body: { phone }, actorId }).then((r) => r.verification),
  verify: (actorId: string, code: string, consent: boolean) =>
    request<{ whatsapp: WhatsappStatusDto }>('POST', '/api/me/whatsapp/verify', { body: { code, consent }, actorId }).then((r) => r.whatsapp),
  resend: (actorId: string) =>
    request<{ verification: StartVerificationResponse }>('POST', '/api/me/whatsapp/resend', { body: {}, actorId }).then((r) => r.verification),
  startRemoval: (actorId: string) =>
    request<{ verification: StartVerificationResponse }>('POST', '/api/me/whatsapp/start-removal', { body: {}, actorId }).then((r) => r.verification),
  optOut: (actorId: string) =>
    request<{ whatsapp: WhatsappStatusDto }>('POST', '/api/me/whatsapp/opt-out', { body: {}, actorId }).then((r) => r.whatsapp),
}

export const notificationSettingsApi = {
  get: () =>
    request<{ settings: NotificationSettingsDto; paused: boolean }>('GET', '/api/project/notification-settings'),
  update: (actorId: string, proof: string, patch: Partial<Record<'assignment' | 'upcoming' | 'overdue' | 'completion', boolean>>) =>
    request<{ settings: NotificationSettingsDto }>('PATCH', '/api/project/notification-settings', {
      body: patch,
      actorId,
      headers: { [OWNER_PROOF_HEADER]: proof },
    }).then((r) => r.settings),
}
