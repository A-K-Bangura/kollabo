/** Default, user-safe message for every error code the API can return. */
export const API_ERROR_MESSAGES = {
  INVALID_CODE: "That code doesn't match any Collabo.",
  RATE_LIMITED: 'Too many attempts. Please wait a few minutes and try again.',
  UNAUTHENTICATED: 'Enter your Collabo code to continue.',
  SESSION_INVALID: 'Your access has expired or the code was changed. Enter the code again.',
  FORBIDDEN_ORIGIN: 'This request was blocked.',
  PROJECT_NOT_FOUND: 'That Collabo could not be found.',
  PROJECT_SUSPENDED:
    'This Collabo has been suspended by a platform administrator. Contact them to restore access.',
  PROJECT_STATE_INVALID: "That isn't possible for a project in its current state.",
  MEMBER_REQUIRED: 'Choose who you are before making changes.',
  MEMBER_NOT_FOUND: "That person isn't part of this Collabo.",
  MEMBER_EXISTS: 'Someone with that name is already in this Collabo.',
  LAST_MEMBER: 'A Collabo needs at least one member.',
  MEMBER_HAS_OPEN_TASKS:
    'This person still has unfinished tasks. Reassign or remove them from those tasks first.',
  NOT_ASSIGNED: 'Only people assigned to this task can do that.',
  LAST_ASSIGNEE: 'A task needs at least one assignee.',
  TASK_COMPLETED: 'This task is already completed for the group. Reopen it to continue.',
  MODE_CHANGE_NEEDS_CONFIRMATION:
    'This task already has progress. Confirm that you want to change who needs to complete it.',
  REOPEN_NOT_APPLICABLE: 'That task is not completed for the group, so there is nothing to reopen.',
  NOTE_EMPTY: 'The note cannot be empty. Use "Clear note" to remove it deliberately.',
  NOTE_CONFLICT:
    'The progress note changed since you last refreshed. Refresh to see the latest version before editing it.',
  ASSIGNEE_CONFLICT:
    "This person's progress changed since you last refreshed. Refresh the task and try again.",
  REASON_REQUIRED: 'A reason is required for this action.',
  OWNER_REQUIRED: 'Only the owner of this Collabo can do that.',
  OWNER_PROOF_REQUIRED: 'Confirm your owner PIN or passphrase to continue.',
  OWNER_SECRET_INVALID: "That PIN or passphrase isn't right.",
  OWNER_LOCKED: 'Too many wrong attempts. Owner actions are locked for a while. Please try again later.',
  OWNER_SETUP_REQUIRED:
    "The owner hasn't finished setting up yet. A platform administrator has to authorise that first.",
  OWNERSHIP_UNRESOLVED:
    "This Collabo's owner has not been confirmed yet. A platform administrator needs to resolve that first.",
  OWNER_CANNOT_BE_REMOVED: 'The owner cannot be removed. Transfer ownership to someone else first.',
  TRANSFER_EXISTS: 'An ownership transfer is already waiting to be accepted. Cancel it first.',
  TRANSFER_NOT_FOUND: 'That ownership transfer could not be found.',
  TRANSFER_INVALID: "That transfer code isn't valid, or the transfer has expired.",
  SETUP_SECRET_INVALID: "That setup code isn't valid, or it has expired.",
  NOTIFICATIONS_UNAVAILABLE:
    "WhatsApp messages aren't switched on for this Collabo service right now. Nothing was sent.",
  CODE_INVALID: "That code isn't right, or it has expired. Ask for a new one.",
  CODE_REQUIRED: 'Ask for a code first.',
  CONTACT_NOT_FOUND: "There's no WhatsApp number saved for you yet.",
  CONSENT_REQUIRED: 'Please tick the box to agree before turning messages on.',
  INTERNAL_AUTH_REQUIRED: 'This endpoint is for scheduled jobs only.',
  TASK_NOT_FOUND: 'That task could not be found. It may have been deleted.',
  TASK_CONFLICT: 'This task has changed since you last refreshed. Refresh it before editing.',
  ENROLLMENT_UNAVAILABLE: "This sign-up link isn't available. Ask the organiser for a new one.",
  ENROLLMENT_CLOSED: 'Sign-up for this Collabo is closed.',
  ENROLLMENT_FULL: 'This Collabo is full: there are no places left.',
  ENROLLMENT_ATTEMPT_MISMATCH: 'That sign-up was already used. Start again from the link.',
  ENROLLMENT_CONFLICT: 'The sign-up settings changed since you opened them. Refresh and try again.',
  GUIDELINES_REQUIRED: 'Please agree to the participation guidelines to join.',
  PROJECT_FULL: 'This Collabo has reached its membership limit.',
  LIMIT_BELOW_MEMBERS: "The limit can't be lower than the number of people already in.",
  MANAGER_REQUIRED: 'Only the organiser can do that in a Managed Collabo.',
  MEMBER_MISMATCH: "That request named a different person than the one you're signed in as.",
  MANAGED_REQUIRED: 'That only applies to a Managed Collabo.',
  CREDENTIAL_REQUIRED: 'That person needs a personal access code first.',
  RESOURCE_NOT_FOUND: 'That resource could not be found. It may have been removed.',
  RESOURCE_CONFLICT: 'This resource has changed since you last refreshed. Refresh it before editing.',
  ADMIN_REQUIRED: 'Sign in as a platform administrator to continue.',
  INVALID_CREDENTIALS: 'That email and password do not match an administrator account.',
  INVALID_TWO_FACTOR_CODE: 'That code is not valid. Check your authenticator app and try again.',
  ADMIN_FORBIDDEN: 'This administrator account is not allowed to do that.',
  MFA_REQUIRED: 'Set up two-factor authentication to use the admin area.',
  PASSWORD_CHANGE_REQUIRED: 'Choose a new password before continuing.',
  ADMIN_NOT_CONFIGURED: 'Platform administration is not configured on this deployment.',
  ADMIN_EXISTS: 'An administrator with that email already exists.',
  VALIDATION_ERROR: 'Some details need another look.',
  PAYLOAD_TOO_LARGE: 'That request is too large.',
  UNSUPPORTED_MEDIA_TYPE: 'Requests must be sent as JSON.',
  NOT_FOUND: 'No such API route.',
  METHOD_NOT_ALLOWED: 'Method not allowed.',
  SERVER_ERROR: 'Something went wrong on our side. Please try again.',
} as const

export type ApiErrorCode = keyof typeof API_ERROR_MESSAGES

export interface ApiErrorBody {
  error: {
    code: ApiErrorCode
    message: string
    /** Field name -> messages for VALIDATION_ERROR; structured context for some other errors. */
    details?: Record<string, unknown>
  }
}
