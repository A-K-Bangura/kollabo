import { API_ERROR_MESSAGES, type ApiErrorCode } from '../shared/errors.js'

const STATUS_BY_CODE: Record<ApiErrorCode, number> = {
  INVALID_CODE: 401,
  RATE_LIMITED: 429,
  UNAUTHENTICATED: 401,
  SESSION_INVALID: 401,
  FORBIDDEN_ORIGIN: 403,
  PROJECT_NOT_FOUND: 404,
  PROJECT_SUSPENDED: 423,
  PROJECT_STATE_INVALID: 409,
  MEMBER_REQUIRED: 400,
  MEMBER_NOT_FOUND: 404,
  MEMBER_EXISTS: 409,
  LAST_MEMBER: 409,
  MEMBER_HAS_OPEN_TASKS: 409,
  NOT_ASSIGNED: 403,
  LAST_ASSIGNEE: 422,
  TASK_COMPLETED: 409,
  MODE_CHANGE_NEEDS_CONFIRMATION: 409,
  REOPEN_NOT_APPLICABLE: 422,
  NOTE_EMPTY: 422,
  NOTE_CONFLICT: 409,
  ASSIGNEE_CONFLICT: 409,
  REASON_REQUIRED: 422,
  OWNER_REQUIRED: 403,
  OWNER_PROOF_REQUIRED: 403,
  OWNER_SECRET_INVALID: 401,
  OWNER_LOCKED: 429,
  OWNER_SETUP_REQUIRED: 409,
  OWNERSHIP_UNRESOLVED: 409,
  OWNER_CANNOT_BE_REMOVED: 409,
  TRANSFER_EXISTS: 409,
  TRANSFER_NOT_FOUND: 404,
  TRANSFER_INVALID: 401,
  SETUP_SECRET_INVALID: 401,
  NOTIFICATIONS_UNAVAILABLE: 503,
  CODE_INVALID: 401,
  CODE_REQUIRED: 409,
  CONTACT_NOT_FOUND: 404,
  CONSENT_REQUIRED: 422,
  INTERNAL_AUTH_REQUIRED: 401,
  TASK_NOT_FOUND: 404,
  TASK_CONFLICT: 409,
  ENROLLMENT_UNAVAILABLE: 404,
  ENROLLMENT_CLOSED: 409,
  ENROLLMENT_FULL: 409,
  ENROLLMENT_ATTEMPT_MISMATCH: 409,
  ENROLLMENT_CONFLICT: 409,
  GUIDELINES_REQUIRED: 422,
  PROJECT_FULL: 409,
  LIMIT_BELOW_MEMBERS: 409,
  MANAGER_REQUIRED: 403,
  MEMBER_MISMATCH: 403,
  MANAGED_REQUIRED: 409,
  CREDENTIAL_REQUIRED: 409,
  RESOURCE_NOT_FOUND: 404,
  RESOURCE_CONFLICT: 409,
  ADMIN_REQUIRED: 401,
  INVALID_CREDENTIALS: 401,
  INVALID_TWO_FACTOR_CODE: 401,
  ADMIN_FORBIDDEN: 403,
  MFA_REQUIRED: 403,
  PASSWORD_CHANGE_REQUIRED: 403,
  ADMIN_NOT_CONFIGURED: 503,
  ADMIN_EXISTS: 409,
  VALIDATION_ERROR: 400,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  SERVER_ERROR: 500,
}

interface ApiErrorOptions {
  message?: string
  /** Field messages for validation errors, or structured context (such as the tasks blocking a change). */
  details?: Record<string, unknown>
  headers?: Record<string, string>
}

/** An expected failure with a stable code. Everything else becomes a generic 500. */
export class ApiError extends Error {
  readonly code: ApiErrorCode
  readonly status: number
  readonly details: Record<string, unknown> | undefined
  readonly headers: Record<string, string>

  constructor(code: ApiErrorCode, options: ApiErrorOptions = {}) {
    super(options.message ?? API_ERROR_MESSAGES[code])
    this.name = 'ApiError'
    this.code = code
    this.status = STATUS_BY_CODE[code]
    this.details = options.details
    this.headers = options.headers ?? {}
  }
}

/** Postgres SQLSTATE of an error (drizzle wraps driver errors in `cause`). */
export function pgErrorCode(error: unknown): string | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth += 1) {
    const code = (current as { code?: unknown }).code
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}

export const UNIQUE_VIOLATION = '23505'
